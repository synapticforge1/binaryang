// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/RemoveUnusedBrs.cpp
// Copyright 2015 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/remove-unused-brs
 *
 * RemoveUnusedBrs pass — removes branches that go to where execution would
 * fall through anyway.
 *
 * Two transformations are applied at the end of named blocks:
 *
 * 1. `(block $B ... (br $B))` — the unconditional branch at the tail of its
 *    own block is always redundant: execution falls through to the block exit
 *    regardless. Removed.
 *
 * 2. `(block $B ... (br_if $B cond))` — a conditional branch to the block's
 *    own exit at the tail. Whether the condition is true or false, execution
 *    ends up at the block exit, so the branch becomes `(drop cond)`.
 *    (The condition is preserved because it may have side effects.)
 *
 * And the same where a branch is in tail position further down: the last
 * statement of an `if` arm or a loop body that is itself last, up to the block
 * it names ({@link _dropFlowingBrs}, open-work 31) — with `(br_if $a x) (br $b)`
 * there, `$a` reached by falling through, becoming `(br_if $b (i32.eqz x))`.
 * Branches anywhere else are left unchanged, apart from jump threading below
 * (which also sends a block's branches to its parent when it is the parent's
 * last statement) and adjacent `br_if`s to one label merging on `i32.or`
 * ({@link _mergeBrIfs}), a run of `br_if`s on one value's constants becoming a
 * `br_table` ({@link _tablify}), a `br_table`'s default entries at its ends
 * going ({@link _trimSwitch}), and an `if` holding one branch becoming a
 * `br_if` ({@link _optimizeIf}), which also makes `select`s of `if`s and joins
 * nested ones; a block around a loop goes when the loop's one exit to it is a
 * `br_if` ({@link _leadingBrIfToIf}).
 *
 * Precondition: the tail child must have type `none` so that removing the
 * branch does not change the block's result type.
 *
 * Reference: `WebAssembly/binaryen/src/passes/RemoveUnusedBrs.cpp`
 *
 * @license Apache-2.0
 */

import {
  BinaryOp,
  blockParamsOf,
  type BreakExpr,
  type Expression,
  ExpressionKind,
  type IfExpr,
  labelName,
  makeBinary,
  makeBlock,
  makeBreak,
  makeDrop,
  makeI32Const,
  makeIf,
  makeLocalGet,
  makeLocalSet,
  makeLocalTee,
  makeNop,
  makeRegion,
  makeSelect,
  makeSwitch,
  makeUnary,
  type RegionExpr,
  type SwitchExpr,
  typeOf,
  UnaryOp,
} from '../ir/expressions.ts';
import type { WasmModule } from '../ir/module.ts';
import { type BlockResult, requireIndex, type ValueType, varIndex, varName } from '../ir/ir.ts';
import { None, Unreachable, ValType } from '../ir/types.ts';
import { slots } from '../ir/derive-types.ts';
import { isSealed, pushesNothing, stackUse } from '../ir/phantoms.ts';
import {
  deepEffects,
  type Effects,
  hasSideEffects,
  invalidates,
  mergeEffects,
  noEffects,
  shallowEffects,
} from '../ir/effects.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';
import { expressionHeight, MAX_NESTING_DEPTH, nestingDepth } from '../ir/nesting.ts';
import {
  branchTargets,
  mapChildrenShallow,
  mapExpression,
  visitChildren,
  walkExpression,
} from '../ir/walk.ts';
import { runSteps, type Steps } from '../ir/deep.ts';
import { unique } from '../ir/made-up-names.ts';
import { deepKey } from './code-folding.ts';

// ---------------------------------------------------------------------------
// Pass class
// ---------------------------------------------------------------------------

/** Removes unconditional and conditional branches to the immediately-following block exit. */
export class RemoveUnusedBrsPass implements Pass {
  readonly name = 'RemoveUnusedBrs';
  readonly description =
    'Removes branches to where execution falls through anyway (tail-of-block optimisation).';
  readonly requiresNonNullableLocalFixups = true;

  run(module: WasmModule, options: PassOptions): void {
    for (const fn of module.functions) {
      // Merging adjacent `br_if`s nests: n of them in a row become an `i32.or` chain n deep, and a
      // flat run of 255 refused the module after this pass (the runner's re-check). The merge is
      // the only step that can deepen a body by more than a level, so when the result is past the
      // limit the function is redone without it, and — the `eqz` of the flowing-branch rule may
      // add a level at the very limit — left as it was if that is still past (the input was
      // within: the runner checks it first). Below the limit, nothing changes.
      for (const merge of [true, false]) {
        const labels = _labelsOf(fn.body);
        _effectsMemo = new WeakMap();
        // Locals the `br_table` expansion adds; kept only with the attempt that is kept.
        let added = 0;
        const newLocal = () => fn.locals.length + added++;
        let out = fn.body;
        for (let cycle = 0; cycle < _MAX_CYCLES; cycle++) {
          _again = false;
          const body = _tailReturn(
            mapExpression(
              out,
              (e) => _removeUnusedBrsNode(e, merge, labels, options.shrinkLevel, newLocal),
            ),
          );
          out = _dropFlowingBrs(_setIfs(body), _NONE) as RegionExpr;
          if (!_again) break;
        }
        if (nestingDepth(out, MAX_NESTING_DEPTH) <= MAX_NESTING_DEPTH) {
          fn.body = out;
          for (let i = 0; i < added; i++) fn.locals.push({ type: ValType.I32 });
          break;
        }
      }
    }
  }
}

registerPass(RemoveUnusedBrsPass);

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

function _removeUnusedBrsNode(
  expr: Expression,
  merge: boolean,
  labels: Set<string>,
  shrink: number,
  newLocal: () => number,
): Expression {
  const brIfs = merge ? _mergeBrIfs : <T>(e: T) => e;
  if (expr.kind === ExpressionKind.If) return _optimizeIf(expr, shrink);
  if (expr.kind === ExpressionKind.Switch) return _trimSwitch(expr, shrink);
  if (expr.kind === ExpressionKind.Loop) return _optimizeLoop(expr);
  if (expr.kind === ExpressionKind.Region) {
    return _tablify(brIfs(_threadJumps(_expandSwitches(expr, shrink, newLocal))), labels);
  }
  if (expr.kind !== ExpressionKind.Block) return expr;
  const threaded = _tablify(brIfs(_threadJumps(_expandSwitches(expr, shrink, newLocal))), labels);
  return threaded.kind === ExpressionKind.Block ? _optimizeBlock(threaded) : threaded;
}

/**
 * Whether a rule that needs another sweep fired: {@link _optimizeLoop} (upstream's
 * `anotherCycle`; its `sinkBlocks`, which also sets it, cost the six 30 bytes here). The pass sweeps a function again while one does, up to
 * {@link _MAX_CYCLES} times.
 */
let _again = false;
const _MAX_CYCLES = 8;

/**
 * Each node's effects, its subtree's included, as {@link _optimizeIf} asked them, for one function's
 * run: an `if` nested in an arm n deep was walked whole at every level, n², where at -Oz no cost
 * limit stops the walk (open-work 60, A1 -Oz: 4,000 levels 6.6 s). A node's are its own and its
 * operands' remembered ones. Sound because this pass never changes a node in place: a rewrite is a
 * new node. Never mutated: a caller that merges merges into a copy.
 */
let _effectsMemo = new WeakMap<Expression, Effects>();

/** What `deepEffects` gives, but each node worked out once per function ({@link _effectsMemo}). */
function _effectsOf(root: Expression): Effects {
  const known = _effectsMemo.get(root);
  if (known !== undefined) return known;
  const stack: { e: Expression; done: boolean }[] = [{ e: root, done: false }];
  while (stack.length > 0) {
    const top = stack.pop()!;
    if (top.done) {
      const own = shallowEffects(top.e);
      visitChildren(top.e, (c) => {
        mergeEffects(own, _effectsMemo.get(c)!);
      });
      _effectsMemo.set(top.e, own);
      continue;
    }
    if (_effectsMemo.has(top.e)) continue;
    stack.push({ e: top.e, done: true });
    visitChildren(top.e, (c) => {
      if (!_effectsMemo.has(c)) stack.push({ e: c, done: false });
    });
  }
  return _effectsMemo.get(root)!;
}

/**
 * A `br_table`'s entries that go to its default at either end are not needed (open-work 31,
 * upstream's `optimizeSwitch`): trailing ones go, and leading ones go with the index shifted down
 * by their number — out of range is the default too, and `i32.sub` wraps below zero to a large
 * index, so every value still picks the same label:
 *
 *     (br_table $d $d $a $b $d $d (x))   →   (br_table $a $b $d (i32.sub x (i32.const 2)))
 *
 * Only tables whose labels are all names, which compare by name.
 */
