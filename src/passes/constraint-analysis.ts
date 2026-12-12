// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/ConstraintAnalysis.cpp (version_134)
// Copyright 2026 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/constraint-analysis
 *
 * Upstream's ConstraintAnalysis (open-work 31 step 31, stage 3): what the conditions a function
 * branches on prove about its locals, flowed around its CFG, and used to fold a comparison whose
 * result is then known, to replace a read of a local known to hold a constant, and to mark code
 * no path reaches.
 *
 * ```
 * if (x == 10) { if (x != 0) … }   →   if (x == 10) { if (1) … }
 * ```
 *
 * Built on the constraint library (`constraint.ts`), upstream's CFG (`cfg-walker.ts`) and its
 * WTO worklist (`wto.ts`). In a loop, a constant that reaches a branch on `x < M` is widened at
 * once to `x >= N && x < M` (upstream's "jump ahead"), so the flow does not count the loop out,
 * and an `x = y + 1` stops being followed after 20 visits.
 *
 * Where this differs from upstream, it is for this IR:
 *
 * - The IR is immutable: upstream's in-place replacements are decided on the original nodes,
 *   then applied in ONE bottom-up rebuild, where a node sees its children as already rebuilt
 *   (what upstream's in-place writes give it).
 * - No ReFinalize: a block keeps its declared type, and one ending in `unreachable` is valid as
 *   any type; the passes after this one remove what is dead.
 * - Floats are never tracked (upstream: only under fast-math, an option this port has not).
 * - Upstream's fallthrough through a `try` whose body cannot throw is not taken, and through a
 *   `br_if` with a value only when value and condition are both free of effects: each a value
 *   left untracked, never a wrong one.
 *
 * @license MIT
 */

import {
  type Expression,
  ExpressionKind,
  makeBlock,
  makeDrop,
  makeI32Const,
  makeI64Const,
  makeRefNull,
  makeUnreachable,
} from '../ir/expressions.ts';
import { deepEffects, hasSideEffects, shallowEffects } from '../ir/effects.ts';
import { isRefType } from '../ir/gc-types.ts';
import { type BlockResult, requireIndex, type ValueType, type Var } from '../ir/ir.ts';
import type { WasmFunction, WasmModule } from '../ir/module.ts';
import { isConcrete, isFloat, isRef, Unreachable, ValType } from '../ir/types.ts';
import type { ExprType } from '../ir/ir.ts';
import { mapChildrenShallow, visitChildren } from '../ir/walk.ts';
import { Opcode } from '../core/opcode.ts';
import { type CFGBlock, walkCFG } from './cfg-walker.ts';
import {
  BasicBlockConstraintMap,
  cons,
  type ConstraintContext,
  intLit,
  type Lit,
  type LocalConstraint,
  nullLit,
  Op,
  ParsedAndedConstraints,
  parseLocalConstraint,
  Result,
  valueShape,
  zeroOf,
} from './constraint.ts';
import { WTOWorklist } from './wto.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';

/** Upstream `MaxBinaryActions`: visits of one `x = y + 1` before it proves nothing. */
const MAX_BINARY_ACTIONS = 20;

/** A block's facts (upstream `Info`). */
interface Info {
  /** Reads and writes of locals, and the operations on them, in order. */
  actions: Expression[];
  /** The `if` or branch that ends the block, if one does. */
  brancher: Expression | null;
  /** What holds of each local where the block starts. */
  startConstraints: BasicBlockConstraintMap;
}

type Block = CFGBlock<Info>;

/** What to put in a node's place. */
type Decision =
  | { readonly kind: 'get'; readonly rep: Expression }
  | { readonly kind: 'result'; readonly value: 0 | 1 }
  | { readonly kind: 'unreachable' };

// ---------------------------------------------------------------------------
// Reference hierarchies: the null each one has
// ---------------------------------------------------------------------------

/** Each abstract heap's bottom: the null of its hierarchy (upstream `HeapType::getBottom`). */
const BOTTOM: Readonly<Record<string, string>> = {
  func: 'nofunc',
  nofunc: 'nofunc',
  extern: 'noextern',
  noextern: 'noextern',
  string: 'noextern',
  any: 'none',
  eq: 'none',
  i31: 'none',
  struct: 'none',
  array: 'none',
  none: 'none',
  exn: 'noexn',
  noexn: 'noexn',
};

/** Each shorthand reference type's abstract heap. */
const SHORTHAND: ReadonlyMap<ExprType, string> = new Map<ExprType, string>([
  [ValType.FuncRef, 'func'],
  [ValType.NullFuncRef, 'nofunc'],
  [ValType.ExternRef, 'extern'],
  [ValType.NullExternRef, 'noextern'],
  [ValType.StringRef, 'string'],
  [ValType.AnyRef, 'any'],
  [ValType.EqRef, 'eq'],
  [ValType.I31Ref, 'i31'],
  [ValType.StructRef, 'struct'],
  [ValType.ArrayRef, 'array'],
  [ValType.NullRef, 'none'],
  [ValType.ExnRef, 'exn'],
  [ValType.NullExnRef, 'noexn'],
]);

/** The `ref.null` type of each bottom. */
const NULL_TYPE: Readonly<Record<string, ValueType>> = {
  nofunc: ValType.NullFuncRef,
  noextern: ValType.NullExternRef,
  none: ValType.NullRef,
  noexn: ValType.NullExnRef,
};

/** A non-nullable reference type. */
function isNonNullableRef(t: ExprType | undefined): boolean {
  return t !== undefined && isRefType(t) && !t.nullable;
}

/** A nullable reference type. */
function isNullableRef(t: ExprType): boolean {
  return isRef(t) && !isNonNullableRef(t);
}

/** The module's context for the parser: a reference type's null. */
function moduleContext(m: WasmModule): ConstraintContext {
  const typeKind = (v: Var): string | undefined => {
    const entry = v.kind === 'index' ? m.types[v.value] : m.types.find((t) => t.name === v.name);
    return entry?.kind;
  };
  const bottomOf = (t: ExprType): string | undefined => {
    const short = SHORTHAND.get(t);
    if (short !== undefined) return BOTTOM[short];
    if (!isRefType(t)) return undefined;
    const h = t.heapType;
    if (h.kind === 'abstract') return BOTTOM[h.name];
    const kind = typeKind(h.kind === 'exact' ? h.type : h);
    if (kind === 'func') return 'nofunc';
    if (kind === 'struct' || kind === 'array') return 'none';
    return undefined; // a continuation: not tracked
  };
  return {
    nullOf(type: ExprType): Lit | undefined {
      const bottom = bottomOf(type);
      return bottom === undefined || NULL_TYPE[bottom] === undefined ? undefined : nullLit(bottom);
    },
  };
}

// ---------------------------------------------------------------------------
// Upstream helpers
// ---------------------------------------------------------------------------

/** Upstream `Properties::getImmediateFallthrough`, as far as this IR and this pass need it. */
function immediateFallthrough(e: Expression): Expression {
  if (e.type === Unreachable) return e;
  switch (e.kind) {
    case ExpressionKind.LocalTee:
      return e.value;
    case ExpressionKind.Block:
      return e.label === '' && e.children.length > 0 ? e.children[e.children.length - 1]! : e;
    case ExpressionKind.Region:
      return e.children.length > 0 ? e.children[e.children.length - 1]! : e;
    case ExpressionKind.Loop:
      return e.body;
    case ExpressionKind.If:
      // A labelled `if` is a named block in binaryen: a branch may leave it with another value.
      if (e.label !== '' || e.ifFalse === null) return e;
      if (e.ifTrue.type === Unreachable) return e.ifFalse;
      if (e.ifFalse.type === Unreachable) return e.ifTrue;
      return e;
    case ExpressionKind.Break: {
      const value = e.values[0];
      if (e.condition === undefined || value === undefined || e.values.length !== 1) return e;
      const pure = (x: Expression) => !hasSideEffects(deepEffects(x));
      return pure(value) && pure(e.condition) ? value : e;
    }
    case ExpressionKind.RefCast:
      return e.desc === undefined ? e.ref : e;
    case ExpressionKind.RefAs:
      return e.value;
    case ExpressionKind.BrOn:
      return e.desc === undefined ? e.ref : e;
    default:
      return e;
  }
}

/**
 * Upstream `getDroppedChildrenAndAppend`: `last` in `parent`'s place, keeping what of `parent`
 * has effects. `noticeParent` is upstream's NoticeParentEffects (the unreachable case).
 */
function droppedChildrenAndAppend(
  parent: Expression,
  last: Expression,
  noticeParent: boolean,
): Expression {
  const type: BlockResult = last.type === Unreachable
    ? (isConcrete(parent.type as ExprType) ? parent.type as BlockResult : 'none')
    : last.type as BlockResult;
  if (noticeParent) {
    const fx = shallowEffects(parent);
    // A trap is ignored: the unreachable replacement traps too.
    if (last.kind === ExpressionKind.Unreachable) {
      fx.trap = false;
      fx.trapsOtherwise = false;
    }
    if (hasSideEffects(fx)) {
      const kept = isConcrete(parent.type as ExprType) ? makeDrop(parent) : parent;
      return makeBlock([kept, last], null, type);
    }
  }
  const contents: Expression[] = [];
  let dead = false;
  visitChildren(parent, (child) => {
    if (dead || !hasSideEffects(deepEffects(child))) return;
    // What follows an unreachable child never runs (upstream's ReFinalize and writer drop it).
    if (child.type === Unreachable) dead = true;
    contents.push(isConcrete(child.type as ExprType) ? makeDrop(child) : child);
  });
  if (dead) return contents.length === 1 ? contents[0]! : makeBlock(contents, null, type);
  if (contents.length === 0) return last;
  contents.push(last);
  return makeBlock(contents, null, type);
}

/** The node a literal is written as (upstream `Builder::makeConstantExpression`). */
function constantExpression(lit: Lit): Expression | undefined {
  switch (lit.kind) {
    case 'i32':
      return makeI32Const(Number(BigInt.asIntN(32, lit.bits)));
    case 'i64':
      return makeI64Const(BigInt.asIntN(64, lit.bits));
    case 'null': {
      const type = NULL_TYPE[lit.hierarchy];
      return type === undefined ? undefined : makeRefNull(type);
    }
    default:
      return undefined; // floats are not tracked
  }
}

// ---------------------------------------------------------------------------
// The analysis of one function
// ---------------------------------------------------------------------------

class FunctionAnalysis {
  private readonly relevantLocals: boolean[];
  private readonly binaryActionCounts = new Map<Expression, number>();
  readonly decisions = new Map<Expression, Decision>();
  /**
   * What upstream's tree holds in place of a node it already replaced (an action folded or marked
   * unreachable; a read's constant waits to the end, there as here): what a later action sees.
   */
  private readonly immediate = new Map<Expression, Expression>();

  private readonly fn: WasmFunction;
  private readonly ctx: ConstraintContext;

  constructor(fn: WasmFunction, ctx: ConstraintContext) {
    this.fn = fn;
    this.ctx = ctx;
    this.relevantLocals = fn.locals.map((l) => isRelevantType(l.type));
  }

  run(): boolean {
    const local = (v: Var) => requireIndex(v, 'constraint-analysis');
    const add = (b: Block | null, e: Expression) => {
      if (b !== null) b.contents.actions.push(e);
    };
    const cfg = walkCFG<Info>(this.fn.body, {
      contents: () => ({
        actions: [],
        brancher: null,
        startConstraints: new BasicBlockConstraintMap(),
      }),
      visit: (e, b) => {
        switch (e.kind) {
          case ExpressionKind.LocalGet:
            if (isRelevantType(this.fn.locals[local(e.var)]!.type)) add(b, e);
            return;
          case ExpressionKind.LocalSet:
          case ExpressionKind.LocalTee:
            if (this.relevantLocals[local(e.var)]) add(b, e);
            return;
          case ExpressionKind.Unary:
          case ExpressionKind.Binary:
          case ExpressionKind.RefEq:
          case ExpressionKind.RefIsNull:
            add(b, e);
            return;
          default:
            return;
        }
      },
      startIfTrue: (e, b) => {
        if (b !== null) b.contents.brancher = e;
      },
      endBranch: (e, b) => {
        if (b !== null) b.contents.brancher = e;
      },
    }, {
      ignoreBranchesOutsideOfFunc: true,
      exceptionHandling: true,
      bodyLabel: this.fn.bodyFrameLabel,
    });
    this.flow(cfg.entry, cfg.blocks, cfg.loopTops.length > 0);
    this.optimize(cfg.blocks);
    return this.decisions.size > 0;
  }

  /** Flow the constraints around until nothing more is learned (upstream `flow`). */
  private flow(entry: Block, blocks: Block[], hasLoops: boolean): void {
    const start = entry.contents.startConstraints;
    start.setReachable();
    const params = this.fn.sig.params.length;
    for (let i = params; i < this.fn.locals.length; i++) {
      if (!this.relevantLocals[i]) continue;
      // A var starts as its type's zero, where it has one.
      const type = this.fn.locals[i]!.type;
      if (isNonNullableRef(type)) continue;
      const zero = zeroOf(type, this.ctx);
      if (zero !== undefined) start.set(i, cons(Op.Eq, zero));
    }
    const work = new WTOWorklist<Block>(blocks, hasLoops);
    work.push(entry);
    work.run((block) => {
      const constraints = block.contents.startConstraints.clone();
      for (const action of block.contents.actions) {
        if (constraints.unreachable) break;
        this.applyToConstraints(action, constraints);
      }
      if (constraints.unreachable) return;
      for (const out of block.out) {
        const outStart = out.contents.startConstraints;
        const branch = this.getBranchConstraints(block, out);
        if (branch.length > 0) {
          const sent = constraints.clone();
          this.applyBranchConstraints(branch, sent);
          if (outStart.approximateOr(sent)) work.push(out);
        } else if (outStart.approximateOr(constraints)) {
          work.push(out);
        }
      }
    });
  }

  /** Decide each action's replacement from what holds where it runs (upstream `optimize`). */
  private optimize(blocks: Block[]): void {
    for (const block of blocks) {
      const constraints = block.contents.startConstraints;
      for (const action of block.contents.actions) {
        if (constraints.unreachable) {
          this.decisions.set(action, { kind: 'unreachable' });
          this.immediate.set(
            action,
            droppedChildrenAndAppend(this.view(action), makeUnreachable(), true),
          );
          continue;
        }
        this.applyToConstraints(action, constraints);
        if (!this.optimizeLocalGet(action, constraints)) {
          this.optimizeConstraint(action, constraints);
        }
      }
    }
  }

  /** A node as upstream's tree now holds it. */
  private sub(e: Expression): Expression {
    return this.immediate.get(e) ?? e;
  }

  /** A node with its children as upstream's tree now holds them. */
  private view(e: Expression): Expression {
    if (this.immediate.size === 0) return e;
    let changed = false;
    visitChildren(e, (c) => {
      if (this.immediate.has(c)) changed = true;
    });
    return changed ? mapChildrenShallow(e, (c) => this.sub(c)) : e;
  }

  /** A read of a local known to hold a constant: the constant (upstream `optimizeLocalGet`). */
  private optimizeLocalGet(e: Expression, constraints: BasicBlockConstraintMap): boolean {
    if (e.kind !== ExpressionKind.LocalGet) return false;
    const index = requireIndex(e.var, 'constraint-analysis');
    if (!this.relevantLocals[index]) return false;
    const lit = constraints.get(index).getLiteral();
    if (lit === undefined) return false;
    const constant = constantExpression(lit);
    if (constant === undefined) return false;
    // A null where the type allows none: a cast that traps made this code unreachable.
    const rep = lit.kind === 'null' && isNonNullableRef(this.fn.locals[index]!.type)
      ? makeUnreachable()
      : constant;
    this.decisions.set(e, { kind: 'get', rep });
    return true;
  }

  /** A comparison the constraints decide: its result (upstream `optimizeConstraint`). */
  private optimizeConstraint(e: Expression, constraints: BasicBlockConstraintMap): void {
    const view = this.view(e);
    const parsed = parseLocalConstraint(view, this.ctx);
    if (parsed === undefined || !this.relevantLocals[parsed.local]) return;
    const result = constraints.proves(parsed);
    if (result === Result.Unknown) return;
    const value = result === Result.True ? 1 : 0;
    this.decisions.set(e, { kind: 'result', value });
    this.immediate.set(e, droppedChildrenAndAppend(view, makeI32Const(value), false));
  }

  /** What reaching `succ` from `pred` adds (upstream `getBranchConstraints`), relevant only. */
  private getBranchConstraints(pred: Block, succ: Block): LocalConstraint[] {
    const brancher = pred.contents.brancher;
    if (brancher === null || pred.out.length !== 2) return [];
    // The first successor is the one reached without branching.
    const physical = succ === pred.out[0];
    let parsed: ParsedAndedConstraints | undefined;
    if (brancher.kind === ExpressionKind.If) {
      const tee = this.teeOfComparison(brancher.condition, physical);
      if (tee !== undefined) return tee;
      parsed = ParsedAndedConstraints.parseCondition(brancher.condition, this.ctx);
      if (!physical) parsed.negate();
    } else if (brancher.kind === ExpressionKind.Break) {
      if (brancher.condition === undefined) return [];
      const tee = this.teeOfComparison(brancher.condition, !physical);
      if (tee !== undefined) return tee;
      parsed = ParsedAndedConstraints.parseCondition(brancher.condition, this.ctx);
      if (physical) parsed.negate();
    } else if (brancher.kind === ExpressionKind.BrOn) {
      const isNull = brancher.opcode === Opcode.BrOnNull;
      if (!isNull && brancher.opcode !== Opcode.BrOnNonNull) return [];
      parsed = ParsedAndedConstraints.parseCondition(brancher.ref, this.ctx);
      if (isNull !== physical) parsed.negate();
    }
    if (parsed === undefined) return [];
    return parsed.items.filter((c) => this.relevantLocals[c.local]);
  }

  /**
   * A condition `local.tee L (comparison)`: what the comparison proves, and L is 1 where it holds
   * and 0 where it does not (beyond upstream, which keeps only L != 0). The comparison's facts
   * about L itself are about L's old value, so they are dropped.
   */
  private teeOfComparison(cond: Expression, holds: boolean): LocalConstraint[] | undefined {
    if (cond.kind !== ExpressionKind.LocalTee || cond.type === Unreachable) return undefined;
    const v = cond.value;
    if (v.kind !== ExpressionKind.Unary && v.kind !== ExpressionKind.Binary) return undefined;
    if (v.opcode < Opcode.I32Eqz || v.opcode > Opcode.F64Ge) return undefined;
    const local = requireIndex(cond.var, 'constraint-analysis');
    const parsed = ParsedAndedConstraints.parseCondition(v, this.ctx);
    if (!holds) parsed.negate();
    const items = parsed.items.filter((c) => c.local !== local);
    items.push({ local, constraint: cons(Op.Eq, intLit('i32', holds ? 1 : 0)) });
    return items.filter((c) => this.relevantLocals[c.local]);
  }

  /** Apply what a branch proves (upstream `applyBranchConstraints`). */
  private applyBranchConstraints(
    branch: LocalConstraint[],
    constraints: BasicBlockConstraintMap,
  ): void {
    for (const pair of branch) {
      if (!this.applyBranchRangeExtension(pair, constraints)) {
        constraints.approximateAnd(pair.local, pair.constraint);
      }
      if (constraints.unreachable) return;
    }
  }

  /** `x == N` meeting a branch on `x < M`: `x >= N && x < M` (upstream's "jump ahead"). */
  private applyBranchRangeExtension(
    branch: LocalConstraint,
    constraints: BasicBlockConstraintMap,
  ): boolean {
    const n = constraints.get(branch.local).getLiteral();
    if (n === undefined) return false;
    const op = branch.constraint.op;
    if (op === Op.LtS || op === Op.LeS) {
      constraints.set(branch.local, branch.constraint);
      constraints.approximateAnd(branch.local, cons(Op.GeS, n));
      return true;
    }
    if (op === Op.LtU || op === Op.LeU) {
      constraints.set(branch.local, branch.constraint);
      constraints.approximateAnd(branch.local, cons(Op.GeU, n));
      return true;
    }
    return false;
  }

  /** What an action does to the constraints: a write sets them (upstream `applyToConstraints`). */
  private applyToConstraints(e: Expression, constraints: BasicBlockConstraintMap): void {
    if (e.kind !== ExpressionKind.LocalSet && e.kind !== ExpressionKind.LocalTee) return;
    const index = requireIndex(e.var, 'constraint-analysis');
    if (!this.relevantLocals[index]) return;
    // The value that falls through: a constant or a local keeps what it is on the way.
    let value = this.sub(e.value);
    for (;;) {
      if (value.kind === ExpressionKind.LocalTee) break;
      const next = this.sub(immediateFallthrough(value));
      if (next === value) break;
      value = next;
    }
    if (value.kind === ExpressionKind.Binary) {
      const count = (this.binaryActionCounts.get(value) ?? 0) + 1;
      this.binaryActionCounts.set(value, count);
      if (count >= MAX_BINARY_ACTIONS) {
        constraints.setProvesNothing(index);
        return;
      }
    }
    constraints.setValue(index, valueShape(value, this.ctx));
    // A non-nullable value written to a nullable local: the local is not null now. (The value
    // as written, not its fallthrough: a cast on the way may have refined it.)
    const localType = this.fn.locals[index]!.type;
    if (isNullableRef(localType) && this.isNonNullValue(e.value)) {
      const zero = this.ctx.nullOf(localType);
      if (zero !== undefined) constraints.approximateAnd(index, cons(Op.Ne, zero));
    }
  }

  /**
   * Whether a value's type is a non-nullable reference (upstream reads `type`; this IR's node
   * types do not always say it: a reader may type `ref.as_non_null` of an `anyref` as `anyref`,
   * so the kinds that make a non-null value say it instead).
   */
  private isNonNullValue(e: Expression): boolean {
    if (isNonNullableRef(e.type)) return true;
    switch (e.kind) {
      case ExpressionKind.RefAs:
      case ExpressionKind.RefI31:
      case ExpressionKind.RefFunc:
      case ExpressionKind.StructNew:
      case ExpressionKind.ArrayNew:
      case ExpressionKind.ArrayNewFixed:
      case ExpressionKind.ArrayNewData:
      case ExpressionKind.ArrayNewElem:
        return true;
      case ExpressionKind.RefCast:
        return !e.nullable;
      case ExpressionKind.LocalGet:
      case ExpressionKind.LocalTee:
        return isNonNullableRef(this.fn.locals[requireIndex(e.var, 'constraint-analysis')]!.type);
      default:
        return false;
    }
  }
}

/** A local worth tracking: no v128, and no float (upstream: only under fast-math). */
function isRelevantType(t: ExprType): boolean {
  return t !== ValType.V128 && !isFloat(t);
}

/** Rebuild `fn`'s body with each decided node replaced, bottom-up, without host recursion. */
function applyDecisions(fn: WasmFunction, decisions: ReadonlyMap<Expression, Decision>): void {
  type Frame = { e: Expression; kids: Expression[]; out: Expression[] };
  const frame = (e: Expression): Frame => {
    const kids: Expression[] = [];
    visitChildren(e, (c) => kids.push(c));
    return { e, kids, out: [] };
  };
  const stack: Frame[] = [frame(fn.body)];
  for (;;) {
    const top = stack[stack.length - 1]!;
    if (top.out.length < top.kids.length) {
      stack.push(frame(top.kids[top.out.length]!));
      continue;
    }
    stack.pop();
    let j = 0;
    const rebuilt = top.kids.length === 0 ? top.e : mapChildrenShallow(top.e, () => top.out[j++]!);
    const d = decisions.get(top.e);
    let done = rebuilt;
    // A `pop` must stay where it is, first in its catch: upstream's writer can move one out of the
    // block this would wrap it in, but a block here is a block in the binary.
    if (d !== undefined && (d.kind === 'get' || !deepEffects(rebuilt).pop)) {
      if (d.kind === 'get') done = d.rep;
      else if (d.kind === 'result') {
        done = droppedChildrenAndAppend(rebuilt, makeI32Const(d.value), false);
      } else done = droppedChildrenAndAppend(rebuilt, makeUnreachable(), true);
    }
    const parent = stack[stack.length - 1];
    if (parent === undefined) {
      fn.body = done as typeof fn.body;
      return;
    }
    parent.out.push(done);
  }
}

/** Fold what the conditions a function branches on prove about its locals. */
export class ConstraintAnalysisPass implements Pass {
  readonly name = 'ConstraintAnalysis';
  readonly description = 'Fold comparisons and reads of locals that the branches taken decide';
  // Locals are not modified.
  readonly requiresNonNullableLocalFixups = false;

  run(module: WasmModule, _options: PassOptions): void {
    const ctx = moduleContext(module);
    for (const fn of module.functions) {
      const analysis = new FunctionAnalysis(fn, ctx);
      if (analysis.run()) applyDecisions(fn, analysis.decisions);
    }
  }
}

registerPass(ConstraintAnalysisPass);
