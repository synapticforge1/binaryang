// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// Vacuum, open-work 31 step 17: a drop of a tee is a set (upstream's `visitDrop`). The value
// is still computed and written; only the push and its drop go. Nine of these survived the six
// real-compiler modules' -Oz before. Each case RUNS the module before and after.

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
/** Vacuum alone. */
function vac(wat: string) {
  const before = wat2wasm(wat, { textForm: false }).binary;
  const m = readForPasses(before);
  new PassRunner(m, {}).add('Vacuum').run();
  const out = writeWasm(m);
  const { errors } = wasmValidate(out, { features: allFeatures() });
  expect(errors.map((e) => e.message)).toEqual([]);
  return { before, after: out, text: wasm2wat(out).text };
}
async function same(before: Uint8Array, after: Uint8Array, inputs: number[][]) {
  const run = async (b: Uint8Array, a: number[]) => {
    let log = '';
    const { instance } = await WebAssembly.instantiate(b as BufferSource, {
      env: {
        see: (x: number) => {
          log += `${x};`;
          return x + 1;
        },
      },
    });
    const ex = instance.exports as Record<string, unknown>;
    try {
      return `${String((ex['f'] as Fn)(...a))} ${log}`;
    } catch (e) {
      return `trap: ${(e as Error).message} ${log}`;
    }
  };
  for (const a of inputs) expect(await run(after, a)).toBe(await run(before, a));
}
const count = (text: string, op: string) => text.split(op).length - 1;

describe('Vacuum: a dropped tee becomes a set', () => {
  it('the value is still written, and read afterwards', async () => {
    const { before, after, text } = vac(`(module
      (func (export "f") (param i32) (result i32) (local i32)
        (drop (local.tee 1 (i32.and (local.get 0) (i32.const 31))))
        (i32.mul (local.get 1) (i32.const 3))))`);
    expect(count(text, 'local.tee')).toBe(0);
    expect(count(text, 'drop')).toBe(0);
    expect(count(text, 'local.set 1')).toBe(1);
    await same(before, after, [[0], [1], [31], [32], [-1], [12345]]);
  });

  it('a value with effects keeps them, in order', async () => {
    const { before, after, text } = vac(`(module
      (import "env" "see" (func $see (param i32) (result i32)))
      (func (export "f") (param i32) (result i32) (local i64)
        (drop (local.tee 1 (i64.extend_i32_s (call $see (local.get 0)))))
        (drop (call $see (i32.wrap_i64 (local.get 1))))
        (i32.wrap_i64 (i64.shr_s (local.get 1) (i64.const 1)))))`);
    expect(count(text, 'local.tee')).toBe(0);
    expect(count(text, 'local.set 1')).toBe(1);
    await same(before, after, [[0], [7], [-8]]);
  });

  it('a tee that is NOT dropped stays a tee', async () => {
    const { before, after, text } = vac(`(module
      (func (export "f") (param i32) (result i32) (local i32)
        (i32.add (local.tee 1 (i32.add (local.get 0) (i32.const 1))) (local.get 1))))`);
    expect(count(text, 'local.tee')).toBe(1);
    await same(before, after, [[0], [5], [-1]]);
  });
});
