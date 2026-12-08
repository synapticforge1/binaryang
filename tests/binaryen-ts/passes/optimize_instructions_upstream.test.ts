// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// OptimizeInstructions, open-work 31 step 24: upstream's rules that its pass still found on our
// -Oz output (conditions, comparisons with a constant, `select` between 0 and 1, `and` / `or`
// merges, powers of two, the bits a local can hold). Each case RUNS the module before and after
// the pass alone and asserts whether the rewrite happened; a refused case sits next to each rule.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { wasm2wat } from '../../../src/tools/wasm2wat.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { wasmValidate } from '../../../src/tools/wasm-validate.ts';
import { allFeatures } from '../../../src/core/feature.ts';

type Fn = (...a: (number | bigint)[]) => unknown;

function oi(wat: string) {
  const before = wat2wasm(wat, { textForm: false }).binary;
  const m = readForPasses(before);
  new PassRunner(m, {}).add('OptimizeInstructions').run();
  const out = writeWasm(m);
  expect(wasmValidate(out, { features: allFeatures() }).errors.map((e) => e.message)).toEqual([]);
  return { before, after: out, text: wasm2wat(out).text };
}

async function same(before: Uint8Array, after: Uint8Array, inputs: (number | bigint)[][]) {
  const run = async (b: Uint8Array, a: (number | bigint)[]) => {
    const { instance } = await WebAssembly.instantiate(b as BufferSource, {});
    const f = (instance.exports as Record<string, unknown>)['f'] as Fn;
    return String(f(...a));
  };
  for (const a of inputs) {
    expect(`${a} -> ${await run(after, a)}`).toBe(`${a} -> ${await run(before, a)}`);
  }
}

const count = (text: string, op: string) => text.split(op).length - 1;
const PAIRS = [[0, 0], [1, 2], [2, 1], [-1, 1], [1, -1], [5, 5], [0x7fffffff, -0x80000000]];

describe('a select between 0 and 1', () => {
  it('select(1, 0, a < b) is a < b; select(0, 1, a < b) is a >= b', async () => {
    const { before, after, text } = oi(`(module (func (export "f") (param i32 i32) (result i32)
      (i32.add
        (select (i32.const 1) (i32.const 0) (i32.lt_s (local.get 0) (local.get 1)))
        (i32.shl (select (i32.const 0) (i32.const 1) (i32.lt_u (local.get 0) (local.get 1)))
          (i32.const 1)))))`);
    expect(text).not.toContain('select');
    expect(text).toContain('i32.ge_u');
    await same(before, after, PAIRS);
  });

  it('a condition that is not 0 / 1 becomes eqz(eqz x); an i64 result is extended', async () => {
    const { before, after, text } = oi(`(module (func (export "f") (param i32 i32) (result i64)
      (i64.add
        (i64.extend_i32_u (select (i32.const 1) (i32.const 0) (local.get 0)))
        (select (i64.const 1) (i64.const 0) (local.get 1)))))`);
    expect(text).not.toContain('select');
    await same(before, after, PAIRS);
  });

  it('over 0 / 1 values: select(y, 0, x) is y & x, select(1, y, x) is y | x', async () => {
    const { before, after, text } = oi(`(module (func (export "f") (param i32 i32) (result i32)
      (i32.add
        (select (i32.eqz (local.get 0)) (i32.const 0) (i32.lt_s (local.get 0) (local.get 1)))
        (select (i32.const 1) (i32.eqz (local.get 1)) (i32.gt_u (local.get 0) (local.get 1))))))`);
    expect(text).not.toContain('select');
    await same(before, after, PAIRS);
  });

  it('NOT when an arm may be other than 0 / 1', async () => {
    const { before, after, text } = oi(`(module (func (export "f") (param i32 i32) (result i32)
      (select (local.get 1) (i32.const 0) (i32.lt_s (local.get 0) (local.get 1)))))`);
    expect(text).toContain('select');
    await same(before, after, PAIRS);
  });
});

