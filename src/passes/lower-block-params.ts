// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module passes/lower-block-params
 *
 * Lowers block PARAMETERS to locals, where optimization begins (S6 decision
 * 7b(i), divergence B1) — as a TREE pass (One front end, stage 2, inventory row
 * R15).
 *
 * Both front ends keep a parametrised `block` / `loop` / `if` / `try` /
 * `try_table` as written: its entry values on the node, its region starting
 * with one typed `pop` per parameter (R13 / R14), a branch back to a
 * parametrised loop carrying the loop's parameters. That is what fidelity
 * needs, and no pass here was written for it — upstream binaryen has no block
 * parameters, its reader lowers them, and every pass in this directory is a
 * port of one that never saw any.
 *
 * 🔧 It used to lower them by RE-DECODING: encode the module and decode it
 * again with the decoder's `lowerBlockParams` flag. That lowering was WRONG for
 * two of the eight corpus modules with block parameters, before any pass ran
 * (`spec/fac/fac.0.wasm`: "not enough arguments on the stack for local.set";
 * `spec/if/if.0.wasm`: "start-arity and end-arity of one-armed if must
 * match"), and it could not survive stage 3, which deletes that decoder.
 *
 * 🔑 **Positional, not by `pop`.** A `pop` is the tree's notation for "this
 * value is already on the stack", and the values a parametrised construct
 * deals in are exactly those: an entry value may be consumed deep in an
 * operand, passed through untouched (`if.0`'s arm is `[(pop), (pop)]`), or
 * carried back to a loop by a branch whose values are produced INSIDE its own
 * condition by a multi-result call (`fac.0`'s `br_if`). No rewrite of
 * individual `pop`s covers all three, and a first attempt that tried
 * (recorded in `cmem/ir-convergence.md` § R15) failed on six of the eight
 * modules. So the lowering works where the stack is explicit, and never
 * renames a `pop`:
 *
 * - **Entry**: the entry values go into fresh locals just before the
 *   construct, and each of its regions STARTS by reading them back — so every
 *   instruction inside finds the stack exactly as before. A one-armed `if`
 *   gains the `else` that this makes necessary: an arm that only reads them
 *   back, which is what the missing arm did.
 * - **Back-edge**: a branch to a parametrised loop writes the loop's locals
 *   and carries nothing; a `br_if` reads them back after it, for the path that
 *   falls through. The loop's region reads them at its start, so the next
 *   iteration sees what the branch carried.
 *
 * ⚠️ **Why the tree is taken apart around them.** The locals must be written
 * from values ALREADY on the stack, and a `block` cannot reach those — a
 * wrapper block around `local.set`s of `pop`s is invalid (it is how the first
 * attempt emitted "expected 2 elements on the stack"). So a statement holding
 * such a construct or branch in an operand is split into statements, in
 * evaluation order, up to the last operand that needs it; the rest stays
 * nested. The bytes do not change: a `pop` writes nothing, and the order of
 * evaluation is the order of emission. The spill (`spill-stack-values.ts`),
 * run after this, nests what it can again.
 *
 * - **A `br_table` mixing** a parametrised loop with other targets goes through
 *   a trampoline: the table selects a case, each case branches in its target's
 *   convention.
 *
 * - **A `br_on_*` or a `try_table` catch** to a parametrised loop delivers its
 *   values by a branch that cannot write locals on the way, so it goes through
 *   a LANDING block: the edge is retargeted to a fresh block whose results are
 *   the loop's parameters, and the code after that block writes the loop's
 *   locals and branches back with nothing. The instruction's own fallthrough
 *   leaves by a `br` past the landing:
 *
 *       block $after (result <fallthrough>)
 *         block $land (result <loop params>)
 *           br_on_* $land …  /  try_table (catch … $land) … end
 *           br $after                    ;; the fallthrough, carried out
 *         end
 *         local.set <loop locals>        ;; what the edge delivered
 *         br $loop
 *       end
 *
 *   A `br_on_*`'s operands go into temporaries first: the landing blocks
 *   could not reach values already on the stack. 🔧 Both were refused until
 *   2026-11-30 (open-work 52): `-O1`, `-O2` and `--vacuum` exited 1 on a valid
 *   module.
 *
 * Refused rather than mis-lowered: a branch that names its target by depth.
 * Passes require names, so none reaches here.
 *
 * Nothing here runs unless a construct actually keeps parameters: 8 of 3,083
 * corpus modules, 41 constructs (14 `block`, 13 `loop`, 13 `if`, 1
 * `try_table`), every one of them in the spec testsuite's own multi-value
 * tests.
 */

import {
  type BlockParams,
  blockParamsOf,
  type Expression,
  ExpressionKind,
  makeBlock,
  makeBreak,
  makeLocalGet,
  makeLocalSet,
  makePop,
  makeRegion,
  makeSwitch,
  makeUnreachable,
  refNullType,
  type RegionExpr,
  typeOf,
} from '../ir/expressions.ts';
import { deriveTypes, slots } from '../ir/derive-types.ts';
import { AbstractHeapType, type HeapType, isRefType, type ValueType } from '../ir/gc-types.ts';
import { None, Unreachable } from '../ir/types.ts';
import type { WasmFunction, WasmModule } from '../ir/module.ts';
import { mapChildrenShallow, walkExpression } from '../ir/walk.ts';
import { operandsInOrder } from '../ir/phantoms.ts';
import { type BlockResult, BrOnOp, heapAbstract, type Var, varIndex, varName } from '../ir/ir.ts';
import { pushAll } from '../core/arrays.ts';

/** Whether any construct in `e` keeps block parameters. */
export function hasBlockParams(e: Expression): boolean {
  let found = false;
  walkExpression(e, (n) => {
    if (!found && blockParamsOf(n) !== undefined) found = true;
  });
  return found;
}

/** A parametrised construct's locals: one per parameter, in order. */
interface Slots {
  readonly slots: readonly number[];
  readonly types: readonly ValueType[];
}

/** A construct's parameters, when it keeps any. */
function paramsOf(e: Expression): BlockParams | undefined {
  const p = blockParamsOf(e);
  return p !== undefined && p.types.length > 0 ? p : undefined;
}

/** The one `pop` that stands where `e` stood once `e` is a statement before it. */
function popFor(e: Expression): Expression {
  const values = slots(typeOf(e));
  return makePop(values.length > 0 ? values[values.length - 1]! : Unreachable);
}

/** A block's declared result for these slot types. */
function resultOf(types: readonly ValueType[]): BlockResult {
  if (types.length === 0) return None;
  return types.length === 1 ? types[0]! : [...types];
}

/**
 * The reference a `br_on_*` leaves when it does NOT branch — none for
 * `br_on_non_null`. Its node type is the operand's (`derive-types.ts`), wider
 * than this; a block declaring the fallthrough needs the exact one.
 */
function refThrough(n: Expression & { kind: typeof ExpressionKind.BrOn }): ValueType[] {
  const ref = (heapType: HeapType, nullable: boolean): ValueType =>
    nullable && heapType.kind === 'abstract' ? refNullType(heapType) : { heapType, nullable };
  switch (n.opcode) {
    case BrOnOp.NonNull:
      return [];
    case BrOnOp.Null: {
      const t = typeOf(n.ref) as ValueType;
      if (isRefType(t)) return [ref(t.heapType, false)];
      // A shorthand (`externref` …): the abstract heap whose `ref.null` it is.
      const heap = Object.values(AbstractHeapType).map((h) => heapAbstract(h)).find((h) => {
        try {
          return refNullType(h) === t;
        } catch {
          return false; // an abstract heap with no shorthand
        }
      });
      if (heap === undefined) throw new Error('lower-block-params: br_on_null of a non-reference');
      return [ref(heap, false)];
    }
    case BrOnOp.Cast:
    case BrOnOp.CastDescEq:
      // rt1 minus rt2: a null goes to the target when rt2 takes it.
      return [ref(n.from!.heapType, n.from!.nullable && !n.to!.nullable)];
    default:
      // The `_fail` pair falls through with what the cast succeeded on.
      return [ref(n.to!.heapType, n.to!.nullable)];
  }
}

/** A landing block: edges retargeted to `label` land there, for the loop `loop`. */
interface Landing {
  readonly label: string;
  readonly loop: string;
  readonly into: Slots;
}

/** A region with `lead` in front of its instructions. */
function led(r: RegionExpr, lead: Expression[], rest: Expression[]): RegionExpr {
  return { ...r, children: [...lead, ...rest] } as RegionExpr;
}

/**
 * One step of the lowering: it yields a step it needs done and is given that step's result. The
 * steps call each other once a nesting level, so {@link run} keeps the open ones on a list of its
 * own instead of the host stack (open-work 60 B2b), as `mapWithSequences` does.
 */
type Steps<T> = Generator<Steps<unknown>, T, unknown>;

function run<T>(root: Steps<T>): T {
  const open: Steps<unknown>[] = [root];
  let input: unknown;
  for (;;) {
    const step = open[open.length - 1]!.next(input);
    input = undefined;
    if (!step.done) {
      open.push(step.value);
      continue;
    }
    open.pop();
    if (open.length === 0) return step.value as T;
    input = step.value;
  }
}

/** One function's lowering. */
class Lowering {
  /** The parametrised loops whose bodies are being lowered, by label. */
  private readonly loops = new Map<string, Slots>();
  /** {@link needs}' answers while `loops` is what it is: a loop's body starts a map of its own. */
  private needed = new Map<Expression, boolean>();

  declare private readonly f: WasmFunction;
  constructor(f: WasmFunction) {
    this.f = f;
  }

  /** A sequence, lowered. */
  lower(children: readonly Expression[]): Expression[] {
    return run(this.sequence(children));
  }

  /** A sequence, lowered: each statement, split where it must be. */
  private *sequence(children: readonly Expression[]): Steps<Expression[]> {
    const out: Expression[] = [];
    for (const c of children) {
      if (this.needs(c)) yield this.split(c, out);
      else out.push((yield this.inside(c)) as Expression);
    }
    return out;
  }

  /**
   * Whether `e` must be split into statements: it IS a parametrised construct
   * or a branch to a parametrised loop, or one of its operands holds one. A
   * construct inside a REGION of `e` does not count — that region is a sequence
   * of its own and is lowered there.
   */
  private needs(e: Expression): boolean {
    const known = this.needed.get(e);
    if (known !== undefined) return known;
    const itself = (n: Expression) => paramsOf(n) !== undefined || this.backEdge(n) !== undefined;
    // The path from `e` down, each node with its operands: a hit is the answer for all of them.
    const path: { e: Expression; ops: Expression[]; i: number }[] = [];
    let n: Expression = e;
    for (;;) {
      if (this.needed.get(n) ?? itself(n)) {
        this.needed.set(n, true);
        for (const p of path) this.needed.set(p.e, true);
        return true;
      }
      if (!this.needed.has(n)) path.push({ e: n, ops: operandsInOrder(n), i: 0 });
      let top = path[path.length - 1];
      while (top !== undefined && top.i === top.ops.length) {
        this.needed.set(top.e, false);
        path.pop();
        top = path[path.length - 1];
      }
      if (top === undefined) return false;
      n = top.ops[top.i++]!;
    }
  }

  /** `e`, with every region under it lowered and nothing split. */
  private *inside(e: Expression): Steps<Expression> {
    if (e.kind === ExpressionKind.Block || e.kind === ExpressionKind.Region) {
      return { ...e, children: yield this.sequence(e.children) } as Expression;
    }
    const mapped = (yield this.children(e)) as Expression;
    return mapped.kind === ExpressionKind.TryTable ? this.landCatches(mapped) : mapped;
  }

  /** `e` with each direct child {@link inside}, or what `replaced` has for it. */
  private *children(
    e: Expression,
    replaced?: ReadonlyMap<Expression, Expression>,
  ): Steps<Expression> {
    const kids: Expression[] = [];
    mapChildrenShallow(e, (c) => {
      kids.push(c);
      return c;
    });
    for (const [i, c] of kids.entries()) {
      kids[i] = replaced?.get(c) ?? (yield this.inside(c)) as Expression;
    }
    let i = 0;
    return mapChildrenShallow(e, () => kids[i++]!);
  }

  /** Statements that leave `e`'s values on the stack, lowered, added to `out`. */
  private *split(e: Expression, out: Expression[]): Steps<void> {
    const params = paramsOf(e);
    if (params !== undefined) {
      yield this.construct(e, params, out);
      return;
    }
    const loop = this.backEdge(e);
    if (loop !== undefined) {
      yield this.branch(e, loop, out);
      return;
    }

    // Anything else: its operands up to the last one that needs splitting
    // become statements before it, and it takes each from the stack.
    const ops = operandsInOrder(e);
    let last = -1;
    ops.forEach((c, i) => {
      if (this.needs(c)) last = i;
    });
    const replaced = new Map<Expression, Expression>();
    for (const c of ops.slice(0, last + 1)) {
      yield this.hoist(c, out);
      replaced.set(c, c.kind === ExpressionKind.Pop ? c : popFor(c));
    }
    out.push((yield this.children(e, replaced)) as Expression);
  }

  /** `e` as statements of its own, added to `out`; a `pop` is already on the stack, so it is none. */
  private *hoist(e: Expression, out: Expression[]): Steps<void> {
    if (e.kind === ExpressionKind.Pop) return;
    if (this.needs(e)) yield this.split(e, out);
    else out.push((yield this.inside(e)) as Expression);
  }

  /**
   * Statements that take `values` — then, when given, a `last` operand
   * evaluated after them — off the stack into `into` (and a fresh local for
   * `last`, returned as the local to read it from), added to `out`.
   *
   * Where every value is one plain value, each is written as it is evaluated:
   * nothing between them can read these locals, since only the construct's own
   * region reads them. Otherwise — a `pop`, a multi-result call, a value that
   * must itself be split — they are left on the stack in order and taken from
   * the top. ⚠️ Then `last` must go FIRST: it is on top of them, and so is
   * anything a `pop` in it would take.
   */
  private *take(
    values: readonly Expression[],
    into: Slots,
    out: Expression[],
    last?: Expression,
  ): Steps<Expression | undefined> {
    const plain = values.length === into.slots.length &&
      values.every((v) =>
        v.kind !== ExpressionKind.Pop && slots(typeOf(v)).length === 1 && !this.needs(v)
      );
    if (plain) {
      for (const [i, v] of values.entries()) {
        out.push(makeLocalSet(varIndex(into.slots[i]!), (yield this.inside(v)) as Expression));
      }
      if (last === undefined) return undefined;
      if (!this.needs(last)) return (yield this.inside(last)) as Expression;
      yield this.hoist(last, out);
      return popFor(last);
    }
    for (const v of values) yield this.hoist(v, out);
    let lastRead: Expression | undefined;
    if (last !== undefined) {
      // The TOP value: `if.0`'s condition is a call returning `(i64 i32)`, whose
      // first value is the parameter and whose last is the condition.
      const type = (popFor(last) as { type: ValueType }).type;
      const temp = this.local(type);
      yield this.hoist(last, out);
      out.push(makeLocalSet(varIndex(temp), makePop(type)));
      lastRead = makeLocalGet(varIndex(temp), type);
    }
    for (let i = into.slots.length - 1; i >= 0; i--) {
      out.push(makeLocalSet(varIndex(into.slots[i]!), makePop(into.types[i]!)));
    }
    return lastRead;
  }

  /** A parametrised construct: its entry values into locals, its regions reading them back. */
  private *construct(c: Expression, params: BlockParams, out: Expression[]): Steps<void> {
    const into: Slots = { slots: params.types.map((t) => this.local(t)), types: params.types };
    const reads = () => into.slots.map((s, i) => makeLocalGet(varIndex(s), into.types[i]!));
    const sequence = this.sequence.bind(this);
    const region = function* (r: RegionExpr, lead = reads()): Steps<RegionExpr> {
      return led(r, lead, (yield sequence(r.children)) as Expression[]);
    };
    const condition = c.kind === ExpressionKind.If ? c.condition : undefined;
    const last = (yield this.take(params.values, into, out, condition)) as Expression | undefined;

    // The written index named a type WITH parameters (7c); without them the
    // header is derived again.
    const bare = { ...c } as Expression & { params?: BlockParams; typeIndex?: number };
    delete bare.params;
    delete bare.typeIndex;
    switch (c.kind) {
      case ExpressionKind.Block:
        (bare as { children: Expression[] }).children = [
          ...reads(),
          ...(yield this.sequence(c.children)) as Expression[],
        ];
        break;
      case ExpressionKind.Loop: {
        const label = c.label;
        const outer = this.loops.get(label);
        const needed = this.needed;
        this.loops.set(label, into);
        this.needed = new Map();
        (bare as { body: RegionExpr }).body = (yield region(c.body)) as RegionExpr;
        if (outer === undefined) this.loops.delete(label);
        else this.loops.set(label, outer);
        this.needed = needed;
        break;
      }
      case ExpressionKind.If:
        (bare as { condition: Expression }).condition = last!;
        (bare as { ifTrue: RegionExpr }).ifTrue = (yield region(c.ifTrue)) as RegionExpr;
        // 🔧 A one-armed `if` must now leave the stack as it found it, and it
        // leaves its results — "start-arity and end-arity of one-armed if must
        // match". The missing arm passed the parameters through; it reads them.
        (bare as { ifFalse: RegionExpr }).ifFalse = (yield region(
          c.ifFalse ?? makeRegion([], None),
        )) as RegionExpr;
        break;
      case ExpressionKind.Try: {
        (bare as { body: RegionExpr }).body = (yield region(c.body)) as RegionExpr;
        // A handler's entry values are the TAG's, not the try's.
        const catches: unknown[] = [];
        for (const k of c.catches) catches.push({ ...k, body: yield region(k.body, []) });
        (bare as { catches: unknown }).catches = catches;
        break;
      }
      case ExpressionKind.TryTable:
        (bare as { body: RegionExpr }).body = (yield region(c.body)) as RegionExpr;
        out.push(this.landCatches(bare as typeof c));
        return;
      default:
        throw new Error(`lower-block-params: ${String(c.kind)} keeps parameters`);
    }
    out.push(bare);
  }

  /**
   * `inner`, whose edges were retargeted to `landings`, wrapped so that each
   * landing writes its loop's locals and branches back with nothing, and
   * `inner`'s own fallthrough (`through`) leaves past them. See the module doc.
   */
  private land(
    inner: Expression,
    through: readonly ValueType[],
    landings: readonly Landing[],
  ): Expression {
    const after = this.fresh('$after');
    let chain: Expression[] = [inner, makeBreak(after, undefined, through.map((t) => makePop(t)))];
    for (const { label, loop, into } of landings) {
      const sets: Expression[] = [];
      for (let i = into.slots.length - 1; i >= 0; i--) {
        sets.push(makeLocalSet(varIndex(into.slots[i]!), makePop(into.types[i]!)));
      }
      chain = [makeBlock(chain, label, resultOf(into.types)), ...sets, makeBreak(loop)];
    }
    return makeBlock(chain, after, resultOf(through));
  }

  /** A `try_table` whose catches to parametrised loops go through landings. */
  private landCatches(t: Expression & { kind: typeof ExpressionKind.TryTable }): Expression {
    const landings: Landing[] = [];
    const byLoop = new Map<string, string>();
    const catches = t.catches.map((k) => {
      const into = this.loopAt(k.target);
      if (into === undefined) return k;
      const loop = this.labelOf(k.target);
      let label = byLoop.get(loop);
      if (label === undefined) {
        label = this.fresh('$land');
        byLoop.set(loop, label);
        landings.push({ label, loop, into });
      }
      return { ...k, target: varName(label) };
    });
    if (landings.length === 0) return t;
    return this.land({ ...t, catches } as Expression, slots(typeOf(t)), landings);
  }

  /**
   * A `br_on_*` to a parametrised loop: its operands into temporaries — the
   * landing blocks around it could not reach them on the stack — then the
   * instruction, reading them back, through a landing.
   */
  private *landBrOn(
    n: Expression & { kind: typeof ExpressionKind.BrOn },
    into: Slots,
    out: Expression[],
  ): Steps<void> {
    if (operandsInOrder(n).some((o) => typeOf(o) === Unreachable)) {
      // Never reached: the operands for their effects, then a barrier.
      for (const o of operandsInOrder(n)) yield this.hoist(o, out);
      out.push(makeUnreachable());
      return;
    }
    // The values carried below the ref: those the node holds, and before them
    // any it leaves on the stack — the decoder's route holds none (`BrOnExpr`).
    const all = n.opcode === BrOnOp.Null ? into.types.length : into.types.length - 1;
    const held = n.values.reduce((sum, v) => sum + slots(typeOf(v)).length, 0);
    const implicit = into.types.slice(0, all - held);
    const ops = [...implicit.map((t) => makePop(t)), ...operandsInOrder(n)];
    const types = ops.flatMap((o) => slots(typeOf(o)));
    const temps: Slots = { slots: types.map((t) => this.local(t)), types };
    yield this.take(ops, temps, out);
    const gets = temps.slots.map((s, i) => makeLocalGet(varIndex(s), types[i]!));
    const label = this.fresh('$land');
    const rebuilt = {
      ...n,
      target: varName(label),
      values: gets.slice(0, all),
      ref: gets[all]!,
      ...(n.desc === undefined ? {} : { desc: gets[all + 1]! }),
    } as Expression & { kind: typeof ExpressionKind.BrOn };
    const through = [...types.slice(0, all), ...refThrough(rebuilt)];
    const loop = this.labelOf(n.target);
    out.push(this.land(rebuilt, through, [{ label, loop, into }]));
  }

  /** A branch to a parametrised loop: the loop's locals written, nothing carried. */
  private *branch(n: Expression, loop: Slots, out: Expression[]): Steps<void> {
    if (n.kind === ExpressionKind.Break) {
      const hasCondition = n.condition !== undefined && n.condition !== null;
      const last = yield this.take(n.values, loop, out, hasCondition ? n.condition! : undefined);
      out.push({ ...n, values: [], ...(hasCondition ? { condition: last } : {}) } as Expression);
      // Not taken, a `br_if` leaves its values: they are what it just wrote.
      if (hasCondition) {
        pushAll(out, loop.slots.map((s, i) => makeLocalGet(varIndex(s), loop.types[i]!)));
      }
      return;
    }
    if (n.kind === ExpressionKind.Switch) {
      const all = [...n.targets, n.defaultTarget];
      if (all.every((v) => this.loopAt(v) === loop)) {
        const last = yield this.take(n.values, loop, out, n.condition);
        out.push({ ...n, values: [], condition: last } as Expression);
        return;
      }
      yield this.trampoline(n, loop.types, out);
      return;
    }
    if (n.kind === ExpressionKind.BrOn) {
      yield this.landBrOn(n, loop, out);
      return;
    }
    throw new Error(`lower-block-params: ${String(n.kind)} is not a branch`);
  }

  /**
   * A `br_table` whose targets MIX a parametrised loop with other frames. No one
   * table fits: the loop now takes nothing, the others still take the values. So
   * the values go into temporaries, the table only selects a CASE, and each case
   * branches in its own target's convention — a parametrised loop's locals
   * written and a value-less `br`, any other target the values read back and
   * carried:
   *
   *     block $c1                    ;; one block per case but the last
   *       block $c0
   *         br_table $c0 $c1 … (index)
   *       end
   *       <case 0>  br …
   *     end
   *     <case 1>  br …                ;; the last case follows the chain, so the
   *                                   ;; sequence still ends in a transfer
   *
   * The decoder's lowering built the same trampoline (`multivalue.test.ts`).
   */
  private *trampoline(
    n: Expression & { kind: typeof ExpressionKind.Switch },
    types: readonly ValueType[],
    out: Expression[],
  ): Steps<void> {
    const temps: Slots = { slots: types.map((t) => this.local(t)), types };
    const last = (yield this.take(n.values, temps, out, n.condition)) as Expression;
    const reads = () => temps.slots.map((s, i) => makeLocalGet(varIndex(s), types[i]!));

    // One case per DISTINCT target, in order of first appearance.
    const all = [...n.targets, n.defaultTarget];
    const cases: Var[] = [];
    const caseOf = (v: Var) => {
      const name = this.labelOf(v);
      let i = cases.findIndex((c) => this.labelOf(c) === name);
      if (i < 0) i = cases.push(v) - 1;
      return i;
    };
    const indices = all.map(caseOf);
    const labels = cases.map(() => this.fresh());
    const branchTo = (target: Var): Expression[] => {
      const loop = this.loopAt(target);
      if (loop !== undefined) {
        return [
          ...loop.slots.map((s, i) =>
            makeLocalSet(varIndex(s), makeLocalGet(varIndex(temps.slots[i]!), types[i]!))
          ),
          makeBreak(this.labelOf(target)),
        ];
      }
      return [makeBreak(this.labelOf(target), undefined, reads())];
    };
    const select = makeSwitch(
      indices.slice(0, -1).map((i) => labels[i]!),
      labels[indices[indices.length - 1]!]!,
      last,
    );
    // Innermost first: case k's code follows the end of block $c_k.
    let chain: Expression[] = [select];
    for (let k = 0; k < cases.length - 1; k++) {
      chain = [makeBlock(chain, labels[k]!, None), ...branchTo(cases[k]!)];
    }
    // The last case needs no block of its own: nothing branches past it.
    const lastLabel = labels[cases.length - 1]!;
    chain = [makeBlock(chain, lastLabel, None)];
    pushAll(out, chain);
    pushAll(out, branchTo(cases[cases.length - 1]!));
  }

  /** A label the function does not already use. */
  private fresh(prefix = '$case'): string {
    if (this.used === undefined) {
      this.used = new Set();
      walkExpression(this.f.body, (e) => {
        const label = (e as { label?: string }).label;
        if (label) this.used!.add(label);
      });
    }
    while (this.used.has(`${prefix}${this.cases}`)) this.cases++;
    const name = `${prefix}${this.cases++}`;
    this.used.add(name);
    return name;
  }
  private used: Set<string> | undefined;
  private cases = 0;

  /**
   * The parametrised loop `e` branches back to, if any. Throws for the shapes
   * this does not lower — see the module doc.
   */
  private backEdge(e: Expression): Slots | undefined {
    switch (e.kind) {
      case ExpressionKind.Break:
        return this.loopAt(e.target);
      case ExpressionKind.Switch:
        // Any parametrised loop among the targets: `branch` lowers the table,
        // through a trampoline when the targets mix.
        return [...e.targets, e.defaultTarget].map((v) => this.loopAt(v)).find((l) => l);
      case ExpressionKind.BrOn:
        // Lowered through a landing by `branch`. A `try_table`'s catches are
        // not operands: `inside` and `construct` land them, with no split.
        return this.loopAt(e.target);
      default:
        return undefined;
    }
  }

  /** The label a branch target names — see {@link loopAt} for depth targets. */
  private labelOf(v: Var): string {
    if (v.kind !== 'name') {
      throw new Error('lower-block-params: a branch names its target by depth, not by label');
    }
    return v.name;
  }

  /** The parametrised loop a branch target names, if it names one. */
  private loopAt(v: Var): Slots | undefined {
    if (this.loops.size === 0) return undefined;
    if (v.kind !== 'name') {
      throw new Error('lower-block-params: a branch names its target by depth, not by label');
    }
    return this.loops.get(v.name);
  }

  /** A fresh local. Params come first in the one index space. */
  private local(type: ValueType): number {
    this.f.locals.push({ type });
    return this.f.locals.length - 1;
  }
}

/**
 * Lowers every block parameter in `module` to locals, in place. Returns how
 * many functions were rewritten — 0, with the module untouched, when none keep
 * parameters.
 */
export function lowerBlockParams(module: WasmModule): number {
  const targets = module.functions.filter((f) => hasBlockParams(f.body));
  if (targets.length === 0) return 0;
  for (const f of targets) {
    const lowering = new Lowering(f);
    f.body = led(f.body, [], lowering.lower(f.body.children));
  }
  // Every node this built or rebuilt is typed by the one set of rules, and the
  // new `pop`s by what they will find.
  deriveTypes(module);
  return targets.length;
}
