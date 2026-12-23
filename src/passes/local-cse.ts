// Ported from WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/LocalCSE.cpp
// Copyright 2017 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/local-cse
 *
 * LocalCSE pass — common subexpression elimination: an expression computed
 * again, with nothing in between changing what it reads, reuses the first
 * result. The first occurrence becomes `local.tee(fresh, expr)`, every later
 * one `local.get(fresh)`.
 *
 * Rewritten on the shared effect analysis (`ir/effects.ts`; open-work 2 and
 * 3–5, 2026-10-06). The pass it replaces keyed an ALLOW-LIST of kinds (consts,
 * locals, globals, non-trapping unary / binary), looked only at the direct
 * children of one block, and invalidated by a hand-kept list of writing kinds
 * that had drifted four times (the `fib`, `itoa`, `call_ref` and
 * `monthFromDays` entries of its history). Upstream's `local-cse` still found
 * 3.5 KB on our -Oz output — repeated `i32.shl` index arithmetic, loads,
 * `memory.size`, trapping conversions, `select`.
 *
 * **What is a candidate**: any expression whose only effects are READS and
 * possibly a TRAP — keyed structurally (kind, immediates, type, operands' keys).
 * A trap is no obstacle: if the first evaluation did not trap, a second over
 * the same unchanged inputs does not either. Never control flow, a `pop`, or a
 * REFERENCE-typed value — which also keeps out every allocation (`struct.new`,
 * `array.new*`: two are distinct objects, and `ref.eq` sees it). ⚠️ If
 * reference values ever become candidates, allocations must be excluded by
 * kind: `local_cse_effects.test.ts` holds the `ref.eq` case. Worth caching only by upstream's
 * `isRelevant` rule (`_isRelevant`).
 *
 * **Where**: along straight-line code, in evaluation order — the available set
 * is cleared at a loop's start, before an `if`'s `else` arm and after the `if` (its `then`
 * arm sees what its condition computed), at the end of every
 * block (a branch may arrive there without the first evaluation), and around
 * a `try`'s body and each of its handlers. A branch in between is no obstacle:
 * a later occurrence it skips is simply not reached.
 *
 * **Invalidation**: an available expression goes when something runs that
 * writes what it reads ({@link writesWhatItReads}): a local it reads, a global,
 * memory, a table, the GC heap — or any call, for the state a call may touch.
 *
 * Reference: `WebAssembly/binaryen/src/passes/LocalCSE.cpp`
 *
 * @license Apache-2.0
 */

import { type Expression, ExpressionKind, makeLocalGet, makeLocalTee } from '../ir/expressions.ts';
import type { Local, WasmFunction, WasmModule } from '../ir/module.ts';
import { isValType, type ValType } from '../ir/types.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';
import { mapChildrenShallow, visitChildren } from '../ir/walk.ts';
import { varIndex } from '../ir/ir.ts';
import { structuralJson } from '../ir/structural-json.ts';
import {
  type Effects,
  mergeEffects,
  noEffects,
  shallowEffects,
  writesWhatItReads,
} from '../ir/effects.ts';

/** Reuses an expression computed earlier along straight-line code. */
export class LocalCSEPass implements Pass {
  readonly name = 'LocalCSE';
  readonly description =
    'Common subexpression elimination: an expression computed again reuses the first result through a local.';
  readonly requiresNonNullableLocalFixups = true;

  run(module: WasmModule, _options: PassOptions): void {
    for (const fn of module.functions) _cseFunction(fn);
  }
}

registerPass(LocalCSEPass);

const EXPRESSION_KINDS = new Set<unknown>(Object.values(ExpressionKind));

/** Control flow: never keyed, and the walk treats it apart. */
const CONTROL = new Set<string>([
  ExpressionKind.Block,
  ExpressionKind.Region,
  ExpressionKind.Loop,
  ExpressionKind.If,
  ExpressionKind.Try,
  ExpressionKind.TryTable,
]);

const isExpr = (v: unknown): boolean =>
  v !== null && typeof v === 'object' && EXPRESSION_KINDS.has((v as { kind?: unknown }).kind);

/** A node's own fields — immediates and type, not its operands — as a string. */
function shallowKey(e: Expression): string {
  const own: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(e)) {
    if (k === 'loc' || k === 'nodeId') continue;
    if (isExpr(v) || (Array.isArray(v) && v.some(isExpr))) continue;
    own[k] = v;
  }
  return structuralJson(own);
}

