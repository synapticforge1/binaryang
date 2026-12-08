// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// Vacuum, open-work 31 step 29: upstream's empty-arm rules for an `if` (an empty `else` goes, an
// empty `then` inverts the condition, an `if` with nothing in either arm is its condition) and
// a `drop` of any value computed for nothing. Each module RUNS before and after the pass alone.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { wasm2wat } from '../../../src/tools/wasm2wat.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { wasmValidate } from '../../../src/tools/wasm-validate.ts';
import { allFeatures } from '../../../src/core/feature.ts';

function vacuum(wat: string) {
  const before = wat2wasm(wat, { textForm: false }).binary;
  const m = readForPasses(before);
  new PassRunner(m, { shrinkLevel: 2 }).add('Vacuum').run();
  const out = writeWasm(m);
  expect(wasmValidate(out, { features: allFeatures() }).errors.map((e) => e.message)).toEqual([]);
  return { before, after: out, text: wasm2wat(out).text };
}

async function same(before: Uint8Array, after: Uint8Array, inputs: number[]) {
  const run = async (b: Uint8Array, x: number) => {
    const { instance } = await WebAssembly.instantiate(b as BufferSource, {});
    const e = instance.exports as Record<string, unknown>;
    try {
      return String((e['f'] as (x: number) => number)(x));
    } catch (err) {
      return `trap ${(err as Error).message}`;
    }
  };
  for (const x of inputs) {
    expect(`${x} -> ${await run(after, x)}`).toBe(`${x} -> ${await run(before, x)}`);
  }
}

describe("an if's empty arms", () => {
  it('an else left empty is not written (one byte; the printed text hides it)', async () => {
    const wat = (arms: string) =>
      `(module (global $g (mut i32) (i32.const 0))
      (func (export "f") (param i32) (result i32)
        (if (local.get 0) (then (global.set $g (i32.const 5)))${arms})
        (global.get $g)))`;
    const { before, after } = vacuum(wat(' (else (nop))'));
    expect(after).toEqual(vacuum(wat('')).after);
    await same(before, after, [0, 1]);
  });

  it('an empty then: the else runs under the inverted condition', async () => {
    const { before, after, text } = vacuum(`(module (global $g (mut i32) (i32.const 0))
      (func (export "f") (param i32) (result i32)
        (if (i32.le_u (local.get 0) (i32.const 3)) (then) (else (global.set $g (i32.const 5))))
        (global.get $g)))`);
    expect(text).toContain('i32.eqz');
    expect(text).not.toContain('(else');
    await same(before, after, [0, 3, 4, 100]);
  });

  it('nothing in either arm: a pure condition goes, a call stays dropped', async () => {
    const { before, after, text } = vacuum(`(module (global $g (mut i32) (i32.const 0))
      (func $c (result i32) (global.set $g (i32.const 9)) (i32.const 1))
      (func (export "f") (param i32) (result i32)
        (if (i32.eqz (local.get 0)) (then) (else))
        (if (call $c) (then))
        (global.get $g)))`);
    expect(text).not.toContain('(if');
    expect(text).toContain('(drop\n      (call 0))');
    await same(before, after, [0, 1]);
  });
});

describe('a dropped value', () => {
  it('computed for nothing: gone', async () => {
    const { before, after, text } = vacuum(`(module
      (func (export "f") (param i32) (result i32)
        (drop (f64.lt (f64.copysign (f64.const 1) (f64.convert_i32_s (local.get 0)))
          (f64.const 0)))
        (local.get 0)))`);
    expect(text).not.toContain('drop');
    await same(before, after, [-1, 0, 1]);
  });

  it('NOT one that may trap', async () => {
    const { before, after, text } = vacuum(`(module
      (func (export "f") (param i32) (result i32)
        (drop (i32.div_s (i32.const 1) (local.get 0)))
        (local.get 0)))`);
    expect(text).toContain('i32.div_s');
    await same(before, after, [0, 1]);
  });

  it("NOT a multi-value block's: the drop takes its top value alone", async () => {
    const { before, after, text } = vacuum(`(module
      (func (export "f") (param i32) (result i32)
        (block (result i32 i32) (local.get 0) (i32.const 2))
        (drop)))`);
    expect(text).toContain('drop');
    await same(before, after, [0, 7]);
  });
});