function _trimSwitch(s: SwitchExpr, shrink: number): Expression {
  const all = [...s.targets, s.defaultTarget];
  if (!all.every((t) => t.kind === 'name')) return s;
  // A table {@link _expandSwitches} makes branches of is left whole: it reads the indices as they are.
  if (_oddEntries(s, shrink) !== null) return s;
  const d = labelName(s.defaultTarget);
  let end = s.targets.length;
  while (end > 0 && labelName(s.targets[end - 1]!) === d) end--;
  let lead = 0;
  while (lead < end && labelName(s.targets[lead]!) === d) lead++;
  // The shift costs `i32.const lead` and `i32.sub`, three bytes below 64: kept only past that —
  // or when the index already adds or subtracts a constant, which takes the shift for nothing.
  const c = s.condition;
  const folds = c.kind === ExpressionKind.Binary &&
    (c.opcode === BinaryOp.AddI32 || c.opcode === BinaryOp.SubI32) &&
    c.right.kind === ExpressionKind.Const && c.right.value.type === ValType.I32;
  if (!folds && lead <= (lead < 64 ? 3 : 4)) lead = 0;
  if (lead === 0 && end === s.targets.length) return s;
  let condition = c;
  if (lead > 0 && folds) {
    const k = (c.right as { value: { value: number } }).value.value;
    condition = makeBinary(
      c.opcode,
      c.left,
      makeI32Const(c.opcode === BinaryOp.AddI32 ? (k - lead) | 0 : (k + lead) | 0),
    );
  } else if (lead > 0) condition = makeBinary(BinaryOp.SubI32, c, makeI32Const(lead));
  return { ...s, targets: s.targets.slice(lead, end), condition };
}

/**
 * The indices of a `br_table`'s entries that are not its default, when {@link _expandSwitches}
 * makes it plain branches (upstream's `optimizeSwitch`): none or one of them, or two with only the
 * default between them in a span of at least 13 entries when shrinking (128 otherwise). Only
 * tables without values (a value is evaluated before the index) whose labels are all names, and
 * whose index leaves nothing under itself: a `br_table` discards that and a `br_if` does not (🔧 with
 * `(call $pair)` for the index the block came out one value over: random programs, the 4.3.0 review).
 */
function _oddEntries(s: SwitchExpr, shrink: number): number[] | null {
  if (s.values.length > 0 || !isSealed(s.condition)) return null;
  if (![...s.targets, s.defaultTarget].every((t) => t.kind === 'name')) return null;
  const d = labelName(s.defaultTarget);
  const odd = s.targets.flatMap((t, i) => (labelName(t) === d ? [] : [i]));
  if (odd.length <= 1) return odd;
  if (odd.length === 2 && odd[1]! - odd[0]! + 1 >= (shrink > 0 ? 13 : 128)) return odd;
  return null;
}

/**
 * A `br_table` statement with few entries apart from its default is plain branches (open-work 31
 * step 38, upstream's `optimizeSwitch`):
 *
 *     (br_table $d (x))                          →  (drop x) (br $d)
 *     (br_table $d $d $a $d (x))                 →  (br_if $a (i32.eq x (i32.const 2))) (br $d)
 *     (br_table $a $d … $d $b $d (x))  (13+)     →  (br_if $a (i32.eqz (local.tee $t x)))
 *                                                   (br_if $b (i32.eq (local.get $t) (i32.const n)))
 *                                                   (br $d)
 *
 * The last adds an `i32` local. A table of one entry that ends a block naming one of its two
 * labels is left to {@link _optimizeBlock}'s Case 0, which makes it a single `br_if`.
 */
function _expandSwitches<T extends Expression & { children: Expression[] }>(
  e: T,
  shrink: number,
  newLocal: () => number,
): T {
  const list = e.children;
  let out: Expression[] | undefined;
  for (let i = 0; i < list.length; i++) {
    const s = list[i]!;
    const odd = s.kind === ExpressionKind.Switch ? _oddEntries(s, shrink) : null;
    let made: Expression[] | null = null;
    if (s.kind === ExpressionKind.Switch && odd !== null) {
      const d = labelName(s.defaultTarget);
      const is = (x: Expression, k: number) =>
        k === 0 ? makeUnary(UnaryOp.EqzI32, x) : makeBinary(BinaryOp.EqI32, x, makeI32Const(k));
      const at = (k: number) => labelName(s.targets[k]!);
      if (odd.length === 0) made = [makeDrop(s.condition), makeBreak(d)];
      else if (odd.length === 1) {
        const k = odd[0]!;
        const caseZero = e.kind === ExpressionKind.Block && i === list.length - 1 &&
          (e.label === d || e.label === at(k));
        if (!caseZero) made = [makeBreak(at(k), is(s.condition, k)), makeBreak(d)];
      } else {
        const [a, b] = [odd[0]!, odd[1]!];
        const t = varIndex(newLocal());
        made = [
          makeBreak(at(a), is(makeLocalTee(t, s.condition, ValType.I32), a)),
          makeBreak(at(b), is(makeLocalGet(t, ValType.I32), b)),
          makeBreak(d),
        ];
      }
    }
    if (made === null) {
      out?.push(s);
      continue;
    }
    out ??= list.slice(0, i);
    for (const m of made) out.push(m);
  }
  return out === undefined ? e : { ...e, children: out };
}

/** Every label a function declares or names: the fresh `$tablify` labels are clear of them. */
function _labelsOf(body: Expression): Set<string> {
  const labels = new Set<string>();
  walkExpression(body, (n) => {
    if (_DECLARES_LABEL.has(n.kind)) {
      const l = (n as { label: string }).label;
      if (l !== '') labels.add(l);
    }
    if (n.kind === ExpressionKind.Break) labels.add(labelName(n.target));
    if (n.kind === ExpressionKind.Switch) {
      for (const t of [...n.targets, n.defaultTarget]) labels.add(labelName(t));
    }
  });
  return labels;
}

/**
 * A run of conditional branches testing one value against constants is one `br_table` (open-work
 * 31, upstream's `tablify`, run after the `br_if` merge as upstream's is):
 *
 *     (br_if $a (i32.eq X (i32.const 2))) (br_if $b (i32.eq X (i32.const 3)))
 *     (br_if $c (i32.eq X (i32.const 4)))
 *       →  (block $t (br_table $a $b $c $t (i32.sub X (i32.const 2))))
 *
 * Upstream's heuristics: at least 3 valueless `br_if`s in a row, each on `i32.eq(X, const)` or
 * `i32.eqz(X)` (constant 0), X the same expression in each and without effects (the first may be
 * a `local.tee` of it, the rest reads of that local), the constants distinct and below 2^31 - 1,
 * their range at most 1,024 and at most three times the number of branches. A value matching no
 * constant takes the default to the new block's end, where the last `br_if` would have fallen
 * through. Only targets that are names: the new block adds a level an index would cross.
 */
function _tablify<T extends Expression & { children: Expression[] }>(
  e: T,
  labels: Set<string>,
): T {
  const list = e.children;
  if (list.length <= 1) return e;
  let out: Expression[] | undefined;
  // `list[copied..]` is not in `out` yet.
  let copied = 0;
  let start = 0;
  while (start < list.length - 1) {
    const first = _tableBrIf(list[start]!);
    if (first === null) {
      start++;
      continue;
    }
    const value = first.value;
    // The table stands in a block of its own.
    if (!isSealed(value)) {
      start++;
      continue;
    }
    let same: (x: Expression) => boolean;
    if (value.kind === ExpressionKind.LocalTee) {
      const local = requireIndex(value.var, 'local index');
      same = (x) =>
        x.kind === ExpressionKind.LocalGet && requireIndex(x.var, 'local index') === local;
    } else if (hasSideEffects(deepEffects(value))) {
      start++;
      continue;
    } else {
      const key = deepKey(value);
      same = (x) => deepKey(x) === key;
    }
    const used = new Set<number>([first.constant]);
    const run = [first];
    let end = start + 1;
    for (; end < list.length; end++) {
      const next = _tableBrIf(list[end]!);
      if (next === null || used.has(next.constant) || !same(next.value)) break;
      used.add(next.constant);
      run.push(next);
    }
    const num = run.length;
    if (num >= 3) {
      let min = first.constant, max = first.constant;
      for (const r of run) {
        min = Math.min(min, r.constant);
        max = Math.max(max, r.constant);
      }
      const range = max - min;
      if (range <= 1024 && range <= num * 3) {
        const name = unique(labels, '$tablify');
        const table = Array.from({ length: range + 1 }, () => name);
        for (const r of run) table[r.constant - min] = labelName(r.br.target);
        const index = min === 0
          ? first.value
          : makeBinary(BinaryOp.SubI32, first.value, makeI32Const(min));
        out ??= [];
        for (; copied < start; copied++) out.push(list[copied]!);
        out.push(makeBlock([makeSwitch(table, name, index)], name));
        copied = end;
      }
    }
    start = end;
  }
  if (out === undefined) return e;
  for (; copied < list.length; copied++) out.push(list[copied]!);
  return { ...e, children: out };
}

