// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/MergeLocals.cpp
// Copyright 2016 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module passes/merge-locals
 *
 * MergeLocals (open-work 31, steps 15 and 60; upstream's merge-locals): a copy `local.set $b
 * (local.get $a)` ends the conflict between `$a` and `$b` when the reads after it use one of them:
 *
 *     (local.set $b (local.get $a))  …  (i32.ne (local.get $b) (local.get $a))
 *  →  (local.set $b (local.get $a))  …  (i32.ne (local.get $b) (local.get $b))
 *
 * OptimizeInstructions then folds the comparison, and CoalesceLocals may give the two one slot. A
 * local a compiler reuses for several values (Zig's debug output does) hides this from every pass
 * that sees a local as one value; the reaching definitions (`local-graph.ts`) see each read on its
 * own.
 *
 * Upstream's method, step for step (step 60; step 15 had only the second way, read by read). Each
 * copy is instrumented as `(local.set $b (local.tee $a (local.get $a)))`, so the copy point is a
 * definition of `$a` too (the "trivial" set). Then, per copy: when every read the trivial set
 * reaches is reached by it alone, those reads of `$a` read `$b`; failing that, when `$a` is still
 * read after the copy and every read the copy reaches is reached by it alone, those reads of `$b`
 * read `$a` ("this extends $y's live range, but if it removes the conflict between $x and $y, it
 * may be worth it"). A second graph checks each moved read is reached by the one definition it
 * now relies on, the copy or the trivial set; when one is not, all of that copy's moves are
 * undone. The instrumentation comes out last.
 *
 * Left alone, as Local2Stack leaves them (`stack-ir.ts`): a function with `try` / `try_table`. A
 * copy between locals of different types is not one.
 *
 * Reference: `WebAssembly/binaryen/src/passes/MergeLocals.cpp`
 *
 * @license Apache-2.0
 */

import {
  type Expression,
  ExpressionKind,
  type LocalGetExpr,
  type LocalSetExpr,
  type LocalTeeExpr,
  makeLocalGet,
  makeLocalTee,
} from '../ir/expressions.ts';
import { requireIndex, type ValueType, valueTypeEquals } from '../ir/ir.ts';
import type { WasmFunction, WasmModule } from '../ir/module.ts';
import { mapExpression, visitChildren, walkExpression } from '../ir/walk.ts';
import { LOCAL_GRAPH_MAX_WORDS, localGraphSummary } from './local-graph.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';

/** Redirects reads of a copied local to the original, where it still holds the value. */
export class MergeLocalsPass implements Pass {
  readonly name = 'MergeLocals';
  readonly description =
    'Read the original local instead of its copy, where the original still holds the value.';
  // A read moves to another local: a non-nullable one must still be structurally set there.
  readonly requiresNonNullableLocalFixups = true;

  run(module: WasmModule, _options: PassOptions): void {
    // No catch-all: an untyped node or an unresolvable branch is a bug in whatever made the
    // function, and CoalesceLocals, which reads the same CFG, already says so. 🔧 Every exception
    // was swallowed and the function skipped, so a real bug here showed only as lost size, and an
    // earlier pass's broken label surfaced only at the writer (open-work 52 (c), 2026-10-28).
    for (const fn of module.functions) mergeLocals(fn);
  }
}

registerPass(MergeLocalsPass);

const localOf = (e: LocalGetExpr | LocalSetExpr | LocalTeeExpr) =>
  requireIndex(e.var, 'local index');

/** A copy's number, on its set (or tee) and on the tee of its source it is instrumented with. */
const COPY = Symbol('merge-locals copy');
const TRIVIAL = Symbol('merge-locals trivial');
/** On a read that moved: its copy's number and the local it read before. */
const MOVED = Symbol('merge-locals moved');
type Marked = { [COPY]?: number; [TRIVIAL]?: number; [MOVED]?: { k: number; from: LocalGetExpr } };
const marks = (e: Expression) => e as unknown as Marked;

/** Merges in one function; whether a read moved. */
export function mergeLocals(fn: WasmFunction): boolean {
  let unsupported = false;
  // Any `try` anywhere: a worklist, not the host stack (nesting option 2, 2026-11-30).
  const work: Expression[] = [fn.body];
  while (work.length > 0 && !unsupported) {
    const e = work.pop()!;
    if (e.kind === ExpressionKind.Try || e.kind === ExpressionKind.TryTable) unsupported = true;
    else visitChildren(e, (c) => work.push(c));
  }
  if (unsupported) return false;

  // The copies: a set / tee of $x whose value reads another $y of the same type, each
  // instrumented as upstream's: `(local.set $x (local.tee $y (local.get $y)))`, so the copy point
  // is a definition of $y too (the "trivial" set).
  const tracked = new Set<number>(); // the graphs follow only the locals copies touch
  let copies = 0;
  fn.body = mapExpression(fn.body, (e) => {
    if (
      (e.kind !== ExpressionKind.LocalSet && e.kind !== ExpressionKind.LocalTee) ||
      e.value.kind !== ExpressionKind.LocalGet
    ) return e;
    const y = localOf(e.value), x = localOf(e);
    const type = fn.locals[y]!.type;
    if (x === y || !valueTypeEquals(type, fn.locals[x]!.type)) return e;
    const k = copies++;
    tracked.add(x).add(y);
    const trivial = makeLocalTee(e.value.var, e.value, type);
    marks(trivial)[TRIVIAL] = k;
    const copy = { ...e, value: trivial } as Expression;
    marks(copy)[COPY] = k;
    return copy;
  });
  if (copies === 0) return false;

  const nodes = () => {
    const copy: Expression[] = [], trivial: Expression[] = [];
    const moved = new Map<number, Expression[]>();
    walkExpression(fn.body, (e) => {
      const m = marks(e);
      if (m[COPY] !== undefined) copy[m[COPY]] = e;
      if (m[TRIVIAL] !== undefined) trivial[m[TRIVIAL]] = e;
      if (m[MOVED] !== undefined) moved.set(m[MOVED].k, [...(moved.get(m[MOVED].k) ?? []), e]);
    });
    return { copy, trivial, moved };
  };

  // Per copy, upstream's choice. Its source's reads that only the trivial set reaches read the
  // copy instead, when every read the trivial set reaches is reached by it alone. Failing that,
  // when the source is still read after the copy, the copy's reads that only it reaches read the
  // source, when every read the copy reaches is reached by it alone ("this extends $y's live
  // range, but if it removes the conflict between $x and $y, it may be worth it").
  const first = localGraphSummary(fn, LOCAL_GRAPH_MAX_WORDS, tracked);
  if (first === undefined) return finish(fn, new Set()); // past the bitsets' budget: unchanged
  const pre = nodes();
  const toCopy = new Map<Expression, number>(); // trivial / copy node → its copy's number
  for (let k = 0; k < copies; k++) {
    const trivial = pre.trivial[k]!, copy = pre.copy[k]!;
    const influences = (s: Expression) => (first.sole.get(s) ?? 0) > 0 || first.merged.has(s);
    if (!influences(trivial)) continue;
    if (!first.merged.has(trivial)) toCopy.set(trivial, k);
    else if (!first.merged.has(copy) && influences(copy)) toCopy.set(copy, k);
  }
  const target = new Map<
    Expression,
    { k: number; to: LocalGetExpr | LocalSetExpr | LocalTeeExpr }
  >();
  for (const [get, r] of first.reads) {
    const k = r.count === 1 && r.only !== undefined ? toCopy.get(r.only as Expression) : undefined;
    if (k === undefined) continue;
    // Reached by the trivial set: read the copy's local; by the copy: read the source's.
    const to = r.only === pre.trivial[k]
      ? pre.copy[k] as LocalSetExpr
      : (pre.trivial[k] as LocalTeeExpr).value as LocalGetExpr;
    target.set(get, { k, to });
  }
  if (target.size === 0) return finish(fn, new Set());
  fn.body = mapExpression(fn.body, (e) => {
    const t = target.get(e);
    if (t === undefined) return e;
    const r = makeLocalGet(t.to.var, fn.locals[localOf(t.to)]!.type);
    marks(r)[MOVED] = { k: t.k, from: e as LocalGetExpr };
    return r;
  });

  // A second graph: a copy's moves stand only if each moved read is reached by the one definition
  // it was moved to rely on; otherwise all of that copy's moves are undone, as upstream's.
  const second = localGraphSummary(fn, LOCAL_GRAPH_MAX_WORDS, tracked);
  const post = nodes();
  const failed = new Set<number>();
  for (const [k, reads] of post.moved) {
    // Moved to the copy's local: the copy reaches it; to the source's: the trivial set does.
    const wanted = toCopy.has(pre.trivial[k]!) ? post.copy[k] : post.trivial[k];
    for (const r of reads) {
      const d = second?.reads.get(r);
      if (d === undefined || d.count !== 1 || d.only !== wanted) failed.add(k);
    }
  }
  return finish(fn, failed);
}

/** Undoes the failed copies' moves and takes the instrumentation out; whether a read moved. */
function finish(fn: WasmFunction, failed: ReadonlySet<number>): boolean {
  let moved = false;
  fn.body = mapExpression(fn.body, (e) => {
    const m = marks(e);
    if (m[MOVED] !== undefined) {
      if (failed.has(m[MOVED].k)) return m[MOVED].from;
      moved = true;
      return makeLocalGet((e as LocalGetExpr).var, (e as LocalGetExpr).type as ValueType);
    }
    if (m[TRIVIAL] !== undefined) return (e as LocalTeeExpr).value;
    if (m[COPY] !== undefined) {
      const plain = { ...e } as Expression;
      delete marks(plain)[COPY];
      return plain;
    }
    return e;
  });
  return moved;
}
