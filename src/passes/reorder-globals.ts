// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/ReorderGlobals.cpp, src/support/topological_sort.h (`minSort`)
// Copyright 2022, 2024 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module passes/reorder-globals
 *
 * ReorderGlobals (open-work 63, group 1, step 62; upstream's `reorder-globals`): the globals
 * sorted by how often `global.get` and `global.set` name them, the most used first, so that more
 * references take a one-byte index; each global still after the globals its initializer reads.
 *
 * Upstream's, kept: nothing is done below 128 globals (every index is one byte already); imports
 * first, then by count, ties in the original order; four sorts tried (counts all zero, which is
 * the original order where it is legal; the counts; each count plus its dependents' counts; plus
 * 0.095 of them) and the one whose `global.get`/`global.set` indices take the fewest LEB bytes
 * kept, the first on a tie. The `always` form (`reorder-globals-always`, upstream's test pass)
 * sorts at any size and costs index i as 1 + i/128.
 *
 * Here imported globals sit in `module.imports` among the other kinds: their places in it are
 * kept and filled in their new order (the import section's order is the index order).
 *
 * Upstream runs it in the global post passes after remove-unused-module-elements, from -O2 or
 * -Os; so does this.
 *
 * Reference: `WebAssembly/binaryen/src/passes/ReorderGlobals.cpp`
 *
 * @license Apache-2.0
 */

import { pushAll } from '../core/arrays.ts';
import { ExternalKind } from '../core/binary.ts';
import { ExpressionKind, type RegionExpr } from '../ir/expressions.ts';
import type { Global } from '../ir/ir.ts';
import type { WasmModule } from '../ir/module.ts';
import { walkExpression } from '../ir/walk.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';

/** Upstream's factor for a dependent's count in the fourth sort. */
const EXPONENTIAL_FACTOR = 0.095;

/** Sorts the globals by use count, subject to their initializers' dependencies. */
export class ReorderGlobalsPass implements Pass {
  readonly name: string = 'ReorderGlobals';
  readonly description: string =
    'Sort globals by use count (most used first) after the globals they depend on.';
  readonly requiresNonNullableLocalFixups = false;
  protected readonly always: boolean = false;

  run(module: WasmModule, _options: PassOptions): void {
    // Upstream's index space: imported globals, then defined ones.
    const importAt: number[] = [];
    const all: Global[] = [];
    module.imports.forEach((imp, i) => {
      if (imp.kind === ExternalKind.Global) {
        importAt.push(i);
        all.push(imp.global);
      }
    });
    const imported = all.length;
    pushAll(all, module.globals);
    const n = all.length;
    if (n < 128 && !this.always) return;

    const index = new Map<string, number>();
    all.forEach((g, i) => index.set(g.name, i));
    // A reference by index would name another global once moved: leave such a module as it is.
    let byIndex = false;
    const counts = new Array<number>(n).fill(0);
    const count = (r: RegionExpr | undefined): void => {
      if (r === undefined) return;
      walkExpression(r, (e) => {
        if (e.kind !== ExpressionKind.GlobalGet && e.kind !== ExpressionKind.GlobalSet) return;
        const i = e.var.kind === 'name' ? index.get(e.var.name) : undefined;
        if (i === undefined) byIndex = true;
        else counts[i]!++;
      });
    };
    for (const fn of module.functions) count(fn.body);
    for (const g of module.globals) count(g.init);
    for (const t of module.tables) count(t.init);
    for (const seg of module.elements) {
      count(seg.offset);
      seg.elemExprs.forEach(count);
    }
    for (const seg of module.dataSegments) count(seg.offset);
    if (byIndex) return;

    // From each global to the globals whose initializers read it.
    const deps: number[][] = Array.from({ length: n }, () => []);
    for (let i = imported; i < n; i++) {
      const reads = new Set<number>();
      walkExpression(all[i]!.init!, (e) => {
        if (e.kind === ExpressionKind.GlobalGet && e.var.kind === 'name') {
          reads.add(index.get(e.var.name)!);
        }
      });
      for (const r of reads) deps[r]!.push(i);
    }

    const options: { sort: number[]; size: number }[] = [];
    const addOption = (custom: readonly number[]): void => {
      const sort = minSort(deps, (a, b) => {
        // Imports always first.
        const ai = a < imported, bi = b < imported;
        if (ai !== bi) return ai;
        // Higher counts first, ties in the original order.
        if (custom[a] !== custom[b]) return custom[a]! > custom[b]!;
        return a < b;
      });
      options.push({ sort, size: this.computeSize(sort, counts) });
    };
    // The original order where the dependencies allow it, first: preferred on a tie.
    addOption(new Array<number>(n).fill(0));
    addOption(counts);
    // Less greedy: each count plus its dependents', simply and exponentially decreasing.
    const sumCounts = new Array<number>(n).fill(0);
    const expCounts = new Array<number>(n).fill(0);
    const sorted = minSort(deps, (a, b) => a < b);
    for (let k = sorted.length - 1; k >= 0; k--) {
      const g = sorted[k]!;
      sumCounts[g] = expCounts[g] = counts[g]!;
      for (const d of deps[g]!) {
        sumCounts[g] += sumCounts[d]!;
        expCounts[g] += EXPONENTIAL_FACTOR * expCounts[d]!;
      }
    }
    addOption(sumCounts);
    addOption(expCounts);

    let best = options[0]!;
    for (const o of options) if (o.size < best.size) best = o;

    const order = best.sort.map((i) => all[i]!);
    // Imports sort first, so the first `imported` of the order are the imported globals: each
    // import (its module and field with it) goes to the next global-import place.
    const imports = importAt.map((at) => module.imports[at]!);
    importAt.forEach((at, k) => {
      module.imports[at] = imports[best.sort[k]!]!;
    });
    module.globals = order.slice(imported);
  }

  /** The LEB bytes the references take in this order (the `always` form: a smooth estimate). */
  protected computeSize(sort: readonly number[], counts: readonly number[]): number {
    let total = 0;
    if (this.always) {
      for (let i = 0; i < sort.length; i++) total += counts[sort[i]!]! * (1 + i / 128);
      return total;
    }
    let bytes = 0;
    let next = 0;
    for (let i = 0; i < sort.length; i++) {
      if (i === next) {
        bytes++;
        next = 2 ** (7 * bytes);
      }
      total += counts[sort[i]!]! * bytes;
    }
    return total;
  }
}

/** Upstream's test form: sorts at any number of globals. */
export class ReorderGlobalsAlwaysPass extends ReorderGlobalsPass {
  override readonly name: string = 'ReorderGlobalsAlways';
  override readonly description: string =
    "Sort globals by use count at any number of globals (upstream's test form).";
  protected override readonly always: boolean = true;
}

registerPass(ReorderGlobalsPass);
registerPass(ReorderGlobalsAlwaysPass);

/**
 * The topological order of `graph` (edges to the vertices that must come later) that is least
 * under `before` at each place: Kahn's algorithm taking the least available vertex each time, as
 * upstream's `TopologicalSort::minSort`. `before` is a strict total order.
 */
export function minSort(
  graph: readonly (readonly number[])[],
  before: (a: number, b: number) => boolean,
): number[] {
  const indegree = new Array<number>(graph.length).fill(0);
  for (const out of graph) for (const c of out) indegree[c]!++;
  const heap: number[] = [];
  const push = (v: number): void => {
    heap.push(v);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!before(heap[i]!, heap[p]!)) break;
      [heap[i], heap[p]] = [heap[p]!, heap[i]!];
      i = p;
    }
  };
  const pop = (): number => {
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heap.length && before(heap[l]!, heap[m]!)) m = l;
        if (r < heap.length && before(heap[r]!, heap[m]!)) m = r;
        if (m === i) break;
        [heap[i], heap[m]] = [heap[m]!, heap[i]!];
        i = m;
      }
    }
    return top;
  };
  graph.forEach((_, v) => {
    if (indegree[v] === 0) push(v);
  });
  const out: number[] = [];
  while (heap.length > 0) {
    const v = pop();
    out.push(v);
    for (const c of graph[v]!) if (--indegree[c]! === 0) push(c);
  }
  if (out.length !== graph.length) {
    throw new Error('reorder-globals: a cycle among global initializers');
  }
  return out;
}
