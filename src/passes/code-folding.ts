// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/CodeFolding.cpp
// Copyright 2017 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/code-folding
 *
 * CodeFolding (open-work 2, step 6c, 2026-10-08): code that both arms of an
 * `if` end with is written once, after the `if`:
 *
 *     (if c (then A… T…) (else B… T…))   →   (if c (then A…) (else B…)) T…
 *
 * The tail `T…` is the longest run of statements, from each arm's end, that
 * are STRUCTURALLY EQUAL in both (immediates, types and operands alike, as
 * LocalCSE keys a node), and that can leave the arm:
 *
 * - it holds no `pop` — a stack value an earlier statement of the arm left,
 *   which would not be there after the `if`;
 * - no branch in either arm names the `if`'s own label — such a branch leaves
 *   the `if` and runs what follows it, which the tail would then be, on a
 *   path that skipped it before;
 * - the `if` has an `else` and no result, so the arm's tail is a statement,
 *   not the arm's value.
 *
 * The `if` stays where it was and the tail follows it in the same sequence,
 * so no block is added (upstream's CodeFolding wraps one and weighs whether
 * it pays; the sequence here is free). A tail that ends the function's body
 * or a block is the same case: the statements after the `if` simply come
 * next. Measured first (`brshapes.ts`, our -Oz output): the arms of 1,105
 * `if`s with `else` end in a statement of the same kind — 206 `local.set`,
 * 161 `call`, 157 `if`, 154 `memory.copy`, 154 `block`, ….
 *
 * **Terminating tails** (open-work 30, step 2): what several places in a
 * function end with before an `unreachable` is written once, at the function's
 * end, each place branching to it ({@link foldTerminatingTails}). Zig's debug
 * builds end every failed check with `(call $panic …) (unreachable)`. And, the
 * same way, what several places end with before a `return` (open-work 31: Zig
 * restores its stack pointer before every return).
 *
 * **Branch tails** (open-work 31): what every way into a block's `end` ends with — its
 * fall-through and each plain `br` to it — is written once, after the block
 * ({@link foldBranchTails}). And the value they all carry, in a block with one: the block
 * becomes void and the value follows it ({@link foldBranchValues}, step 28).
 *
 * Reference: `WebAssembly/binaryen/src/passes/CodeFolding.cpp`
 *
 * @license Apache-2.0
 */

import {
  type BlockExpr,
  blockParamsOf,
  type BreakExpr,
  type Expression,
  ExpressionKind,
  type IfExpr,
  labelName,
  makeBlock,
  makeBreak,
  makeRegion,
  makeReturn,
  neverFallsThrough,
  type RegionExpr,
  typeOf,
} from '../ir/expressions.ts';
import type { WasmFunction, WasmModule } from '../ir/module.ts';
import type { Var } from '../ir/ir.ts';
import { None, Unreachable } from '../ir/types.ts';
import { pushesNothing, stackUse } from '../ir/phantoms.ts';
import { mapChildrenShallow, mapExpression, visitChildren, walkExpression } from '../ir/walk.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';
import { pushAll } from '../core/arrays.ts';
import { deepFn } from '../ir/deep.ts';
import { structuralJson } from '../ir/structural-json.ts';
import { MAX_NESTING_DEPTH, nestingDepth } from '../ir/nesting.ts';

// ---------------------------------------------------------------------------
// Pass class
// ---------------------------------------------------------------------------

/** Writes once what both arms of an `if` end with. */
export class CodeFoldingPass implements Pass {
  readonly name = 'CodeFolding';
  readonly description = 'Moves the statements both arms of an if end with to after the if.';
  readonly requiresNonNullableLocalFixups = true;

  run(module: WasmModule, _options: PassOptions): void {
    for (const fn of module.functions) {
      fn.body = mapExpression(fn.body, _foldSequences);
      for (
        let round = 0;
        round < 1000 && (foldBranchTails(fn) || foldBranchValues(fn));
        round++
      );
      // One fold per round, as upstream: each changes the tails the next sees.
      for (
        let round = 0;
        round < 1000 &&
        (foldTerminatingTails(fn, ExpressionKind.Unreachable) ||
          foldTerminatingTails(fn, ExpressionKind.Return));
        round++
      );
    }
  }
}

registerPass(CodeFoldingPass);

// ---------------------------------------------------------------------------
// Structural equality
// ---------------------------------------------------------------------------

const EXPRESSION_KINDS = new Set<unknown>(Object.values(ExpressionKind));
const isExpr = (v: unknown): v is Expression =>
  v !== null && typeof v === 'object' && EXPRESSION_KINDS.has((v as { kind?: unknown }).kind);

