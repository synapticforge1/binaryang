// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// Open-work 31 (-O4): CoalesceLocals numbers the values in each local, as upstream's
// `calculateInterferences` does: two locals interfere only where both are live AND they may hold
// different values. A copy through a TEE (`local.set $a (local.tee $t …)`, Flatten's copy once
// SimplifyLocalsNoStructure sinks its value) takes its source's number; a constant is numbered by
// its literal; a variable starts as its type's zero. Only a bare `local.get` counted before, and
// the six's -O4 kept two locals for one value (+1,684 bytes).
//
// The other direction: where the values DIFFER the locals must keep apart — those cases RUN.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm, writeWat } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';

function coalesce(wat: string) {
  const m = readForPasses(wat2wasm(wat, { textForm: false }).binary);
  new PassRunner(m, {}).add('CoalesceLocals').run();
  return m;
}
async function run(wat: string, ...args: number[]): Promise<number> {
  const bytes = writeWasm(coalesce(wat));
  const { instance } = await WebAssembly.instantiate(bytes as BufferSource);
  return (instance.exports['f'] as (...a: number[]) => number)(...args);
}

describe('one value, one local', () => {
  it('a copy through a tee: both live, one slot, and the tee goes', async () => {
    const wat = `(module (func (export "f") (param i32) (result i32) (local i32 i32)
      (local.set 2 (local.tee 1 (i32.mul (local.get 0) (i32.const 3))))
      (i32.add (i32.add (local.get 1) (local.get 2)) (local.get 0))))`;
    const m = coalesce(wat);
    expect(m.functions[0]!.locals.length).toBe(2); // the param, still read, and one variable
    expect(writeWat(m)).not.toContain('local.tee');
    expect(await run(wat, 5)).toBe(35);
  });

  it('two locals given the same constant share a slot', async () => {
    const wat = `(module (func (export "f") (param i32) (result i32) (local i32 i32)
      (local.set 1 (i32.const 7))
      (local.set 2 (i32.const 7))
      (i32.add (i32.add (local.get 1) (local.get 2)) (local.get 0))))`;
    const m = coalesce(wat);
    expect(m.functions[0]!.locals.length).toBe(2);
    expect(await run(wat, 1)).toBe(15);
  });

  it('a zero constant and a variable still at its default share a slot', async () => {
    const wat = `(module (func (export "f") (param i32) (result i32) (local i32 i32)
      (local.set 2 (i32.const 0))
      (i32.add (i32.add (local.get 1) (local.get 2)) (local.get 0))))`;
    const m = coalesce(wat);
    expect(m.functions[0]!.locals.length).toBe(2);
    expect(await run(wat, 4)).toBe(4);
  });
});

describe('different values keep apart', () => {
  it('a tee copy whose source is overwritten while the copy is still read', async () => {
    const wat = `(module (func (export "f") (param i32) (result i32) (local i32 i32)
      (local.set 2 (local.tee 1 (i32.mul (local.get 0) (i32.const 3))))
      (local.set 1 (i32.const 100))
      (i32.add (local.get 1) (local.get 2))))`;
    expect(await run(wat, 5)).toBe(115);
  });

  it('two different constants', async () => {
    const wat = `(module (func (export "f") (param i32) (result i32) (local i32 i32)
      (local.set 1 (i32.const 7))
      (local.set 2 (i32.const 8))
      (i32.add (i32.mul (local.get 1) (local.get 2)) (local.get 0))))`;
    expect(m(wat)).toBe(3);
    expect(await run(wat, 1)).toBe(57);
  });

  it('the same bits in different float constants are not the same as an int', async () => {
    // f32 0 and -0 differ in bits: the two must not share a slot.
    const wat = `(module (func (export "f") (param i32) (result i32) (local f32 f32)
      (local.set 1 (f32.const 0))
      (local.set 2 (f32.const -0))
      (i32.add (i32.reinterpret_f32 (local.get 2))
        (i32.add (i32.reinterpret_f32 (local.get 1)) (local.get 0)))))`;
    expect(await run(wat, 1)).toBe((0x80000000 | 0) + 1);
  });

  it('a block entered with a live local: its value there is unknown', async () => {
    // In the loop, $1 holds the previous iteration's value while $2 is the constant again.
    const wat = `(module (func (export "f") (param i32) (result i32) (local i32 i32)
      (loop $l
        (local.set 2 (i32.const 0))
        (local.set 1 (i32.add (local.get 1) (i32.const 1)))
        (br_if $l (i32.lt_u (local.get 1) (local.get 0)))
        (drop (local.get 2)))
      (i32.add (local.get 1) (local.get 2))))`;
    expect(await run(wat, 3)).toBe(3);
  });
});

/** The locals a function declares after CoalesceLocals, its params included. */
function m(wat: string): number {
  return coalesce(wat).functions[0]!.locals.length;
}
