// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/ReorderLocals.cpp
// Copyright 2016 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module passes/reorder-locals
 *
 * ReorderLocals (open-work 31 step 42; upstream's reorder-locals): a function's declared locals
 * sorted by how often the body names them, most first, ties by which the body names first (in
 * post-order, as upstream's walker meets them); a local the body never names is dropped. The
 * parameters stay where they are.
 *
 * Then, stably, grouped by type, the types in the order the sort first meets them: upstream's
 * binary writer lays its locals out so (each type one run of the declaration vector), and ours
 * writes them as they stand, merging only neighbours — so the grouping is done here, where the
 * optimizer's output alone takes it and `wat2wasm`'s byte-for-byte output is untouched.
 *
 * Reference: `WebAssembly/binaryen/src/passes/ReorderLocals.cpp`,
 * `src/wasm/wasm-stack.cpp` (`mapLocalsAndEmitHeader`)
 *
 * @license Apache-2.0
 */

import { type Expression, ExpressionKind } from '../ir/expressions.ts';
import { requireIndex, valueTypeEquals, varIndex } from '../ir/ir.ts';
import type { WasmFunction, WasmModule } from '../ir/module.ts';
import { mapExpression, visitChildren } from '../ir/walk.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';

/** Sorts each function's locals by use, then groups them by type. */
export class ReorderLocalsPass implements Pass {
  readonly name = 'ReorderLocals';
  readonly description = 'Sort locals by how often they are used, then group them by type.';
  // Renumbering and dropping unnamed locals cannot affect validation (upstream: the same).
  readonly requiresNonNullableLocalFixups = false;

  run(module: WasmModule, _options: PassOptions): void {
    for (const fn of module.functions) reorderLocals(fn);
  }
}

registerPass(ReorderLocalsPass);

/** Reorders one function's locals; whether anything moved. */
export function reorderLocals(fn: WasmFunction): boolean {
  const numParams = fn.sig.params.length;
  const num = fn.locals.length;
  if (num === numParams) return false;
  const counts = new Uint32Array(num);
  const firstUse = new Uint32Array(num); // 0: not yet seen
  let next = 1;
  // Post-order on an explicit stack: a node's children, then the node.
  const work: [Expression, boolean][] = [[fn.body, false]];
  const kids: Expression[] = [];
  while (work.length > 0) {
    const [e, done] = work.pop()!;
    if (!done) {
      work.push([e, true]);
      kids.length = 0;
      visitChildren(e, (c) => kids.push(c));
      for (let k = kids.length - 1; k >= 0; k--) work.push([kids[k]!, false]);
      continue;
    }
    if (
      e.kind === ExpressionKind.LocalGet || e.kind === ExpressionKind.LocalSet ||
      e.kind === ExpressionKind.LocalTee
    ) {
      const i = requireIndex(e.var, 'local index');
      if (i < 0 || i >= num) continue;
      counts[i]!++;
      if (firstUse[i] === 0) firstUse[i] = next++;
    }
  }

  const vars: number[] = [];
  for (let i = numParams; i < num; i++) if (counts[i]! > 0) vars.push(i);
  vars.sort((a, b) => counts[b]! - counts[a]! || firstUse[a]! - firstUse[b]!);
  // Stably by type, each type where the sort first meets it.
  const groups: number[][] = [];
  for (const i of vars) {
    const t = fn.locals[i]!.type;
    const g = groups.find((x) => valueTypeEquals(fn.locals[x[0]!]!.type, t));
    if (g !== undefined) g.push(i);
    else groups.push([i]);
  }
  const order = groups.flat();

  const oldToNew = new Int32Array(num).fill(-1);
  for (let i = 0; i < numParams; i++) oldToNew[i] = i;
  order.forEach((old, k) => {
    oldToNew[old] = numParams + k;
  });
  let moved = order.length !== num - numParams;
  for (let i = numParams; i < num && !moved; i++) if (oldToNew[i] !== i) moved = true;
  if (!moved) return false;

  const locals = fn.locals.slice(0, numParams);
  for (const old of order) locals.push(fn.locals[old]!);
  fn.locals = locals;
  fn.body = mapExpression(fn.body, (e) => {
    if (
      e.kind === ExpressionKind.LocalGet || e.kind === ExpressionKind.LocalSet ||
      e.kind === ExpressionKind.LocalTee
    ) {
      const i = requireIndex(e.var, 'local index');
      if (i >= numParams && i < num && oldToNew[i] !== i) {
        return { ...e, var: varIndex(oldToNew[i]!) };
      }
    }
    return e;
  });
  return true;
}
