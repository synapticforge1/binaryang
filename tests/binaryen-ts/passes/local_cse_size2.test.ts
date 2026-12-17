// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// LocalCSE, open-work 31 step 18 (divergence CS1): a repeated size-2 expression is reused when
// shrinking too — upstream's -Os / -Oz ask size 3. The common case is a debug build's frame read,
// `(i32.load offset=N (local.get $sp))`, repeated with no write in between. A store between two
// reads still refuses it. Each case RUNS the module before and after.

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
/** LocalCSE alone, at -Oz's levels. */
function cse(wat: string) {
  const before = wat2wasm(wat, { textForm: false }).binary;
  const m = readForPasses(before);
  new PassRunner(m, { optimizeLevel: 2, shrinkLevel: 2 }).add('LocalCSE').run();
  const out = writeWasm(m);
  const { errors } = wasmValidate(out, { features: allFeatures() });
  expect(errors.map((e) => e.message)).toEqual([]);
  return { before, after: out, text: wasm2wat(out).text };
}
async function same(before: Uint8Array, after: Uint8Array, inputs: number[][]) {
  const run = async (b: Uint8Array, a: number[]) => {
    const { instance } = await WebAssembly.instantiate(b as BufferSource);
    const ex = instance.exports as Record<string, unknown>;
    // A frame at 64: four words, set from the argument.
    const mem = new Int32Array((ex['memory'] as WebAssembly.Memory).buffer);
    mem.set([a[0]! * 3, a[0]! + 5, a[0]! ^ 0x55, 7], 16);
    try {
      return `${String((ex['f'] as Fn)(64))} ${mem.slice(16, 20).join(',')}`;
    } catch (e) {
      return `trap: ${(e as Error).message}`;
    }
  };
  for (const a of inputs) expect(await run(after, a)).toBe(await run(before, a));
}
const count = (text: string, op: string) => text.split(op).length - 1;

describe('LocalCSE at -Oz: a repeated size-2 expression is reused (CS1)', () => {
  it('two frame reads with no write between them: one load, then a read of the tee', async () => {
    const { before, after, text } = cse(`(module
      (memory (export "memory") 1)
      (func (export "f") (param $sp i32) (result i32)
        (i32.add
          (i32.mul (i32.load offset=4 (local.get $sp)) (i32.load offset=8 (local.get $sp)))
          (i32.load offset=4 (local.get $sp)))))`);
    expect(count(text, 'i32.load offset=4')).toBe(1);
    expect(count(text, 'local.tee')).toBe(1);
    await same(before, after, [[0], [1], [-7], [1000]]);
  });

  it('a store between the reads refuses it: both loads stay', async () => {
    const { before, after, text } = cse(`(module
      (memory (export "memory") 1)
      (func (export "f") (param $sp i32) (result i32) (local i32)
        (local.set 1 (i32.load offset=4 (local.get $sp)))
        (i32.store offset=4 (local.get $sp) (i32.const 99))
        (i32.add (local.get 1) (i32.load offset=4 (local.get $sp)))))`);
    expect(count(text, 'i32.load offset=4')).toBe(2);
    expect(count(text, 'local.tee')).toBe(0);
    await same(before, after, [[0], [1], [-7], [1000]]);
  });
});
