// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// Open-work 31, step 57: RedundantSetElimination, upstream's `rse` — a `local.set` writing the
// value its local already holds goes (a set becomes a drop of its value, a tee its value). Values
// flow over the CFG: a constant by its literal, a copy as its source's, a merge of different
// values as a new one. Where the value may differ the set stays — those cases RUN.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm, writeWat } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { resolvePassName } from '../../../src/passes/pass.ts';

function rse(wat: string) {
  const m = readForPasses(wat2wasm(wat, { textForm: false }).binary);
  new PassRunner(m, {}).add('RedundantSetElimination').run();
  return m;
}
const sets = (wat: string) => writeWat(rse(wat)).match(/local\.(set|tee)/g)?.length ?? 0;
async function run(wat: string, ...args: number[]): Promise<number> {
  const bytes = writeWasm(rse(wat));
  const { instance } = await WebAssembly.instantiate(bytes as BufferSource);
  return (instance.exports['f'] as (...a: number[]) => number)(...args);
}

describe('a set of the value already held goes', () => {
  it('zero to a variable that is still zero', async () => {
    const wat = `(module (func (export "f") (param i32) (result i32) (local i32)
      (local.set 1 (i32.const 0))
      (i32.add (local.get 1) (local.get 0))))`;
    expect(sets(wat)).toBe(0);
    expect(await run(wat, 7)).toBe(7);
  });

  it('the same copy again, its source unchanged', async () => {
    const wat = `(module (func (export "f") (param i32) (result i32) (local i32)
      (local.set 1 (local.get 0))
      (drop (local.get 1))
      (local.set 1 (local.get 0))
      (i32.mul (local.get 1) (i32.const 2))))`;
    expect(sets(wat)).toBe(1);
    expect(await run(wat, 5)).toBe(10);
  });

  it('a tee of the value already held is its value', async () => {
    const wat = `(module (func (export "f") (param i32) (result i32) (local i32)
      (local.set 1 (i32.const 3))
      (i32.add (local.tee 1 (i32.const 3)) (local.get 0))))`;
    expect(sets(wat)).toBe(1);
    expect(await run(wat, 1)).toBe(4);
  });

  it('the same value on every path into a merge', async () => {
    const wat = `(module (func (export "f") (param i32) (result i32) (local i32)
      (if (local.get 0) (then (local.set 1 (i32.const 9))) (else (local.set 1 (i32.const 9))))
      (local.set 1 (i32.const 9))
      (local.get 1)))`;
    expect(sets(wat)).toBe(2);
    expect(await run(wat, 0)).toBe(9);
    expect(await run(wat, 1)).toBe(9);
  });
});

describe('a set of a value that may differ stays', () => {
  it('different values meet at a merge', async () => {
    const wat = `(module (func (export "f") (param i32) (result i32) (local i32)
      (if (local.get 0) (then (local.set 1 (i32.const 1))))
      (local.set 1 (i32.const 1))
      (local.get 1)))`;
    expect(sets(wat)).toBe(2);
    expect(await run(wat, 0)).toBe(1);
  });

  it('a loop that changes the local: its reset each round stays', async () => {
    const wat = `(module (func (export "f") (param i32) (result i32) (local i32 i32)
      (loop $l
        (local.set 1 (i32.const 0))
        (local.set 1 (i32.add (local.get 1) (local.get 0)))
        (local.set 2 (i32.add (local.get 2) (local.get 1)))
        (br_if $l (i32.lt_u (local.get 2) (i32.const 10))))
      (local.get 2)))`;
    expect(sets(wat)).toBe(3);
    expect(await run(wat, 4)).toBe(12);
  });

  it("a br_if's value read before its condition writes the local", async () => {
    // The br_if passes on $1's OLD value (6): the tee in its condition writes 0 after the value
    // was read. Taken as a copy of $1 — which holds 0 by then — the set would look redundant and
    // go, leaving 0 (upstream's `canReorder` check on a br_if's fallthrough).
    const wat = `(module (func (export "f") (param i32) (result i32) (local i32)
      (local.set 1 (local.get 0))
      (drop (block $b (result i32)
        (local.set 1 (br_if $b (local.get 1) (local.tee 1 (i32.const 0))))
        (i32.const 0)))
      (local.get 1)))`;
    expect(await run(wat, 6)).toBe(6);
  });
});

describe('upstream name', () => {
  it('rse resolves to RedundantSetElimination', () => {
    expect(resolvePassName('rse')).toBe('RedundantSetElimination');
  });
});
