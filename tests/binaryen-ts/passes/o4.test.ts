// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// -O4 as upstream runs it (owner, 2026-12-11: "add the -O4 cli option to match upstream"): -O3's
// pipeline, and at the start of each run of the function passes, after SSANoMerge, Flatten, then
// SimplifyLocals with no tees and no block results, then LocalCSE (`pass.cpp`,
// `addDefaultFunctionOptimizationPasses`, version_134). Before this -O4 ran -O3's passes and
// nothing more.

import { assert, assertEquals } from '@std/assert';
import { test } from 'node:test';

import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { createPass, defaultPassOptions, PassRunner } from '../../../src/passes/index.ts';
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

const queued = (optimizeLevel: 3 | 4) =>
  new PassRunner(moduleOf('(module)'), { optimizeLevel, shrinkLevel: 0 })
    .addDefaultOptimizationPasses().queue.map((p) => p.name);

test('-O4 runs -O3 with Flatten, SimplifyLocalsNoTeeNoStructure, LocalCSE after each SSANoMerge', () => {
  const o3 = queued(3);
  const o4 = queued(4);
  const extra = ['Flatten', 'SimplifyLocalsNoTeeNoStructure', 'LocalCSE'];
  // Taking the three out after each SSANoMerge gives -O3's list back.
  const back: string[] = [];
  for (let i = 0; i < o4.length; i++) {
    back.push(o4[i]!);
    if (o4[i] === 'SSANoMerge') {
      assertEquals(o4.slice(i + 1, i + 4), extra);
      i += 3;
    }
  }
  assertEquals(back, o3);
  assertEquals(o4.filter((n) => n === 'Flatten').length, 4); // once, and once per inlining round
  assert(!o3.includes('Flatten'));
});

test('SimplifyLocalsNoTeeNoStructure: a set sinks into its one read, never as a tee', () => {
  const wat = `(module
    (func (export "f") (param i32) (result i32)
      (local i32 i32)
      (local.set 1 (i32.mul (local.get 0) (i32.const 3)))
      (local.set 2 (i32.add (local.get 0) (i32.const 5)))
      (i32.add (i32.add (local.get 1) (local.get 2)) (local.get 2))))`;
  const plain = moduleOf(wat);
  createPass('SimplifyLocals').run(plain, defaultPassOptions);
  assertEquals(count(plain, ExpressionKind.LocalTee), 1);

  const noTee = moduleOf(wat);
  // Upstream's name, in its kebab form.
  createPass('simplify-locals-notee-nostructure').run(noTee, defaultPassOptions);
  assertEquals(count(noTee, ExpressionKind.LocalTee), 0);
  // Local 1, read once, sank; local 2, read twice, stayed.
  assertEquals(count(noTee, ExpressionKind.LocalSet), 1);
  assert(WebAssembly.validate(writeWasm(noTee) as BufferSource));
});

test('SimplifyLocalsNoTeeNoStructure: no block gets a set value as its result', () => {
  const wat = `(module
    (func (export "f") (param i32) (result i32)
      (local i32)
      (block $b
        (if (local.get 0) (then (local.set 1 (i32.const 7)) (br $b)))
        (local.set 1 (i32.const 9)))
      (local.get 1)))`;
  const plain = moduleOf(wat);
  createPass('SimplifyLocals').run(plain, defaultPassOptions);
  const noStructure = moduleOf(wat);
  createPass('SimplifyLocalsNoTeeNoStructure').run(noStructure, defaultPassOptions);
  // SimplifyLocals gives the block the value; the variant leaves both sets where they are.
  assert(count(plain, ExpressionKind.LocalSet) < 2);
  assertEquals(count(noStructure, ExpressionKind.LocalSet), 2);
});

test('-O4 output validates and computes what -O3 does', async () => {
  const wat = `(module
    (func $sq (param i32) (result i32) (i32.mul (local.get 0) (local.get 0)))
    (func (export "f") (param i32 i32) (result i32)
      (local i32)
      (local.set 2 (i32.add (call $sq (local.get 0)) (call $sq (local.get 1))))
      (if (result i32) (i32.gt_u (local.get 2) (i32.const 100))
        (then (i32.sub (local.get 2) (i32.add (local.get 0) (local.get 1))))
        (else (i32.add (local.get 2) (i32.add (local.get 0) (local.get 1)))))))`;
  const run = async (optimizeLevel: 3 | 4) => {
    const mod = moduleOf(wat);
    new PassRunner(mod, { optimizeLevel, shrinkLevel: 0 }).addDefaultOptimizationPasses().run();
    const bytes = writeWasm(mod);
    assert(WebAssembly.validate(bytes as BufferSource));
    const { instance } = await WebAssembly.instantiate(bytes as BufferSource);
    const f = instance.exports['f'] as (a: number, b: number) => number;
    return [[1, 2], [7, 9], [-3, 40], [0, 0]].map(([a, b]) => f(a!, b!));
  };
  assertEquals(await run(4), await run(3));
});

test('-O4 optimizes a function Flatten cannot flatten, leaving it unflattened', async () => {
  // Upstream's -O4 crashes here ("UNREACHABLE executed at Flatten.cpp", version 134).
  const wat = `(module
    (tag $e (param i32))
    (func (export "f") (param i32) (result i32)
      (block $h (result i32)
        (try_table (catch $e $h)
          (if (local.get 0) (then (throw $e (i32.add (local.get 0) (i32.const 7))))))
        (i32.const 3))))`;
  const run = async (optimizeLevel: 3 | 4) => {
    const mod = moduleOf(wat);
    new PassRunner(mod, { optimizeLevel, shrinkLevel: 0 }).addDefaultOptimizationPasses().run();
    const bytes = writeWasm(mod);
    assert(WebAssembly.validate(bytes as BufferSource));
    const { instance } = await WebAssembly.instantiate(bytes as BufferSource);
    const f = instance.exports['f'] as (a: number) => number;
    return [0, 1, 5].map(f);
  };
  assertEquals(await run(4), await run(3));
  // An explicit --flatten refuses, as upstream's does.
  const mod = moduleOf(wat);
  let refused = '';
  try {
    createPass('Flatten').run(mod, defaultPassOptions);
  } catch (e) {
    refused = (e as Error).message;
  }
  assert(refused.includes('try_table is not supported'), refused);
});
