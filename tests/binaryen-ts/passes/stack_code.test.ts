// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// Code only a stack machine writes: values left under others, calls of two results, and code after a
// branch, a `return` or a trap, which never runs. The release review of 4.3.0 and its random programs
// (scripts/random/stack.ts, 2026-12-23) found each of these optimized into a module that is invalid,
// refused or does something else. Dead code is cut before the first pass now, and a branch's values
// are named (passes/spill-stack-values.ts).

import { describe, it } from 'node:test';
import { assertEquals } from '@std/assert';

import { behaviour, LEVELS, optimizeAs, PASSES } from '../../../scripts/random/compare.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { cutDeadCodeIn } from '../../../src/passes/spill-stack-values.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';

const PROGRAMS: Readonly<Record<string, string>> = {
  'CodeFolding: a folded block inside an operand of a fold keeps its call':
    '(global $g (export "g") (mut i32) (i32.const 0))(func $p (param i32)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) (local.set 2 (block $b0 (result i32) (if (local.get 1) (then (call $p (i32.const 3)) (br $b0 (i32.const 1)))) (call $p (block $b1 (result i32) (if (local.get 0) (then (global.set $g (i32.const 1)) (br $b1 (i32.const 1)))) (i32.const 1))) (i32.const 1))) (i32.const 0))',
  'CodeFolding: a folded block inside a folded block keeps its statement':
    '(global $g (export "g") (mut i32) (i32.const 0)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) (block $d (result i32) (local.set 2 (block $c (result i32) (if (local.get 0) (then (br $c (i32.const 5)))) (global.set $g (i32.const 3)) (i32.const 5))) (if (local.get 1) (then (br $d (i32.const 7)))) (i32.const 7)))',
  'Inlining after a branch':
    '(global $g (export "g") (mut i32) (i32.const 0))(tag $v (export "v") (param i32)) (func $calls (param i32) (result i32 i32) (global.set $g (i32.add (global.get $g) (i32.const 1))) (i32.const 0) (local.get 0))(func $two (param i32 i32) (result i32) (i32.const 0)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) (i32.const 2) call $calls local.set 2 (block $l0 br $l0 throw $v br_if $l0 call $two drop) call $calls local.get 3 local.get 1 throw $v)',
  'code after a return':
    '(global $g (export "g") (mut i32) (i32.const 0)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) (block $l0 (result i32) local.get 0 return global.set $g br_if $l0 (i32.const 1) drop) local.set 3 (i32.const 1))',
  'MergeBlocks after a throw':
    '(global $g (export "g") (mut i32) (i32.const 0))(tag $v (export "v")) (func $calls (param i32) (result i32 i32) (global.set $g (i32.add (global.get $g) (i32.const 1))) (i32.const 0) (local.get 0)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) (i32.const 3) call $calls local.tee 2 drop if (result i32) (block (result i32) throw $v select) drop (i32.const 0) else (i32.const 1) end drop (i32.const 1))',
  'Flatten: an `if` after a return':
    '(global $g (export "g") (mut i32) (i32.const 0)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) (i32.const 9) return if end)',
  'Flatten: a `br_if` whose value its condition left under itself':
    '(global $g (export "g") (mut i32) (i32.const 0)) (func $calls (param i32) (result i32 i32) (global.set $g (i32.add (global.get $g) (i32.const 1))) (i32.const 0) (local.get 0)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) (block $l0 (result i32) (i32.const 1) call $calls br_if $l0) )',
  'Flatten: a `select` after a trap':
    '(global $g (export "g") (mut i32) (i32.const 0)) (func $calls (param i32) (result i32 i32) (global.set $g (i32.add (global.get $g) (i32.const 1))) (i32.const 0) (local.get 0)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) unreachable (i32.const 1) call $calls local.tee 2 select)',
  'code after a tail call':
    '(global $g (export "g") (mut i32) (i32.const 0)) (func $two (param i32 i32) (result i32) (i32.const 5)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) (local.get 0) (local.get 1) return_call $two global.set $g)',
  'RemoveUnusedBrs: a `return` of the last of two results':
    '(global $g (export "g") (mut i32) (i32.const 0)) (func $calls (param i32) (result i32 i32) (i32.const 0) (local.get 0)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) (i32.const 4) call $calls return)',
  'RemoveUnusedBrs: a `br_if` whose value a statement stands on':
    '(tag $v (param i32)) (func $throws (param i32) (result i32) (i32.const 0)) (func (export "f") (param i32) (result i32) (local i32 i32) i32.const 1 block $l0 (result i32) local.get 1 try catch $v drop i32.const 2 drop end i32.const 1 br_if $l0 end i32.const 3 local.get 2 i32.const 2 call $throws i32.const 4 i32.xor drop drop drop drop)',
  'RemoveUnusedBrs: a dropped `br_if` whose value its condition left':
    '(import "h" "print" (func $print (param i32))) (global $g (mut i32) (i32.const 0)) (func $calls (param i32) (result i32 i32) (i32.const 0) (local.get 0)) (func $ok (param i32) (result i32) (i32.const 2)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) i32.const 3 call $calls if $l0 (result i32) block (result i32) try_table end i32.const 3 end call $calls br_if $l0 drop i32.const 1 else block (result i32) try_table block (result i32) i32.const 1 call $ok i32.const 4 i32.xor local.get 1 call $print end drop end i32.const 3 end end call $print local.tee 3 global.set $g local.get 2 i32.const 0 local.get 2 global.set $g drop)',
  'Inlining: an argument whose own argument leaves a value':
    '(func $calls (param i32) (result i32 i32) (i32.const 0) (local.get 0)) (func $two (param i32 i32) (result i32) (i32.const 0)) (func (export "f") (result i32) (local i32) local.get 0 call $calls call $calls call $two i32.sub)',
  'Inlining: a call that takes one of two results':
    '(func $calls (param i32) (result i32 i32) (i32.const 0) (local.get 0)) (func $throws (param i32) (result i32) (i32.const 0)) (func $ok (param i32) (result i32) (i32.const 2)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) i32.const 1 call $calls call $throws i32.const 4 i32.xor call $ok i32.const 4 i32.xor drop)',
};
const SEQUENCES = [
  'Inlining,Flatten',
  'Inlining,Vacuum,SimplifyLocals',
  'Inlining,MergeBlocks,SimplifyLocals,CodeFolding',
  'Flatten,SimplifyLocalsNoTeeNoStructure,LocalCSE',
];

