// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: test/lit/passes/simplify-locals*.wast (version_134)
// Copyright 2026 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0
//
// Open-work 31 step 53: a set whose value holds control flow sinks into its read, as upstream's
// `canSink` allows (ours refused any block, loop or branch in the value). The value's effects
// still stop it at anything it may not change places with — a branch counts as one against every
// side effect. And `simplify-locals-nostructure`, upstream's variant without block or `if`
// results. Each case RUNS the module before and after.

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

function pass(wat: string, name = 'SimplifyLocals') {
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

const MODULE = (body: string) =>
  `(module
  (global $g (mut i32) (i32.const 0))
  (func $tick (global.set $g (i32.add (global.get $g) (i32.const 1))))
  (func (export "g") (result i32) (global.get $g))
  (func (export "f") (param $p i32) (result i32) (local $x i32) ${body}))`;

describe('SimplifyLocals: a value with control flow sinks', () => {
  it('a block with a branch of its own, into its one read', async () => {
    const { before, after, text } = pass(MODULE(`(local.set $x
          (block $b (result i32)
            (drop (br_if $b (i32.const 1) (local.get $p)))
            (call $tick)
            (i32.const 2)))
        (i32.add (local.get $x) (i32.const 3))`));
    expect(count(text, 'local.set')).toBe(0);
    await same(before, after, [0, 1]);
  });

  it('a loop, into its one read', async () => {
    const { before, after, text } = pass(MODULE(`(local.set $x
          (loop $l (result i32)
            (call $tick)
            (br_if $l (i32.lt_u (global.get $g) (i32.const 3)))
            (global.get $g)))
        (i32.add (local.get $x) (local.get $p))`));
    expect(count(text, 'local.set')).toBe(0);
    await same(before, after, [0, 1]);
  });

  it('not past a side effect: a branch out may skip it (control)', async () => {
    const { before, after, text } = pass(MODULE(`(block $out
          (local.set $x
            (block (result i32)
              (br_if $out (local.get $p))
              (i32.const 2)))
          (call $tick)
          (global.set $g (local.get $x)))
        (global.get $g)`));
    expect(count(text, 'local.set')).toBe(1);
    await same(before, after, [0, 1]);
  });

  it('not past a call when it holds a call (control)', async () => {
    const { before, after, text } = pass(MODULE(`(local.set $x
          (block (result i32)
            (call $tick)
            (global.get $g)))
        (call $tick)
        (i32.add (local.get $x) (global.get $g))`));
    expect(count(text, 'local.set')).toBe(1);
    await same(before, after, [0, 1]);
  });
});

describe('SimplifyLocalsNoStructure', () => {
  it('sinks, but gives no block a result (control)', async () => {
    const wat = `(module
      (global $g (mut i32) (i32.const 0))
      (func (export "g") (result i32) (global.get $g))
      (func (export "f") (param $v i32) (result i32) (local $r i32)
        (block $exit
          (if (local.get $v) (then (local.set $r (i32.const 5)) (br $exit)))
          (local.set $r (i32.const 7)))
        (local.get $r)))`;
    const plain = pass(wat);
    expect(count(plain.text, 'block (result i32)')).toBe(1);
    const { before, after, text } = pass(wat, 'SimplifyLocalsNoStructure');
    expect(count(text, 'block (result')).toBe(0);
    expect(count(text, 'local.set')).toBe(2);
    await same(before, after, [0, 1]);
  });
});