/** A `br_if` {@link _tablify} can take: the value it tests and the constant it tests it against. */
interface _TableBrIf {
  br: BreakExpr;
  value: Expression;
  constant: number;
}

function _tableBrIf(x: Expression): _TableBrIf | null {
  if (
    x.kind !== ExpressionKind.Break || x.condition === undefined || x.values.length !== 0 ||
    x.type !== None || x.target.kind !== 'name'
  ) return null;
  const c = x.condition;
  if (c.kind === ExpressionKind.Unary) {
    return c.opcode === UnaryOp.EqzI32 ? { br: x, value: c.value, constant: 0 } : null;
  }
  if (c.kind !== ExpressionKind.Binary || c.opcode !== BinaryOp.EqI32) return null;
  const k = c.right;
  if (k.kind !== ExpressionKind.Const || k.value.type !== ValType.I32) return null;
  const constant = (k.value.value as number) >>> 0;
  if (constant >= 0x7fffffff) return null;
  return { br: x, value: c.left, constant };
}

/**
 * Adjacent conditional branches to one label are one branch on either condition (open-work 31,
 * upstream's RemoveUnusedBrs): a byte for each `br_if` that goes.
 *
 *     (br_if $l a) (br_if $l b)                     →  (br_if $l (i32.or a b))
 *     (br_if $l a) (if c (then (br_if $l x)))       →  (br_if $l (i32.or a (select x (i32.const 0) c)))
 *
 * The second condition now runs even when the first held, so it must have no effect at all and
 * not trap ({@link hasSideEffects}); `x` and `c` both, as the `select` runs `x` before `c`.
 * Valueless branches only. The merged condition's height is tracked as it grows (the unit of
 * {@link expressionHeight}) and a merge that would take it past {@link _MAX_MERGED_HEIGHT} is not
 * made: a flat run of n branches would otherwise build a chain n deep (3,000 ran Node out of
 * stack, and 255 were refused by the runner's re-check); the run stays as separate branches.
 */
function _mergeBrIfs<T extends Expression & { children: Expression[] }>(e: T): T {
  const brIf = (x: Expression | undefined): x is BreakExpr =>
    x?.kind === ExpressionKind.Break && x.condition !== undefined && x.values.length === 0;
  const pure = (x: Expression) => isSealed(x) && !hasSideEffects(deepEffects(x));
  let changed = false;
  const out: Expression[] = [];
  // The height of `out`'s last branch's condition, once it is known (it is after a merge).
  let prevHeight: number | undefined;
  for (const c of e.children) {
    const prev = out[out.length - 1];
    if (brIf(prev)) {
      const l = labelName(prev.target);
      let second: Expression | undefined;
      let secondHeight = 0;
      if (brIf(c) && labelName(c.target) === l && pure(c.condition!)) {
        second = c.condition!;
        secondHeight = expressionHeight(second);
      }
      // The reader names every `if`: nothing branches to this one, as its only statement is a
      // `br_if` elsewhere whose condition (pure) holds no branch.
      if (c.kind === ExpressionKind.If && c.type === None && c.ifFalse === null) {
        const t = _sole(c.ifTrue);
        if (
          brIf(t) && labelName(t.target) === l && l !== c.label && pure(t.condition!) &&
          pure(c.condition)
        ) {
          second = makeSelect(t.condition!, makeI32Const(0), c.condition);
          secondHeight = Math.max(expressionHeight(t.condition!), expressionHeight(c.condition)) +
            1;
        }
      }
      if (second !== undefined) {
        const height = Math.max(prevHeight ?? expressionHeight(prev.condition!), secondHeight) + 1;
        if (height <= _MAX_MERGED_HEIGHT) {
          out[out.length - 1] = makeBreak(l, makeBinary(BinaryOp.OrI32, prev.condition!, second));
          prevHeight = height;
          changed = true;
          continue;
        }
      }
    }
    prevHeight = undefined;
    out.push(c);
  }
  return changed ? { ...e, children: out } : e;
}

/**
 * The tallest condition a merge builds. Under {@link MAX_NESTING_DEPTH} by what sits above it —
 * the body's block, the `br_if` — so a run in a function's top block can merge up to the limit;
 * a branch deeper in the tree may not, and the function is then redone without merging (see
 * {@link RemoveUnusedBrsPass}).
 */
const _MAX_MERGED_HEIGHT = MAX_NESTING_DEPTH - 2;

const _DECLARES_LABEL = new Set<string>([
  ExpressionKind.Block,
  ExpressionKind.Loop,
  ExpressionKind.If,
  ExpressionKind.Try,
  ExpressionKind.TryTable,
]);

/**
 * Jump threading (open-work 31, upstream's `JumpThreader`): a block followed directly by an
 * unconditional, valueless `br $y` — a branch to the block lands right before that `br`, so it
 * may go to `$y` itself:
 *
 *     (block $x … (br_if $x c) …) (br $y)   →   (block $x … (br_if $y c) …) (br $y)
 *
 * The plain branches (`br`, `br_if`, `br_table`) move; when nothing else names `$x`, the block
 * goes (Vacuum). Only when the block has no result or parameters (its branches carry nothing), no
 * label inside it is spelled `$x` or `$y` (a shadowing label would catch the branch), and `$y` is
 * named, not an index (an index means a depth, which differs inside the block). `$y` is in scope
 * wherever the block is: the `br $y` after it is.
 */
function _threadJumps<T extends Expression & { children: Expression[] }>(e: T): T {
  let changed = false;
  const children = e.children.map((x, i) => {
    const next = e.children[i + 1];
    if (
      x.kind !== ExpressionKind.Block || x.label === '' || x.type !== None ||
      blockParamsOf(x) !== undefined
    ) return x;
    // Where a branch to the block lands: on a plain `br $y` right after it, or — the block being
    // the last statement of a void block `$y` — on `$y`'s own end (upstream merges such names).
    const endsParent = i === e.children.length - 1 && e.kind === ExpressionKind.Block &&
      e.label !== '' && e.type === None && blockParamsOf(e) === undefined;
    const viaBr = next?.kind === ExpressionKind.Break && next.condition === undefined &&
      next.values.length === 0 && next.target.kind === 'name';
    if (!viaBr && !endsParent) return x;
    const from = x.label;
    // `e` is a valid void block, so nothing before its last statement left a value: a branch to
    // `$y` discards no more than the branch to `$x` did.
    const yName = viaBr ? labelName((next as BreakExpr).target) : (e as { label: string }).label;
    const y = varName(yName);
    if (yName === from) return x;
    // A label inside spelled `$x` or `$y` would catch a branch: then nothing is threaded. Other
    // kinds of branch to `$x` (`br_on_*`, a `try_table` catch) may stay; the block stays for them.
    let ok = true, named = false;
    walkExpression(x, (n) => {
      if (n === x) return;
      if (_DECLARES_LABEL.has(n.kind)) {
        const l = (n as { label: string }).label;
        if (l === from || l === yName) ok = false;
      }
      if (n.kind === ExpressionKind.Break && labelName(n.target) === from) named = true;
      if (
        n.kind === ExpressionKind.Switch &&
        [...n.targets, n.defaultTarget].some((t) => labelName(t) === from)
      ) named = true;
    });
    if (!ok || !named) return x;
    changed = true;
    const retarget = (n: Expression): Expression => {
      if (n.kind === ExpressionKind.Break && labelName(n.target) === from) {
        return { ...n, target: y };
      }
      if (n.kind === ExpressionKind.Switch) {
        const t = (v: typeof n.defaultTarget) => (labelName(v) === from ? y : v);
        return { ...n, targets: n.targets.map(t), defaultTarget: t(n.defaultTarget) };
      }
      return n;
    };
    return { ...x, children: x.children.map((c) => mapExpression(c, retarget)) };
  });
  return changed ? { ...e, children } : e;
}

/**
 * A plain `br` that goes where falling through would go anyway (open-work 31, upstream's
 * flowing branches): the last statement of an arm, a loop body or a block that is itself in
 * tail position, all the way up to the block it names:
 *
 *     (block $b … (if c (then … (br $b))))   →   (block $b … (if c (then …)))
 *
 * `tail` holds the labels whose `end` control reaches by falling off the end of `e`. A void
 * block adds its own label for its last child; a void `if` passes `tail` (and its own label) to
 * both arms; a loop passes `tail` to its body (falling off the body leaves the loop; a `br` to
 * the loop's label goes back to its start, so that label is not added). A construct with a
 * result, or any other node, starts over with none. A construct declaring a label removes that
 * name from `tail` first, so a shadowed outer label is never matched. Only valueless,
 * unconditional branches go. A node is rebuilt only when something under it changed.
 */
