// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// CodeFolding, open-work 31 step 28: the value every way out of a block carries is written once,
// after the block, which becomes void. A block that is the first operand of a statement runs
// before that statement instead, the value taking its place. Each module RUNS before and after
// the pass alone.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { wasm2wat } from '../../../src/tools/wasm2wat.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { wasmValidate } from '../../../src/tools/wasm-validate.ts';
import { allFeatures } from '../../../src/core/feature.ts';

function fold(wat: string) {
  const before = wat2wasm(wat, { textForm: false }).binary;
  const m = readForPasses(before);
  new PassRunner(m, { shrinkLevel: 2 }).add('CodeFolding').run();
  const out = writeWasm(m);
  expect(wasmValidate(out, { features: allFeatures() }).errors.map((e) => e.message)).toEqual([]);
  return { before, after: out, text: wasm2wat(out).text };
}

async function same(before: Uint8Array, after: Uint8Array, inputs: number[]) {
  const run = async (b: Uint8Array, x: number) => {
    const { instance } = await WebAssembly.instantiate(b as BufferSource, {});
    const e = instance.exports as Record<string, unknown>;
    const r = (e['f'] as (x: number) => number)(x);
    const g = e['g'] as WebAssembly.Global | undefined;
    return `${r} ${g?.value ?? ''}`;
  };
  for (const x of inputs) {
    expect(`${x} -> ${await run(after, x)}`).toBe(`${x} -> ${await run(before, x)}`);
  }
}

const count = (text: string, op: string) => text.split(op).length - 1;

describe("the value a block's ways out share", () => {
  it('a block in a list: the value once, after it', async () => {
    const { before, after, text } = fold(`(module
      (func (export "f") (param i32) (result i32) (local i32)
        (block $b (result i32)
          (local.set 1 (i32.mul (local.get 0) (i32.const 3)))
          (br_table 0 1 (i32.const 0) (i32.const 0)) drop
          (if (i32.gt_u (local.get 0) (i32.const 9)) (then (br $b (local.get 1))))
          (local.set 1 (i32.add (local.get 1) (i32.const 1)))
          (local.get 1))))`);
    // The br_table to $b leaves it alone; this checks the shape without one below.
    expect(count(text, 'br_table')).toBe(1);
    await same(before, after, [0, 5, 10, 100]);
  });

  it('a block with only plain branches: the value written once', async () => {
    const { before, after, text } = fold(`(module
      (func (export "f") (param i32) (result i32) (local i32)
        (local.set 1 (i32.mul (local.get 0) (i32.const 3)))
        (block $b (result i32)
          (if (i32.gt_u (local.get 0) (i32.const 9)) (then (br $b (local.get 1))))
          (if (i32.gt_u (local.get 0) (i32.const 4)) (then (br $b (local.get 1))))
          (local.set 1 (i32.add (local.get 1) (i32.const 1)))
          (local.get 1))))`);
    expect(text).not.toContain('(block (result i32)');
    expect(count(text, 'local.get 1')).toBe(2);
    await same(before, after, [0, 5, 10, 100]);
  });

  it("a block that is a statement's first operand runs before it", async () => {
    const { before, after, text } = fold(`(module
      (global (export "g") (mut i32) (i32.const 0))
      (func (export "f") (param i32) (result i32) (local i32)
        (global.set 0
          (block $b (result i32)
            (local.set 1 (i32.mul (local.get 0) (i32.const 3)))
            (br_if $b (local.get 1) (i32.gt_u (local.get 0) (i32.const 9)))
            drop
            (if (i32.gt_u (local.get 0) (i32.const 4)) (then (br $b (local.get 1))))
            (local.get 1)))
        (local.get 1)))`);
    // A br_if carries the value too, and falls through: nothing folds.
    expect(count(text, '(local.get 1)')).toBeGreaterThanOrEqual(3);
    await same(before, after, [0, 5, 10, 100]);
  });

  it("a statement's first operand, plain branches only: hoisted, no block added", async () => {
    const { before, after, text } = fold(`(module
      (global (export "g") (mut i32) (i32.const 0))
      (func (export "f") (param i32) (result i32) (local i32)
        (global.set 0
          (block $b (result i32)
            (local.set 1 (i32.mul (local.get 0) (i32.const 3)))
            (if (i32.gt_u (local.get 0) (i32.const 9)) (then (br $b (local.get 1))))
            (local.set 1 (i32.add (local.get 1) (i32.const 1)))
            (local.get 1)))
        (local.get 1)))`);
    expect(text).toMatch(
      /\(block {2};; label = @1\n[\s\S]*\)\n\s*\(global\.set 0\n\s*\(local\.get 1\)\)/,
    );
    expect(count(text, '(block')).toBe(1);
    await same(before, after, [0, 5, 10, 100]);
  });

  it('NOT a block that is a later operand: moving it would run it first', async () => {
    const { before, after, text } = fold(`(module
      (global (export "g") (mut i32) (i32.const 0))
      (func (export "f") (param i32) (result i32) (local i32)
        (i32.add
          (global.get 0)
          (block $b (result i32)
            (global.set 0 (local.get 0))
            (if (i32.gt_u (local.get 0) (i32.const 9)) (then (br $b (local.get 0))))
            (local.get 0)))))`);
    expect(text).toContain('(result i32)');
    await same(before, after, [0, 5, 10, 100]);
  });
});
