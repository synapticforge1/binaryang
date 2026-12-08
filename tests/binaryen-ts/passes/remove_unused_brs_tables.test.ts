// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// RemoveUnusedBrs, open-work 31 step 22: five of upstream's rules ours lacked.
//
//   - tablify: three or more `br_if`s testing one value against distinct constants are a
//     `br_table`.
//   - A `br_table`'s default entries at its end go, and at its start when there are more of them
//     than the `i32.sub` that shifts the index costs.
//   - `if (result t) c (then k1) (else k2)` is a `select` also when `c` holds a multi-value call
//     whose values it uses itself.
//   - `if c (then (br $l v))` is `drop (br_if $l v c)` when `v` has no effect.
//   - `if c1 (then (br_if $l c2))` is `br_if $l (select c1 0 c2)` when `c2` has no effect.
//
// Each case RUNS the module before and after the pass alone. The controls are a range too wide,
// a repeated constant, a tested value that may trap, a multi-value call whose first value is used
// outside the condition, and values or conditions with an effect.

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
  const before = wat2wasm(wat, { textForm: false, features: allFeatures() }).binary;
  const m = readForPasses(before);
  new PassRunner(m, {}).add('RemoveUnusedBrs').run();
  const out = writeWasm(m);
  expect(wasmValidate(out, { features: allFeatures() }).errors.map((e) => e.message)).toEqual([]);
  return { before, after: out, text: wasm2wat(out).text };
}

const INPUTS = [-1, 0, 1, 2, 3, 4, 5, 6, 7, 9, 10, 20, 100];

async function same(before: Uint8Array, after: Uint8Array) {
  const run = async (b: Uint8Array, a: number) => {
    const { instance } = await WebAssembly.instantiate(b as BufferSource, {});
    const ex = instance.exports as Record<string, unknown>;
    let r: string;
    try {
      r = String((ex['f'] as Fn)(a));
    } catch (e) {
      r = `${e instanceof WebAssembly.RuntimeError ? 'trap' : 'threw'}: ${(e as Error).message}`;
    }
    return `${a} -> ${r} g=${(ex['g'] as WebAssembly.Global).value}`;
  };
  for (const a of INPUTS) expect(await run(after, a)).toBe(await run(before, a));
}

const count = (text: string, s: string) => text.split(s).length - 1;
const G = '(global $g (export "g") (mut i32) (i32.const 0))';
const BUMP = '(global.set $g (i32.add (global.get $g) (i32.const 1)))';
const SIDE = `(func $side (result i32) ${BUMP} (i32.const 1))`;

/** Three labels and a fall-through, each returning its own number; `brs` choose among them. */
const switchy = (brs: string, extra = '') =>
  `(module ${G} (memory 1) ${extra}
    (func (export "f") (param i32) (result i32) (local i32)
      (block $d (block $c (block $b (block $a
        ${brs}
        (br $d))
        (return (i32.const 10)))
        (return (i32.const 11)))
        (return (i32.const 12)))
      (i32.const 99)))`;
const EQ = (n: number, x = '(local.get 0)') => `(i32.eq ${x} (i32.const ${n}))`;

describe('tablify', () => {
  it('three `br_if`s on one value and distinct constants are one `br_table`', async () => {
    const { before, after, text } = rub(
      switchy(`(br_if $a ${EQ(2)}) (br_if $b ${EQ(3)}) (br_if $c ${EQ(4)})`),
    );
    expect(count(text, 'br_table')).toBe(1);
    expect(count(text, 'br_if')).toBe(0);
    expect(count(text, 'i32.sub')).toBe(1);
    await same(before, after);
  });

  it('an `i32.eqz` is a test against 0, and no shift is needed', async () => {
    const { before, after, text } = rub(
      switchy(`(br_if $c (i32.eqz (local.get 0))) (br_if $a ${EQ(1)}) (br_if $b ${EQ(2)})`),
    );
    expect(count(text, 'br_table')).toBe(1);
    expect(count(text, 'i32.sub')).toBe(0);
    await same(before, after);
  });

  it('the first may set the local the others read', async () => {
    const tee = '(local.tee 1 (i32.add (local.get 0) (i32.const 1)))';
    const { before, after, text } = rub(switchy(
      `(br_if $a ${EQ(3, tee)}) (br_if $b ${EQ(4, '(local.get 1)')}) (br_if $c ${
        EQ(5, '(local.get 1)')
      })`,
    ));
    expect(count(text, 'br_table')).toBe(1);
    expect(count(text, 'local.tee')).toBe(1);
    await same(before, after);
  });

  it('gaps in the range go to the end, where the last `br_if` fell through', async () => {
    const { before, after, text } = rub(
      switchy(`(br_if $a ${EQ(6)}) (br_if $b ${EQ(2)}) (br_if $c ${EQ(4)})`),
    );
    expect(count(text, 'br_table')).toBe(1);
    await same(before, after);
  });

  it('not over a range wider than three per branch (control)', async () => {
    const { before, after, text } = rub(
      switchy(`(br_if $a ${EQ(0)}) (br_if $b ${EQ(10)}) (br_if $c ${EQ(20)})`),
    );
    expect(count(text, 'br_table')).toBe(0);
    await same(before, after);
  });

  it('not when a constant repeats, which ends the run short of three (control)', async () => {
    const { before, after, text } = rub(
      switchy(`(br_if $a ${EQ(1)}) (br_if $b ${EQ(1)}) (br_if $c ${EQ(2)})`),
    );
    expect(count(text, 'br_table')).toBe(0);
    await same(before, after);
  });

  it('not when the tested value may trap (control)', async () => {
    const load = '(i32.load (i32.mul (local.get 0) (i32.const 65536)))';
    const { before, after, text } = rub(
      switchy(`(br_if $a ${EQ(1, load)}) (br_if $b ${EQ(2, load)}) (br_if $c ${EQ(3, load)})`),
    );
    expect(count(text, 'br_table')).toBe(0);
    await same(before, after);
  });
});

