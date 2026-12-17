// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// RemoveUnusedBrs, open-work 31 step 59: upstream's `restructureIf` for a block whose only
// branch is a dropped `br_if` to itself with a value, its first statement. A value without side
// effects becomes an `if`'s arm (and `optimizeSetIf` then sets the local in the other arm only,
// when that arm copied it); one with side effects a `select`, when the rest of the block has
// none. Each case RUNS the module before and after the pass alone, and asserts whether the
// rewrite happened; the controls are the blocks it must leave.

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
function rub(wat: string) {
  const before = wat2wasm(wat, { textForm: false }).binary;
  const m = readForPasses(before);
  new PassRunner(m, {}).add('RemoveUnusedBrs').run();
  const out = writeWasm(m);
  const { errors } = wasmValidate(out, { features: allFeatures() });
  expect(errors.map((e) => e.message)).toEqual([]);
  return { before, after: out, text: wasm2wat(out).text };
}
async function same(before: Uint8Array, after: Uint8Array, inputs: number[][]) {
  const run = async (b: Uint8Array, a: number[]) => {
    const { instance } = await WebAssembly.instantiate(b as BufferSource);
    const ex = instance.exports as Record<string, unknown>;
    const memory = ex['memory'] as WebAssembly.Memory | undefined;
    const r = String((ex['f'] as Fn)(...a));
    return memory === undefined ? r : `${r} ${new Uint8Array(memory.buffer, 0, 8).join(',')}`;
  };
  for (const a of inputs) expect(await run(after, a)).toBe(await run(before, a));
}
const INPUTS = [[0, 0], [1, 5], [0, 7], [-1, 2]];

describe('a block opening with a dropped br_if to itself', () => {
  // zig-releasefast's 20 bytes: SimplifyLocals' block return (step 58) leaves this shape when a
  // way out keeps the local's value.
  it('a value without side effects: an if, the set in one arm', async () => {
    const { before, after, text } = rub(`(module
      (memory (export "memory") 1)
      (func (export "f") (param i32 i32) (result i32) (local i32)
        (local.set 2 (local.get 1))
        (local.set 2
          (block $b (result i32)
            (drop (br_if $b (local.get 2) (local.get 0)))
            (i32.store8 (i32.const 0) (local.get 1))
            (i32.add (local.get 2) (i32.const 3))))
        (local.get 2)))`);
    expect(text).not.toContain('br_if');
    expect(text).toContain('(if');
    expect(text).toContain('i32.eqz');
    // One set for the parameter copy, one in the arm that used to fall through.
    expect(text.split('local.set 2').length - 1).toBe(2);
    await same(before, after, INPUTS);
  });

  it('a value with side effects, the rest without: a select', async () => {
    const { before, after, text } = rub(`(module
      (func (export "f") (param i32 i32) (result i32) (local i32)
        (i32.add
          (block $b (result i32)
            (drop (br_if $b (local.tee 2 (i32.mul (local.get 1) (i32.const 2))) (local.get 0)))
            (i32.add (local.get 1) (i32.const 3)))
          (local.get 2))))`);
    expect(text).not.toContain('br_if');
    expect(text).toContain('select');
    await same(before, after, INPUTS);
  });

  it('a value with side effects and a rest with some is left (control)', async () => {
    const { before, after, text } = rub(`(module
      (memory (export "memory") 1)
      (func (export "f") (param i32 i32) (result i32) (local i32)
        (i32.add
          (block $b (result i32)
            (drop (br_if $b (local.tee 2 (local.get 1)) (local.get 0)))
            (i32.store8 (i32.const 0) (local.get 1))
            (i32.const 3))
          (local.get 2))))`);
    expect(text).toContain('br_if');
    await same(before, after, INPUTS);
  });

  it('a condition the value may not move past is left (control)', async () => {
    // The value reads local 2 before the condition writes it.
    const { before, after, text } = rub(`(module
      (func (export "f") (param i32 i32) (result i32) (local i32)
        (local.set 2 (local.get 1))
        (block $b (result i32)
          (drop (br_if $b (local.get 2) (local.tee 2 (local.get 0))))
          (i32.add (local.get 2) (i32.const 3)))))`);
    expect(text).toContain('br_if');
    await same(before, after, INPUTS);
  });

  it('another branch to the block leaves it (control)', async () => {
    const { before, after, text } = rub(`(module
      (func (export "f") (param i32 i32) (result i32)
        (block $b (result i32)
          (drop (br_if $b (local.get 1) (local.get 0)))
          (drop (br_if $b (i32.const 9) (i32.eq (local.get 1) (i32.const 5))))
          (i32.add (local.get 1) (i32.const 3)))))`);
    expect(text).toContain('br_if');
    await same(before, after, INPUTS);
  });
});