const DECLARES_LABEL = new Set<string>([
  ExpressionKind.Block,
  ExpressionKind.Loop,
  ExpressionKind.If,
  ExpressionKind.Try,
  ExpressionKind.TryTable,
]);

/**
 * A node and its whole subtree as one string: its own fields, then each
 * operand's key, in order. Labels are compared by POSITION, not by name: the
 * reader names every block and `if` it reads (`$block3`, `$if7`), so two
 * arms' identical nested `if`s differ in nothing but those names. A label
 * declared inside the keyed subtree is written as its declaration ordinal,
 * and a branch to it as that ordinal; a branch to a label outside is written
 * by name — the same name from either arm.
 */
export function deepKey(e: Expression, labels: string[] = []): string {
  return deepKeyChild([e, labels]);
}

/** How deep the recursive twin is; past RECURSIVE_LEVELS, the steps (nesting option 2). */
let keyDepth = 0;
const RECURSIVE_LEVELS = 200;

/** One node's key: the recursive twin for the first levels, the steps on their own stack past. */
function deepKeyChild([e, labels]: [Expression, string[]]): string {
  if (keyDepth >= RECURSIVE_LEVELS) {
    const open: Generator<[Expression, string[]], string, string>[] = [deepKeySteps(e, labels)];
    let input: string | undefined;
    for (;;) {
      const step = open[open.length - 1]!.next(input!);
      if (step.done) {
        open.pop();
        if (open.length === 0) return step.value;
        input = step.value;
      } else {
        open.push(deepKeySteps(step.value[0], step.value[1]));
        input = undefined;
      }
    }
  }
  keyDepth++;
  try {
    return deepKeyRecursive(e, labels);
  } finally {
    keyDepth--;
  }
}

// <recursive-twin deep-key> generated by scripts/nesting/twins.ts — do not edit
function deepKeyRecursive(e: Expression, labels: string[]): string {
  const own: Record<string, unknown> = {};
  const parts: string[] = [];
  const inner = DECLARES_LABEL.has(e.kind) && (e as { label: string }).label !== ''
    ? [...labels, (e as { label: string }).label]
    : labels;
  const ordinal = (name: string): string => {
    const i = inner.lastIndexOf(name);
    return i < 0 ? `name:${name}` : `#${i}`;
  };
  for (const [k, v] of Object.entries(e)) {
    if (k === 'loc' || k === 'nodeId') continue;
    if (k === 'label' && DECLARES_LABEL.has(e.kind)) {
      own[k] = v === '' ? '' : `#${inner.length - 1}`;
      continue;
    }
    if ((k === 'target' || k === 'defaultTarget' || k === 'delegate') && isVar(v)) {
      own[k] = ordinal(labelName(v));
      continue;
    }
    if (k === 'targets' && Array.isArray(v) && v.every(isVar)) {
      own[k] = v.map((t) => ordinal(labelName(t)));
      continue;
    }
    if (k === 'catches' && Array.isArray(v)) {
      // Each clause as a nested record: its `target` by position like any branch, and a legacy
      // `catch`'s BODY keyed as code. 🔧 It was one plain `JSON.stringify` per clause: a body's
      // labels compared by NAME, and an `i64.const` in it threw "cannot serialize a BigInt"
      // (open-work 30 step 4, keying whole functions: the corpus's legacy-EH modules).
      const keys: string[] = [];
      for (const c of v) {
        const key: string = deepKeyChild([c as Expression, inner]);
        keys.push(key);
      }
      parts.push(`${k}=[${keys.join(',')}]`);
      continue;
    }
    if (isExpr(v)) parts.push(`${k}=${deepKeyChild([v, inner])}`);
    else if (Array.isArray(v) && v.some(isExpr)) {
      const keys: string[] = [];
      for (const x of v) keys.push(isExpr(x) ? deepKeyChild([x, inner]) : _json(x));
      parts.push(`${k}=[${keys.join(',')}]`);
    } else if (v !== null && typeof v === 'object' && !ArrayBuffer.isView(v) && !Array.isArray(v)) {
      // A nested record holding expressions (block params).
      parts.push(`${k}=${deepKeyChild([v as Expression, inner])}`);
    } else own[k] = v;
  }
  return `${_json(own)}{${parts.join(';')}}`;
}
// </recursive-twin deep-key>

