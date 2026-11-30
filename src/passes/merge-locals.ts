// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/MergeLocals.cpp
// Copyright 2016 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module passes/merge-locals
 *
 * MergeLocals (open-work 31, step 15; upstream's merge-locals): after a copy
 * `local.set $b (local.get $a)`, a read of `$b` that only the copy can feed reads `$a` instead,
 * wherever `$a` still holds the value it had at the copy:
 *
 *     (local.set $b (local.get $a))  …  (i32.ne (local.get $b) (local.get $a))
 *  →  (local.set $b (local.get $a))  …  (i32.ne (local.get $a) (local.get $a))
 *
 * OptimizeInstructions then folds the comparison, and a copy left with no reader is CoalesceLocals'
 * to drop. A local a compiler reuses for several values (Zig's debug output does) hides this from
 * every pass that sees a local as one value; the reaching definitions (`local-graph.ts`) see each
 * read on its own.
 *
 * Upstream's method, kept: the copy is instrumented as `(local.set $b (local.tee $a (local.get
 * $a)))`, so the copy point is a definition of `$a`; each candidate read is rewritten to `$a`; and
 * a second graph keeps a rewrite only where the copy's tee is the read's ONLY reaching definition
 * — no write of `$a` on any path between. A rewrite changes a read, never what a read can reach,
 * so each is judged on its own (upstream undoes all of a copy's rewrites when one fails: measured,
 * six modules the same, corpus +3 bytes). Not done: upstream's reverse direction (reads of `$a`
 * after the copy read `$b`).
 *
 * Left alone, as Local2Stack leaves them (`stack-ir.ts`): a function with `try` / `try_table`. A
 * copy between locals of different types is not one.
 *
 * Reference: `WebAssembly/binaryen/src/passes/MergeLocals.cpp`
 *
 * @license MIT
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
import { requireIndex, valueTypeEquals } from '../ir/ir.ts';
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

  // The copies: a set / tee of $b whose value reads another $a of the same type. The read inside
  // it is a leaf, kept by identity through mapExpression, so it names the copy across rewrites.
  const copyOf = new Map<Expression, LocalGetExpr>(); // copy set / tee → its read of $a
  // Through `walkExpression`: the same pre-order, deep-safe (nesting option 2, 2026-11-30).
  walkExpression(fn.body, (e) => {
    if (
      (e.kind === ExpressionKind.LocalSet || e.kind === ExpressionKind.LocalTee) &&
      e.value.kind === ExpressionKind.LocalGet
    ) {
      const a = localOf(e.value), b = localOf(e);
      if (a !== b && valueTypeEquals(fn.locals[a]!.type, fn.locals[b]!.type)) {
        copyOf.set(e, e.value);
      }
    }
  });
  if (copyOf.size === 0) return false;

  // The candidates: a read whose only reaching definition is a copy. A copy's own read stays a
  // read of what it copies (a chain of copies is the next round's).
  const inner = new Set<Expression>(copyOf.values());
  const tracked = new Set<number>(); // the graphs follow only the locals copies touch
  for (const [c, g] of copyOf) tracked.add(localOf(c as LocalSetExpr)).add(localOf(g));
  const source = new Map<Expression, LocalGetExpr>(); // candidate read → the copy's read of $a
  const first = localGraphSummary(fn, LOCAL_GRAPH_MAX_WORDS, tracked);
  if (first === undefined) return false; // past the bitsets' budget: the function is left as it is
  for (const [get, r] of first.reads) {
    if (r.count !== 1 || inner.has(get)) continue;
    const from = r.only === undefined ? undefined : copyOf.get(r.only as Expression);
    if (from !== undefined) source.set(get, from);
  }
  if (source.size === 0) return false;

  // Rewrite each candidate to read $a, and instrument each copy it relies on with a tee of $a.
  const used = new Set(source.values());
  const tees = new Map<LocalGetExpr, Expression>(); // copy's read of $a → its tee
  const moved = new Map<Expression, [Expression, LocalGetExpr]>(); // new read → [old read, source]
  fn.body = mapExpression(fn.body, (e) => {
    const from = source.get(e);
    if (from !== undefined) {
      const r = makeLocalGet(from.var, fn.locals[localOf(from)]!.type);
      moved.set(r, [e, from]);
      return r;
    }
    if (
      (e.kind === ExpressionKind.LocalSet || e.kind === ExpressionKind.LocalTee) &&
      e.value.kind === ExpressionKind.LocalGet && used.has(e.value)
    ) {
      const t = makeLocalTee(e.value.var, e.value, fn.locals[localOf(e.value)]!.type);
      tees.set(e.value, t);
      return { ...e, value: t };
    }
    return e;
  });

  // A rewrite stands where the copy's tee is all that reaches it; then the tees come out.
  const second = localGraphSummary(fn, LOCAL_GRAPH_MAX_WORDS, tracked);
  const keep = new Set<Expression>();
  for (const [r, [, from]] of moved) {
    const d = second?.reads.get(r);
    const t = tees.get(from);
    if (d !== undefined && d.count === 1 && t !== undefined && d.only === t) keep.add(r);
  }
  fn.body = mapExpression(fn.body, (e) => {
    const m = moved.get(e);
    if (m !== undefined) return keep.has(e) ? e : m[0];
    // A tee of the local it reads is ours. 🔧 Matching the read alone also took out a copy that
    // is itself a tee: bottom-up, the copy's value is that read again once its tee is gone, and a
    // read of $b the second graph refused was left reading a local nothing wrote (spec
    // float_exprs, `f32.epsilon` 0 at -O3 / -Oz).
    if (
      e.kind === ExpressionKind.LocalTee && e.value.kind === ExpressionKind.LocalGet &&
      tees.has(e.value) && localOf(e) === localOf(e.value)
    ) return e.value;
    return e;
  });
  return keep.size > 0;
}
