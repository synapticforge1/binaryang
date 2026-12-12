// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// SimplifyLocals' equivalent locals, upstream's late EquivalentOptimizer (open-work 31, step 45):
// after `local.set $x (local.get $y)`, along straight-line code, a read of either reads the one
// with more reads, and the copy then sinks into its first read as a tee. Six -Oz −42, corpus −168.

import { assert, assertEquals } from '@std/assert';
import { test } from 'node:test';

import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { createPass, defaultPassOptions } from '../../../src/passes/index.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { formatErrors, hasErrors } from '../../../src/core/error.ts';
import { ExpressionKind } from '../../../src/ir/expressions.ts';
import { walkExpression } from '../../../src/ir/walk.ts';
import type { WasmModule } from '../../../src/ir/module.ts';

function moduleOf(wat: string): WasmModule {
  const r = wat2wasm(wat);
  assert(!hasErrors(r.errors), formatErrors(r.errors));
  return readForPasses(r.binary);
}

function count(mod: WasmModule, kind: ExpressionKind): number {
  let n = 0;
  for (const fn of mod.functions) walkExpression(fn.body, (e) => void (e.kind === kind && n++));
  return n;
}

/** `f` before and after SimplifyLocals, on each argument list: the same results, and the module. */
async function same(wat: string, args: number[][]): Promise<WasmModule> {
  const before = moduleOf(wat);
  const after = moduleOf(wat);
  createPass('SimplifyLocals').run(after, defaultPassOptions);
  const run = async (m: WasmModule) => {
    const bytes = writeWasm(m);
    assert(WebAssembly.validate(bytes as BufferSource));
    const { instance } = await WebAssembly.instantiate(bytes as BufferSource);
    const f = instance.exports['f'] as (...a: number[]) => number;
    return args.map((a) => f(...a));
  };
  assertEquals(await run(after), await run(before));
  return after;
}

test('a read of the copied local reads the copy, and the copy becomes a tee', async () => {
  // Local 1 is read three times, local 0 once after the copy: that read moves to local 1, and
  // the set, local 1's only write, sinks into local 1's first read.
  const m = await same(
    `(module (func (export "f") (param i32) (result i32)
      (local i32)
      (local.set 1 (local.get 0))
      (i32.add
        (i32.mul (local.get 1) (local.get 0))
        (i32.add (local.get 1) (local.get 1)))))`,
    [[0], [3], [-7]],
  );
  assertEquals(count(m, ExpressionKind.LocalSet), 0);
  assertEquals(count(m, ExpressionKind.LocalTee), 1);
  let reads0 = 0;
  for (const fn of m.functions) {
    walkExpression(fn.body, (e) => {
      if (e.kind === ExpressionKind.LocalGet && (e.var as { value: number }).value === 0) reads0++;
    });
  }
  assertEquals(reads0, 1); // only the copy's own read
});

test('a write to either local between ends what is known', async () => {
  await same(
    `(module (func (export "f") (param i32) (result i32)
      (local i32)
      (local.set 1 (local.get 0))
      (local.set 0 (i32.const 5))
      (i32.add
        (i32.mul (local.get 1) (local.get 0))
        (i32.add (local.get 1) (local.get 1)))))`,
    [[0], [3], [-7]],
  );
  await same(
    `(module (func (export "f") (param i32) (result i32)
      (local i32)
      (local.set 1 (local.get 0))
      (local.set 1 (i32.add (local.get 1) (i32.const 1)))
      (i32.add
        (i32.mul (local.get 1) (local.get 0))
        (i32.add (local.get 0) (local.get 0)))))`,
    [[0], [3], [-7]],
  );
});

test('a merge ends what is known: a copy in one arm, a loop, a branch target', async () => {
  await same(
    `(module (func (export "f") (param i32 i32) (result i32)
      (local i32)
      (local.set 2 (local.get 1))
      (if (local.get 0) (then (local.set 2 (local.get 0))))
      (i32.add (i32.mul (local.get 0) (local.get 2)) (i32.add (local.get 2) (local.get 2)))))`,
    [[0, 4], [3, 4], [-7, 2]],
  );
  await same(
    `(module (func (export "f") (param i32 i32) (result i32)
      (local i32 i32)
      (local.set 2 (local.get 1))
      (loop $l
        (local.set 3 (i32.add (local.get 3) (local.get 2)))
        (local.set 2 (local.get 0))
        (local.set 1 (i32.sub (local.get 1) (i32.const 1)))
        (br_if $l (i32.gt_s (local.get 1) (i32.const 0))))
      (i32.add (local.get 3) (i32.add (local.get 2) (local.get 0)))))`,
    [[2, 3], [5, 1], [-1, 4]],
  );
  await same(
    `(module (func (export "f") (param i32 i32) (result i32)
      (local i32)
      (local.set 2 (local.get 1))
      (block $b
        (br_if $b (local.get 0))
        (local.set 2 (local.get 0)))
      (i32.add (i32.mul (local.get 1) (local.get 2)) (i32.add (local.get 2) (local.get 2)))))`,
    [[0, 4], [3, 4], [-7, 2]],
  );
});

test('a copy into a local that already holds the value goes', async () => {
  const m = await same(
    `(module (func (export "f") (param i32) (result i32)
      (local i32)
      (local.set 1 (local.get 0))
      (drop (i32.add (local.get 1) (local.get 1)))
      (local.set 1 (local.get 0))
      (i32.add (local.get 1) (i32.add (local.get 1) (local.get 1)))))`,
    [[0], [3], [-7]],
  );
  assert(count(m, ExpressionKind.LocalSet) + count(m, ExpressionKind.LocalTee) <= 1);
});