/** {@link deepKey}'s steps: each operand's key is yielded for, `[operand, labels]`. */
function* deepKeySteps(
  e: Expression,
  labels: string[],
): Generator<[Expression, string[]], string, string> {
  const own: Record<string, unknown> = {};
  const parts: string[] = [];
  const inner = DECLARES_LABEL.has(e.kind) && (e as { label: string }).label !== ''
    ? [...labels, (e as { label: string }).label]
    : labels;
  const ordinal = (name: string): string => {
    const i = inner.lastIndexOf(name);
    return i < 0 ? `name:${name}` : `#${i}`;
  };
  for (const [k, v] of Object.entries(e)) {
    if (k === 'loc' || k === 'nodeId') continue;
    if (k === 'label' && DECLARES_LABEL.has(e.kind)) {
      own[k] = v === '' ? '' : `#${inner.length - 1}`;
      continue;
    }
    if ((k === 'target' || k === 'defaultTarget' || k === 'delegate') && isVar(v)) {
      own[k] = ordinal(labelName(v));
      continue;
    }
    if (k === 'targets' && Array.isArray(v) && v.every(isVar)) {
      own[k] = v.map((t) => ordinal(labelName(t)));
      continue;
    }
    if (k === 'catches' && Array.isArray(v)) {
      // Each clause as a nested record: its `target` by position like any branch, and a legacy
      // `catch`'s BODY keyed as code. 🔧 It was one plain `JSON.stringify` per clause: a body's
      // labels compared by NAME, and an `i64.const` in it threw "cannot serialize a BigInt"
      // (open-work 30 step 4, keying whole functions: the corpus's legacy-EH modules).
      const keys: string[] = [];
      for (const c of v) {
        const key: string = yield [c as Expression, inner];
        keys.push(key);
      }
      parts.push(`${k}=[${keys.join(',')}]`);
      continue;
    }
    if (isExpr(v)) parts.push(`${k}=${(yield [v, inner])}`);
    else if (Array.isArray(v) && v.some(isExpr)) {
      const keys: string[] = [];
      for (const x of v) keys.push(isExpr(x) ? (yield [x, inner]) : _json(x));
      parts.push(`${k}=[${keys.join(',')}]`);
    } else if (v !== null && typeof v === 'object' && !ArrayBuffer.isView(v) && !Array.isArray(v)) {
      // A nested record holding expressions (block params).
      parts.push(`${k}=${(yield [v as Expression, inner])}`);
    } else own[k] = v;
  }
  return `${_json(own)}{${parts.join(';')}}`;
}

/** `JSON.stringify` that writes a bigint (an `i64` literal) as `<n>n`. */
const _json = (v: unknown): string => structuralJson(v);

const isVar = (v: unknown): v is Var =>
  v !== null && typeof v === 'object' && 'kind' in v &&
  ((v as { kind: unknown }).kind === 'index' || (v as { kind: unknown }).kind === 'name');

// ---------------------------------------------------------------------------
// What may leave an arm
// ---------------------------------------------------------------------------

/** The labels `e` declares (blocks, loops, ifs, trys) and the labels it branches to. */
function labelsOf(e: Expression): { declared: Set<string>; targets: Set<string>; pops: boolean } {
  const declared = new Set<string>(), targets = new Set<string>();
  let pops = false;
  walkExpression(e, (x) => {
    switch (x.kind) {
      case ExpressionKind.Pop:
        pops = true;
        break;
      case ExpressionKind.Block:
      case ExpressionKind.Loop:
      case ExpressionKind.If:
      case ExpressionKind.Try:
      case ExpressionKind.TryTable:
        if (x.label !== '') declared.add(x.label);
        break;
      case ExpressionKind.Break:
        targets.add(labelName(x.target));
        break;
      case ExpressionKind.Switch:
        for (const t of x.targets) targets.add(labelName(t));
        targets.add(labelName(x.defaultTarget));
        break;
      case ExpressionKind.BrOn:
        targets.add(labelName(x.target));
        break;
      case ExpressionKind.Rethrow:
        targets.add(labelName(x.target));
        break;
      default:
        break;
    }
    if (x.kind === ExpressionKind.TryTable) {
      for (const c of x.catches) targets.add(labelName(c.target));
    }
    if (x.kind === ExpressionKind.Try && x.delegate !== undefined) {
      targets.add(labelName(x.delegate));
    }
  });
  return { declared, targets, pops };
}