function _dropFlowingBrs(root: Expression, tail: Reach): Expression {
  return flowChild([root, tail]);
}

/** How many levels the recursive twin is in; past FLOW_RECURSIVE_LEVELS, the steps. */
let flowDepth = 0;
const FLOW_RECURSIVE_LEVELS = 200;

/** One node rewritten: a leaf as it is, the first levels by the recursive twin, deeper by steps. */
function flowChild([e, tail]: [Expression, Reach]): Expression {
  if (FLOW_LEAVES.has(e.kind)) return e;
  if (flowDepth >= FLOW_RECURSIVE_LEVELS) return flowIteratively(e, tail);
  flowDepth++;
  try {
    return flowRecursive(e, tail);
  } finally {
    flowDepth--;
  }
}

// <recursive-twin flow> generated by scripts/nesting/twins.ts — do not edit
function flowRecursive(e: Expression, tail: Reach): Expression {
  // A construct's own label, in front of what its parent's end reaches: one link, the rest shared.
  const own = (label: string, add: boolean): Reach =>
    label === '' ? tail : new Reach(label, add, tail);
  const list = (
    children: readonly Expression[],
    reached: Reach,
  ): Expression[] | null => {
    // 🔧 A branch also DISCARDS what earlier statements left on the stack; falling through keeps
    // it for the `end` (spec `unwind.wast`: `(i32.const 3) (block (i64.const 1) (br 1))`, invalid
    // at -O2 once the `br` went — found by the gate's spec-behaviour). So a list counts as
    // reaching an end only when everything before its last statement leaves nothing.
    const end = pushesNothing(children.slice(0, -1)) ? reached : _NONE;
    let changed = false;
    const out: Expression[] = [];
    for (const [i, c] of children.entries()) {
      const d = flowChild([c, i === children.length - 1 ? end : _NONE]);
      if (d !== c) changed = true;
      out.push(d);
    }
    // The list's end flows to every label in `end`. What a branch there would do, falling
    // through does: a `br` to one goes; a `br_if` to one keeps only its condition; and
    // `(br_if $a x) (br $b)` with `$a` in `end` is `(br_if $b (i32.eqz x))`.
    const plain = (x: Expression | undefined): x is BreakExpr =>
      x?.kind === ExpressionKind.Break && x.values.length === 0;
    const last = out[out.length - 1];
    if (plain(last) && last.condition === undefined && end.has(labelName(last.target))) {
      out.pop();
      changed = true;
      const prev = out[out.length - 1];
      if (plain(prev) && prev.condition !== undefined && end.has(labelName(prev.target))) {
        out[out.length - 1] = makeDrop(prev.condition);
      }
    } else if (plain(last) && last.condition !== undefined && end.has(labelName(last.target))) {
      out[out.length - 1] = makeDrop(last.condition);
      changed = true;
    } else if (plain(last) && last.condition === undefined) {
      const prev = out[out.length - 2];
      if (
        plain(prev) && prev.condition !== undefined && end.has(labelName(prev.target)) &&
        labelName(prev.target) !== labelName(last.target)
      ) {
        out.splice(
          out.length - 2,
          2,
          makeBreak(labelName(last.target), makeUnary(UnaryOp.EqzI32, prev.condition)),
        );
        changed = true;
      }
    }
    return changed ? out : null;
  };
  switch (e.kind) {
    case ExpressionKind.Region: {
      const out = list(e.children, tail);
      return out === null ? e : _regionWith(e, out);
    }
    case ExpressionKind.Block: {
      const end = e.type === None && blockParamsOf(e) === undefined ? own(e.label, true) : _NONE;
      const out = list(e.children, end);
      return out === null ? e : { ...e, children: out };
    }
    case ExpressionKind.If: {
      const end = e.type === None ? own(e.label, true) : _NONE;
      const ifTrue = list(e.ifTrue.children, end);
      const ifFalse = e.ifFalse === null ? null : (list(e.ifFalse.children, end));
      const condition = flowChild([e.condition, _NONE]);
      if (ifTrue === null && ifFalse === null && condition === e.condition) return e;
      return {
        ...e,
        condition,
        ifTrue: ifTrue === null ? e.ifTrue : _regionWith(e.ifTrue, ifTrue),
        ifFalse: e.ifFalse === null || ifFalse === null
          ? e.ifFalse
          : _regionWith(e.ifFalse, ifFalse),
      };
    }
    case ExpressionKind.Loop: {
      const out = list(e.body.children, e.type === None ? own(e.label, false) : _NONE);
      return out === null ? e : { ...e, body: _regionWith(e.body, out) };
    }
    default: {
      const kids: Expression[] = [];
      mapChildrenShallow(e, (c) => {
        kids.push(c);
        return c;
      });
      const done: Expression[] = [];
      let changed = false;
      for (const c of kids) {
        const d = flowChild([c, _NONE]);
        if (d !== c) changed = true;
        done.push(d);
      }
      let j = 0;
      return changed ? mapChildrenShallow(e, () => done[j++]!) : e;
    }
  }
}
// </recursive-twin flow>

function flowIteratively(root: Expression, tail: Reach): Expression {
  // On an explicit stack (nesting option 2, 2026-11-30): each step yields a child with the
  // labels its end reaches, and gets it back rewritten. Recursing, it held ~1,970 levels of
  // operand chain on V8 at -O2 and above.
  const open: FlowSteps[] = [flowSteps(root, tail)];
  let input: Expression | undefined;
  for (;;) {
    const top = open[open.length - 1]!;
    const step = top.next(input!);
    if (step.done) {
      open.pop();
      if (open.length === 0) return step.value;
      input = step.value;
    } else if (FLOW_LEAVES.has(step.value[0].kind)) {
      input = step.value[0]; // nothing under it to rewrite: as it is, with no generator
    } else {
      open.push(flowSteps(step.value[0], step.value[1]));
      input = undefined;
    }
  }
}

/** Kinds with no children: `flowSteps`' default arm hands them back unchanged. */
const FLOW_LEAVES: ReadonlySet<string> = new Set([
  ExpressionKind.Nop,
  ExpressionKind.Pop,
  ExpressionKind.Const,
  ExpressionKind.LocalGet,
  ExpressionKind.GlobalGet,
  ExpressionKind.RefNull,
  ExpressionKind.RefFunc,
  ExpressionKind.MemorySize,
  ExpressionKind.TableSize,
  ExpressionKind.DataDrop,
  ExpressionKind.ElemDrop,
  ExpressionKind.AtomicFence,
  ExpressionKind.Unreachable,
  ExpressionKind.Rethrow,
]);

/**
 * A region with other statements: its type is its last one's, so that an arm whose `br` went is no
 * longer typed `unreachable`. 🔧 Left so, CodePushing took the arm for one that never finishes, and
 * moved a set into the other although the code after the `if` reads it (release review of 4.3.0).
 */
function _regionWith(region: RegionExpr, children: Expression[]): RegionExpr {
  const last = children[children.length - 1];
  return { ...region, children, type: last === undefined ? None : typeOf(last) };
}

/** One node's rewrite: it yields `[child, tail]` for each child to rewrite, and gets it back. */
type FlowSteps = Generator<[Expression, Reach], Expression, Expression>;

