// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// LocalCSE, open-work 31 step 27: an `if`'s `then` arm is entered only from its condition, so what
// the condition computed is reused there (upstream's `connectAdjacentBlocks`); its `else` arm is
// not. The shape is every allocator's grow check: `memory.size << 16` compared, then recomputed.
// Each module RUNS before and after the pass alone.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { wasm2wat } from '../../../src/tools/wasm2wat.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { wasmValidate } from '../../../src/tools/wasm-validate.ts';
import { allFeatures } from '../../../src/core/feature.ts';

function cse(wat: string) {
  const before = wat2wasm(wat, { textForm: false }).binary;
  const m = readForPasses(before);
  new PassRunner(m, { shrinkLevel: 2 }).add('LocalCSE').run();
  const out = writeWasm(m);
  expect(wasmValidate(out, { features: allFeatures() }).errors.map((e) => e.message)).toEqual([]);
  return { before, after: out, text: wasm2wat(out).text };
}

async function same(before: Uint8Array, after: Uint8Array, inputs: number[]) {
  const run = async (b: Uint8Array, x: number) => {
    const { instance } = await WebAssembly.instantiate(b as BufferSource, {});
    return String(((instance.exports as Record<string, unknown>)['f'] as (x: number) => number)(x));
  };
  for (const x of inputs) {
    expect(`${x} -> ${await run(after, x)}`).toBe(`${x} -> ${await run(before, x)}`);
  }
}

const count = (text: string, op: string) => text.split(op).length - 1;

describe("an if's condition and its arms", () => {
  it('the then arm reuses what the condition computed', async () => {
    const { before, after, text } = cse(`(module (memory 1)
      (func (export "f") (param i32) (result i32)
        (if (result i32) (i32.gt_u (local.get 0) (i32.shl (memory.size) (i32.const 16)))
          (then (i32.sub (local.get 0) (i32.shl (memory.size) (i32.const 16))))
          (else (i32.const -1)))))`);
    expect(count(text, 'memory.size')).toBe(1);
    await same(before, after, [0, 65535, 65536, 70000]);
  });

  it('NOT the else arm, which the condition does not lead into alone', async () => {
    const { before, after, text } = cse(`(module (memory 1)
      (func (export "f") (param i32) (result i32)
        (if (result i32) (i32.gt_u (local.get 0) (i32.shl (memory.size) (i32.const 16)))
          (then (i32.const -1))
          (else (i32.sub (local.get 0) (i32.shl (memory.size) (i32.const 16)))))))`);
    expect(count(text, 'memory.size')).toBe(2);
    await same(before, after, [0, 65535, 65536, 70000]);
  });

  it('NOT after the then arm writes what the value reads', async () => {
    const { before, after, text } = cse(`(module (memory 1 2)
      (func (export "f") (param i32) (result i32)
        (if (result i32) (i32.gt_u (local.get 0) (i32.shl (memory.size) (i32.const 16)))
          (then
            (drop (memory.grow (i32.const 1)))
            (i32.sub (local.get 0) (i32.shl (memory.size) (i32.const 16))))
          (else (i32.const -1)))))`);
    expect(count(text, 'memory.size')).toBe(2);
    await same(before, after, [0, 70000]);
  });
});