describe('a condition is read as true / false', () => {
  it('if (x != 0), br_if (0 - x) and select on (x % 4) lose what changes only the non-zero value', async () => {
    const { before, after, text } = oi(`(module (func (export "f") (param i32 i32) (result i32)
      (block $out (result i32)
        (if (i32.ne (local.get 0) (i32.const 0)) (then (local.set 1 (i32.add (local.get 1) (i32.const 3)))))
        (drop (br_if $out (i32.const 7) (i32.sub (i32.const 0) (local.get 1))))
        (select (i32.const 10) (i32.const 20) (i32.rem_s (local.get 0) (i32.const 4))))))`);
    expect(text).not.toContain('i32.ne');
    expect(text).not.toContain('i32.sub');
    expect(text).not.toContain('rem_s');
    await same(before, after, [[0, 0], [0, -3], [4, -3], [5, -3], [-4, -3], [-5, -3]]);
  });

  it('NOT a value read as a number: x != 0 stays', async () => {
    const { before, after, text } = oi(`(module (func (export "f") (param i32) (result i32)
      (i32.ne (local.get 0) (i32.const 0))))`);
    expect(text).toContain('i32.ne');
    await same(before, after, [[0], [5], [-1]]);
  });
});

describe('and / or of two tests of the same kind', () => {
  it('eqz a & eqz b, (a != 0) | (b != 0), (a < 0) | (b < 0), (a >= 0) & (b >= 0)', async () => {
    const { before, after, text } = oi(`(module (func (export "f") (param i32 i32) (result i32)
      (i32.add (i32.add
        (i32.and (i32.eqz (local.get 0)) (i32.eqz (local.get 1)))
        (i32.shl (i32.or (i32.ne (local.get 0) (i32.const 0)) (i32.ne (local.get 1) (i32.const 0))) (i32.const 1)))
        (i32.add
          (i32.shl (i32.or (i32.lt_s (local.get 0) (i32.const 0)) (i32.lt_s (local.get 1) (i32.const 0))) (i32.const 2))
          (i32.shl (i32.and (i32.ge_s (local.get 0) (i32.const 0)) (i32.ge_s (local.get 1) (i32.const 0))) (i32.const 3))))))`);
    expect(count(text, 'i32.eqz')).toBe(1);
    expect(count(text, 'i32.ne')).toBe(1);
    expect(count(text, 'i32.lt_s')).toBe(1);
    expect(count(text, 'i32.ge_s')).toBe(1);
    await same(before, after, PAIRS);
  });

  it('NOT two different constants', async () => {
    const { before, after, text } = oi(`(module (func (export "f") (param i32 i32) (result i32)
      (i32.or (i32.ne (local.get 0) (i32.const 0)) (i32.ne (local.get 1) (i32.const 1)))))`);
    expect(count(text, 'i32.ne')).toBe(2);
    await same(before, after, PAIRS);
  });
});

describe('a comparison with a constant', () => {
  it('x >u 0 is x != 0, x <=u 0 is eqz x, x + 5 == 7 is x == 2, eqz(x - y) is x == y', async () => {
    const { before, after, text } = oi(`(module (func (export "f") (param i32 i32) (result i32)
      (i32.add (i32.add
        (i32.gt_u (local.get 0) (i32.const 0))
        (i32.shl (i32.le_u (local.get 1) (i32.const 0)) (i32.const 1)))
        (i32.add
          (i32.shl (i32.eq (i32.add (local.get 0) (i32.const 5)) (i32.const 7)) (i32.const 2))
          (i32.shl (i32.eqz (i32.sub (local.get 0) (local.get 1))) (i32.const 3))))))`);
    expect(text).not.toContain('gt_u');
    expect(text).not.toContain('le_u');
    expect(text).not.toContain('i32.const 5');
    expect(text).not.toContain('i32.sub');
    await same(before, after, [...PAIRS, [2, 0], [-5, 2]]);
  });

  it('x >=u 0 is 1, its operand kept for its effect', async () => {
    const { before, after, text } = oi(`(module (func (export "f") (param i32) (result i32)
      (local i32)
      (if (i32.ge_u (local.tee 1 (i32.mul (local.get 0) (i32.const 3))) (i32.const 0))
        (then (local.set 0 (i32.add (local.get 1) (i32.const 1)))))
      (local.get 0)))`);
    expect(text).not.toContain('ge_u');
    await same(before, after, [[0], [5], [-7]]);
  });

  it('a 0 / 1 value: b == 1 is b, b ^ 1 is eqz b, i64 b != 0 is wrap b', async () => {
    const { before, after, text } = oi(`(module (func (export "f") (param i32 i32) (result i32)
      (i32.add (i32.add
        (i32.eq (i32.lt_s (local.get 0) (local.get 1)) (i32.const 1))
        (i32.shl (i32.xor (i32.eqz (local.get 1)) (i32.const 1)) (i32.const 1)))
        (i32.shl (i64.ne (i64.extend_i32_u (i32.lt_u (local.get 0) (local.get 1))) (i64.const 0))
          (i32.const 2)))))`);
    expect(text).not.toContain('i32.xor');
    expect(text).not.toContain('i64.ne');
    expect(count(text, 'i32.eq ')).toBe(0);
    await same(before, after, PAIRS);
  });

  it('NOT b == 1 when b may be 2', async () => {
    const { before, after, text } = oi(`(module (func (export "f") (param i32) (result i32)
      (i32.eq (i32.and (local.get 0) (i32.const 3)) (i32.const 1))))`);
    expect(text).toContain('i32.eq');
    await same(before, after, [[0], [1], [2], [3], [5]]);
  });
});