function* flowSteps(e: Expression, tail: Reach): FlowSteps {
  // A construct's own label, in front of what its parent's end reaches: one link, the rest shared.
  const own = (label: string, add: boolean): Reach =>
    label === '' ? tail : new Reach(label, add, tail);
  const list = function* (
    children: readonly Expression[],
    reached: Reach,
  ): Generator<[Expression, Reach], Expression[] | null, Expression> {
    // 🔧 A branch also DISCARDS what earlier statements left on the stack; falling through keeps
    // it for the `end` (spec `unwind.wast`: `(i32.const 3) (block (i64.const 1) (br 1))`, invalid
    // at -O2 once the `br` went — found by the gate's spec-behaviour). So a list counts as
    // reaching an end only when everything before its last statement leaves nothing.
    const end = pushesNothing(children.slice(0, -1)) ? reached : _NONE;
    let changed = false;
    const out: Expression[] = [];
    for (const [i, c] of children.entries()) {
      const d = yield [c, i === children.length - 1 ? end : _NONE];
      if (d !== c) changed = true;
      out.push(d);
    }
    // The list's end flows to every label in `end`. What a branch there would do, falling
    // through does: a `br` to one goes; a `br_if` to one keeps only its condition; and
    // `(br_if $a x) (br $b)` with `$a` in `end` is `(br_if $b (i32.eqz x))`.
    const plain = (x: Expression | undefined): x is BreakExpr =>
      x?.kind === ExpressionKind.Break && x.values.length === 0;
    const last = out[out.length - 1];
    if (plain(last) && last.condition === undefined && end.has(labelName(last.target))) {
      out.pop();
      changed = true;
      const prev = out[out.length - 1];
      if (plain(prev) && prev.condition !== undefined && end.has(labelName(prev.target))) {
        out[out.length - 1] = makeDrop(prev.condition);
      }
    } else if (plain(last) && last.condition !== undefined && end.has(labelName(last.target))) {
      out[out.length - 1] = makeDrop(last.condition);
      changed = true;
    } else if (plain(last) && last.condition === undefined) {
      const prev = out[out.length - 2];
      if (
        plain(prev) && prev.condition !== undefined && end.has(labelName(prev.target)) &&
        labelName(prev.target) !== labelName(last.target)
      ) {
        out.splice(
          out.length - 2,
          2,
          makeBreak(labelName(last.target), makeUnary(UnaryOp.EqzI32, prev.condition)),
        );
        changed = true;
      }
    }
    return changed ? out : null;
  };
  switch (e.kind) {
    case ExpressionKind.Region: {
      const out = yield* list(e.children, tail);
      return out === null ? e : _regionWith(e, out);
    }
    case ExpressionKind.Block: {
      const end = e.type === None && blockParamsOf(e) === undefined ? own(e.label, true) : _NONE;
      const out = yield* list(e.children, end);
      return out === null ? e : { ...e, children: out };
    }
    case ExpressionKind.If: {
      const end = e.type === None ? own(e.label, true) : _NONE;
      const ifTrue = yield* list(e.ifTrue.children, end);
      const ifFalse = e.ifFalse === null ? null : (yield* list(e.ifFalse.children, end));
      const condition = yield [e.condition, _NONE];
      if (ifTrue === null && ifFalse === null && condition === e.condition) return e;
      return {
        ...e,
        condition,
        ifTrue: ifTrue === null ? e.ifTrue : _regionWith(e.ifTrue, ifTrue),
        ifFalse: e.ifFalse === null || ifFalse === null
          ? e.ifFalse
          : _regionWith(e.ifFalse, ifFalse),
      };
    }
    case ExpressionKind.Loop: {
      const out = yield* list(e.body.children, e.type === None ? own(e.label, false) : _NONE);
      return out === null ? e : { ...e, body: _regionWith(e.body, out) };
    }
    default: {
      const kids: Expression[] = [];
      mapChildrenShallow(e, (c) => {
        kids.push(c);
        return c;
      });
      const done: Expression[] = [];
      let changed = false;
      for (const c of kids) {
        const d = yield [c, _NONE];
        if (d !== c) changed = true;
        done.push(d);
      }
      let j = 0;
      return changed ? mapChildrenShallow(e, () => done[j++]!) : e;
    }
  }
}

/**
 * The labels an end reaches, as a chain: each construct adds a link for its own label (`reaches`:
 * false for a loop's, which a `br` sends back to the start, and for a shadowing label), and the
 * first link with a label decides. 🔧 It was a `Set` COPIED at every void `block` / `if`, so n
 * nested held n²/2 entries: 482 MB at 4,000 levels of nested `if` at -O2, the stage's memory
 * figure (mac-arm64, 2026-12-07). A long chain is consulted only at the end of the innermost
 * list it reaches, so lookups stay linear too.
 */
class Reach {
  readonly label: string;
  readonly reaches: boolean;
  readonly up: Reach | null;

  constructor(label: string, reaches: boolean, up: Reach | null) {
    this.label = label;
    this.reaches = reaches;
    this.up = up;
  }

  has(label: string): boolean {
    for (let r: Reach | null = this; r !== null; r = r.up) if (r.label === label) return r.reaches;
    return false;
  }
}

/** Reaches no label. */
const _NONE = new Reach('', false, null);

/**
 * A `return` that is the function body's last instruction returns to where
 * the body ends anyway: `(return v)` → `v`, `(return)` → nothing (open-work
 * 2, step 3c). One value at most — the body's tail is its result.
 */
function _tailReturn(body: RegionExpr): RegionExpr {
  const last = body.children[body.children.length - 1];
  if (last?.kind !== ExpressionKind.Return || last.values.length > 1) return body;
  const children = body.children.slice(0, -1);
  // 🔧 A `return` also DISCARDS what earlier instructions left on the stack
  // (spec `unwind.wast`: `(i32.const 3) (i64.const 1) (return (i32.const 9))`).
  // Falling through instead would leave them as results: only when every
  // instruction before it leaves nothing.
  if (!pushesNothing(children)) return body;
  // Nor may the value's own operands leave any: `(return (call $two))` returns the last of two.
  if (last.values.length === 1 && (stackUse(last.values)?.leaves ?? 1) !== 1) return body;
  if (last.values.length === 1) children.push(last.values[0]!);
  return { ...body, children };
}

const _NUMERIC = new Set<unknown>([ValType.I32, ValType.I64, ValType.F32, ValType.F64]);

const _sole = (
  r: RegionExpr | null,
) => (r !== null && r.children.length === 1 ? r.children[0] : undefined);

/**
 * Open-work 2, step 3c:
 * - `if (c) (then (br $l))` → `br_if $l c` — not when `$l` is the `if` itself;
 * - `if (result t) c (then a) (else b)` → `select a b c` for a numeric `t` and
 *   arms that are each one constant or read. A `select` evaluates `a` and `b`
 *   BEFORE `c`: only when `c` writes nothing they read.
 * And open-work 31 step 22's two from upstream's `visitIf`, each below.
 */
function _optimizeIf(expr: IfExpr, shrink: number): Expression {
  // What may now run whether or not it did before: no effect at all, and not too costly
  // ({@link _tooCostly}).
  // The cost first: it stops at the limit, where the effects walk the whole value (an `if` nested
  // in an arm, n deep, was n² at -O2: open-work 60, A1).
  const free = (e: Expression) => !_tooCostly(e, shrink) && !hasSideEffects(_effectsOf(e));
  const t = _sole(expr.ifTrue);
  if (
    expr.ifFalse === null && expr.type === None && t?.kind === ExpressionKind.Break &&
    t.condition === undefined && t.values.length === 0 && labelName(t.target) !== expr.label
  ) {
    // A `br` is `unreachable`; a valueless `br_if` falls through: `none`.
    return { ...t, condition: expr.condition, type: None };
  }
  // A valueless `br_if` in an `if`: one branch on both (open-work 31, upstream's `visitIf`), the
  // same size, but a `block` it starts may then become an `if` ({@link _leadingBrIfToIf}):
  //     (if c1 (then (br_if $l c2)))   →   (br_if $l (select c1 (i32.const 0) c2))
  // `c1` still runs first; `c2` now runs whatever `c1` is, so it must have no effect at all.
  if (
    expr.ifFalse === null && expr.type === None && t?.kind === ExpressionKind.Break &&
    t.condition !== undefined && t.values.length === 0 && t.type === None &&
    labelName(t.target) !== expr.label && free(t.condition) && isSealed(t.condition)
  ) {
    return makeBreak(
      labelName(t.target),
      makeSelect(expr.condition, makeI32Const(0), t.condition),
    );
  }
  // With one numeric value, the `br_if` leaves it when not taken: dropped (open-work 31, upstream's
  // `canTurnIfIntoBrIf`). The value now runs first and whether or not the branch is taken: it
  // must have no effect, and the condition must not change what it reads.
  if (
    expr.ifFalse === null && expr.type === None && t?.kind === ExpressionKind.Break &&
    t.condition === undefined && t.values.length === 1 && labelName(t.target) !== expr.label &&
    _NUMERIC.has(typeOf(t.values[0]!))
  ) {
    // The value is now pushed BEFORE the condition: one it leaves for a later statement, or takes
    // from an earlier one, would find it in the way ({@link isSealed}).
    if (!isSealed(expr.condition)) return expr;
    const value = _effectsOf(t.values[0]!);
    const cond = { ..._effectsOf(expr.condition), pop: false };
    if (!hasSideEffects(value) && !invalidates(value, cond, true)) {
      return makeDrop(makeBreak(labelName(t.target), expr.condition, t.values));
    }
  }
  // An `if` holding only an `if`: one `if` on both conditions (upstream's `visitIf`), the same
  // size, the inner one's condition now run whatever the outer one's is:
  //     (if c1 (then (if c2 (then …))))   →   (if (select c1 (i32.const 0) c2) (then …))
  // Not when the inner body branches to the inner `if`'s own label, which goes.
  if (
    expr.ifFalse === null && expr.type === None && t?.kind === ExpressionKind.If &&
    t.ifFalse === null && t.type === None && free(t.condition) &&
    (t.label === '' || !branchTargets(t.ifTrue).has(t.label))
  ) {
    return {
      ...expr,
      condition: makeSelect(expr.condition, makeI32Const(0), t.condition),
      ifTrue: t.ifTrue,
    };
  }
  const a = _sole(expr.ifTrue), b = _sole(expr.ifFalse);
  if (
    _NUMERIC.has(expr.type) && a !== undefined && b !== undefined && free(a) && free(b)
  ) {
    // 🔧 The arms are pushed BEFORE the condition, so it must use only values it makes itself and
    // leave just its one ({@link isSealed}). Unchecked, `call $two; if (result i32) …; i32.add`
    // — the call's first value used after the `if` — became a `select` that took that value as
    // its first arm (open-work 31 step 22). Its `pop`s, which {@link invalidates} would take as
    // clashing with anything, are then the condition's own.
    if (!isSealed(expr.condition)) return expr;
    const arms = mergeEffects(mergeEffects(noEffects(), _effectsOf(a)), _effectsOf(b));
    const cond = { ..._effectsOf(expr.condition), pop: false };
    if (!invalidates(arms, cond, true)) {
      return makeSelect(a, b, expr.condition);
    }
  }
  return expr;
}

