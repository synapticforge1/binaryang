// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: test/gtest/wto.cpp (version_134)
// Copyright 2026 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0
//
// Upstream's tests of the Weak Topological Ordering and its worklist, test for test (open-work
// 31 step 31, stage 2): `src/passes/wto.ts`. A WTO prints as upstream's do: `0 1 (2 3 (4 5) 6) 7`.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import {
  NO_INDEX,
  weakTopologicalOrdering,
  type WTOBlock,
  WTOWorklist,
} from '../../../src/passes/wto.ts';

interface TestBlock extends WTOBlock {
  in: TestBlock[];
  out: TestBlock[];
  id: number;
}

class TestCFG {
  blocks: TestBlock[] = [];
  loopTops: TestBlock[] = [];
  constructor(n: number) {
    for (let i = 0; i < n; i++) {
      this.blocks.push({ in: [], out: [], index: i, inQueue: false, id: i });
    }
  }
  addEdge(u: number, v: number): void {
    this.blocks[u]!.out.push(this.blocks[v]!);
    this.blocks[v]!.in.push(this.blocks[u]!);
    if (u >= v) this.loopTops.push(this.blocks[v]!);
  }
}

/** The WTO as upstream's tests print it, after checking Bourdoncle's invariants. */
function getWTO(cfg: TestCFG): string {
  const entries = weakTopologicalOrdering(cfg.blocks);
  // Rebuild the nesting: each cycle's end marker closes back to its head's entry.
  type Elem = number | Elem[];
  const stack: [number, Elem][] = [];
  entries.forEach((entry, pc) => {
    if (entry.cycleTarget === NO_INDEX) {
      stack.push([pc, entry.block.id as number]);
      return;
    }
    expect(entry.block).toBe(entries[entry.cycleTarget]!.block);
    let start = stack.length;
    while (stack[start - 1]![0] !== entry.cycleTarget) --start;
    const cycle = stack.slice(start - 1).map(([, e]) => e);
    stack.length = start - 1;
    stack.push([NO_INDEX, cycle]);
  });
  const list = stack.map(([, e]) => e);

  // Invariants: each vertex once; every edge u -> v with v not after u is a back edge to the
  // head of a cycle holding u.
  const pos = new Map<number, number>();
  const members = new Map<number, Set<number>>();
  const walk = (l: Elem[], heads: number[]) => {
    for (const e of l) {
      if (typeof e === 'number') {
        expect(pos.has(e)).toBe(false);
        pos.set(e, pos.size);
        for (const h of heads) members.get(h)!.add(e);
      } else {
        const head = e[0];
        expect(typeof head).toBe('number');
        members.set(head as number, members.get(head as number) ?? new Set());
        walk(e, [...heads, head as number]);
      }
    }
  };
  walk(list, []);
  for (const u of pos.keys()) {
    for (const succ of cfg.blocks[u]!.out) {
      const v = succ.id;
      expect(pos.has(v)).toBe(true);
      if (pos.get(u)! >= pos.get(v)!) {
        expect(members.has(v)).toBe(true);
        expect(members.get(v)!.has(u)).toBe(true);
      }
    }
  }
  const print = (l: Elem[]): string =>
    l.map((e) => (typeof e === 'number' ? String(e) : `(${print(e)})`)).join(' ');
  return print(list);
}

const graph = (n: number, edges: [number, number][]): TestCFG => {
  const cfg = new TestCFG(n);
  for (const [u, v] of edges) cfg.addEdge(u, v);
  return cfg;
};

const BOURDONCLE: [number, number][] = [
  [0, 1],
  [1, 2],
  [1, 7],
  [2, 3],
  [3, 4],
  [3, 6],
  [4, 5],
  [5, 4],
  [5, 6],
  [6, 2],
  [6, 7],
];