describe('powers of two, and the bits a local can hold', () => {
  it('x * 8, x %u 16, x /u 32 (i32 and i64) are shifts and a mask', async () => {
    const { before, after, text } = oi(`(module (func (export "f") (param i32 i64) (result i64)
      (i64.add
        (i64.extend_i32_u (i32.add (i32.add (i32.mul (local.get 0) (i32.const 8))
          (i32.rem_u (local.get 0) (i32.const 16))) (i32.div_u (local.get 0) (i32.const 32))))
        (i64.add (i64.mul (local.get 1) (i64.const 64)) (i64.div_u (local.get 1) (i64.const 128))))))`);
    expect(text).not.toMatch(/\.(mul|rem_u|div_u)/);
    await same(before, after, [[0, 0n], [7, 9n], [-1, -1n], [0x12345, 0x123456789n]]);
  });

  it('a signed division of a local that holds only 8 bits is unsigned, then a shift', async () => {
    const { before, after, text } = oi(`(module (memory 1) (data (i32.const 0) "\\ff\\80")
      (func (export "f") (param i32) (result i32)
        (local i32)
        (local.set 1 (i32.load8_u (i32.and (local.get 0) (i32.const 1))))
        (i32.div_s (local.get 1) (i32.const 4))))`);
    expect(text).toContain('i32.shr_u');
    await same(before, after, [[0], [1]]);
  });

  it('NOT a signed division of a parameter, which may be negative', async () => {
    const { before, after, text } = oi(`(module (func (export "f") (param i32) (result i32)
      (i32.div_s (local.get 0) (i32.const 4))))`);
    expect(text).toContain('i32.div_s');
    await same(before, after, [[-7], [7], [-0x80000000]]);
  });

  it('a shift count masked with 31 loses the mask; 33 is 1', async () => {
    const { before, after, text } = oi(`(module (func (export "f") (param i32 i32) (result i32)
      (i32.add (i32.shl (local.get 0) (i32.and (local.get 1) (i32.const 31)))
        (i32.shr_u (local.get 0) (i32.const 33)))))`);
    expect(text).not.toContain('i32.and');
    expect(text).not.toContain('i32.const 33');
    await same(before, after, [[5, 33], [-1, 4], [0x12345678, 31]]);
  });
});

describe('conversions and negation', () => {
  it('wrap(extend x) is x; eqz(wrap(extend_u x)) is i64.eqz', async () => {
    const { before, after, text } = oi(`(module (func (export "f") (param i32) (result i32)
      (i32.add (i32.wrap_i64 (i64.extend_i32_s (local.get 0)))
        (i32.eqz (i32.wrap_i64 (i64.extend_i32_u (local.get 0)))))))`);
    expect(count(text, 'i32.wrap_i64')).toBe(0);
    await same(before, after, [[0], [1], [-1]]);
  });

  it('(0 - x) + y is y - x when x and y may change places', async () => {
    const { before, after, text } = oi(`(module (func (export "f") (param i32 i32) (result i32)
      (i32.add (i32.sub (i32.const 0) (local.get 0)) (local.get 1))))`);
    expect(text).not.toContain('i32.add');
    await same(before, after, PAIRS);
  });

  it('NOT when both are calls, whose order is observable', async () => {
    const { before, after, text } = oi(`(module (global $g (mut i32) (i32.const 1))
      (func $a (result i32) (global.set $g (i32.mul (global.get $g) (i32.const 3))) (global.get $g))
      (func $b (result i32) (global.set $g (i32.add (global.get $g) (i32.const 5))) (global.get $g))
      (func (export "f") (result i32)
        (i32.add (i32.sub (i32.const 0) (call $a)) (call $b))))`);
    expect(text).toContain('i32.add');
    await same(before, after, [[]]);
  });
});