describe('stack code does after every pass what it did before', () => {
  for (const [what, fields] of Object.entries(PROGRAMS)) {
    it(what, () => {
      const { binary, errors } = wat2wasm(`(module ${fields})`);
      assertEquals(errors, []);
      const want = behaviour(binary);
      for (const mode of [...Object.keys(LEVELS), ...PASSES, ...SEQUENCES]) {
        let bytes: Uint8Array;
        try {
          bytes = optimizeAs(binary, mode);
        } catch (e) {
          // Flatten says which instructions it does not take; anything else is a bug.
          if (/^flatten: \w+ is not supported/.test((e as Error).message)) continue;
          throw new Error(`${mode}: ${(e as Error).message}`, { cause: e });
        }
        assertEquals(behaviour(bytes), want, mode);
      }
    });
  }
});

describe('dead code a pass makes is cut before the next round', () => {
  // MergeBlocks takes the block's `return` into the list: the `br` and the set after it are dead.
  const { binary } = wat2wasm(`(module (global $g (export "g") (mut i32) (i32.const 0))
    (func (export "f") (param i32 i32) (result i32)
      (block $out (block (global.set $g (i32.const 1)) (return (local.get 1))) (br $out))
      (local.get 0)))`);
  const deadAfter = (...passes: string[]): boolean => {
    const m = readForPasses(binary);
    const runner = new PassRunner(m, { optimizeLevel: 3 });
    for (const p of passes) runner.add(p);
    runner.run();
    assertEquals(behaviour(writeWasm(m)), behaviour(binary), passes.join());
    return cutDeadCodeIn(m);
  };
  it('MergeBlocks leaves some: the fixture discriminates', () => {
    assertEquals(deadAfter('MergeBlocks'), true);
  });
  it('Vacuum removes it, as upstream', () => {
    assertEquals(deadAfter('MergeBlocks', 'Vacuum'), false);
  });
  it('and none is left when Inlining ends', () => {
    assertEquals(deadAfter('MergeBlocks', 'Inlining'), false);
  });
});