/** One straight-line walk of `fn`, then the rewrite. */
function _cseFunction(fn: WasmFunction): void {
  const keys = new Map<Expression, string | null>();
  const effects = new Map<Expression, Effects>();
  const available = new Map<string, { first: Expression; effects: Effects }>();
  // A later occurrence → the first one it reuses; in walk order.
  const dupes: Expression[] = [];
  const dupeOf = new Map<Expression, Expression>();
  // Keys made available, in walk order, for undoing those made inside a repeat.
  const added: string[] = [];

  const clear = () => available.clear();
  // A key names a node's own fields and its operands' keys; each key is a number standing for its
  // text, so a key holds its operands' numbers, not their texts. Two subtrees get one number
  // exactly when they are the same, as their texts were; the texts nested whole made a chain of
  // n operands n² long (2,000 nested shuffles: 756 MB; open-work 60, A1). Upstream hashes the
  // same way (`HashedExpression`, a node's hash from its children's).
  const numbers = new Map<string, string>();
  const intern = (text: string): string => {
    let n = numbers.get(text);
    if (n === undefined) numbers.set(text, n = String(numbers.size));
    return n;
  };

  const visitSteps = function* (e: Expression): Generator<Expression, void, void> {
    switch (e.kind) {
      case ExpressionKind.If:
        // The `then` arm is entered only from the condition, so what the condition computed is
        // still available there (upstream's `connectAdjacentBlocks`); the `else` arm is not.
        yield e.condition;
        yield e.ifTrue;
        clear();
        if (e.ifFalse !== null) yield e.ifFalse;
        clear();
        keys.set(e, null);
        return;
      case ExpressionKind.Loop:
        clear();
        yield e.body;
        clear();
        keys.set(e, null);
        return;
      case ExpressionKind.Block:
      case ExpressionKind.Region:
        for (const c of e.children) yield c;
        if (e.kind === ExpressionKind.Block) clear();
        keys.set(e, null);
        return;
      case ExpressionKind.Try:
      case ExpressionKind.TryTable:
        // A handler runs after a throw from anywhere in the body: nothing the
        // body computed is known to have run.
        clear();
        for (const c of childrenOf(e)) {
          yield c;
          clear();
        }
        keys.set(e, null);
        return;
    }

    const before = dupes.length;
    const beforeAdded = added.length;
    const own = shallowEffects(e);
    const all = mergeEffects(noEffects(), own);
    let childKeys: (string | null)[] | null = [];
    for (const c of childrenOf(e)) {
      yield c;
      const ce = effects.get(c);
      if (ce === undefined) childKeys = null;
      else mergeEffects(all, ce);
      const k = keys.get(c) ?? null;
      if (k === null) childKeys = null;
      else childKeys?.push(k);
    }
    effects.set(e, all);

    const keyable = childKeys !== null && !CONTROL.has(e.kind) &&
      isValType(e.type) && !_writesOrMoves(all);
    const key = keyable
      ? intern(`${e.kind}${shallowKey(e)}(${(childKeys as string[]).join(',')})`)
      : null;
    keys.set(e, key);

    if (key !== null && _isRelevant(e)) {
      const hit = available.get(key);
      if (hit !== undefined) {
        // A later occurrence: reused whole, so what was found INSIDE it is moot.
        for (const d of dupes.splice(before)) dupeOf.delete(d);
        // …and so are the first occurrences made inside it: replaced by a read,
        // their tees never run, and a later reuse would read an unset local.
        for (const k of added.splice(beforeAdded)) available.delete(k);
        dupeOf.set(e, hit.first);
        dupes.push(e);
      } else {
        available.set(key, { first: e, effects: all });
        added.push(key);
      }
    }
    // What this node does, it does after its operands: what it writes, no
    // later occurrence of what reads it may reuse.
    if (_mayInvalidate(own)) {
      for (const [k, a] of available) if (writesWhatItReads(own, a.effects)) available.delete(k);
    }
  };
  // Nesting option 2 (2026-11-30): the walk's steps are a generator, run by `visitChild` — its
  // recursive twin for the first levels (speed), the steps on their own stack past them.
  let visitDepth = 0;
  const visitChild = (e: Expression): void => {
    if (visitDepth >= RECURSIVE_LEVELS) {
      const open: Generator<Expression, void, void>[] = [visitSteps(e)];
      while (open.length > 0) {
        const step = open[open.length - 1]!.next();
        if (step.done) open.pop();
        else open.push(visitSteps(step.value));
      }
      return;
    }
    visitDepth++;
    try {
      visitRecursive(e);
    } finally {
      visitDepth--;
    }
  };
  // <recursive-twin cse> generated by scripts/nesting/twins.ts — do not edit
  const visitRecursive = (e: Expression): void => {
    switch (e.kind) {
      case ExpressionKind.If:
        // The `then` arm is entered only from the condition, so what the condition computed is
        // still available there (upstream's `connectAdjacentBlocks`); the `else` arm is not.
        visitChild(e.condition);
        visitChild(e.ifTrue);
        clear();
        if (e.ifFalse !== null) visitChild(e.ifFalse);
        clear();
        keys.set(e, null);
        return;
      case ExpressionKind.Loop:
        clear();
        visitChild(e.body);
        clear();
        keys.set(e, null);
        return;
      case ExpressionKind.Block:
      case ExpressionKind.Region:
        for (const c of e.children) visitChild(c);
        if (e.kind === ExpressionKind.Block) clear();
        keys.set(e, null);
        return;
      case ExpressionKind.Try:
      case ExpressionKind.TryTable:
        // A handler runs after a throw from anywhere in the body: nothing the
        // body computed is known to have run.
        clear();
        for (const c of childrenOf(e)) {
          visitChild(c);
          clear();
        }
        keys.set(e, null);
        return;
    }

    const before = dupes.length;
    const beforeAdded = added.length;
    const own = shallowEffects(e);
    const all = mergeEffects(noEffects(), own);
    let childKeys: (string | null)[] | null = [];
    for (const c of childrenOf(e)) {
      visitChild(c);
      const ce = effects.get(c);
      if (ce === undefined) childKeys = null;
      else mergeEffects(all, ce);
      const k = keys.get(c) ?? null;
      if (k === null) childKeys = null;
      else childKeys?.push(k);
    }
    effects.set(e, all);

    const keyable = childKeys !== null && !CONTROL.has(e.kind) &&
      isValType(e.type) && !_writesOrMoves(all);
    const key = keyable
      ? intern(`${e.kind}${shallowKey(e)}(${(childKeys as string[]).join(',')})`)
      : null;
    keys.set(e, key);

    if (key !== null && _isRelevant(e)) {
      const hit = available.get(key);
      if (hit !== undefined) {
        // A later occurrence: reused whole, so what was found INSIDE it is moot.
        for (const d of dupes.splice(before)) dupeOf.delete(d);
        // …and so are the first occurrences made inside it: replaced by a read,
        // their tees never run, and a later reuse would read an unset local.
        for (const k of added.splice(beforeAdded)) available.delete(k);
        dupeOf.set(e, hit.first);
        dupes.push(e);
      } else {
        available.set(key, { first: e, effects: all });
        added.push(key);
      }
    }
    // What this node does, it does after its operands: what it writes, no
    // later occurrence of what reads it may reuse.
    if (_mayInvalidate(own)) {
      for (const [k, a] of available) if (writesWhatItReads(own, a.effects)) available.delete(k);
    }
  };
  // </recursive-twin cse>
  visitChild(fn.body);
  if (dupeOf.size === 0) return;

  // Rewrite: each first that a later occurrence reuses becomes a tee of a
  // fresh local; each later occurrence, a read of it.
  const slot = new Map<Expression, number>();
  const newLocals: Local[] = [];
  for (const first of new Set(dupeOf.values())) {
    slot.set(first, fn.locals.length + newLocals.length);
    newLocals.push({ type: first.type as ValType });
  }
  // Bottom-up, each node looked up as it WAS — on an explicit stack (nesting option 2).
  const done = (e: Expression, r: Expression): Expression => {
    const s = slot.get(e);
    return s === undefined ? r : makeLocalTee(varIndex(s), r, e.type as ValType);
  };
  type Frame = { e: Expression; kids: Expression[]; out: Expression[] };
  const frame = (e: Expression): Frame => ({ e, kids: childrenOf(e, true), out: [] });
  const reuse = (e: Expression): Expression | undefined => {
    const first = dupeOf.get(e);
    return first === undefined
      ? undefined
      : makeLocalGet(varIndex(slot.get(first)!), first.type as ValType);
  };
  const stack: Frame[] = [frame(fn.body)];
  let body: Expression | undefined;
  while (body === undefined) {
    const top = stack[stack.length - 1]!;
    if (top.out.length < top.kids.length) {
      const c = top.kids[top.out.length]!;
      const read = reuse(c);
      if (read !== undefined) top.out.push(read);
      else stack.push(frame(c));
      continue;
    }
    stack.pop();
    let j = 0;
    const r = done(top.e, mapChildrenShallow(top.e, () => top.out[j++]!));
    const parent = stack[stack.length - 1];
    if (parent === undefined) body = r;
    else parent.out.push(r);
  }
  fn.body = body as typeof fn.body;
  fn.locals = [...fn.locals, ...newLocals];
}

