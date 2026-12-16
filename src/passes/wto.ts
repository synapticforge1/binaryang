// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/cfg/wto.h, src/cfg/domtree.h (version_134)
// Copyright 2026 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/wto
 *
 * A Weak Topological Ordering (Bourdoncle 1993) of a reducible CFG's reachable blocks, and the
 * worklist that runs a forward dataflow analysis in that order (written on `opt/below-upstream`
 * for open-work 31 step 31; here for OnceReduction's dominator tree).
 * Elements run left to right; a cycle `(h …)` repeats until its head `h` is not re-queued, so an
 * inner loop settles on each round of an outer one before values leave it.
 *
 * The blocks must be in reverse postorder (the entry first, a block after every block that
 * dominates it), as `cfg-walker.ts` makes them. The WTO is built from the dominator tree
 * (Cooper, Harvey and Kennedy's algorithm), discovering natural loops innermost first with a
 * union-find. Ported function for function; the comments are upstream's, shortened.
 *
 * @license MIT
 */

/** What the ordering and the worklist need of a block. */
export interface WTOBlock {
  /** Predecessors. */
  readonly in: readonly WTOBlock[];
  /** Successors. */
  readonly out: readonly WTOBlock[];
  /** The block's position in the reverse-postorder list (set by {@link domTree}). */
  index: number;
  /** Scheduled for a visit (the worklist's flag). */
  inQueue: boolean;
}

/** No index. */
export const NO_INDEX = -1;

/**
 * Immediate dominators, by block index (upstream `DomTree`); the entry's, and an unreachable
 * block's, is {@link NO_INDEX}. Numbers the blocks (`index`) as it goes.
 */
export function domTree(blocks: readonly WTOBlock[]): number[] {
  const n = blocks.length;
  if (n === 0) return [];
  for (let i = 0; i < n; i++) blocks[i]!.index = i;
  const iDoms = new Array<number>(n).fill(NO_INDEX);
  iDoms[0] = 0;
  const processBlocks = (): boolean => {
    let changed = false;
    for (let index = 1; index < n; index++) {
      let newParent = NO_INDEX;
      for (const pred of blocks[index]!.in) {
        const predIndex = pred.index;
        // A predecessor at or after us is a back edge (the graph is reducible); one not yet
        // processed is unreachable.
        if (predIndex >= index || iDoms[predIndex] === NO_INDEX) continue;
        if (newParent === NO_INDEX) {
          newParent = predIndex;
          continue;
        }
        let left = newParent;
        let right = predIndex;
        while (left !== right) {
          while (left > right) left = iDoms[left]!;
          while (right > left) right = iDoms[right]!;
        }
        newParent = left;
      }
      if (newParent !== iDoms[index]) {
        iDoms[index] = newParent;
        changed = true;
      }
    }
    return changed;
  };
  processBlocks();
  // A reducible input settles in one pass.
  if (processBlocks()) throw new Error('wto: the CFG is not reducible');
  iDoms[0] = NO_INDEX;
  return iDoms;
}

/** One WTO entry: a block, or the end of a cycle (`cycleTarget`, the entry index of its head). */
export interface WTOEntry<B extends WTOBlock> {
  readonly block: B;
  readonly cycleTarget: number;
}

/** The WTO of a CFG's blocks, flattened: blocks in order, and a marker at each cycle's end. */
export function weakTopologicalOrdering<B extends WTOBlock>(blocks: readonly B[]): WTOEntry<B>[] {
  const numBlocks = blocks.length;
  const entries: WTOEntry<B>[] = [];
  if (numBlocks === 0) return entries;
  const iDoms = domTree(blocks);
  const isReachable = (i: number) => i === 0 || iDoms[i] !== NO_INDEX;

  const loopParent = new Array<number>(numBlocks).fill(NO_INDEX);
  const firstChild = new Array<number>(numBlocks).fill(NO_INDEX);
  const nextSibling = new Array<number>(numBlocks).fill(NO_INDEX);
  const ufParent = new Array<number>(numBlocks).fill(NO_INDEX);
  const isLoopHeader = new Array<boolean>(numBlocks).fill(false);

  const find = (x: number): number => {
    let root = x;
    while (ufParent[root] !== NO_INDEX) root = ufParent[root]!;
    while (x !== root) {
      const next = ufParent[x]!;
      ufParent[x] = root;
      x = next;
    }
    return root;
  };

  const dominates = (dom: number, node: number): boolean => {
    if (node < dom || !isReachable(node)) return false;
    let curr = node;
    while (curr > dom) curr = find(iDoms[curr]!);
    return curr === dom;
  };

  // Natural loops, innermost first (reverse RPO), each body collapsed into its header.
  const worklist: number[] = [];
  for (let i = numBlocks; i > 0; --i) {
    const h = i - 1;
    if (!isReachable(h)) continue;
    // h heads a loop if and only if it dominates one of its predecessors.
    for (const pred of blocks[h]!.in) {
      const p = pred.index;
      if (dominates(h, p)) {
        isLoopHeader[h] = true;
        const rep = find(p);
        if (rep !== h) {
          loopParent[rep] = h;
          ufParent[rep] = h;
          worklist.push(rep);
        }
      }
    }
    // Back from the loop tails to the header: everything found is in the body.
    while (worklist.length > 0) {
      const curr = worklist.pop()!;
      for (const pred of blocks[curr]!.in) {
        const p = pred.index;
        if (!isReachable(p)) continue;
        const rep = find(p);
        if (rep !== h) {
          if (!dominates(h, rep)) throw new Error('wto: the CFG is not reducible');
          loopParent[rep] = h;
          ufParent[rep] = h;
          worklist.push(rep);
        }
      }
    }
  }

  // Each reachable block into its loop's child list; prepending in reverse gives RPO order.
  let topFirstChild = NO_INDEX;
  for (let i = numBlocks; i > 0; --i) {
    const idx = i - 1;
    if (!isReachable(idx)) continue;
    const parent = loopParent[idx]!;
    if (parent === NO_INDEX) {
      nextSibling[idx] = topFirstChild;
      topFirstChild = idx;
    } else {
      nextSibling[idx] = firstChild[parent]!;
      firstChild[parent] = idx;
    }
  }

  // Emit the lists, each loop header then its children then the cycle's end marker. On an
  // explicit stack: a list being walked, and the header whose end marker follows it.
  const stack: { curr: number; header: number; startPc: number }[] = [
    { curr: topFirstChild, header: NO_INDEX, startPc: NO_INDEX },
  ];
  while (stack.length > 0) {
    const top = stack[stack.length - 1]!;
    if (top.curr === NO_INDEX) {
      stack.pop();
      if (top.header !== NO_INDEX) {
        entries.push({ block: blocks[top.header]!, cycleTarget: top.startPc });
      }
      continue;
    }
    const curr = top.curr;
    top.curr = nextSibling[curr]!;
    const block = blocks[curr]!;
    if (isLoopHeader[curr]) {
      const startPc = entries.length;
      entries.push({ block, cycleTarget: NO_INDEX });
      stack.push({ curr: firstChild[curr]!, header: curr, startPc });
    } else {
      entries.push({ block, cycleTarget: NO_INDEX });
    }
  }
  return entries;
}

/**
 * A forward fixed-point run over a CFG's blocks in WTO order (upstream `WTOWorklist`): `push`
 * the entry, then `run` a visitor that pushes each successor whose input changed.
 */
export class WTOWorklist<B extends WTOBlock> {
  private readonly blocks: readonly B[];
  /** Whether the CFG has a loop top (without one, one reverse-postorder pass is enough). */
  private readonly hasLoops: boolean;

  constructor(blocks: readonly B[], hasLoops: boolean) {
    this.blocks = blocks;
    this.hasLoops = hasLoops;
    for (const b of blocks) b.inQueue = false;
  }

  /** Schedule a block. */
  push(block: B): void {
    block.inQueue = true;
  }

  /** Visit queued blocks until none is queued. */
  run(visit: (block: B) => void): void {
    if (!this.hasLoops) {
      for (const block of this.blocks) {
        if (block.inQueue) {
          block.inQueue = false;
          visit(block);
        }
      }
      return;
    }
    const entries = weakTopologicalOrdering(this.blocks);
    let pc = 0;
    const end = entries.length;
    while (pc < end) {
      const entry = entries[pc]!;
      if (entry.cycleTarget === NO_INDEX) {
        if (entry.block.inQueue) {
          entry.block.inQueue = false;
          visit(entry.block);
        }
        ++pc;
      } else if (entry.block.inQueue) {
        pc = entry.cycleTarget;
      } else {
        ++pc;
      }
    }
  }
}