/**
 * Whether a statement can move out of an arm to after the `if`: not when it
 * holds a `pop`, a value an earlier statement of the arm left on the stack,
 * which is not there after the `if`. Its branches need no check: a label is
 * in scope only inside its own construct, so a statement can name only the
 * labels it declares itself (they move with it) or those of constructs
 * enclosing the `if` (still in scope after it) — the `if`'s own label is the
 * one exception, handled for the whole arm in {@link commonTail}.
 */
function canLeave(item: Expression): boolean {
  return !labelsOf(item).pops;
}

// ---------------------------------------------------------------------------
// The fold
// ---------------------------------------------------------------------------

/** The statements both arms end with that can leave, longest first in order; `[]` when none. */
function commonTail(iff: IfExpr): Expression[] {
  const a = iff.ifTrue, b = iff.ifFalse;
  if (b === null || iff.type !== None) return [];
  // 🔧 A branch to the `if`'s OWN label anywhere in an arm leaves the `if` and
  // runs what follows it — which the moved tail would then be, on a path that
  // skipped it before (`(br_if $i …)` ahead of the tail: found by the test,
  // where the fold changed a global). Not folded then.
  if (iff.label !== '' && [a, b].some((arm) => labelsOf(arm).targets.has(iff.label))) return [];
  const tail: Expression[] = [];
  for (let k = 1; k <= Math.min(a.children.length, b.children.length); k++) {
    const x = a.children[a.children.length - k]!, y = b.children[b.children.length - k]!;
    if (x.type !== None || deepKey(x) !== deepKey(y)) break;
    if (!canLeave(x) || !canLeave(y)) break;
    tail.unshift(x);
  }
  return tail;
}

/** A sequence with every foldable `if` followed by its arms' common tail. */
function _foldSequences(e: Expression): Expression {
  if (e.kind !== ExpressionKind.Region && e.kind !== ExpressionKind.Block) return e;
  let changed = false;
  const out: Expression[] = [];
  for (const child of e.children) {
    if (child.kind !== ExpressionKind.If) {
      out.push(child);
      continue;
    }
    const tail = commonTail(child);
    if (tail.length === 0) {
      out.push(child);
      continue;
    }
    changed = true;
    const cut = (r: RegionExpr): RegionExpr => ({
      ...r,
      children: r.children.slice(0, r.children.length - tail.length),
    });
    out.push({ ...child, ifTrue: cut(child.ifTrue), ifFalse: cut(child.ifFalse!) });
    pushAll(out, tail);
  }
  return changed ? { ...e, children: out } : e;
}

// ---------------------------------------------------------------------------
// Terminating tails (open-work 30, step 2)
// ---------------------------------------------------------------------------

/** A region or block: a list of statements whose last may be `unreachable`. */
type Container = RegionExpr | BlockExpr;

/** Upstream's `WORTH_ADDING_BLOCK_TO_REMOVE_THIS_MUCH`: the cost of the block the fold adds. */
const WORTH_ADDING_BLOCK = 3;

/** Nodes in `e`, as upstream's `Measurer` counts them. */
function measure(e: Expression): number {
  let n = 0;
  walkExpression(e, () => n++);
  return n;
}

/** Whether `e` holds a `try` or `try_table` anywhere. */
function hasTry(e: Expression): boolean {
  let found = false;
  walkExpression(e, (x) => {
    if (x.kind === ExpressionKind.Try || x.kind === ExpressionKind.TryTable) found = true;
  });
  return found;
}

/**
 * Whether `e` may throw: a call, `throw`, `throw_ref` or `rethrow` in it (upstream's
 * `effects.throws()`). Out of a tree holding a `try`, such an item may no longer be caught, so
 * it does not move (upstream's `canMove`, item by item).
 */
function mayThrow(e: Expression): boolean {
  let found = false;
  walkExpression(e, (x) => {
    switch (x.kind) {
      case ExpressionKind.Call:
      case ExpressionKind.CallIndirect:
      case ExpressionKind.CallRef:
      case ExpressionKind.Throw:
      case ExpressionKind.ThrowRef:
      case ExpressionKind.Rethrow:
        found = true;
        break;
      default:
        break;
    }
  });
  return found;
}

/** A `return`, or a call that returns (`return_call`, …): upstream's return tails. */
function isReturnLike(e: Expression | undefined): boolean {
  if (e === undefined) return false;
  if (e.kind === ExpressionKind.Return) return true;
  return (e.kind === ExpressionKind.Call || e.kind === ExpressionKind.CallIndirect ||
    e.kind === ExpressionKind.CallRef) && (e as { isReturn?: boolean }).isReturn === true;
}