/**
 * Upstream's `tooCostlyToRunUnconditionally`: at -Oz never; at -Os a cost of 8 or more; else
 * more than 4 — on upstream's `CostAnalyzer`'s numbers for what a side-effect-free value holds
 * here (a read 0, a constant or a global read 1, arithmetic and comparisons 1, a multiplication
 * 2, a float division 3, a square root 2, a `select` 1). Anything else counts as too costly.
 */
function _tooCostly(e: Expression, shrink: number): boolean {
  if (shrink >= 2) return false;
  const limit = shrink === 1 ? 7 : 4;
  // A sum, so the order does not matter; and once past the limit the rest cannot bring it back
  // (no node costs less than 0): it stops there, not at the end of a value n deep.
  let cost = 0;
  const work: Expression[] = [e];
  while (work.length > 0) {
    const n = work.pop()!;
    cost += _shallowCost(n);
    if (cost > limit) return true;
    visitChildren(n, (c) => {
      work.push(c);
    });
  }
  return false;
}

const _COSTLY = 100;

function _shallowCost(n: Expression): number {
  switch (n.kind) {
    case ExpressionKind.LocalGet:
      return 0;
    case ExpressionKind.Const:
    case ExpressionKind.GlobalGet:
    case ExpressionKind.Select:
      return 1;
    case ExpressionKind.Unary:
      return n.opcode === UnaryOp.SqrtF32 || n.opcode === UnaryOp.SqrtF64 ? 2 : 1;
    case ExpressionKind.Binary:
      switch (n.opcode) {
        case BinaryOp.MulI32:
        case BinaryOp.MulI64:
        case BinaryOp.MulF32:
        case BinaryOp.MulF64:
          return 2;
        case BinaryOp.DivF32:
        case BinaryOp.DivF64:
          return 3;
        default:
          return 1;
      }
    default:
      return _COSTLY;
  }
}

/**
 * Upstream's `restructureIf` for a dropped `br_if` with a value (open-work 31 step 59): a block
 * whose only branch is a `br_if` to itself, its first statement, its value dropped:
 *
 *     (block $b (drop (br_if $b v c)) rest…)  →  (if c (then v) (else rest…))
 *
 * when `v` has no side effects and may change places with `c` (it may now not run). When it has
 * some, it must still run, so the rest runs whatever `c` is and before it: when rest… has no
 * side effects and may change places with `c`,  →  `(select v (block rest…) c)`. Either carries
 * the block's one value type. RemoveUnusedBrs' `optimizeSetIf` then takes an arm that copies the
 * local being set: `(local.set $x (if c (then (local.get $x)) (else …)))` sets only in the other.
 */
function _droppedLeadingBrIf(
  block: Extract<Expression, { kind: typeof ExpressionKind.Block }>,
): Expression | null {
  const first = block.children[0];
  if (first?.kind !== ExpressionKind.Drop) return null;
  const br = first.value;
  if (
    br.kind !== ExpressionKind.Break || br.condition === undefined || br.values.length !== 1 ||
    labelName(br.target) !== block.label || br.type === Unreachable
  ) return null;
  const type = typeOf(block);
  const rest = block.children.slice(1);
  if (rest.length === 0 || type === None || type === Unreachable || slots(type).length !== 1) {
    return null;
  }
  const t = type as ValueType;
  const label = block.label;
  const value = br.values[0]!;
  const condition = br.condition;
  if ([value, condition, ...rest].some((c) => branchTargets(c).has(label))) return null;
  // Both leave the `br_if`: the value may be a `pop` of what its condition pushes, or of what
  // was there before (random programs, 2026-12-23: the `select` took the other value).
  if (!isSealed(value) || !isSealed(condition)) return null;
  const byCondition = deepEffects(condition);
  const byValue = deepEffects(value);
  if (!hasSideEffects(byValue)) {
    if (invalidates(byCondition, byValue, true)) return null;
    return makeIf(condition, makeRegion([value], t), makeRegion(rest, t), '', t);
  }
  const others = makeBlock(rest, null, t);
  const byRest = deepEffects(others);
  if (hasSideEffects(byRest) || invalidates(byCondition, byRest, true)) return null;
  return makeSelect(value, others, condition, typeof t === 'object' ? t as ValueType : null);
}

/** A valueless `br_if` to `label`, with no other values. */
const _isBrIfTo = (e: Expression | undefined, label: string): e is BreakExpr =>
  e?.kind === ExpressionKind.Break && e.condition !== undefined && e.values.length === 0 &&
  labelName(e.target) === label;

/**
 * Open-work 2, step 6b (2026-10-08). A block whose only branch is a `br_if`
 * to itself as its FIRST statement is an `if` on the negated condition:
 *
 *     (block $b (br_if $b c) rest…)            → (if (i32.eqz c) (then rest…))
 *     (block $out (loop $in (br_if $out c) rest…)) → (loop $in (if (i32.eqz c) (then rest…)))
 *
 * The second is how every counted loop in the corpus tests its exit (2,529 of
 * them; 380 of the first). `rest…` may still branch to `$in` or outward; it
 * cannot name `$b` / `$out` (checked), so that label goes with its block:
 * `block … end` and the `br_if`'s label byte for an `i32.eqz` and the `if`'s
 * `end` — and OptimizeInstructions folds the `eqz` into a comparison. Not a
 * block (or loop) with PARAMETERS: they sit on the stack beneath the `br_if`,
 * which discards them when taken, and an `if` would leave them on the path it
 * skips. (A block opening with a valueless `br_if` to itself cannot carry a
 * result — nothing is on the stack for the branch to carry — so the types
 * need no check; two mutants restoring one were equivalent.)
 */
function _leadingBrIfToIf(
  block: Extract<Expression, { kind: typeof ExpressionKind.Block }>,
): Expression | null {
  if (blockParamsOf(block) !== undefined) return null;
  const dropped = _droppedLeadingBrIf(block);
  if (dropped !== null) return dropped;
  const label = block.label;
  const first = block.children[0];
  if (_isBrIfTo(first, label)) {
    const rest = block.children.slice(1);
    if (rest.some((c) => branchTargets(c).has(label))) return null;
    if (branchTargets(first.condition!).has(label)) return null;
    // A value the condition leaves is read by `rest`, which moves into the arm (or by nothing).
    if (!isSealed(first.condition!)) return null;
    return makeIf(makeUnary(UnaryOp.EqzI32, first.condition!), makeRegion(rest));
  }
  if (first?.kind !== ExpressionKind.Loop || blockParamsOf(first) !== undefined) return null;
  const loop = first;
  const body = loop.body.children;
  // Open-work 31 step 23 (upstream's `optimizeLoop`, `sinkBlocks` and flowing branches, which
  // reach it in rounds): the exit further down a loop that ends going round again —
  //     (block $out (loop $in A… (br_if $out c) B… (br $in)))
  //       → (loop $in A… (if (i32.eqz c) (then B… (br $in))))
  // The loop then leaves only where the `br_if` did. As it never fell through before, a dead
  // `unreachable` after it in the block goes too. A… must leave nothing on the stack and B… take
  // nothing from it (no `pop`s): B… moves into an arm.
  const last = body[body.length - 1];
  const rounds = last?.kind === ExpressionKind.Break && last.condition === undefined &&
    last.values.length === 0 && labelName(last.target) === loop.label;
  const tail = block.children.length === 2 &&
    block.children[1]!.kind === ExpressionKind.Unreachable && rounds;
  if ((block.children.length !== 1 && !tail) || loop.type !== None) return null;
  const at = body.findIndex((c) => _isBrIfTo(c, label));
  if (at < 0 || (at > 0 && !rounds)) return null;
  const exit = body[at] as BreakExpr;
  const rest = body.slice(at + 1);
  if (body.some((c, i) => i !== at && branchTargets(c).has(label))) return null;
  if (branchTargets(exit.condition!).has(label) || !isSealed(exit.condition!)) return null;
  if (at > 0) {
    if (!pushesNothing(body.slice(0, at))) return null;
    if (rest.some((c) => deepEffects(c).pop)) return null;
  }
  const stay = _negate(exit.condition!);
  // With nothing between, `(if c (then (br $in)))` is `(br_if $in c)`.
  const next = rest.length === 1 && rounds
    ? makeBreak(loop.label, stay)
    : makeIf(stay, makeRegion(rest));
  return { ...loop, body: makeRegion([...body.slice(0, at), next]) };
}

