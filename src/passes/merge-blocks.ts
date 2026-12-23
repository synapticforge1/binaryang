// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/MergeBlocks.cpp
// Copyright 2015 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/merge-blocks
 *
 * MergeBlocks (open-work 31, steps 37, 43 and 51): upstream's MergeBlocks on our statement lists.
 *
 * - A block an expression evaluates gives its leading children to the list the statement stands
 *   in, and is replaced by its last child (upstream's `visitExpression`, `visitIf`,
 *   `visitThrow`):
 *
 *       (local.set $x (block (call $f) (local.get $y)))  →  (call $f) (local.set $x (local.get $y))
 *
 *   The block's children then run before everything of the statement evaluated before the block,
 *   so they must be able to change places with that (`invalidates`). Nothing is evaluated before
 *   a first operand, so a multi-value block works there too: its earlier values, pushed by its
 *   leading children, stay on the stack for the `pop`s after it, as the reader's own shape for a
 *   multi-value call. Only an `if`'s condition is followed into an `if`, a `throw`'s operands up
 *   to the first with side effects, and no other construct.
 * - A block in a list merges into it (upstream's `optimizeBlock`): all of it without a label, a
 *   void block with one only up to the first child that branches to it.
 * - A dropped block takes the drop to its last child (`optimizeDroppedBlock`); a labelled one
 *   first takes the values out of the branches to it, kept as drops, when every one is a plain
 *   `br` or a dropped `br_if` whose values have no side effects.
 * - A loop's tail follows the loop (`_loopTail`).
 *
 * Not lifted: a block some branch targets (its label means a jump to the end); one with block
 * parameters; one whose last child does not fall through with the block's last value. A block
 * with code after a child that cannot fall through is left to DCE, as upstream's does.
 *
 * Reference: `WebAssembly/binaryen/src/passes/MergeBlocks.cpp`
 *
 * @license Apache-2.0
 */

import {
  blockParamsOf,
  type Expression,
  ExpressionKind,
  labelName,
  makeBlock,
  makeDrop,
  makeRegion,
  typeOf,
} from '../ir/expressions.ts';
import type { WasmModule } from '../ir/module.ts';
import { None, Unreachable } from '../ir/types.ts';
import { slots } from '../ir/derive-types.ts';
import { branchTargets, mapChildrenShallow, mapExpression, walkExpression } from '../ir/walk.ts';
import { operandsInOrder, pushesNothing } from '../ir/phantoms.ts';
import {
  deepEffects,
  type Effects,
  hasSideEffects,
  hasTry,
  invalidates,
  mergeEffects,
  noEffects,
  shallowEffects,
} from '../ir/effects.ts';
import { pushAll } from '../core/arrays.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';

type Block = Extract<Expression, { kind: typeof ExpressionKind.Block }>;
type Loop = Extract<Expression, { kind: typeof ExpressionKind.Loop }>;
type Drop = Extract<Expression, { kind: typeof ExpressionKind.Drop }>;

/** Merges blocks into the lists around them, as upstream's MergeBlocks. */
export class MergeBlocksPass implements Pass {
  readonly name = 'MergeBlocks';
  readonly description = 'Merges blocks into the lists around them.';
  readonly requiresNonNullableLocalFixups = false;

  run(module: WasmModule, _options: PassOptions): void {
    try {
      for (const fn of module.functions) {
        _caught = hasTry(fn.body);
        fn.body = mapExpression(fn.body, _visit);
      }
    } finally {
      _caught = true;
    }
  }
}

/** Whether the function at hand holds a `try` ({@link invalidates}' `caught`). */
let _caught = true;

registerPass(MergeBlocksPass);

/** A list's statements merged until nothing changes (upstream's `optimizeBlock` loop). */
function _visit(e: Expression): Expression {
  if (e.kind !== ExpressionKind.Block && e.kind !== ExpressionKind.Region) return e;
  let list = e.children;
  let changed = false;
  for (;;) {
    const next = _mergeOnce(list);
    if (next === undefined) break;
    list = next;
    changed = true;
  }
  return changed ? { ...e, children: list } as Expression : e;
}

function _mergeOnce(list: Expression[]): Expression[] | undefined {
  let out: Expression[] | undefined;
  list.forEach((s, i) => {
    const merged = _statement(s);
    if (merged === undefined) {
      out?.push(s);
      return;
    }
    out ??= list.slice(0, i);
    pushAll(out, merged);
  });
  return out;
}

/** The statement as the statements it becomes, or `undefined` when it stays. */
function _statement(s: Expression): Expression[] | undefined {
  if (s.kind === ExpressionKind.Loop) return _loopTail(s);
  if (s.kind === ExpressionKind.Block) return _childBlock(s);
  if (s.kind === ExpressionKind.Drop && s.value.kind === ExpressionKind.Block) {
    const block = _droppedBlock(s, s.value);
    if (block !== undefined) return [block];
  }
  return _lift(s);
}

/** Code after a child that cannot fall through: left to DCE (upstream's `hasDeadCode`). */
function _hasDeadCode(children: Expression[]): boolean {
  for (let i = 1; i < children.length; i++) {
    if (typeOf(children[i - 1]!) === Unreachable) return true;
  }
  return false;
}

/**
 * A block in a list merges into it: without a label all of it — its children push what it did,
 * in the same order — and a void one with a label up to the first child that branches to it,
 * when those push nothing. 🔧 A value one pushed stays on the stack for the branch to discard
 * (spec `unwind.wast`); out of the block it outlived the branch, and -O's output no longer
 * validated (`remove_unused_brs_flowing.test.ts`). Upstream's IR leaves no value between
 * statements. A statement typed none may leave one too: `(local.set $x (call $two))`, the call's
 * first value ({@link pushesNothing}).
 */
function _childBlock(block: Block): Expression[] | undefined {
  const children = block.children;
  if (children.length === 0 || blockParamsOf(block) !== undefined || _hasDeadCode(children)) {
    return undefined;
  }
  if (block.label === '') return children;
  const t = typeOf(block);
  if (t !== None && t !== Unreachable) return undefined;
  const keep = children.findIndex((c) => branchTargets(c).has(block.label));
  if (keep === -1) return children;
  if (keep === 0) return undefined;
  const head = children.slice(0, keep);
  if (!pushesNothing(head)) return undefined;
  return [...head, { ...block, children: children.slice(keep) }];
}

/**
 * `(drop (block … v))` → `(block … (drop v))`. A labelled block's branches lose their values
 * first, each kept as a drop before its branch: only when every branch to it is a `br` or a
 * `br_if` whose own value is dropped, with values free of side effects (upstream's
 * `ProblemFinder`, `BreakValueDropper`).
 */
function _droppedBlock(drop: Drop, block: Block): Block | undefined {
  const children = block.children;
  const t = typeOf(block);
  if (children.length === 0 || blockParamsOf(block) !== undefined) return undefined;
  if (t === None || t === Unreachable || slots(t).length !== 1) return undefined;
  const last = children[children.length - 1]!;
  const lastType = typeOf(last);
  if (lastType !== Unreachable && JSON.stringify(lastType) !== JSON.stringify(t)) return undefined;
  let body = children;
  if (block.label !== '' && branchTargets(block).has(block.label)) {
    if (_valueProblem(block)) return undefined;
    body = _dropBranchValues(block);
  }
  const tail = body[body.length - 1]!;
  const lastOut = typeOf(tail) === Unreachable || typeOf(tail) === None
    ? tail
    : { ...drop, value: tail } as Expression;
  const out = { ...block, type: None, children: [...body.slice(0, -1), lastOut] } as Block;
  return mapExpression(out, _visit) as Block;
}

/** A use of the label that its values cannot be taken from. */
function _valueProblem(block: Block): boolean {
  const origin = block.label;
  let problem = false;
  let brIfs = 0;
  let droppedBrIfs = 0;
  walkExpression(block, (x) => {
    if (x === block) return;
    if (x.kind === ExpressionKind.Drop) {
      const v = x.value;
      if (v.kind === ExpressionKind.Break && v.condition != null && _to(v.target, origin)) {
        droppedBrIfs++;
      }
      return;
    }
    if (x.kind === ExpressionKind.Break) {
      if (!_to(x.target, origin)) return;
      if (x.condition != null) brIfs++;
      if (x.values.length !== 1 || hasSideEffects(deepEffects(x.values[0]!))) problem = true;
      return;
    }
    if (_ownTargets(x).includes(origin)) problem = true;
  });
  return problem || brIfs > droppedBrIfs;
}

/** The label a branch names is `origin`. */
function _to(target: Parameters<typeof labelName>[0], origin: string): boolean {
  return labelName(target) === origin;
}

/** The labels `x` itself names (not its children's), as `branchTargets` reads them. */
function _ownTargets(x: Expression): string[] {
  switch (x.kind) {
    case ExpressionKind.Break:
    case ExpressionKind.BrOn:
    case ExpressionKind.Rethrow:
      return [labelName(x.target)];
    case ExpressionKind.Switch:
      return [...x.targets, x.defaultTarget].map(labelName);
    case ExpressionKind.TryTable:
      return x.catches.map((c) => labelName(c.target));
    case ExpressionKind.Try:
      return x.delegate === undefined ? [] : [labelName(x.delegate)];
    default:
      return [];
  }
}

/** The block's children with the values of the branches to it taken out, kept as drops. */
function _dropBranchValues(block: Block): Expression[] {
  const origin = block.label;
  const fix = (x: Expression): Expression => {
    if (x.kind === ExpressionKind.Break && x.values.length === 1 && _to(x.target, origin)) {
      const value = x.values[0]!;
      if (typeOf(value) === Unreachable) return value;
      const br = {
        ...x,
        type: x.condition == null || typeOf(x.condition) === Unreachable ? Unreachable : None,
        values: [],
      } as Expression;
      return makeBlock([makeDrop(value), br], null, typeOf(br) as typeof None);
    }
    if (x.kind === ExpressionKind.Drop && (x.value.type === None || x.value.type === Unreachable)) {
      return x.value;
    }
    return x;
  };
  return block.children.map((c) => mapExpression(c, fix));
}

/** Constructs, and the list kinds: nothing is lifted from their children (but an `if`'s condition). */
const STRUCTURES: ReadonlySet<string> = new Set<string>([
  ExpressionKind.Block,
  ExpressionKind.Region,
  ExpressionKind.Loop,
  ExpressionKind.Try,
  ExpressionKind.TryTable,
]);

type Lifted = { head: Expression[]; node: Expression };

/** An `if`'s condition is all that is entered of it, a `throw`'s operands maybe not all. */
const isPartlyEntered = (e: Expression): boolean =>
  e.kind === ExpressionKind.If || e.kind === ExpressionKind.Throw;

/**
 * The effects of what was evaluated before an operand, merged as far as someone asked: most
 * statements hold no block, and never ask.
 */
class Earlier {
  private readonly effects = noEffects();
  private waiting: { e: Expression; own: boolean }[] = [];
  /** Whether nothing is evaluated before. */
  empty = true;

  /** `e` was evaluated: all of it, or (`own`) what it does itself, its operands being here already. */
  add(e: Expression, own: boolean): void {
    this.waiting.push({ e, own });
    this.empty = false;
  }

  /** All of it: once an operand of `x` is done, `x` only adds to what its operands gave. */
  merged(): Effects {
    for (const { e, own } of this.waiting) {
      mergeEffects(this.effects, own ? shallowEffects(e) : deepEffects(e));
    }
    this.waiting = [];
    return this.effects;
  }
}

/**
 * The statement as the statements it becomes, or `undefined` when no block can be lifted: each block
 * among its operands, followed through operands, gives its leading children to the list and leaves
 * its last child — which may be a block again, and is then asked in turn.
 *
 * A loop over an explicit path, not recursion: an operand chain thousands deep ran out of the call
 * stack (open-work 60, A1). And one walk: 🔧 after each lifted block it began again from the
 * statement, so a call of 1,000 block operands, or an `array.new_fixed` of 4,000, took their square
 * (the 4.3.0 review). Nothing before a lifted block can lift after it: what is evaluated before
 * *that* is unchanged.
 */
function _lift(statement: Expression): Expression[] | undefined {
  /** `now`: the operands that are other nodes by now. */
  type Frame = {
    e: Expression;
    ops: Expression[];
    i: number;
    first: boolean;
    now: Map<Expression, Expression> | undefined;
  };
  const heads: Expression[] = [];
  const earlier = new Earlier();
  const path: Frame[] = [];
  const enter = (x: Expression, first: boolean): boolean => {
    if (STRUCTURES.has(x.kind)) return false;
    let ops: Expression[];
    if (x.kind === ExpressionKind.If) ops = [x.condition];
    else if (x.kind === ExpressionKind.Throw) {
      const at = x.operands.findIndex((o) => hasSideEffects(deepEffects(o)));
      ops = at === -1 ? x.operands : x.operands.slice(0, at);
    } else ops = operandsInOrder(x);
    path.push({ e: x, ops, i: 0, first, now: undefined });
    return true;
  };
  if (!enter(statement, true)) return undefined;
  let node = statement;
  let lifted = false;
  while (path.length > 0) {
    const f = path[path.length - 1]!;
    if (f.i === f.ops.length) {
      path.pop();
      const { e, now } = f;
      node = now === undefined ? e : mapChildrenShallow(e, (c) => now.get(c) ?? c);
      const parent = path[path.length - 1];
      if (parent === undefined) break;
      earlier.add(node, !isPartlyEntered(node));
      if (now !== undefined) (parent.now ??= new Map()).set(parent.ops[parent.i]!, node);
      parent.i++;
      continue;
    }
    const was = f.ops[f.i]!;
    const first = f.first && f.i === 0;
    let op = was;
    while (op.kind === ExpressionKind.Block) {
      const r = _block(op, earlier, first);
      if (r === undefined) break;
      pushAll(heads, r.head);
      op = r.node;
      lifted = true;
    }
    if (op !== was) (f.now ??= new Map()).set(was, op);
    if (!enter(op, first)) {
      earlier.add(op, false);
      f.i++;
    }
  }
  return lifted ? [...heads, node] : undefined;
}

/** A block at an operand: its leading children, and its last child for it. */
function _block(block: Block, earlier: Earlier, first: boolean): Lifted | undefined {
  const children = block.children;
  if (children.length === 0 || blockParamsOf(block) !== undefined) return undefined;
  if (block.label !== '' && children.some((c) => branchTargets(c).has(block.label))) {
    return undefined;
  }
  const last = children[children.length - 1]!;
  const blockSlots = slots(typeOf(block));
  const lastType = typeOf(last);
  if (lastType === Unreachable || blockSlots.length === 0) return undefined;
  const lastSlots = slots(lastType);
  if (
    lastSlots.length !== 1 || JSON.stringify(lastSlots[0]) !== JSON.stringify(blockSlots.at(-1))
  ) {
    return undefined;
  }
  const head = children.slice(0, -1);
  if (!first) {
    // Past what is evaluated before it: one value, and leading children that push nothing.
    if (blockSlots.length !== 1 || !pushesNothing(head)) return undefined;
    if (!earlier.empty && head.length > 0) {
      const before = earlier.merged();
      if (head.some((c) => invalidates(before, deepEffects(c), _caught))) return undefined;
    }
  }
  return { head, node: last };
}

/**
 * A loop's TAIL — the statements after the last one that branches back to it — runs once, after
 * the last time round, so it can follow the loop instead (open-work 31 step 43, upstream's
 * loop-tail merge):
 *
 *     (loop $in A… (br_if $in c) T…)   →   (loop $in A… (br_if $in c)) T…
 *
 * Out of the loop, a `br` ending T… leaves the code after it dead, which DCE removes. Only a loop
 * without a result or parameters whose statements all leave nothing on the stack (the last may not
 * fall through) and hold no `pop`; a statement that cannot fall through before the last one
 * (dead code after it) leaves the loop as it is, as upstream's does.
 */
function _loopTail(loop: Loop): Expression[] | undefined {
  if (loop.type !== None || blockParamsOf(loop) !== undefined || loop.label === '') {
    return undefined;
  }
  const body = loop.body.children;
  const n = body.length;
  if (n === 0) return undefined;
  const t = body[n - 1]!.type;
  if (t !== None && t !== Unreachable) return undefined;
  let keep = n;
  while (keep > 0 && !branchTargets(body[keep - 1]!).has(loop.label)) keep--;
  if (keep === n || keep === 0) return undefined;
  if (body.slice(keep, -1).some((c) => c.type !== None) || !pushesNothing(body.slice(0, keep))) {
    return undefined;
  }
  const tail = body.slice(keep);
  if (tail.some((c) => deepEffects(c).pop)) return undefined;
  return [{ ...loop, body: makeRegion(body.slice(0, keep), None) }, ...tail];
}