/** Whether `e` branches to a label it does not declare, or holds a `pop`: it cannot move. */
function pinned(e: Expression): boolean {
  const { declared, targets, pops } = labelsOf(e);
  if (pops) return true;
  for (const t of targets) if (!declared.has(t)) return true;
  return false;
}

/**
 * The containers ending in `ender` (`unreachable`, or `return` with the calls that return); `null` if any
 * node is reachable twice (the fold edits the containers in place, so the tree
 * must be one).
 */
function terminatingTails(body: Expression, ender: string): Container[] | null {
  const seen = new Set<Expression>();
  const tails: Container[] = [];
  let shared = false;
  walkExpression(body, (e) => {
    if (seen.has(e)) shared = true;
    seen.add(e);
    if (e.kind !== ExpressionKind.Region && e.kind !== ExpressionKind.Block) return;
    const last = e.children[e.children.length - 1];
    if (ender === ExpressionKind.Return ? isReturnLike(last) : last?.kind === ender) tails.push(e);
  });
  return shared ? null : tails;
}

/**
 * What several places end with before an `unreachable`, written once at the
 * end of the function, each place branching to it:
 *
 *     …A… (call $panic x) (unreachable)   …B… (call $panic x) (unreachable)
 *  →  (block $folding-inner …A… (br $folding-inner) …B… (br $folding-inner) (return))
 *     (call $panic x) (unreachable)
 *
 * Upstream's `optimizeTerminatingTails`: the deepest suffix at least two places
 * share (items that branch out of themselves, or hold a `pop`, never move), and
 * only when the nodes saved outweigh the branches and the block added. One fold
 * per call. In a function with a `try` or `try_table`, no item that may throw
 * moves (it would no longer be caught: upstream's `canMove`, item by item);
 * not in a function with several results. A `return_call` ends a tail as a
 * `return` does (open-work 31 step 48).
 */
function foldTerminatingTails(fn: WasmFunction, ender: string): boolean {
  if (fn.sig.results.length > 1 || fn.body.kind !== ExpressionKind.Region) return false;
  const body = fn.body;
  const tries = hasTry(body);
  // The old body must not fall into the shared code: it returns at its end. A
  // valued body whose last statement is not its value is left alone.
  const old = body.children;
  const last = old[old.length - 1];
  const fallsOut = last === undefined || typeOf(last) !== Unreachable;
  if (fallsOut && fn.sig.results.length === 1 && (last === undefined || typeOf(last) === None)) {
    return false;
  }
  const tails = terminatingTails(body, ender);
  if (tails === null || tails.length < 2) return false;
  // The fold puts all of the function in one more block. 🔧 300 folds of a flat function made it
  // deeper than the limit every reader and pass here has, and the run was refused.
  if (nestingDepth(body) >= MAX_NESTING_DEPTH - 1) return false;

  const item = (t: Container, k: number) => t.children[t.children.length - 1 - k]!;
  let chosen: Container[] = [];
  let depth = 0;
  // Deepest first, in the order the groups were met, on a list of its own: this went one call deeper
  // per statement shared, so two flat tails of some thousands of equal statements ran out of stack.
  // `saved` is what ONE copy of the `num` statements measures (equal keys, so any member's will do).
  interface Shared {
    group: Container[];
    num: number;
    saved: number;
    longer: Container[][];
    next: number;
  }
  const sharing = (group: Container[], num: number, saved: number): Shared => {
    const byKey = new Map<string, Container[]>();
    const movable = group.filter((t) =>
      t.children.length > num && !pinned(item(t, num)) && !(tries && mayThrow(item(t, num)))
    );
    if (movable.length >= 2) {
      for (const t of movable) {
        const k = deepKey(item(t, num));
        const same = byKey.get(k);
        if (same === undefined) byKey.set(k, [t]);
        else same.push(t);
      }
    }
    return { group, num, saved, longer: [...byKey.values()], next: 0 };
  };
  const open: Shared[] = [sharing(tails, 0, 0)];
  while (depth === 0 && open.length > 0) {
    const s = open[open.length - 1]!;
    const same = s.longer[s.next++];
    if (same !== undefined) {
      if (same.length >= 2) {
        open.push(sharing(same, s.num + 1, s.saved + measure(item(same[0]!, s.num))));
      }
      continue;
    }
    open.pop();
    const { group, num, saved } = s;
    if (num === 0 || saved * (group.length - 1) <= group.length + WORTH_ADDING_BLOCK) continue;
    chosen = group;
    depth = num;
  }
  if (depth === 0) return false;

  const labels = new Set<string>();
  walkExpression(body, (e) => {
    if (DECLARES_LABEL.has(e.kind) && (e as { label: string }).label !== '') {
      labels.add((e as { label: string }).label);
    }
  });
  let label = 'folding-inner';
  for (let i = 0; labels.has(label); i++) label = `folding-inner${i}`;

  const shared = chosen[0]!.children.slice(-depth);
  for (const t of chosen) t.children.splice(t.children.length - depth, depth, makeBreak(label));
  const inner = !fallsOut
    ? old
    : fn.sig.results.length === 0
    ? [...old, makeReturn()]
    : [...old.slice(0, -1), makeReturn([last!])];
  fn.body = makeRegion([makeBlock(inner, label), ...shared]);
  return true;
}

