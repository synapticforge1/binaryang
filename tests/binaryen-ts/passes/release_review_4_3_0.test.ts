// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// The optimizer bugs of the release review of 4.3.0 (2026-12-22): the 15 its reviewers found, and
// those the random programs made permanent with their fixes found next (`scripts/random/`). Each
// program must do after the named pass, or level, what it did before; each case failed before its
// fix. Three causes made nearly all of them:
//
// - a call inside a `try` may throw, and the handler sees the locals as they stood at the call
//   (`invalidates`' `caught`, src/ir/effects.ts);
// - a statement typed none may leave a value on the stack for a later `pop`, as
//   `(local.set $x (call $two))` does, and a branch discards it (`stackUse`, src/ir/phantoms.ts);
// - a branch to an `if`'s own label goes on after the `if`, which upstream's `if` has not.

import { describe, it } from 'node:test';
import { assert, assertEquals } from '@std/assert';

import { wasm2wat } from '../../../src/tools/wasm2wat.ts';
import { assemble, optimizeAs } from '../../../scripts/random/compare.ts';

type Case = readonly [
  where: string,
  what: string,
  mode: string,
  wat: string,
  calls: readonly (readonly (number | bigint)[])[],
];

const CASES: readonly Case[] = [
  [
    'SimplifyLocals',
    "an arm's set does not pass a call that throws inside a try",
    'SimplifyLocals',
    `(module
      (tag $e)
      (func $thr (param i32) (if (local.get 0) (then (throw $e))))
      (func $thr7 (param i32) (result i32) (if (local.get 0) (then (throw $e))) (i32.const 7))
      (func (export "f") (param i32) (result i32) (local $x i32) (block $h (try_table
        (catch_all $h) (if (local.get 0) (then (local.set $x (i32.const 1)) (call $thr
        (i32.const 1))) (else (local.set $x (i32.const 2)))))) (local.get $x)))`,
    [[0], [1]],
  ],
  [
    'SimplifyLocals',
    'a waiting call does not pass a write inside a try',
    'SimplifyLocals',
    `(module
      (tag $e)
      (func $thr (param i32) (if (local.get 0) (then (throw $e))))
      (func $thr7 (param i32) (result i32) (if (local.get 0) (then (throw $e))) (i32.const 7))
      (func (export "f") (param i32) (result i32) (local $x i32) (local $y i32) (block $h
        (try_table (catch_all $h) (local.set $x (call $thr7 (local.get 0))) (local.set $y
        (i32.const 1)) (local.set $y (i32.add (local.get $y) (local.get $x))))) (local.get
        $y)))`,
    [[0], [1]],
  ],
  [
    'OptimizeInstructions',
    "a select's arms do not change places over a throw inside a try",
    'OptimizeInstructions',
    `(module
      (tag $e)
      (func $thr (param i32) (if (local.get 0) (then (throw $e))))
      (func $thr7 (param i32) (result i32) (if (local.get 0) (then (throw $e))) (i32.const 7))
      (func (export "f") (param i32 i32) (result i32) (local $y i32) (block $h (try_table
        (catch_all $h) (drop (select (call $thr7 (local.get 0)) (local.tee $y (i32.const 1))
        (i32.eqz (local.get 1)))))) (local.get $y)))`,
    [[0, 0], [1, 0], [1, 1]],
  ],
  [
    'SimplifyLocals',
    'a value that may branch out does not pass a write',
    'SimplifyLocals',
    `(module
      (func (export "f") (param $a i32) (param $b i32) (param $c i32) (result i32) (block $B
        (local.set $a (block (result i32) (br_if $B (local.get $c)) (i32.add (local.get $a)
        (i32.const 1)))) (local.set $b (i32.const 100)) (drop (local.get $a))) (i32.add
        (local.get $a) (i32.mul (local.get $b) (i32.const 7)))))`,
    [[0, 0, 0], [1, 2, 3], [5, 0, 1], [-1, 1, 0], [7, 1, 7]],
  ],
  [
    'ConstraintAnalysis',
    "a teed comparison's facts are not about the local's new value",
    'ConstraintAnalysis',
    `(module
      (func (export "f") (param $p i32) (param $x i32) (param $y i32) (result i32) (block
        $join (if (local.get $p) (then (br_if $join (local.tee $x (i32.lt_s (local.get $y)
        (local.get $x)))) (return (i32.const 9)))) (br_if $join (i32.lt_s (local.get $y)
        (local.get $x))) (return (i32.const 8))) (i32.lt_s (local.get $y) (local.get $x))))`,
    [[1, 10, 5], [0, 10, 5], [1, 5, 10]],
  ],
  [
    'RemoveUnusedBrs, CodePushing',
    'an arm whose br went may finish',
    'O3',
    `(module
      (global $h (mut i32) (i32.const 0))
      (func (export "f") (param $a i32) (param $b i32) (param $c i32) (result i32) (local $x
        i32) (local.set $x (i32.gt_s (i32.add (local.get $a) (i32.const 1)) (local.get $c)))
        (block $B (if (i32.eqz (local.get $b)) (then (global.set $h (i32.const 5)) (br $B))
        (else (local.set $c (i32.add (local.get $x) (i32.const 100)))))) (i32.add (global.get
        $h) (i32.add (local.get $x) (i32.mul (local.get $c) (i32.const 13))))))`,
    [[0, 0, 0], [1, 2, 3], [5, 0, 1], [-1, 1, 0], [7, 1, 7]],
  ],
  [
    'CodePushing',
    "a branch to the if's own label reaches the code after it",
    'CodePushing',
    `(module
      (func (export "f") (param $c i32) (result i32) (local $x i32) (local.set $x (i32.const
        42)) (if $l (local.get $c) (then (br $l)) (else (drop (local.get $x)))) (local.get
        $x)))`,
    [[0], [1]],
  ],
  [
    'CodePushing',
    'the same, from the other arm',
    'CodePushing',
    `(module
      (global $g (mut i32) (i32.const 41))
      (func (export "f") (param i32) (result i32) (local $x i32) (local.set $x (global.get
        $g)) (if $l (local.get 0) (then (global.set $g (local.get $x))) (else (br $l)))
        (local.get $x)))`,
    [[0], [1]],
  ],
  [
    'OptimizeInstructions',
    "a two-value call says nothing of a local's width",
    'OptimizeInstructions',
    `(module
      (func $two (param i64) (result i32 i64) (i32.const 0) (local.get 0))
      (func (export "f") (param i64) (result i64) (local $x i64) (local $y i32) local.get 0
        call $two local.set $x local.set $y (i64.and (local.get $x) (i64.const 0xffffffff))))`,
    [[-1n], [5n]],
  ],
  [
    'OptimizeInstructions',
    "an if's condition block that leaves a value is not hoisted",
    'O3',
    `(module
      (func $two (param i32) (result i32 i32) (i32.const 100) (local.get 0))
      (func (export "f") (param i32) (result i32) (local i32 i32 i32) (local.get 2) call $two
        if (result i32) (i32.const 0) else local.get 2 end local.set 2 drop (local.get 2)))`,
    [[0], [1]],
  ],
  [
    'RemoveUnusedBrs',
    'a tee of an if over a stack value',
    'O1',
    `(module
      (func $two (param i32) (result i32 i32) (i32.const 100) (local.get 0))
      (func (export "f") (param i32) (result i32) (local $x i32) local.get 0 call $two if
        (result i32) i32.const 5 else local.get $x end local.tee $x i32.add))`,
    [[0], [1]],
  ],
  [
    'MergeBlocks, StackIR',
    'a pop pushes nothing',
    'Inlining,MergeBlocks',
    `(module
      (global $g (mut i32) (i32.const 5))
      (func $two (param i32) (result i32 i32) (global.get $g) (local.get 0))
      (func (export "f") (param i32) (result i32) (local i32 i32) i32.const 0 call $two
        local.set 1 local.set 2 (if (i32.eqz (local.get 1)) (then (global.set $g (i32.const
        1000)))) (i32.add (global.get $g) (local.get 2))))`,
    [[0]],
  ],
  [
    'MergeBlocks',
    'a set that leaves a value under it stays in its block',
    'MergeBlocks',
    `(module
      (func $two (param i32) (result i32 i32) (i32.const 0) (local.get 0))
      (func (export "f") (param i32 i32) (result i32) (local i32) (block $b7 (i32.const 0)
        call $two local.set 2 (br_if $b7 (i32.const 0)) local.set 0) (i32.const 0)))`,
    [[0, 0], [1, 1]],
  ],
  [
    'DeadArgumentElimination',
    'a function with two results keeps them',
    'DeadArgumentElimination',
    `(module
      (func $one (result i32) (i32.const 1))
      (func $two (result i32 i32) (call $one) (call $one))
      (func (export "f") (result i32) (i32.const 100) (call $two) drop drop))`,
    [[]],
  ],
  [
    'DeadArgumentElimination',
    'one operand giving two parameters',
    'DeadArgumentElimination',
    `(module
      (func $c (param i32 i32) (result i32) (i32.const 4))
      (func (export "f") (result i32) (call $c (block (result i32 i32) (i32.const 7)
        (i32.const 8)))))`,
    [[]],
  ],
  [
    'OptimizeInstructions',
    'a select over a two-value call keeps its arms',
    'OptimizeInstructions',
    `(module
      (func $two (param i32) (result i32 i32) (i32.const 40) (local.get 0))
      (func (export "f") (param i32 i32) (result i32) (local.get 0) call $two (i32.const 9)
        (i32.eqz (local.get 1)) select i32.sub))`,
    [[0, 0], [1, 2], [-1, 7], [3, 1]],
  ],
  [
    'RemoveUnusedBrs',
    'a leading br_if whose condition leaves a value',
    'RemoveUnusedBrs',
    `(module
      (func $two (param i32) (result i32 i32) (i32.const 40) (local.get 0))
      (func (export "f") (param i32 i32) (result i32) (block $b (local.get 0) call $two br_if
        $b local.set 1) (local.get 1)))`,
    [[0, 0], [1, 2], [-1, 7], [3, 1]],
  ],
  [
    'RemoveUnusedBrs',
    "the same in an if's own br",
    'RemoveUnusedBrs',
    `(module
      (func $two (param i32) (result i32 i32) (i32.const 40) (local.get 0))
      (func (export "f") (param i32 i32) (result i32) (block $b (local.get 0) call $two if (br
        $b) end local.set 1) (local.get 1)))`,
    [[0, 0], [1, 2], [-1, 7], [3, 1]],
  ],
  [
    'RemoveUnusedBrs',
    'a br_table made of br_ifs over a value left',
    'RemoveUnusedBrs',
    `(module
      (func $two (param i32) (result i32 i32) (i32.const 40) (local.get 0))
      (func (export "f") (param i32 i32) (result i32) (local i32) (block $c (block $b (block
        $a (local.get 0) call $two local.tee 2 i32.const 1 i32.eq br_if $a (br_if $b (i32.eq
        (local.get 2) (i32.const 2))) (br_if $c (i32.eq (local.get 2) (i32.const 3)))
        local.set 1 (return (local.get 1))) (return (i32.const 7))) (return (i32.const 8)))
        (i32.const 9)))`,
    [[0, 0], [1, 2], [-1, 7], [3, 1]],
  ],
  [
    'CodeFolding',
    'a tail that leaves a value is not moved past the block',
    'CodeFolding',
    `(module
      (func $two (param i32) (result i32 i32) (i32.const 40) (local.get 0))
      (func (export "f") (param i32 i32) (result i32) (block $b (if (local.get 1) (then
        (local.set 1 (call $two (i32.add (i32.mul (local.get 0) (i32.const 77777)) (i32.const
        88888)))) (br $b))) (local.set 0 (i32.const 6)) (local.set 1 (call $two (i32.add
        (i32.mul (local.get 0) (i32.const 77777)) (i32.const 88888)))) (br $b)) (local.get 1)))`,
    [[0, 0], [1, 2], [-1, 7], [3, 1]],
  ],
  [
    'CodeFolding',
    'a branch value that leaves one under it is not moved past the block',
    'CodeFolding',
    `(module
      (func $two (param i32) (result i32 i32) (i32.const 40) (local.get 0))
      (func (export "f") (param i32 i32) (result i32) (block $b (result i32) (if (local.get 1)
        (then (br $b (call $two (i32.add (i32.mul (local.get 0) (i32.const 77777)) (i32.const
        88888)))))) (local.set 0 (i32.const 6)) (br $b (call $two (i32.add (i32.mul (local.get
        0) (i32.const 77777)) (i32.const 88888)))))))`,
    [[0, 0], [1, 2], [-1, 7], [3, 1]],
  ],
  [
    'RemoveUnusedBrs',
    "a br that discards a call's first value stays",
    'Precompute,DCE,RemoveUnusedBrs',
    `(module
      (func $two (param i32) (result i32 i32) (i32.const 40) (local.get 0))
      (func (export "f") (param i32 i32) (result i32) (if (local.get 1) (then (block $b
        (local.set 0 (call $two (local.get 0))) (br_if $b (i32.const 1)) local.set 1)))
        (local.get 0)))`,
    [[0, 0], [1, 2], [-1, 7], [3, 1]],
  ],
  [
    'MergeBlocks',
    "a loop's tail after a value left on the stack",
    'Precompute,DCE,MergeBlocks',
    `(module
      (func $two (param i32) (result i32 i32) (i32.const 40) (local.get 0))
      (func (export "f") (param i32 i32) (result i32) (block $out (loop $in (local.set 1 (call
        $two (i32.sub (local.get 1) (i32.const 1)))) (br_if $in (i32.gt_s (local.get 1)
        (i32.const 0))) (local.set 0 (i32.const 5)) (br_if $out (i32.const 1)) local.set 1))
        (i32.add (local.get 0) (local.get 1))))`,
    [[0, 0], [1, 2], [-1, 7], [3, 1]],
  ],
  [
    'Vacuum',
    'a leading set that leaves a value stays in its block',
    'Precompute,DCE,Vacuum',
    `(module
      (func $two (param i32) (result i32 i32) (i32.const 40) (local.get 0))
      (func (export "f") (param i32 i32) (result i32) (block $b (local.set 1 (call $two
        (local.get 0))) (br_if $b (local.get 1)) (local.set 1 (i32.const 3)) (br_if $b
        (i32.const 1)) local.set 0) (local.get 1)))`,
    [[0, 0], [1, 2], [-1, 7], [3, 1]],
  ],
  [
    'every level',
    'a program the random check found (344)',
    'O2',
    `(module
      (func $two (param i32) (result i32 i32) (i32.const 0) (local.get 0))
      (func $pair (param i32 i32) (result i32) (local.get 1))
      (func (export "f") (param i32 i32) (result i32) (local i32 i32 i32) (local.set 4
        (i32.const 8)) (i32.const 0) call $two call $pair local.set 0 (i32.const 0) call $two
        call $pair local.set 1 (block $b0 (i32.const 0) call $two local.set 0 local.set 3
        local.get 3 local.get 0 i32.sub local.set 0 (local.get 1) call $two local.set 0 (br_if
        $b0 (local.get 4)) local.set 2 (i32.const 0) call $two local.set 4 local.set 2
        local.get 2 local.get 4 i32.sub local.set 4) (i32.const 0)))`,
    [[0, 0], [1, 2], [-1, 7], [3, 1]],
  ],
  [
    'every level',
    'a program the random check found (1402)',
    'O1',
    `(module
      (func $two (param i32) (result i32 i32) (local.get 0) (local.get 0))
      (func (export "f") (param i32 i32) (result i32) (local i32 i32 i32) (if (local.get 0)
        (then (local.get 0) call $two if (if (local.get 0) (else (local.set 2 (local.get 0))))
        end local.set 3)) (i32.const 0) call $two local.set 0 (local.get 2) call $two
        local.tee 1 (i32.const 0) select local.set 4 local.set 3 (local.set 3 (block (result
        i32) (local.get 4) call $two local.set 0)) (local.get 0)))`,
    [[0, 0], [1, 2], [-1, 7], [3, 1]],
  ],
  [
    'every level',
    'a program the random check found (100216)',
    'O2',
    `(module
      (global $g (mut i32) (i32.const 0))
      (func $two (param i32) (result i32 i32) (i32.const 0) (local.get 0))
      (func (export "f") (param i32 i32) (result i32) (local i32 i32) (global.set $g (if
        (result i32) (local.get 0) (then (if $b1 (i32.const 0) (else (local.get 1) call $two
        if (br_if $b1 (i32.const 2)) end local.set 3)) (local.get 2)) (else (i32.const 0))))
        (i32.const 0)))`,
    [[0, 0], [1, 2], [-1, 7], [3, 1]],
  ],
  [
    'every level',
    'a program the random check found (101383)',
    'O1',
    `(module
      (func $two (param i32) (result i32 i32) (i32.const 0) (local.get 0))
      (func (export "f") (param i32 i32) (result i32) (local i32 i32 i32) (block $b0
        (i32.const 0) call $two if (br $b0) end local.set 0 (i32.const 3) local.set 2)
        (i32.const 0) call $two i32.sub local.set 4 (i32.const 0)))`,
    [[0, 0], [1, 2], [-1, 7], [3, 1]],
  ],
  [
    'SimplifyLocals',
    "a set at the end of a try's body does not sink into its handler",
    'SimplifyLocals',
    `(module
      (tag $e)
      (func $thr7 (param i32) (result i32) (if (local.get 0) (then (throw $e))) (i32.const 7))
      (func (export "f") (param i32) (result i32) (local $x i32) (try (do (local.set $x
        (i32.const 5))) (catch_all (drop (local.get $x)))) (local.get $x)))`,
    [[0], [1]],
  ],
  [
    'SimplifyLocals',
    'the same at a level',
    'O1',
    `(module
      (tag $e)
      (func $thr7 (param i32) (result i32) (if (local.get 0) (then (throw $e))) (i32.const 7))
      (global $g (mut i32) (i32.const 0))
      (func (export "f") (param i32) (result i32) (local $x i32) (try (do (local.set $x (call
        $thr7 (local.get 0)))) (catch_all (global.set $g (local.get $x)))) (i32.add (local.get
        $x) (global.get $g))))`,
    [[0], [1]],
  ],
  [
    'SimplifyLocals',
    'a write a handler reads stays after the call',
    'SimplifyLocals',
    `(module
      (tag $e)
      (func $thr7 (param i32) (result i32) (if (local.get 0) (then (throw $e))) (i32.const 7))
      (func (export "f") (param i32) (result i32) (local $x i32) (local $y i32) (local $i i32)
        (try (do (local.set $x (call $thr7 (local.get 0))) (local.set $i (i32.const 1)) (local.set $y (local.get $x))) (catch_all
        (return (local.get $i)))) (i32.add (local.get $x) (local.get $y))))`,
    [[0], [1]],
  ],
  [
    'SimplifyLocals',
    'a write read after the try stays after the call',
    'SimplifyLocals',
    `(module
      (tag $e)
      (func $thr7 (param i32) (result i32) (if (local.get 0) (then (throw $e))) (i32.const 7))
      (func (export "f") (param i32) (result i32) (local $x i32) (local $y i32) (local $i i32)
        (block $h (try_table (catch_all $h) (local.set $x (call $thr7 (local.get 0))) (local.set $i (i32.const 1)) (local.set $y (local.get $x)))) (i32.add
        (local.get $i) (i32.add (local.get $x) (local.get $y)))))`,
    [[0], [1]],
  ],
  [
    'SimplifyLocals',
    'a write an outer handler reads stays after the call',
    'SimplifyLocals',
    `(module
      (tag $e)
      (func $thr7 (param i32) (result i32) (if (local.get 0) (then (throw $e))) (i32.const 7))
      (tag $other)
      (func (export "f") (param i32) (result i32) (local $x i32) (local $y i32) (local $i i32)
        (try (do (try (do (local.set $x (call $thr7 (local.get 0))) (local.set $i (i32.const 1)) (local.set $y (local.get $x)))
        (catch $other))) (catch_all (return (local.get $i)))) (i32.add (local.get $x) (local.get $y))))`,
    [[0], [1]],
  ],
  [
    'SimplifyLocals',
    'a write the next round of a loop reads stays after the call',
    'SimplifyLocals',
    `(module
      (tag $e)
      (func $thr7 (param i32) (result i32) (if (local.get 0) (then (throw $e))) (i32.const 7))
      (func (export "f") (param i32) (result i32) (local $x i32) (local $y i32) (local $i i32)
        (local $n i32) (loop $l (if (i32.eq (local.get $n) (i32.const 1)) (then (return
        (local.get $i)))) (local.set $n (i32.add (local.get $n) (i32.const 1))) (try (do (local.set $x (call $thr7 (local.get 0))) (local.set $i (i32.const 1)) (local.set $y (local.get $x))) (catch_all (br $l)))) (i32.add (local.get $x) (local.get $y))))`,
    [[0], [1]],
  ],
];

