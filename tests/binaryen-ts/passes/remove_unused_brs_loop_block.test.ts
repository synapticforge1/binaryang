// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// RemoveUnusedBrs, open-work 31 step 47 (upstream's `optimizeLoop`, whose loop body is a block that
// may carry a name): a loop whose body is one named block ending `(br $in)` gets the loop rules on
// that block's statements, and a `br_if` out of that block with statements after it, the block's
// only branch, becomes an `if` holding them. Each case RUNS the module before and after the pass
// alone; the controls are a second branch to the block and a `br_if` to another label.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { wasm2wat } from '../../../src/tools/wasm2wat.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { wasmValidate } from '../../../src/tools/wasm-validate.ts';
import { allFeatures } from '../../../src/core/feature.ts';

function rub(wat: string) {
  const before = wat2wasm(wat, { textForm: false }).binary;
  const m = readForPasses(before);
  new PassRunner(m, { shrinkLevel: 2 }).add('RemoveUnusedBrs').run();
  const out = writeWasm(m);
  expect(wasmValidate(out, { features: allFeatures() }).errors.map((e) => e.message)).toEqual([]);
  return { before, after: out, text: wasm2wat(out).text };
}

async function same(before: Uint8Array, after: Uint8Array) {
  const run = async (b: Uint8Array, x: number) => {
    const { instance } = await WebAssembly.instantiate(b as BufferSource, {});
    return String(((instance.exports as Record<string, unknown>)['f'] as (x: number) => number)(x));
  };
  for (const x of [0, 1, 3, 7, 10]) {
    expect(`${x} -> ${await run(after, x)}`).toBe(`${x} -> ${await run(before, x)}`);
  }
}

// Counts up to the parameter; $b's `br_if` leaves to the code after the loop's block.
const loop = (inner: string) =>
  `(module
  (func (export "f") (param i32) (result i32) (local i32) (local i32)
    (loop $in
      (block $b
        ${inner}
        (br $in)))
    (i32.add (local.get 1) (i32.mul (local.get 2) (i32.const 100)))))`;

describe('a loop whose body is one named block', () => {
  it('a br_if out of the block, its only branch, with statements after it, is an if', async () => {
    const { before, after, text } = rub(loop(`
        (local.set 2 (i32.add (local.get 2) (i32.const 1)))
        (br_if $b (i32.ge_u (local.get 1) (local.get 0)))
        (local.set 1 (i32.add (local.get 1) (i32.const 1)))`));
    expect(text).not.toContain('br_if');
    await same(before, after);
  });

  it('NOT when another branch also leaves to the block', async () => {
    const { before, after, text } = rub(loop(`
        (br_if $b (i32.gt_u (local.get 2) (i32.const 50)))
        (local.set 2 (i32.add (local.get 2) (i32.const 1)))
        (br_if $b (i32.ge_u (local.get 1) (local.get 0)))
        (local.set 1 (i32.add (local.get 1) (i32.const 1)))`));
    expect(text.split('br_if').length - 1).toBe(2);
    await same(before, after);
  });

  it('an if whose arm leaves goes before the rest, in the block', async () => {
    const { before, after, text } = rub(`(module
      (func (export "f") (param i32) (result i32) (local i32)
        (block $out
          (loop $in
            (block $b
              (local.set 1 (i32.add (local.get 1) (i32.const 1)))
              (if (i32.ge_u (local.get 1) (local.get 0)) (then (local.set 1 (i32.const 99)) (br $out)))
              (local.set 1 (i32.add (local.get 1) (i32.const 2)))
              (br $in))))
        (local.get 1)))`);
    expect(text).toContain('else');
    await same(before, after);
  });
});