describe('a `br_table` without its default entries at either end', () => {
  const table = (targets: string) => switchy(`(br_table ${targets} $d (local.get 0))`);
  it('trailing ones go', async () => {
    const { before, after, text } = rub(table('$a $b $c $d $d $d'));
    expect(after.length).toBeLessThan(before.length);
    expect(count(text, 'i32.sub')).toBe(0);
    await same(before, after);
  });

  it('leading ones go when there are more than the shift costs', async () => {
    const { before, after, text } = rub(table('$d $d $d $d $d $a $b $c'));
    expect(count(text, 'i32.sub')).toBe(1);
    expect(after.length).toBeLessThan(before.length);
    await same(before, after);
  });

  it('not three or fewer leading ones (control)', async () => {
    const { before, after, text } = rub(table('$d $d $d $a $b $c'));
    expect(count(text, 'i32.sub')).toBe(0);
    await same(before, after);
  });
});

describe('an `if` of two constants on a multi-value call is a `select`', () => {
  const two = `(func $two (result i32 i32) ${BUMP} (global.get $g) (i32.const 5))`;
  it('when the condition uses both values itself', async () => {
    const { before, after, text } = rub(`(module ${G} ${two}
      (func (export "f") (param i32) (result i32)
        call $two
        i32.add
        local.get 0
        i32.add
        if (result i32)
          i32.const 7
        else
          i32.const 8
        end))`);
    expect(count(text, 'select')).toBe(1);
    await same(before, after);
  });

  it('not when the first value is used after the `if` (control)', async () => {
    const { before, after, text } = rub(`(module ${G} ${two}
      (func (export "f") (param i32) (result i32)
        call $two
        if (result i32)
          i32.const 7
        else
          i32.const 8
        end
        i32.add))`);
    expect(count(text, 'select')).toBe(0);
    await same(before, after);
  });
});

describe('an `if` holding one branch', () => {
  const withValue = (v: string) =>
    `(module ${G} ${SIDE}
      (func (export "f") (param i32) (result i32)
        (block $l (result i32)
          ${BUMP}
          (if (i32.gt_u (local.get 0) (i32.const 3)) (then (br $l ${v})))
          ${BUMP}
          (i32.const 3))))`;
  it('with a value: `drop (br_if …)`', async () => {
    const { before, after, text } = rub(withValue('(i32.const 7)'));
    expect(count(text, '(if')).toBe(0);
    expect(count(text, 'br_if')).toBe(1);
    await same(before, after);
  });

  it('not when the value has an effect (control)', async () => {
    const { before, after, text } = rub(withValue('(call $side)'));
    expect(count(text, '(if')).toBe(1);
    await same(before, after);
  });

  const withBrIf = (c2: string) =>
    `(module ${G} ${SIDE}
      (func (export "f") (param i32) (result i32)
        (block $l
          ${BUMP}
          (if (i32.gt_u (local.get 0) (i32.const 3)) (then (br_if $l ${c2})))
          ${BUMP})
        (global.get $g)))`;
  it('a `br_if`: one `br_if` on a `select` of both conditions', async () => {
    const { before, after, text } = rub(withBrIf(EQ(5)));
    expect(count(text, '(if')).toBe(0);
    expect(count(text, 'select')).toBe(1);
    await same(before, after);
  });

  it('not when the inner condition has an effect (control)', async () => {
    const { before, after, text } = rub(withBrIf('(call $side)'));
    expect(count(text, 'select')).toBe(0);
    await same(before, after);
  });
});