/** Each call's result on a fresh instance, or that it trapped or threw. */
function results(bytes: Uint8Array, calls: Case[4]): string[] {
  const module = new WebAssembly.Module(bytes as BufferSource);
  return calls.map((args) => {
    const f = new WebAssembly.Instance(module).exports['f'] as (...a: unknown[]) => unknown;
    try {
      return String(f(...args));
    } catch (e) {
      return (e as Error).name;
    }
  });
}

describe('release review of 4.3.0 — the optimizer keeps what a program does', () => {
  for (const [where, what, mode, wat, calls] of CASES) {
    it(`${where}: ${what} (${mode})`, () => {
      const before = assemble(wat);
      assert(before !== undefined, 'the case does not assemble');
      assertEquals(results(optimizeAs(before, mode), calls), results(before, calls));
    });
  }

  it('SimplifyLocals: a write no handler reads does not keep a call from moving past it', () => {
    const before = assemble(`(module
      (tag $e)
      (func $thr7 (param i32) (result i32) (if (local.get 0) (then (throw $e))) (i32.const 7))
      (func (export "f") (param i32) (result i32) (local $x i32) (local $y i32) (local $i i32)
        (try (do (local.set $x (call $thr7 (local.get 0))) (local.set $i (i32.const 1)) (local.set
        $y (local.get $x)) (loop $l (local.set $y (i32.add (local.get $y) (local.get $i)))
        (local.set $i (i32.add (local.get $i) (i32.const 1))) (br_if $l (i32.lt_s (local.get $i)
        (i32.const 4)))) (local.set $x (i32.add (local.get $x) (local.get $y)))) (catch_all
        (return (i32.const 9)))) (local.get $x)))`);
    assert(before !== undefined, 'the case does not assemble');
    const after = optimizeAs(before, 'SimplifyLocals');
    assertEquals(results(after, [[0], [1]]), results(before, [[0], [1]]));
    // `$y` takes the call's value from the tee that sets `$x`: no copy of a local is left.
    const { text } = wasm2wat(after);
    assert(!/local\.set \d+\s*\(local\.get/.test(text), text);
  });

  // Not run: without its guard the function calls itself for ever.
  it('OnceReduction: a once function whose work is a tail call to itself keeps its guard', () => {
    const before = assemble(`(module (global $g (mut i32) (i32.const 0))
      (func $once (if (global.get $g) (then (return))) (global.set $g (i32.const 1))
        (return_call $once))
      (func (export "f") (result i32) (call $once) (i32.const 7)))`);
    assert(before !== undefined, 'the case does not assemble');
    const { text } = wasm2wat(optimizeAs(before, 'OnceReduction'));
    assert(text.includes('global.get') && text.includes('global.set'), text);
  });
});
