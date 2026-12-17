// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// Precompute, open-work 31 step 25: a value known behind local writes still folds, the writes kept
// (upstream's Precompute evaluates with local writes allowed and keeps the children that write).
// The shape is what inlining leaves: an argument's constant teed into the callee's local, then
// shifted, wrapped and tested. Each case RUNS the module before and after the pass alone.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { wasm2wat } from '../../../src/tools/wasm2wat.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { wasmValidate } from '../../../src/tools/wasm-validate.ts';
import { allFeatures } from '../../../src/core/feature.ts';

function pc(wat: string) {
  const before = wat2wasm(wat, { textForm: false }).binary;
  const m = readForPasses(before);
  new PassRunner(m, {}).add('Precompute').run();
  const out = writeWasm(m);
  expect(wasmValidate(out, { features: allFeatures() }).errors.map((e) => e.message)).toEqual([]);
  return { before, after: out, text: wasm2wat(out).text };
}

async function same(before: Uint8Array, after: Uint8Array, inputs: (number | bigint)[][]) {
  const run = async (b: Uint8Array, a: (number | bigint)[]) => {
    const { instance } = await WebAssembly.instantiate(b as BufferSource, {});
    const f = (instance.exports as Record<string, unknown>)['f'] as (...a: unknown[]) => unknown;
    return String(f(...a));
  };
  for (const a of inputs) {
    expect(`${a} -> ${await run(after, a)}`).toBe(`${a} -> ${await run(before, a)}`);
  }
}

describe('a constant behind local writes', () => {
  it('wrap(shr_u(tee $l C, 52)) folds; the write to $l stays for its later read', async () => {
    const { before, after, text } = pc(`(module (func (export "f") (result i64)
      (local i64 i32)
      (local.set 1 (i32.wrap_i64 (i64.shr_u (local.tee 0 (i64.const 4611686018427387904)) (i64.const 52))))
      (i64.add (local.get 0) (i64.extend_i32_u (local.get 1)))))`);
    expect(text).not.toContain('shr_u');
    expect(text).not.toContain('wrap');
    expect(text).toContain('local.set 0');
    await same(before, after, [[]]);
  });

  it('an if on such a value takes its arm, the writes first', async () => {
    const { before, after, text } = pc(`(module (func (export "f") (result i32)
      (local i64 i32)
      (if (local.tee 1 (i32.wrap_i64 (i64.shr_u (local.tee 0 (i64.const 4611686018427387904)) (i64.const 52))))
        (then (local.set 1 (i32.sub (local.get 1) (i32.const 1023))))
        (else (local.set 1 (i32.const -5))))
      (i32.add (local.get 1) (i32.wrap_i64 (local.get 0)))))`);
    expect(text).not.toContain('if');
    expect(text).not.toContain('-5');
    await same(before, after, [[]]);
  });

  it('NOT when the written value is not a constant', async () => {
    const { before, after, text } = pc(`(module (func (export "f") (param i64) (result i32)
      (local i64)
      (i32.wrap_i64 (i64.shr_u (local.tee 1 (local.get 0)) (i64.const 52)))))`);
    expect(text).toContain('shr_u');
    await same(before, after, [[0n], [4611686018427387904n], [-1n]]);
  });
});
