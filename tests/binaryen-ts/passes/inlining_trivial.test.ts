// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// Inlining, open-work 31 step 21: upstream 133's `TrivialInstruction::Shrinks`. A function whose
// body is one instruction on `local.get 0, 1, …` in order is inlined at every level — at -Oz too,
// where a size-3 function with two callers was not — and the arguments meet the instruction. A
// body that reads its parameters out of order is left to the size rules. Each case RUNS the
// module before and after.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { wasm2wat } from '../../../src/tools/wasm2wat.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { wasmValidate } from '../../../src/tools/wasm-validate.ts';
import { allFeatures } from '../../../src/core/feature.ts';

type Fn = (...a: number[]) => unknown;
/** Inlining alone, at -Oz's levels. */
function inline(wat: string) {
  const before = wat2wasm(wat, { textForm: false }).binary;
  const m = readForPasses(before);
  new PassRunner(m, { optimizeLevel: 2, shrinkLevel: 2 }).add('Inlining').run();
  const out = writeWasm(m);
  const { errors } = wasmValidate(out, { features: allFeatures() });
  expect(errors.map((e) => e.message)).toEqual([]);
  return { before, after: out, text: wasm2wat(out).text };
}
async function same(before: Uint8Array, after: Uint8Array, inputs: number[][]) {
  const run = async (b: Uint8Array, a: number[]) => {
    const { instance } = await WebAssembly.instantiate(b as BufferSource);
    return String((instance.exports['f'] as Fn)(...a));
  };
  for (const a of inputs) expect(await run(after, a)).toBe(await run(before, a));
}
const count = (text: string, op: string) => text.split(op).length - 1;
const INPUTS = [[0, 1], [1.5, -2], [-7, 4], [3, 3]];

describe('Inlining at -Oz: one instruction on the parameters in order (step 21)', () => {
  it('f64.gt of the two parameters, called twice: inlined at both calls', async () => {
    const { before, after, text } = inline(`(module
      (func $gt (param f64 f64) (result i32) (f64.gt (local.get 0) (local.get 1)))
      (func (export "f") (param f64 f64) (result i32)
        (i32.add (call $gt (local.get 0) (local.get 1)) (call $gt (local.get 1) (f64.const 2)))))`);
    expect(count(text, 'call ')).toBe(0);
    expect(count(text, 'f64.gt')).toBe(2);
    await same(before, after, INPUTS);
  });

  it('the parameters read out of order: the call stays (size 3, two callers, -Oz)', async () => {
    const { before, after, text } = inline(`(module
      (func $lt (param f64 f64) (result i32) (f64.gt (local.get 1) (local.get 0)))
      (func (export "f") (param f64 f64) (result i32)
        (i32.add (call $lt (local.get 0) (local.get 1)) (call $lt (local.get 1) (f64.const 2)))))`);
    expect(count(text, 'call ')).toBe(2);
    await same(before, after, INPUTS);
  });
});
