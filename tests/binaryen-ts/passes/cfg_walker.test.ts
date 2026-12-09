// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// The CFG walker builds binaryen's graph (open-work 31 step 31, stage 2): `src/passes/cfg-walker.ts`.
// Each expectation is what upstream's `CFGWalker` (src/cfg/cfg-traversal.h, version_134) builds for
// the same code: its blocks in creation order, each with the nodes visited in it and its
// successors, fall-through first. A dump reads `0[local.get]->1,2`.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { type CFGBlock, walkCFG, type WalkedCFG } from '../../../src/passes/cfg-walker.ts';
import { readWat } from '../../../src/tools/read-wat.ts';

/** A block's creation number (its index, but for a synthetic exit) and the kinds visited in it. */
interface Contents {
  id: number;
  kinds: string[];
}

/** Walk function `index` of `wat`; return the dump and the walk. */
function walk(
  wat: string,
  index = 0,
  options: { ignoreBranchesOutsideOfFunc?: boolean } = {},
): { dump: string[]; cfg: WalkedCFG<Contents>; unreachableVisits: string[]; events: string[] } {
  const m = readWat(wat);
  const f = m.functions[index]!;
  const unreachableVisits: string[] = [];
  const events: string[] = [];
  let made = 0;
  const at = (b: CFGBlock<Contents> | null): string => (b === null ? '-' : String(b.contents.id));
  const cfg = walkCFG<Contents>(f.body, {
    contents: () => ({ id: made++, kinds: [] }),
    visit: (e, b) => (b === null ? unreachableVisits.push(e.kind) : b.contents.kinds.push(e.kind)),
    startIfTrue: (_e, b) => events.push(`if@${at(b)}`),
    endBranch: (e, b) => events.push(`${e.kind}@${at(b)}`),
  }, { ...options, bodyLabel: f.bodyFrameLabel });
  const dump = cfg.blocks.map((b, i) =>
    `${i}[${b.contents.kinds.join(',')}]->${b.out.map((o) => cfg.blocks.indexOf(o)).join(',')}`
  );
  return { dump, cfg, unreachableVisits, events };
}