/**
 * A loop that ends going round again puts that going round behind a condition, so the code
 * leaving it can flow out and its `br`s out go (open-work 31 step 38, upstream's
 * `optimizeLoop`). Scanning back from the closing `(br $in)` over statements that do not
 * branch, to the first that does:
 *
 *     (if c (then X… (br $out))) B… (br $in)     →  (if c (then X… (br $out)) (else B… (br $in)))
 *     (if c (then T…) (else E… (br $out))) B… (br $in)
 *                                                →  (if c (then T… B… (br $in)) (else E… (br $out)))
 *     (br_if $out c) (br $in)                    →  (br_if $in (i32.eqz c)) (br $out)
 *
 * An arm that cannot fall through takes nothing from what follows; the moved statements go where
 * only the other arm reaches. Not an `if` with a label something names (a branch to it would now
 * skip them) or with parameters, nor a body leaving values on the stack or holding a `pop`.
 *
 * Upstream's loop body is a block that may carry a name (open-work 31 step 47): a body that is one
 * named block is read as that block's statements, and a `br_if` out of that block with statements
 * after it, the block's only branch, becomes an `if` holding them, so the branch out flows out:
 *
 *     (block $b … (br_if $b c) B… (br $in))      →  (block $b … (if c (then (br $b)) (else B… (br $in))))
 */
function _optimizeLoop(
  loop: Extract<Expression, { kind: typeof ExpressionKind.Loop }>,
): Expression {
  const r = _optimizeLoopOnce(loop);
  if (r !== loop) _again = true;
  return r;
}

function _optimizeLoopOnce(
  loop: Extract<Expression, { kind: typeof ExpressionKind.Loop }>,
): Expression {
  // Not a loop with a result: a `br` out left last may then flow away, and the loop would fall
  // through with no value (the gate: a lowered br_table trampoline, multivalue.test.ts).
  if (loop.label === '' || blockParamsOf(loop) !== undefined || loop.type !== None) return loop;
  const kids = loop.body.children;
  const only = kids.length === 1 ? kids[0]! : undefined;
  if (
    only !== undefined && only.kind === ExpressionKind.Block && only.label !== '' &&
    only.type === None && blockParamsOf(only) === undefined
  ) {
    const list = _loopStatements(loop.label, only.children, only.label);
    return list === null ? loop : { ...loop, body: makeRegion([{ ...only, children: list }]) };
  }
  const list = _loopStatements(loop.label, kids, null);
  return list === null ? loop : { ...loop, body: makeRegion(list) };
}

/**
 * {@link _optimizeLoopOnce} on the statements of a loop's body: the new statements, or `null`.
 * `block` is the label of the named block holding them, if they are one.
 */
function _loopStatements(
  loopLabel: string,
  body: readonly Expression[],
  block: string | null,
): Expression[] | null {
  const n = body.length;
  if (n <= 1) return null;
  const last = body[n - 1]!;
  if (
    last.kind !== ExpressionKind.Break || last.condition !== undefined ||
    last.values.length !== 0 || labelName(last.target) !== loopLabel
  ) return null;
  if (!pushesNothing(body.slice(0, -1))) return null;
  for (let i = n - 2; i >= 0; i--) {
    const c = body[i]!;
    if (c.kind === ExpressionKind.If) {
      if (c.condition.type === Unreachable || blockParamsOf(c) !== undefined) return null;
      if (c.label !== '' && branchTargets(c.ifTrue).has(c.label)) return null;
      if (c.label !== '' && c.ifFalse !== null && branchTargets(c.ifFalse).has(c.label)) {
        return null;
      }
      // An arm that is only `(br $l)` makes the `if` upstream's `br_if` before `optimizeLoop` sees
      // it, which it does not move code past (but to the loop's own block, which ours have not).
      const loneBr = (r: RegionExpr | null) =>
        r !== null && r.children.length === 1 && r.children[0]!.kind === ExpressionKind.Break &&
        r.children[0]!.condition === undefined && r.children[0]!.values.length === 0;
      if (loneBr(c.ifTrue) || loneBr(c.ifFalse)) return null;
      // Only an arm that LEAVES the loop by a branch: one that traps or returns gains nothing
      // from the move here (Zig's panic paths: +75 bytes on the six), as no branch out can then
      // flow out.
      const exits = (r: RegionExpr | null) => {
        const l = r?.children[r.children.length - 1];
        return l !== undefined && l.kind === ExpressionKind.Break && l.condition === undefined &&
          labelName(l.target) !== loopLabel;
      };
      const moved = body.slice(i + 1);
      if (moved.some((m) => deepEffects(m).pop)) return null;
      const append = (arm: RegionExpr | null) => makeRegion([...(arm?.children ?? []), ...moved]);
      let made: IfExpr | null = null;
      if (c.ifTrue.type === Unreachable && exits(c.ifTrue)) {
        made = { ...c, ifFalse: append(c.ifFalse) };
      } else if (c.ifFalse !== null && c.ifFalse.type === Unreachable && exits(c.ifFalse)) {
        made = { ...c, ifTrue: append(c.ifTrue) };
      }
      if (made === null) return null;
      return [...body.slice(0, i), made];
    }
    if (c.kind === ExpressionKind.Break) {
      if (
        i === n - 2 && c.condition !== undefined && c.values.length === 0 &&
        c.target.kind === 'name' && labelName(c.target) !== loopLabel
      ) {
        return [
          ...body.slice(0, i),
          makeBreak(loopLabel, _negate(c.condition)),
          makeBreak(labelName(c.target)),
        ];
      }
      if (
        block !== null && c.condition !== undefined && c.values.length === 0 &&
        c.target.kind === 'name' && labelName(c.target) === block &&
        !branchTargets(c.condition).has(block) &&
        body.every((o, j) => j === i || !branchTargets(o).has(block))
      ) {
        const moved = body.slice(i + 1);
        if (moved.some((m) => deepEffects(m).pop)) return null;
        return [...body.slice(0, i), makeIf(c.condition, [makeBreak(block)], moved)];
      }
      return null;
    }
    if (deepEffects(c).branches) return null;
  }
  return null;
}

/** A condition that holds when `c` does not: `c`'s operand when `c` is an `i32.eqz`. */
function _negate(c: Expression): Expression {
  return c.kind === ExpressionKind.Unary && c.opcode === UnaryOp.EqzI32
    ? c.value
    : makeUnary(UnaryOp.EqzI32, c);
}

/**
 * An `unreachable` ending a block without a result, after a loop that never falls through (its
 * last statement does not), is never reached (open-work 31 step 44; upstream's flow leaves none):
 *
 *     (block $b (loop $in … (br $out)) (unreachable))   →   (block $b (loop $in … (br $out)))
 *
 * The loop yields nothing and the block wants nothing, so the end still validates.
 */
function _deadUnreachable(
  block: Extract<Expression, { kind: typeof ExpressionKind.Block }>,
): Extract<Expression, { kind: typeof ExpressionKind.Block }> {
  const n = block.children.length;
  if (n < 2 || block.type !== None || blockParamsOf(block) !== undefined) return block;
  if (block.children[n - 1]!.kind !== ExpressionKind.Unreachable) return block;
  const prev = block.children[n - 2]!;
  if (prev.kind !== ExpressionKind.Loop || prev.type !== None) return block;
  const body = prev.body.children;
  if (body.length === 0 || body[body.length - 1]!.type !== Unreachable) return block;
  if (!pushesNothing(block.children.slice(0, -1))) return block;
  return { ...block, children: block.children.slice(0, -1) };
}