/** Any effect beyond reading state and possibly trapping. */
function _writesOrMoves(e: Effects): boolean {
  return e.unknown || e.pop || e.calls || e.branches || e.localsWritten.size > 0 ||
    e.globalsWritten.size > 0 || e.writesMemory || e.writesTable || e.writesHeap;
}

/**
 * Whether code with effects `e` can make `writesWhatItReads(e, a)` true for some available `a`:
 * what that asks of the writer. An available entry never has `unknown` effects (`_writesOrMoves`
 * keeps it out), so a node that only traps, branches or pops removes nothing. Asking
 * `hasSideEffects` instead scanned every available entry at each load, a trap, which made a chain
 * of n loads n² (open-work 60, A1).
 */
function _mayInvalidate(e: Effects): boolean {
  return e.unknown || e.calls || e.localsWritten.size > 0 || e.globalsWritten.size > 0 ||
    e.writesMemory || e.writesTable || e.writesHeap;
}

/**
 * Whether a repeated expression is WORTH caching — upstream's `isRelevant`
 * (`WebAssembly/binaryen/src/passes/LocalCSE.cpp:344`), but for its size rule:
 *
 * - never a `local.get`: that is what CSE rewrites INTO;
 * - never a constant: it would undo constant propagation;
 * - size ≥ 2 at every level. Upstream asks size ≥ 3 when shrinking (two copies
 *   → 6 nodes, and a tee + get replacing one copy is then not a loss; "TODO:
 *   investigate size 2"). Measured here (open-work 31 step 18, divergence
 *   CS1): size 2 at -Oz saves the six real-compiler modules 320 bytes and the
 *   corpus 145, run speed unchanged — a repeated `(i32.load offset=N
 *   (local.get $sp))`, a debug build's frame reads, is the common case.
 *
 * (cmem/divergences.md C1: the port once had no such rule, and cached bare
 * reads and constants.)
 */
function _isRelevant(expr: Expression): boolean {
  if (expr.kind === ExpressionKind.LocalGet || expr.kind === ExpressionKind.Const) return false;
  // Size 2 or more: the node and at least one operand. Counting the whole subtree at every node
  // made a chain n deep n² (open-work 60, A1); one child is enough to know.
  let operand = false;
  visitChildren(expr, () => {
    operand = true;
  });
  return operand;
}

/** Levels the recursive twin walks before the steps take over. */
const RECURSIVE_LEVELS = 200;

/**
 * A node's direct children: in `visitChildren`' order, or (`mapped`) in `mapChildrenShallow`'s,
 * the order a rebuild hands them back in.
 */
function childrenOf(e: Expression, mapped = false): Expression[] {
  const kids: Expression[] = [];
  if (mapped) {
    mapChildrenShallow(e, (c) => {
      kids.push(c);
      return c;
    });
  } else visitChildren(e, (c) => kids.push(c));
  return kids;
}