// ---------------------------------------------------------------------------
// Tails before the branches to a block (open-work 31)
// ---------------------------------------------------------------------------

/**
 * What every way into a block's `end` ends with, written once after the block:
 *
 *     (block $b …A… T… (br $b) …B… T…)   →   (block $b …A… (br $b) …B…) T…
 *
 * Upstream's CodeFolding `visitBlock`. The ways in are the block's own fall-through and each
 * branch to it; every branch must be a plain `br $b` ending its list (any other branch to `$b`,
 * a `br_if` or a `br_table`, is a way in whose tail cannot be cut, so nothing folds), and at
 * least two ways must share the tail. A tail item moves only as a statement that branches to no
 * label it does not declare and holds no `pop` ({@link pinned}), and, out of a block holding a
 * `try`, nothing that may throw (it would no longer be caught: upstream's `canMove`, open-work 31
 * step 48). Not for a block with a value or parameters. A call folds every block it can but those
 * whose tail is read from a list a fold before it put statements into: 🔧 one fold per walk of the
 * function took 2,000 blocks 4 s, and stopped at 1,000 of them.
 */
function foldBranchTails(fn: WasmFunction): boolean {
  // One walk indexes the function. The rebuild below edits by node identity, so a node reachable
  // twice leaves the function alone; so does a `try` (see above). A label declared twice (Inlining
  // copies a callee's) mixes two scopes' branches in the counts: its blocks are skipped.
  const seen = new Set<Expression>();
  const declared = new Set<string>();
  const twice = new Set<string>();
  const ways = new Map<string, WayIn[]>();
  const brs = new Map<string, number>();
  const other = new Set<string>();
  /** Each with the list it stands in. */
  const candidates = new Map<BlockExpr, Container>();
  let refuse = false;
  walkExpression(fn.body, (e) => {
    if (seen.has(e)) refuse = true;
    seen.add(e);
    switch (e.kind) {
      case ExpressionKind.Break: {
        const t = labelName(e.target);
        brs.set(t, (brs.get(t) ?? 0) + 1);
        break;
      }
      case ExpressionKind.Switch:
        for (const t of [...e.targets, e.defaultTarget]) other.add(labelName(t));
        break;
      case ExpressionKind.BrOn:
      case ExpressionKind.Rethrow:
        other.add(labelName(e.target));
        break;
      default:
        break;
    }
    if (DECLARES_LABEL.has(e.kind)) {
      const l = (e as { label: string }).label;
      if (l !== '') {
        if (declared.has(l)) twice.add(l);
        declared.add(l);
      }
    }
    if (e.kind !== ExpressionKind.Region && e.kind !== ExpressionKind.Block) return;
    const last = e.children[e.children.length - 1];
    if (
      last?.kind === ExpressionKind.Break && last.condition === undefined &&
      last.values.length === 0
    ) {
      const t = labelName(last.target);
      const way = { container: e, items: e.children.slice(0, -1), br: last };
      const into = ways.get(t);
      if (into === undefined) ways.set(t, [way]);
      else into.push(way);
    }
    // Candidates: named void blocks that are statements of a list (the tail goes after them).
    for (const c of e.children) {
      if (
        c.kind === ExpressionKind.Block && c.label !== '' && c.type === None &&
        blockParamsOf(c) === undefined
      ) candidates.set(c, e);
    }
  });
  if (refuse) return false;

  const edits = new Map<Expression, Expression>();
  const after = new Map<Expression, readonly Expression[]>();
  /** The lists a tail was put into: what they end with now is read in the next call. */
  const grown = new Set<Container>();
  for (const [b, list] of candidates) {
    // Every branch to the label must be one of its plain `br`s: a `br_if`, a `br_table` or a
    // `br_on_*` to it is a way in whose tail cannot be cut.
    const into = ways.get(b.label) ?? [];
    if (into.length === 0 || other.has(b.label) || twice.has(b.label)) continue;
    if (brs.get(b.label) !== into.length) continue;
    if (grown.has(b) || into.some((w) => grown.has(w.container))) continue;
    const fold = commonWayTail(b, into);
    if (fold === null) continue;
    const { lists, depth } = fold;
    const tail = lists[0]!.items.slice(-depth);
    after.set(b, tail);
    for (const { container, items, br } of lists) {
      const kept = items.slice(0, items.length - depth);
      edits.set(container, { ...container, children: br ? [...kept, br] : kept });
    }
    grown.add(list);
  }
  if (after.size === 0) return false;
  // Top-down over the ORIGINAL nodes (an edited list keeps its original children, so the
  // lists below it are still found by identity), each tail placed after its block. A tail is one
  // of the original lists' own, so what was folded inside it, or at its own level, stays folded.
  const rebuild = deepFn<Expression, Expression>((e, of) => {
    const x = edits.get(e) ?? e;
    if (x.kind === ExpressionKind.Region || x.kind === ExpressionKind.Block) {
      const children: Expression[] = [];
      // Those still to place, the next one last.
      const next = [...x.children].reverse();
      for (let c = next.pop(); c !== undefined; c = next.pop()) {
        children.push(of(c));
        const tail = after.get(c);
        if (tail !== undefined) pushAll(next, [...tail].reverse());
      }
      return { ...x, children };
    }
    return mapChildrenShallow(x, of);
  }, (e) => e);
  fn.body = rebuild(fn.body) as RegionExpr;
  return true;
}