describe('wto: the ordering (upstream WTOTest)', () => {
  it('Empty, Singleton, LinearChain', () => {
    expect(getWTO(new TestCFG(0))).toBe('');
    expect(getWTO(new TestCFG(1))).toBe('0');
    expect(getWTO(graph(3, [[0, 1], [1, 2]]))).toBe('0 1 2');
  });

  it('Diamond', () => {
    expect(getWTO(graph(4, [[0, 1], [0, 2], [1, 3], [2, 3]]))).toBe('0 1 2 3');
    expect(getWTO(graph(4, [[0, 2], [0, 1], [2, 3], [1, 3]]))).toBe('0 1 2 3');
    expect(getWTO(graph(5, [[0, 1], [1, 2], [0, 3], [2, 4], [3, 4]]))).toBe('0 1 2 3 4');
    expect(getWTO(graph(5, [[0, 2], [2, 3], [0, 1], [3, 4], [1, 4]]))).toBe('0 1 2 3 4');
  });

  it('SelfLoop, SimpleCycle, ThreeNodeCycle, SharedLoopHeader', () => {
    expect(getWTO(graph(3, [[0, 0], [0, 1], [1, 1], [1, 2]]))).toBe('(0) (1) 2');
    expect(getWTO(graph(2, [[0, 1], [1, 0]]))).toBe('(0 1)');
    expect(getWTO(graph(3, [[0, 1], [1, 2], [2, 0]]))).toBe('(0 1 2)');
    expect(getWTO(graph(3, [[0, 1], [1, 0], [0, 2], [2, 0]]))).toBe('(0 1 2)');
  });

  it('BourdonclePaperExample', () => {
    expect(getWTO(graph(8, BOURDONCLE))).toBe('0 1 (2 3 (4 5) 6) 7');
  });

  it('LoopHeaderDominatesExit', () => {
    const edges = BOURDONCLE.filter(([u, v]) => !(u === 1 && v === 7));
    expect(getWTO(graph(8, edges))).toBe('0 1 (2 3 (4 5) 6) 7');
  });

  it('DiamondOfLoops', () => {
    const edges: [number, number][] = [
      [0, 1],
      [1, 0],
      [1, 2],
      [1, 4],
      [2, 3],
      [3, 2],
      [3, 6],
      [4, 5],
      [5, 4],
      [5, 6],
      [6, 7],
      [7, 6],
    ];
    expect(getWTO(graph(8, edges))).toBe('(0 1) (2 3) (4 5) (6 7)');
  });

  it('UnreachableBlocks', () => {
    expect(getWTO(graph(5, [[0, 1], [1, 2], [2, 1], [3, 4], [4, 3], [3, 1], [4, 2]]))).toBe(
      '0 (1 2)',
    );
  });
});

describe('wto: the worklist (upstream WTOTest Worklist*)', () => {
  it('WorklistEvaluation', () => {
    const cfg = graph(8, BOURDONCLE);
    const work = new WTOWorklist(cfg.blocks, cfg.loopTops.length > 0);
    work.push(cfg.blocks[0]!);
    const visits: number[] = [];
    let count4 = 0;
    let count2 = 0;
    work.run((block) => {
      const id = block.id;
      visits.push(id);
      for (const out of block.out) {
        if (id === 5 && out.id === 4) {
          if (++count4 < 2) work.push(out);
        } else if (id === 6 && out.id === 2) {
          if (++count2 < 2) {
            count4 = 0;
            work.push(out);
          }
        } else {
          work.push(out);
        }
      }
    });
    expect(visits).toEqual([0, 1, 2, 3, 4, 5, 4, 5, 6, 2, 3, 4, 5, 4, 5, 6, 7]);
  });

  it('WorklistSelectivePropagation', () => {
    const cfg = graph(8, BOURDONCLE);
    const work = new WTOWorklist(cfg.blocks, cfg.loopTops.length > 0);
    work.push(cfg.blocks[0]!);
    const visits: number[] = [];
    const next: Record<number, number> = { 0: 1, 1: 2, 2: 3, 3: 6, 6: 7 };
    work.run((block) => {
      visits.push(block.id);
      const n = next[block.id];
      if (n !== undefined) work.push(cfg.blocks[n]!);
    });
    expect(visits).toEqual([0, 1, 2, 3, 6, 7]);
  });
});
