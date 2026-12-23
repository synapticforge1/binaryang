// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: test/lit/passes/directize*.wast (version_134)
// Copyright 2026 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0
//
// The directize pass (open-work 31, step 36): `src/passes/directize.ts`. A `call_indirect` of a
// constant slot in a table with known contents becomes a direct call, or the trap it would be;
// every case is RUN before and after, and must return or trap alike.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { wasm2wat } from '../../../src/tools/wasm2wat.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { wasmValidate } from '../../../src/tools/wasm-validate.ts';
import { allFeatures } from '../../../src/core/feature.ts';

function directize(wat: string) {
  const before = wat2wasm(wat, { textForm: false, features: allFeatures() }).binary;
  const m = readForPasses(before);
  new PassRunner(m, {}).add('Directize').run();
  const after = writeWasm(m);
  expect(wasmValidate(after, { features: allFeatures() }).errors.map((e) => e.message)).toEqual([]);
  return { before, after, text: wasm2wat(after).text };
}

/** The export `f` called with each argument, before and after: the same result or the same trap. */
async function same(before: Uint8Array, after: Uint8Array, args: number[]) {
  const run = async (b: Uint8Array) => {
    const { instance } = await WebAssembly.instantiate(b as BufferSource, {});
    const f = instance.exports['f'] as (x: number) => unknown;
    return args.map((x) => {
      try {
        return String(f(x));
      } catch (e) {
        return e instanceof WebAssembly.RuntimeError ? 'trap' : 'threw';
      }
    });
  };
  expect(await run(after)).toEqual(await run(before));
}

const count = (text: string, s: string) => text.split(s).length - 1;

/** Slot 0: `$inc` (i32) -> i32; slot 1: `$add` (i32 i32) -> i32; slot 2 empty; 3 slots. */
const MODULE = (body: string, more = '') =>
  `(module
  (type $t1 (func (param i32) (result i32)))
  (type $t2 (func (param i32 i32) (result i32)))
  (table $tab 3 funcref)
  (elem (table $tab) (i32.const 0) func $inc $add)
  (func $inc (type $t1) (i32.add (local.get 0) (i32.const 1)))
  (func $add (type $t2) (i32.add (local.get 0) (local.get 1)))
  (func (export "f") (param i32) (result i32) ${body})
  ${more})`;

describe('directize: a constant slot of a known table', () => {
  it('a function of the call type: a direct call', async () => {
    const { before, after, text } = directize(
      MODULE('(call_indirect $tab (type $t1) (local.get 0) (i32.const 0))'),
    );
    expect(count(text, 'call_indirect')).toBe(0);
    await same(before, after, [0, 5, -1]);
  });

  it('a return_call_indirect: a return_call', async () => {
    const { before, after, text } = directize(
      MODULE('(return_call_indirect $tab (type $t1) (local.get 0) (i32.const 0))'),
    );
    expect(text).toContain('return_call 0');
    await same(before, after, [0, 5]);
  });

  it('a function of another type, an empty slot, a slot past the end: the trap', async () => {
    for (const slot of [0, 2, 3, -1]) {
      const { before, after, text } = directize(
        MODULE(`(call_indirect $tab (type $t2) (local.get 0) (local.get 0) (i32.const ${slot}))`),
      );
      expect(count(text, 'call_indirect')).toBe(0);
      await same(before, after, [0, 5]);
    }
  });

  // `bun run random`, seed 604 (2026-12-23): the trap stands where the call was an operand, and the
  // operands before it stay evaluated in place. One was a value a call left on the stack, and it was
  // dropped before that call: an invalid module, at every level.
  it('the trap as an operand, after values a call left on the stack', async () => {
    const { before, after, text } = directize(MODULE(
      `(local.get 0) call $two local.tee 0
       (call_indirect $tab (type $t1) (local.get 0) (i32.const 1)) select`,
      '(func $two (param i32) (result i32 i32) (local.get 0) (i32.const 7))',
    ));
    expect(count(text, 'call_indirect')).toBe(0);
    await same(before, after, [0, 5]);
  });

  it('a slot that is not a constant: left alone', () => {
    const { text } = directize(
      MODULE('(call_indirect $tab (type $t1) (local.get 0) (local.get 0))'),
    );
    expect(count(text, 'call_indirect')).toBe(1);
  });
});

describe('directize: not when the contents are not known', () => {
  for (
    const [what, more] of [
      ['an exported table', '(export "tab" (table $tab))'],
      ['a table.set anywhere', '(func (table.set $tab (i32.const 0) (ref.null func)))'],
      ['a table.grow anywhere', '(func (drop (table.grow $tab (ref.null func) (i32.const 1))))'],
    ] as const
  ) {
    it(what, () => {
      const { text } = directize(
        MODULE('(call_indirect $tab (type $t1) (local.get 0) (i32.const 0))', more),
      );
      expect(count(text, 'call_indirect')).toBe(1);
    });
  }

  it('a segment that would trap at instantiation', () => {
    const wat = MODULE('(call_indirect $tab (type $t1) (local.get 0) (i32.const 0))')
      .replace('(table $tab 3 funcref)', '(table $tab 1 funcref)');
    const before = wat2wasm(wat, { textForm: false, features: allFeatures() }).binary;
    const m = readForPasses(before);
    new PassRunner(m, {}).add('Directize').run();
    expect(count(wasm2wat(writeWasm(m)).text, 'call_indirect')).toBe(1);
  });
});

describe('directize: types', () => {
  // Spec `type-equivalence`: `(ref $a)` and `(ref $b)` are ONE type when $a and $b are
  // equivalent, so different text is not a mismatch; the call returns.
  it('signatures naming equivalent declared types: no trap made', async () => {
    const wat = `(module
      (type $a (func))
      (type $b (func))
      (type $ta (func (param (ref null $a)) (result i32)))
      (type $tb (func (param (ref null $b)) (result i32)))
      (table $tab 1 funcref)
      (elem (table $tab) (i32.const 0) func $g)
      (func $g (type $ta) (i32.const 7))
      (func (export "f") (param i32) (result i32)
        (call_indirect $tab (type $tb) (ref.null $b) (i32.const 0))))`;
    const { before, after, text } = directize(wat);
    expect(count(text, 'unreachable')).toBe(0);
    await same(before, after, [0]);
  });

  it('a module with a struct type: left alone (function types may be distinct though equal)', () => {
    const { text } = directize(
      MODULE(
        '(call_indirect $tab (type $t1) (local.get 0) (i32.const 0))',
        '(type $s (struct (field i32)))',
      ),
    );
    expect(count(text, 'call_indirect')).toBe(1);
  });
});