/** One way into a block's `end`: the list it ends, its statements before the `br` (if any). */
interface WayIn {
  container: Container;
  items: readonly Expression[];
  br: Expression | null;
}

/** The ways into `b`'s end (its `br`s, `into`, and its fall-through) and the statements all end with. */
function commonWayTail(b: BlockExpr, into: WayIn[]): { lists: WayIn[]; depth: number } | null {
  const ways = [...into];
  // The block's own fall-through, unless its last statement never falls through.
  const last = b.children[b.children.length - 1];
  if (!ways.some((w) => w.container === b) && last !== undefined && !neverFallsThrough(last)) {
    ways.push({ container: b, items: b.children, br: null });
  }
  if (ways.length < 2) return null;
  let tries: boolean | undefined;
  let depth = 0;
  for (;;) {
    const k = depth + 1;
    if (ways.some((w) => w.items.length < k)) break;
    const at = (w: WayIn) => w.items[w.items.length - k]!;
    const first = at(ways[0]!);
    // The kind first: keying a whole subtree is the expensive part.
    if (first.type !== None || ways.some((w) => at(w).kind !== first.kind) || pinned(first)) break;
    // What it leaves on the stack, the `br` after it discards; after the block nothing would.
    if (!pushesNothing([first])) break;
    if (mayThrow(first) && (tries ??= hasTry(b))) break;
    const key = deepKey(first);
    if (!ways.every((w) => deepKey(at(w)) === key)) break;
    depth = k;
  }
  return depth === 0 ? null : { lists: ways, depth };
}

/**
 * The value every way out of a block carries, written once after it:
 *
 *     (block $b (result t) …(br $b V)… V)   →   (block $b …(br $b)…) V
 *
 * Upstream's CodeFolding folds a block's tails with its values. Every branch to `$b` must be a
 * plain `br` with one value (a `br_if`, `br_table` or `br_on_*` to it leaves nothing folded),
 * the block's fall-through (if it has one) ends with the same value, and at least two ways out
 * carry it. `V` is read where it was, just before the block's end: nothing runs between a `br`
 * and the code after the block. It moves only if it branches to no label it does not declare
 * and holds no `pop` ({@link pinned}). A block in a list is followed by `V`; one that is an
 * operand becomes `(block (result t) (block $b …) V)` only if that still saves bytes. The block,
 * now void, may then have statement tails for {@link foldBranchTails}. As many folds per call as
 * there.
 */