describe('cfg-walker: upstream CFGWalker block and edge order', () => {
  it('an if/else: the true arm first, both arms join a new block', () => {
    const { dump, cfg } = walk(`(module (func (param i32)
      (if (local.get 0) (then (nop)) (else (drop (i32.const 1))))))`);
    expect(dump).toEqual(['0[local.get]->1,2', '1[nop]->3', '2[const,drop]->3', '3[]->']);
    expect(cfg.exit).toBe(cfg.blocks[3]);
    expect(cfg.entry).toBe(cfg.blocks[0]);
  });

  it('an if without else: the condition block falls to the end', () => {
    const { dump } = walk(`(module (func (param i32) (if (local.get 0) (then (nop))) (nop)))`);
    expect(dump).toEqual(['0[local.get]->1,2', '1[nop]->2', '2[nop]->']);
  });

  it('a br_if: the fall-through link first, the target linked when the block ends', () => {
    const { dump, events } = walk(`(module (func (param i32)
      (block $b (br_if $b (local.get 0)) (nop)) (nop)))`);
    expect(dump).toEqual(['0[local.get,br]->1,2', '1[nop,block]->2', '2[nop]->']);
    expect(events).toEqual(['br@0']);
  });

  it('a loop: a new top block, a back edge, and a block after it', () => {
    const { dump, cfg } = walk(`(module (func (param i32) (loop $l (br_if $l (local.get 0)))))`);
    expect(dump).toEqual(['0[]->1', '1[local.get,br]->2,1', '2[loop]->3', '3[]->']);
    expect(cfg.loopTops).toEqual([cfg.blocks[1]]);
  });

  it('a return and a fall-through exit: a synthetic exit, appended last', () => {
    const { dump, cfg } = walk(`(module (func (param i32) (result i32)
      (if (local.get 0) (then (return (i32.const 1)))) (i32.const 2)))`);
    expect(dump).toEqual(['0[local.get]->1,2', '1[const,return]->3', '2[const]->3', '3[]->']);
    expect(cfg.exit).toBe(cfg.blocks[3]);
  });

  it('a branch to the function frame: a block wrapped around the body', () => {
    const { dump, cfg } = walk(`(module (func (param i32) (br_if 0 (local.get 0)) (nop)))`);
    expect(dump).toEqual(['0[local.get,br]->1,2', '1[nop]->2', '2[]->']);
    expect(cfg.exit).toBe(cfg.blocks[2]);
  });

  it('a label reused by a nested loop: each branch goes to its own scope', () => {
    // Binaryen's names are unique; this IR's may shadow. A branch to the outer $l made before
    // the loop must not become a back edge of the inner $l.
    const { dump } = walk(`(module (func (param i32)
      (block $l (br_if $l (local.get 0)) (loop $l (br_if $l (local.get 0))))))`);
    expect(dump).toEqual([
      '0[local.get,br]->1,5',
      '1[]->2',
      '2[local.get,br]->3,2',
      '3[loop]->4',
      '4[block]->5',
      '5[]->',
    ]);
  });

  it('a br_table: each target once; code after it is in no block', () => {
    const { dump, unreachableVisits } = walk(`(module (func (param i32)
      (block $a (block $b (br_table $a $b $a (local.get 0))) (nop))))`);
    expect(dump).toEqual(['0[local.get,br_table]->1,2', '1[nop,block]->2', '2[]->']);
    expect(unreachableVisits).toEqual(['block']);
  });

  it('unreachable code: visited with no block; no exit', () => {
    const { dump, cfg, unreachableVisits } = walk(`(module (func (unreachable) (nop)))`);
    expect(dump).toEqual(['0[unreachable]->']);
    expect(unreachableVisits).toEqual(['nop']);
    expect(cfg.exit).toBe(null);
  });

  it('a call ends its block, unless ignoring branches out of the function', () => {
    const wat = `(module (func $f) (func (call $f) (nop)))`;
    expect(walk(wat, 1).dump).toEqual(['0[call]->1', '1[nop]->']);
    expect(walk(wat, 1, { ignoreBranchesOutsideOfFunc: true }).dump).toEqual(['0[call,nop]->']);
  });

  it('a try: catch bodies walked in reverse, the first into the first entry block', () => {
    const { dump } = walk(
      `(module (tag $t) (func $f) (func
        (try (do (call $f)) (catch $t (nop)) (catch_all (drop (i32.const 0))))))`,
      1,
      { ignoreBranchesOutsideOfFunc: true },
    );
    expect(dump).toEqual(['0[call]->1,2,3', '1[]->4', '2[const,drop]->4', '3[nop]->4', '4[]->']);
  });

  it('a try delegating past a try: its throws reach only the target try catches', () => {
    const { dump } = walk(
      `(module (tag $t) (func $f) (func
        (try $a (do (try $b (do (try (do (call $f)) (delegate $a))) (catch_all (nop))))
          (catch_all (drop (i32.const 0))))))`,
      1,
      { ignoreBranchesOutsideOfFunc: true },
    );
    expect(dump).toEqual([
      '0[call]->1,5',
      '1[]->2',
      '2[]->4',
      '3[nop]->4',
      '4[]->6',
      '5[const,drop]->6',
      '6[]->',
    ]);
  });
  it('a try_table: its catch targets are branches from the blocks that throw', () => {
    const { dump } = walk(
      `(module (tag $t) (func $f) (func
        (block $out (try_table (catch_all $out) (call $f)) (nop))))`,
      1,
      { ignoreBranchesOutsideOfFunc: true },
    );
    expect(dump).toEqual(['0[call]->1,2', '1[try_table,nop,block]->2', '2[]->']);
  });

  it('an if reports its condition block before its arms', () => {
    const { events } = walk(`(module (func (param i32)
      (block $b (if (local.get 0) (then (br $b))))))`);
    expect(events).toEqual(['if@0', 'br@1']);
  });
});