function _optimizeBlock(
  block: Extract<Expression, { kind: typeof ExpressionKind.Block }>,
): Expression {
  block = _deadUnreachable(block);
  if (!block.label || block.children.length === 0) return block;
  const leading = _leadingBrIfToIf(block);
  if (leading !== null) return leading;

  const last = block.children[block.children.length - 1]!; // children is non-empty (guard above)

  // Case 1: (br $name) — unconditional, no value, at end of own block
  if (
    last.kind === ExpressionKind.Break &&
    last.condition === undefined &&
    last.values.length === 0 &&
    labelName(last.target) === block.label
  ) {
    const rest = block.children.slice(0, -1);
    if (rest.length === 0) return makeNop();
    // 🔧 Only when EVERY statement before the `br` leaves nothing — the last one included. A
    // branch also DISCARDS what earlier statements left on the stack (in unreachable code
    // `(i32.eqz (br 0))` leaves an i32 that only the trailing `br` unwound); falling through
    // keeps it for the `end`, which -O2 then refused as invalid (issue #1, as `_dropFlowingBrs`
    // and `_tailReturn` already check).
    if (!pushesNothing(rest)) return block;
    return { ...block, type: None, children: rest };
  }

  // Case 0 (open-work 31 step 23, upstream's `optimizeSwitch`, which trims a table to one entry
  // and makes it an `if` it then simplifies): a `br_table` whose entries all repeat its default
  // but the one at index k, last in a block that one of the two labels names. Going there is
  // falling through, so it is one `br_if` to the other label: `x == k` for the entry (`eqz x`
  // at 0), `x != k` for the default (`x` itself at 0). The same check of what comes before as
  // Case 1.
  if (
    last.kind === ExpressionKind.Switch && last.values.length === 0 &&
    [...last.targets, last.defaultTarget].every((v) => v.kind === 'name') &&
    isSealed(last.condition) && pushesNothing(block.children.slice(0, -1))
  ) {
    const other = labelName(last.defaultTarget);
    const odd = last.targets.flatMap((v, i) => (labelName(v) === other ? [] : [i]));
    if (odd.length === 1) {
      const k = odd[0]!, entry = labelName(last.targets[k]!), x = last.condition;
      const is = k === 0
        ? makeUnary(UnaryOp.EqzI32, x)
        : makeBinary(BinaryOp.EqI32, x, makeI32Const(k));
      const isNot = k === 0 ? x : makeBinary(BinaryOp.NeI32, x, makeI32Const(k));
      const br = entry === block.label && other !== block.label
        ? makeBreak(other, isNot)
        : other === block.label && entry !== block.label
        ? makeBreak(entry, is)
        : undefined;
      if (br !== undefined) return { ...block, children: [...block.children.slice(0, -1), br] };
    }
  }

  // Case 1b (open-work 31 step 23, upstream's flowing values): `(br $name v)` at the end of its
  // own block is `v` falling through. The same check of what comes before; no parameters (they
  // would be beneath `v`). The block itself goes when `v` is all that is left, does not branch to
  // it, and has the block's own type. Several values (step 39) fall through in their order.
  if (
    last.kind === ExpressionKind.Break && last.condition === undefined &&
    last.values.length >= 1 && labelName(last.target) === block.label &&
    blockParamsOf(block) === undefined
  ) {
    const rest = block.children.slice(0, -1);
    if (rest.some((c) => c.type !== None)) return block;
    // The values may be ones `rest` left (`pop`s); nothing may be under them.
    const use = stackUse([...rest, ...last.values]);
    if (use !== undefined && use.leaves !== slots(typeOf(block)).length) return block;
    const value = last.values[0]!;
    if (
      last.values.length === 1 && rest.length === 0 && typeOf(value) === block.type &&
      !branchTargets(value).has(block.label)
    ) {
      return value;
    }
    return { ...block, children: [...rest, ...last.values] };
  }

  // Case 2: (br_if $name cond) — conditional, no value, at end of own block
  if (
    last.kind === ExpressionKind.Break &&
    last.condition !== undefined &&
    last.values.length === 0 &&
    labelName(last.target) === block.label
  ) {
    const drop = makeDrop(last.condition);
    const newChildren = [...block.children.slice(0, -1), drop];
    return { ...block, type: None, children: newChildren };
  }

  return block;
}

// ---------------------------------------------------------------------------
// optimizeSetIf (open-work 31 step 52): upstream's `optimizeSetIfWithBrArm` and
// `optimizeSetIfWithCopyArm`, which complete SimplifyLocals' `if` results.
// ---------------------------------------------------------------------------

type SetOrTee = Extract<
  Expression,
  { kind: typeof ExpressionKind.LocalSet | typeof ExpressionKind.LocalTee }
>;

/** Every set and tee of an `if` with a `br` arm or a copy arm, rewritten. */
function _setIfs(body: Expression): Expression {
  return mapExpression(body, (e) => {
    if (e.kind === ExpressionKind.LocalTee) {
      // Into a block of its own: a condition that takes a value from outside it, or leaves one for
      // outside, stays where it is.
      if (e.value.kind !== ExpressionKind.If || !isSealed(e.value.condition)) return e;
      const r = _setIf(e);
      if (r === undefined) return e;
      _again = true;
      return makeBlock(r, null, typeOf(e) as BlockResult);
    }
    if (e.kind !== ExpressionKind.Block && e.kind !== ExpressionKind.Region) return e;
    let out: Expression[] | undefined;
    e.children.forEach((s, i) => {
      const r = s.kind === ExpressionKind.LocalSet ? _setIf(s) : undefined;
      if (r === undefined) {
        out?.push(s);
        return;
      }
      out ??= e.children.slice(0, i);
      for (const x of r) out.push(x);
      _again = true;
    });
    return out === undefined ? e : { ...e, children: out } as Expression;
  });
}

/** An arm as one value: its last child, after children that push nothing. */
function _armValue(
  region: { children: Expression[] },
): { prefix: Expression[]; value: Expression } | undefined {
  const c = region.children;
  if (c.length === 0) return undefined;
  const prefix = c.slice(0, -1);
  if (prefix.some((x) => typeOf(x) !== None)) return undefined;
  return { prefix, value: c[c.length - 1]! };
}

/** An arm that is a `br` and nothing else: no value, no condition (upstream's `isSimple`). */
function _simpleBr(region: { children: Expression[] }): BreakExpr | undefined {
  const only = region.children.length === 1 ? region.children[0]! : undefined;
  return only?.kind === ExpressionKind.Break && only.condition == null &&
      only.values.length === 0
    ? only
    : undefined;
}

/**
 * A set (or tee) of an `if` with a `br` arm, or with an arm reading the local back, as the
 * statements it becomes — a tee's last one its value:
 *
 *     (local.set $x (if c (then (br $l)) (else R)))         →  (br_if $l c) (local.set $x R)
 *     (local.set $x (if c (then R) (else (local.get $x))))  →  (if c (then (local.set $x R)))
 *     (local.tee $x (if c (then R) (else (local.get $x))))  →  (if c (then (local.set $x R))) (local.get $x)
 *
 * A `br` or a copy in the `then` arm flips the condition with an `eqz`. Each result's set is
 * tried again.
 */
function _setIf(s: SetOrTee): Expression[] | undefined {
  return s.value.kind === ExpressionKind.If ? runSteps(_setIfSteps(s)) : undefined;
}

function* _setIfSteps(s: SetOrTee): Steps<Expression[] | undefined> {
  const iff = s.value;
  if (
    iff.kind !== ExpressionKind.If || iff.ifFalse === null || iff.type === None ||
    typeOf(iff.condition) === Unreachable ||
    blockParamsOf(iff) !== undefined || branchTargets(iff.ifTrue).has(iff.label) ||
    branchTargets(iff.ifFalse).has(iff.label)
  ) return undefined;
  // WithBrArm.
  for (
    const [one, two, flip] of [[iff.ifTrue, iff.ifFalse, false], [
      iff.ifFalse,
      iff.ifTrue,
      true,
    ]] as const
  ) {
    const br = _simpleBr(one);
    if (br === undefined || typeOf(two) === Unreachable) continue;
    const v = _armValue(two);
    if (v === undefined) continue;
    const cond = flip ? makeUnary(UnaryOp.EqzI32, iff.condition) : iff.condition;
    const set = { ...s, value: v.value } as SetOrTee;
    const again = ((yield _setIfSteps(set)) as Expression[] | undefined) ?? [set];
    return [makeBreak(labelName(br.target), cond), ...v.prefix, ...again];
  }
  // WithCopyArm.
  const x = requireIndex(s.var, 'local index');
  const copy = (r: { children: Expression[] }) => {
    const only = r.children.length === 1 ? r.children[0]! : undefined;
    return only?.kind === ExpressionKind.LocalGet && requireIndex(only.var, 'local index') === x;
  };
  let cond = iff.condition;
  let arm = iff.ifTrue;
  if (copy(iff.ifTrue)) {
    cond = makeUnary(UnaryOp.EqzI32, cond);
    arm = iff.ifFalse;
  } else if (!copy(iff.ifFalse)) return undefined;
  const v = _armValue(arm);
  if (v === undefined) return undefined;
  const set = makeLocalSet(s.var, v.value);
  const inner = ((yield _setIfSteps(set)) as Expression[] | undefined) ?? [set];
  const one = {
    ...iff,
    type: None,
    condition: cond,
    ifTrue: { ...arm, type: None, children: [...v.prefix, ...inner] },
    ifFalse: null,
  } as Expression;
  return s.kind === ExpressionKind.LocalTee
    ? [one, makeLocalGet(s.var, typeOf(s) as ValueType)]
    : [one];
}