function foldBranchValues(fn: WasmFunction): boolean {
  const seen = new Set<Expression>();
  const declared = new Set<string>();
  const twice = new Set<string>();
  const brs = new Map<string, BreakExpr[]>();
  const other = new Set<string>();
  const inList = new Set<Expression>();
  // A block that is the first operand of a list's item: it can run before that item.
  const firstOf = new Map<Expression, Expression>();
  const candidates: BlockExpr[] = [];
  let refuse = false;
  walkExpression(fn.body, (e) => {
    if (seen.has(e)) refuse = true;
    seen.add(e);
    switch (e.kind) {
      case ExpressionKind.Break: {
        const t = labelName(e.target);
        if (e.condition !== undefined || e.values.length !== 1) other.add(t);
        else {
          const into = brs.get(t);
          if (into === undefined) brs.set(t, [e]);
          else into.push(e);
        }
        break;
      }
      case ExpressionKind.Switch:
        for (const t of [...e.targets, e.defaultTarget]) other.add(labelName(t));
        break;
      case ExpressionKind.BrOn:
      case ExpressionKind.Rethrow:
        other.add(labelName(e.target));
        break;
      case ExpressionKind.Block:
        if (
          e.label !== '' && e.type !== None && !Array.isArray(e.type) &&
          blockParamsOf(e) === undefined
        ) candidates.push(e);
        break;
      default:
        break;
    }
    if (DECLARES_LABEL.has(e.kind)) {
      const l = (e as { label: string }).label;
      if (l !== '') {
        if (declared.has(l)) twice.add(l);
        declared.add(l);
      }
    }
    if (e.kind === ExpressionKind.Region || e.kind === ExpressionKind.Block) {
      for (const c of e.children) {
        inList.add(c);
        if (c.kind === ExpressionKind.Block || c.kind === ExpressionKind.Region) continue;
        let first: Expression | undefined;
        visitChildren(c, (x) => {
          first ??= x;
        });
        if (first?.kind === ExpressionKind.Block) firstOf.set(first, c);
      }
    }
  });
  if (refuse) return false;

  /** Per folded block: its children without the value, and the value. */
  const folded = new Map<Expression, { kids: readonly Expression[]; value: Expression }>();
  /** The folded block that runs before a list's item, being its first operand. */
  const before = new Map<Expression, BlockExpr>();
  const cut = new Set<Expression>();
  /** The values folded: one is written after its block, the others are gone. */
  const moved = new Set<Expression>();
  for (const b of candidates) {
    if (other.has(b.label) || twice.has(b.label)) continue;
    const into = brs.get(b.label) ?? [];
    if (into.length === 0) continue;
    const values = into.map((br) => br.values[0]!);
    const last = b.children[b.children.length - 1];
    const falls = last !== undefined && !neverFallsThrough(last);
    if (falls) values.push(last);
    if (values.length < 2) continue;
    const v = values[0]!;
    if (pinned(v) || (mayThrow(v) && hasTry(b))) continue;
    // A value it leaves under its own, each branch discards; after the block nothing would.
    if ((stackUse([v])?.leaves ?? 1) !== 1) continue;
    const key = deepKey(v);
    if (!values.every((x) => x.kind === v.kind && deepKey(x) === key)) continue;
    const parent = inList.has(b) ? undefined : firstOf.get(b);
    if (!inList.has(b) && parent === undefined) continue;
    // A block that is itself such a value: the one or the other in a call.
    if (moved.has(b) || values.some((x) => folded.has(x))) continue;
    for (const x of values) moved.add(x);
    folded.set(b, { kids: falls ? b.children.slice(0, -1) : b.children, value: v });
    if (parent !== undefined) before.set(parent, b);
    for (const br of into) cut.add(br);
  }
  if (folded.size === 0) return false;
  const rebuild = deepFn<Expression, Expression>((e, of) => {
    // 🔧 A folded block's own list was rebuilt item by item: what a second folded block in it
    // leaves before or after an item was never written, its code gone (4.3.0's review, round 3).
    const list = (kids: readonly Expression[]): Expression[] => {
      const out: Expression[] = [];
      for (const c of kids) {
        const first = before.get(c);
        if (first !== undefined) out.push(fold(first));
        out.push(of(c));
        const value = folded.get(c)?.value;
        if (value !== undefined) out.push(of(value));
      }
      return out;
    };
    const fold = (b: BlockExpr): BlockExpr => ({
      ...b,
      type: None,
      children: list(folded.get(b)!.kids),
    });
    if (cut.has(e)) return { ...(e as BreakExpr), values: [] };
    const own = folded.get(e);
    if (own !== undefined) return inList.has(e) ? fold(e as BlockExpr) : of(own.value);
    if (e.kind === ExpressionKind.Region || e.kind === ExpressionKind.Block) {
      return { ...e, children: list(e.children) };
    }
    return mapChildrenShallow(e, of);
  }, (e) => e);
  fn.body = rebuild(fn.body) as RegionExpr;
  return true;
}
