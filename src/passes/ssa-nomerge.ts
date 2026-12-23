// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/SSAify.cpp
// Copyright 2016 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module passes/ssa-nomerge
 *
 * SSANoMerge (open-work 31, step 16; upstream's ssa-nomerge): a local the compiler REUSES for
 * several values becomes one local per value, where no read can see two of them:
 *
 *     (local.set $x …) (call $f (local.get $x))  (local.set $x …) (call $g (local.get $x))
 *  →  (local.set $x …) (call $f (local.get $x))  (local.set $y …) (call $g (local.get $y))
 *
 * CoalesceLocals then assigns the locals afresh, by liveness alone. Zig's debug output reuses a
 * local across panic checks, so `(call $panic (local.get 7))` and `(call $panic (local.get 8))`
 * hold the same value in different locals, and CodeFolding cannot fold them; re-assigned, they
 * become one tail.
 *
 * Upstream's rule, on the reaching definitions (`local-graph.ts`): a set of a local with more
 * than one definition gets a fresh local unless one of its readers may also read another
 * definition (a MERGE, which needs the old local to join them); a read whose only definition is a
 * renamed set reads the fresh local. A local already in SSA form (one set, no read of the entry
 * value) is left as it is. Not done: upstream's zeroing of a read that only the entry value of a
 * declared local reaches (the constant passes see it already).
 *
 * Left alone, as MergeLocals leaves them (`merge-locals.ts`): a function with `try` /
 * `try_table`. Also left alone: a function whose reaching-definitions bitsets would pass
 * {@link LOCAL_GRAPH_MAX_WORDS} (quadratic in the function; upstream has no such limit and is
 * quadratic there too: 12 s on 3,000 `if`s at -O3, measured with wasm-opt 133). Also left alone:
 * a function that would hold more locals than CoalesceLocals colours
 * ({@link COALESCE_MAX_REFERENCED_LOCALS}), whose new locals nothing would take back.
 *
 * Reference: `WebAssembly/binaryen/src/passes/SSAify.cpp`
 *
 * @license Apache-2.0
 */

import { type Expression, ExpressionKind } from '../ir/expressions.ts';
import { requireIndex, type Var, varIndex } from '../ir/ir.ts';
import type { WasmFunction, WasmModule } from '../ir/module.ts';
import { mapChildrenShallow, visitChildren, walkExpression } from '../ir/walk.ts';
import { ENTRY, LOCAL_GRAPH_MAX_WORDS, localGraphSummary } from './local-graph.ts';
import { COALESCE_MAX_REFERENCED_LOCALS } from './coalesce-locals.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';

/** Gives each value of a reused local its own local, where no read merges two of them. */
export class SSANoMergePass implements Pass {
  readonly name = 'SSANoMerge';
  readonly description =
    'Give each value of a reused local its own local, where no read can see two of them.';
  // A set and its reads move to a new local: a non-nullable one must still be set there.
  readonly requiresNonNullableLocalFixups = true;

  run(module: WasmModule, _options: PassOptions): void {
    // No catch-all, as MergeLocals beside it (open-work 52 (c), 2026-10-28): it hid real bugs.
    for (const fn of module.functions) ssaNoMerge(fn);
  }
}

registerPass(SSANoMergePass);

/** Renames in one function; whether anything moved. */
export function ssaNoMerge(fn: WasmFunction): boolean {
  let unsupported = false;
  const setsOf = new Map<number, Expression[]>(); // local → its sets / tees
  // A node in two places in the tree (a copied constant tree can hold a read) is renamed in both:
  // its local is left as it is (as ConstantPropagation leaves a set the CFG met twice).
  const seen = new Set<Expression>();
  const shared = new Set<number>();
  // Pre-order on an explicit stack (nesting option 2, 2026-11-30: recursing, it held ~3,040
  // nested blocks on V8 at -O3): each node, then its children in order. A `try` ends the scan —
  // the pass gives up on the function — so what follows it is never needed.
  const work: Expression[] = [fn.body];
  const kids: Expression[] = [];
  while (work.length > 0 && !unsupported) {
    const e = work.pop()!;
    if (e.kind === ExpressionKind.Try || e.kind === ExpressionKind.TryTable) unsupported = true;
    if (
      e.kind === ExpressionKind.LocalSet || e.kind === ExpressionKind.LocalTee ||
      e.kind === ExpressionKind.LocalGet
    ) {
      const i = requireIndex(e.var, 'local index');
      if (seen.has(e)) shared.add(i);
      seen.add(e);
      if (e.kind !== ExpressionKind.LocalGet) {
        const list = setsOf.get(i) ?? [];
        list.push(e);
        setsOf.set(i, list);
      }
    }
    kids.length = 0;
    visitChildren(e, (c) => kids.push(c));
    for (let k = kids.length - 1; k >= 0; k--) work.push(kids[k]!);
  }
  if (unsupported) return false;

  const graph = localGraphSummary(fn, LOCAL_GRAPH_MAX_WORDS);
  if (graph === undefined) return false;
  const { reads, merged } = graph;
  const readsEntry = new Set<number>();
  // A read the graph has no answer for (no path reaches it) would keep the old local while its
  // set moved: its local is left as it is.
  const unknown = new Set<number>();
  // Every read in the body, through `walkExpression` (no host frame per level, nesting option 2).
  walkExpression(fn.body, (e) => {
    if (e.kind === ExpressionKind.LocalGet) {
      const i = requireIndex(e.var, 'local index');
      const r = reads.get(e);
      if (r === undefined) unknown.add(i);
      else if (r.entry) readsEntry.add(i);
    }
  });

  const toRename: [Expression, number][] = []; // set / tee → the local it comes from
  for (const [local, sets] of setsOf) {
    if (unknown.has(local) || shared.has(local)) continue;
    if (sets.length === 1 && !readsEntry.has(local)) continue; // already SSA
    for (const s of sets) if (!merged.has(s)) toRename.push([s, local]);
  }
  if (toRename.length === 0) return false;
  // Past the count CoalesceLocals colours, the new locals would stay (it leaves such a function
  // as it is), and every pass after this one pays for them: SimplifyLocals and LocalCSE were
  // quadratic in them (22,000 sets of one local, -O3: more than 100 s).
  if (fn.locals.length + toRename.length > COALESCE_MAX_REFERENCED_LOCALS) return false;
  // Numbered in the order the sets end in the body (post-order), as upstream's `FindAll` lists
  // them (open-work 31 step 40): CoalesceLocals' colouring follows the numbers, and grouped by
  // the old local they left 98 corpus bytes to upstream's order.
  const rank = _postOrder(fn.body);
  toRename.sort((a, b) => rank.get(a[0])! - rank.get(b[0])!);
  const renamed = new Map<Expression, Var>(); // set / tee → its fresh local
  for (const [s, local] of toRename) {
    fn.locals.push({ type: fn.locals[local]!.type });
    renamed.set(s, varIndex(fn.locals.length - 1));
  }

  const moved = new Map<Expression, Var>(); // read → the fresh local of its one definition
  for (const [g, r] of reads) {
    if (r.count !== 1) continue;
    const d = r.only;
    const v = d === ENTRY || d === undefined ? undefined : renamed.get(d);
    if (v !== undefined) moved.set(g, v);
  }

  // Bottom-up on an explicit stack (nesting option 2, 2026-11-30): each node rebuilt from its
  // rewritten children, then given its fresh local — looked up by the ORIGINAL node, which is
  // why this keeps the node it started from (`mapExpression` hands over the rebuilt one).
  type Frame = { e: Expression; kids: Expression[]; out: Expression[] };
  const frame = (e: Expression): Frame => {
    const kids: Expression[] = [];
    mapChildrenShallow(e, (c) => {
      kids.push(c);
      return c;
    });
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
    const r = mapChildrenShallow(top.e, () => top.out[j++]!);
    const v = renamed.get(top.e) ?? moved.get(top.e);
    const done = v === undefined ? r : { ...r, var: v } as Expression;
    const parent = stack[stack.length - 1];
    if (parent === undefined) {
      fn.body = done as typeof fn.body;
      return true;
    }
    parent.out.push(done);
  }
}

/** Each node's place when the tree is walked children first, on an explicit stack. */
function _postOrder(root: Expression): Map<Expression, number> {
  const rank = new Map<Expression, number>();
  const work: [Expression, boolean][] = [[root, false]];
  const kids: Expression[] = [];
  while (work.length > 0) {
    const [e, done] = work.pop()!;
    if (done) {
      rank.set(e, rank.size);
      continue;
    }
    work.push([e, true]);
    kids.length = 0;
    visitChildren(e, (c) => kids.push(c));
    for (let k = kids.length - 1; k >= 0; k--) work.push([kids[k]!, false]);
  }
  return rank;
}
