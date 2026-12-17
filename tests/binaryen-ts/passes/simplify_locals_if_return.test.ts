// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: test/lit/passes/simplify-locals*.wast, remove-unused-brs*.wast (version_134)
// Copyright 2026 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0
//
// Open-work 31 step 52: SimplifyLocals gives an `if` its RESULT from the sets ending its arms
// (upstream's `optimizeIfElseReturn`), and an `if` without an `else` one that reads the local back
// (`optimizeIfReturn`); RemoveUnusedBrs' `optimizeSetIf` turns a set of an `if` with a `br` arm
// into a `br_if`, and one with a copy arm back into an `if` without an `else`. Each case RUNS the
// module before and after the pass alone; the controls are what each must leave.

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

function pass(name: string, wat: string) {
  const before = wat2wasm(wat, { textForm: false, features: allFeatures() }).binary;
  const m = readForPasses(before);
  new PassRunner(m, {}).add(name).run();
  const out = writeWasm(m);
  expect(wasmValidate(out, { features: allFeatures() }).errors.map((e) => e.message)).toEqual([]);
  return { before, after: out, text: wasm2wat(out).text };
}

async function same(before: Uint8Array, after: Uint8Array, inputs: number[]) {
  const run = async (b: Uint8Array, a: number) => {
    const { instance } = await WebAssembly.instantiate(b as BufferSource, {});
    try {
      return `${String((instance.exports['f'] as Fn)(a))} ${
        String((instance.exports['g'] as Fn)())
      }`;
    } catch (e) {
      return e instanceof WebAssembly.RuntimeError ? 'trap' : 'threw';
    }
  };
  for (const a of inputs) expect(await run(after, a)).toBe(await run(before, a));
}

const count = (text: string, s: string) => text.split(s).length - 1;

const MODULE = (body: string, locals = '(local $x i32)') =>
  `(module
  (global $g (mut i32) (i32.const 0))
  (func $tick (global.set $g (i32.add (global.get $g) (i32.const 1))))
  (func (export "g") (result i32) (global.get $g))
  (func (export "f") (param $p i32) (result i32) ${locals} ${body}))`;

describe('SimplifyLocals: an if gets its result from the sets ending its arms', () => {
  it('both arms set the local: the if is set once', async () => {
    const { before, after, text } = pass(
      'SimplifyLocals',
      MODULE(`(if (local.get $p)
          (then (call $tick) (local.set $x (i32.const 7)))
          (else (local.set $x (i32.const 9))))
        (call $tick)
        (local.get $x)`),
    );
    expect(count(text, '(if (result i32)')).toBe(1);
    expect(count(text, 'local.set')).toBe(1);
    await same(before, after, [0, 1]);
  });

  it('a set not last in its arm moves to the end, past what may change places with it', async () => {
    const { before, after, text } = pass(
      'SimplifyLocals',
      MODULE(`(if (local.get $p)
          (then (local.set $x (i32.add (local.get $p) (i32.const 7))) (call $tick))
          (else (local.set $x (i32.const 9))))
        (call $tick)
        (local.get $x)`),
    );
    expect(count(text, '(if (result i32)')).toBe(1);
    await same(before, after, [0, 1]);
  });

  it('an arm that never falls through: the other arm alone gives the value', async () => {
    const { before, after, text } = pass(
      'SimplifyLocals',
      MODULE(`(if (local.get $p)
          (then (return (i32.const 5)))
          (else (call $tick) (local.set $x (i32.const 9))))
        (call $tick)
        (local.get $x)`),
    );
    expect(count(text, '(if (result i32)')).toBe(1);
    await same(before, after, [0, 1]);
  });

  it('no else: one that reads the local back (upstream: speculative)', async () => {
    const { before, after, text } = pass(
      'SimplifyLocals',
      MODULE(`(local.set $x (local.get $p))
        (if (call $c) (then (call $tick) (local.set $x (i32.const 9))))
        (call $tick)
        (local.get $x)`).replace(
        '(func (export "g")',
        '(func $c (result i32) (global.get $g)) (func (export "g")',
      ),
    );
    expect(count(text, '(if (result i32)')).toBe(1);
    expect(count(text, '(else')).toBe(1);
    await same(before, after, [0, 1]);
  });

  it('not when the arms set different locals (control)', async () => {
    const { before, after, text } = pass(
      'SimplifyLocals',
      MODULE(
        `(if (local.get $p)
          (then (call $tick) (local.set $x (i32.const 7)))
          (else (call $tick) (local.set $y (i32.const 9))))
        (call $tick)
        (i32.add (local.get $x) (local.get $y))`,
        '(local $x i32) (local $y i32)',
      ),
    );
    expect(count(text, '(if (result')).toBe(0);
    await same(before, after, [0, 1]);
  });

  it('not past a statement that reads the local (control)', async () => {
    const { before, after, text } = pass(
      'SimplifyLocals',
      MODULE(`(if (local.get $p)
          (then
            (local.set $x (i32.const 7))
            (global.set $g (local.get $x)))
          (else (call $tick) (local.set $x (i32.const 9))))
        (call $tick)
        (local.get $x)`),
    );
    expect(count(text, '(if (result')).toBe(0);
    await same(before, after, [0, 1]);
  });

  it('no else, a non-nullable reference: left as it is (control)', () => {
    const { text } = pass(
      'SimplifyLocals',
      MODULE(
        `(if (local.get $p) (then (call $tick) (local.set $r (ref.func $tick))))
        (call $tick)
        (i32.const 0)`,
        '(local $r (ref func))',
      ).replace('(module', '(module (elem declare func $tick)'),
    );
    expect(count(text, '(if (result')).toBe(0);
  });
});

describe('RemoveUnusedBrs: optimizeSetIf', () => {
  it('a br arm: the br becomes a br_if, the set takes the other arm', async () => {
    const { before, after, text } = pass(
      'RemoveUnusedBrs',
      MODULE(`(block $b
          (local.set $x (if (result i32) (local.get $p)
            (then (br $b))
            (else (call $tick) (i32.const 9))))
          (call $tick))
        (local.get $x)`),
    );
    // The br_if then goes on to become an if around what follows it (RUB's own rule).
    expect(count(text, '(if (result')).toBe(0);
    expect(count(text, '(else')).toBe(0);
    await same(before, after, [0, 1]);
  });

  it('a copy arm: an if without an else that sets the local', async () => {
    const { before, after, text } = pass(
      'RemoveUnusedBrs',
      MODULE(`(local.set $x (i32.const 3))
        (local.set $x (if (result i32) (local.get $p)
          (then (call $tick) (i32.const 9))
          (else (local.get $x))))
        (local.get $x)`),
    );
    expect(count(text, '(if (result')).toBe(0);
    expect(count(text, '(else')).toBe(0);
    await same(before, after, [0, 1]);
  });

  it('a copy arm under a tee: the if, then the local read back', async () => {
    const { before, after, text } = pass(
      'RemoveUnusedBrs',
      MODULE(`(local.set $x (i32.const 3))
        (i32.add
          (local.tee $x (if (result i32) (local.get $p)
            (then (local.get $x))
            (else (call $tick) (i32.const 9))))
          (i32.const 1))`),
    );
    expect(count(text, '(if (result')).toBe(0);
    expect(count(text, '(else')).toBe(0);
    await same(before, after, [0, 1]);
  });
});
