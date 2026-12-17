// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// Unneeded blocks, open-work 31 step 68 (`passes/stack-ir.ts`, upstream's StackIR
// `removeUnneededBlocks`): the writer leaves out the `block` and `end` of a block no branch names.
// Each case writes the SAME tree with and without `optimizeStackBlocks`, asserts the bytes saved
// (3 per block: `block`, its type, `end`), validates, and RUNS both.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { wasmValidate } from '../../../src/tools/wasm-validate.ts';
import { allFeatures } from '../../../src/core/feature.ts';

type Fn = (...a: number[]) => unknown;

function both(wat: string) {
  const bin = wat2wasm(wat, { textForm: false, features: allFeatures() }).binary;
  const plain = writeWasm(readForPasses(bin));
  const m = readForPasses(bin);
  m.optimizeStackBlocks = true;
  const without = writeWasm(m);
  expect(wasmValidate(without, { features: allFeatures() }).errors.map((e) => e.message))
    .toEqual([]);
  return { plain, without, saved: plain.length - without.length };
}

async function same(a: Uint8Array, b: Uint8Array, inputs: number[][]) {
  const run = async (bytes: Uint8Array, args: number[]) => {
    const { instance } = await WebAssembly.instantiate(bytes as BufferSource, {});
    try {
      return `${args} -> ${
        String(((instance.exports as Record<string, unknown>)['f'] as Fn)(...args))
      }`;
    } catch (e) {
      return `${args} -> trap: ${(e as Error).message}`;
    }
  };
  for (const args of inputs) expect(await run(b, args)).toBe(await run(a, args));
}

const IN = [[0], [1], [7]];

describe('a block no branch names is written without block and end', () => {
  it('a value block in an operand', async () => {
    const { plain, without, saved } = both(`(module
      (global $g (mut i32) (i32.const 0))
      (func (export "f") (param i32) (result i32)
        (i32.add
          (block (result i32) (global.set $g (local.get 0)) (i32.const 5))
          (global.get $g))))`);
    expect(saved).toBe(3);
    await same(plain, without, IN);
  });

  it('a branch out across it gets the depth one less', async () => {
    const { plain, without, saved } = both(`(module
      (func (export "f") (param i32) (result i32)
        (block $out (result i32)
          (drop (block (result i32)
            (drop (br_if $out (i32.const 10) (local.get 0)))
            (i32.const 20)))
          (i32.const 30))))`);
    expect(saved).toBe(3);
    await same(plain, without, IN);
  });

  it('a block ending in unreachable, typed with a value', async () => {
    const { plain, without, saved } = both(`(module
      (func (export "f") (param i32) (result i32)
        (if (result i32) (local.get 0)
          (then (i32.const 1))
          (else (block (result i32) (drop (local.get 0)) (unreachable))))))`);
    expect(saved).toBe(3);
    await same(plain, without, IN);
  });
});

describe('a block a branch names is kept', () => {
  it('by br_if', () => {
    expect(
      both(`(module
      (func (export "f") (param i32) (result i32)
        (block $b (result i32) (br_if $b (i32.const 1) (local.get 0)) (drop) (i32.const 2))))`)
        .saved,
    ).toBe(0);
  });

  it('by br_table', async () => {
    const { plain, without, saved } = both(`(module
      (func (export "f") (param i32) (result i32)
        (block $a
          (block $b (br_table $a $b (local.get 0)))
          (return (i32.const 1)))
        (i32.const 2)))`);
    expect(saved).toBe(0);
    await same(plain, without, IN);
  });

  it("by a try_table's catch", async () => {
    const { plain, without, saved } = both(`(module
      (tag $t)
      (func (export "f") (param i32) (result i32)
        (block $h
          (try_table (catch $t $h)
            (if (local.get 0) (then (throw $t))))
          (return (i32.const 1)))
        (i32.const 2)))`);
    expect(saved).toBe(0);
    await same(plain, without, IN);
  });
});

describe('the levels that write it so, as upstream', () => {
  const levels = (optimizeLevel: 1 | 2 | 3, shrinkLevel: 0 | 1 | 2) => {
    const m = readForPasses(wat2wasm(`(module (func (export "f")))`, { textForm: false }).binary);
    new PassRunner(m, { optimizeLevel, shrinkLevel }).addDefaultOptimizationPasses().run();
    return [m.optimizeStackBlocks === true, m.optimizeStack === true];
  };
  it('-O1: neither; -O2: blocks only; -O3 and -Os / -Oz: blocks and Local2Stack', () => {
    expect(levels(1, 0)).toEqual([false, false]);
    expect(levels(2, 0)).toEqual([true, false]);
    expect(levels(3, 0)).toEqual([true, true]);
    expect(levels(2, 1)).toEqual([true, true]);
    expect(levels(2, 2)).toEqual([true, true]);
  });
});
