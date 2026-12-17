// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// SimplifyGlobals, open-work 31 step 50: upstream's pass, rule by rule. Each case RUNS the module
// before and after the pass alone; the control is an exported global, which code outside sees.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { wasm2wat } from '../../../src/tools/wasm2wat.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { wasmValidate } from '../../../src/tools/wasm-validate.ts';
import { allFeatures } from '../../../src/core/feature.ts';

function sg(wat: string, pass = 'SimplifyGlobals') {
  const before = wat2wasm(wat, { textForm: false, features: allFeatures() }).binary;
  const m = readForPasses(before);
  new PassRunner(m, { optimizeLevel: 2, shrinkLevel: 2 }).add(pass).run();
  const out = writeWasm(m);
  expect(wasmValidate(out, { features: allFeatures() }).errors.map((e) => e.message)).toEqual([]);
  return { before, after: out, text: wasm2wat(out).text };
}

const IMPORTS = { env: { side: () => {}, imp: new WebAssembly.Global({ value: 'i32' }, 9) } };

async function same(before: Uint8Array, after: Uint8Array, inputs = [0, 1, 2]) {
  const run = async (b: Uint8Array) => {
    const { instance } = await WebAssembly.instantiate(b as BufferSource, IMPORTS);
    const f = (instance.exports as Record<string, unknown>)['f'] as (x: number) => number;
    return inputs.map((x) => `${x} -> ${f(x)}, ${f(x)}`).join('; ');
  };
  expect(await run(after)).toBe(await run(before));
}

const count = (text: string, s: string) => text.split(s).length - 1;

describe('SimplifyGlobals', () => {
  it('a mutable global never written is immutable, and its reads its constant', async () => {
    const { before, after, text } = sg(`(module
      (global $g (mut i32) (i32.const 5))
      (func (export "f") (param i32) (result i32) (i32.add (local.get 0) (global.get $g))))`);
    expect(count(text, 'global.get')).toBe(0);
    expect(text).not.toContain('(mut i32)');
    await same(before, after);
  });

  it('the writes of a global no one reads go', async () => {
    const { before, after, text } = sg(`(module
      (global $g (mut i32) (i32.const 0))
      (func (export "f") (param i32) (result i32)
        (global.set $g (local.get 0))
        (local.get 0)))`);
    expect(count(text, 'global.set')).toBe(0);
    await same(before, after);
  });

  it('a global written only its initial value: the writes go, the reads are the value', async () => {
    const { before, after, text } = sg(`(module
      (global $g (mut i32) (i32.const 3))
      (func (export "f") (param i32) (result i32)
        (if (local.get 0) (then (global.set $g (i32.const 3))))
        (global.get $g)))`);
    expect(count(text, 'global.set')).toBe(0);
    expect(count(text, 'global.get')).toBe(0);
    await same(before, after);
  });

  it('a global read only to decide whether to write it goes: if (g == 0) g = 1', async () => {
    const { before, after, text } = sg(`(module
      (global $g (mut i32) (i32.const 0))
      (func (export "f") (param i32) (result i32)
        (if (i32.eqz (global.get $g)) (then (global.set $g (i32.const 1))))
        (local.get 0)))`);
    expect(count(text, 'global.set')).toBe(0);
    await same(before, after);
  });

  it('and as a function: if (g) return; g = 1', async () => {
    const { before, after, text } = sg(`(module
      (global $g (mut i32) (i32.const 0))
      (func $once (if (global.get $g) (then (return))) (global.set $g (i32.const 1)))
      (func (export "f") (param i32) (result i32) (call $once) (local.get 0)))`);
    expect(count(text, 'global.set')).toBe(0);
    await same(before, after);
  });

  it('a read of a copy of an immutable global reads the original', async () => {
    const { before, after, text } = sg(`(module
      (import "env" "imp" (global $imp i32))
      (global $a i32 (global.get $imp))
      (global $b i32 (global.get $a))
      (func (export "f") (param i32) (result i32) (i32.add (global.get $b) (global.get $a))))`);
    expect(count(text, 'global.get 0')).toBe(4); // $a's and $b's inits, and both reads
    await same(before, after);
  });

  it("a global's constant goes into the initialisers that read it", async () => {
    const { before, after, text } = sg(`(module
      (global $a i32 (i32.const 7))
      (global $b (mut i32) (global.get $a))
      (global $c (mut i32) (global.get $a))
      (func (export "f") (param i32) (result i32)
        (global.set $b (local.get 0))
        (global.set $c (i32.add (global.get $c) (i32.const 1)))
        (i32.add (global.get $b) (global.get $c))))`);
    expect(count(text, '(mut i32) (i32.const 7)')).toBe(2);
    await same(before, after);
  });

  it('a read after a write of a constant, on a straight run, is the constant; not past a call', async () => {
    const { before, after, text } = sg(`(module
      (import "env" "side" (func $side))
      (global $g (mut i32) (i32.const 0))
      (export "g" (global $g))
      (func (export "f") (param i32) (result i32)
        (global.set $g (i32.const 4))
        (drop (global.get $g))
        (call $side)
        (global.get $g)))`);
    expect(count(text, 'global.get')).toBe(1);
    await same(before, after);
  });

  it('a ref.func it puts in code is declared, so the global may go', async () => {
    const { before, after, text } = sg(`(module
      (type $t (func (result i32)))
      (global $g (ref null $t) (ref.func $f))
      (func $f (type $t) (i32.const 6))
      (func (export "f") (param i32) (result i32)
        (i32.add (local.get 0) (call_ref $t (global.get $g)))))`);
    expect(text).toContain('declare func');
    await same(before, after);
  });

  it('NOT an exported global: its writes and its mutability stay (control)', async () => {
    const { before, after, text } = sg(`(module
      (global $g (export "g") (mut i32) (i32.const 0))
      (func (export "f") (param i32) (result i32)
        (global.set $g (local.get 0))
        (local.get 0)))`);
    expect(count(text, 'global.set')).toBe(1);
    expect(text).toContain('(mut i32)');
    await same(before, after);
  });

  it('the optimizing form cleans up what it changed', async () => {
    const { before, after, text } = sg(
      `(module
      (global $g (mut i32) (i32.const 5))
      (func (export "f") (param i32) (result i32)
        (i32.add (local.get 0) (i32.mul (global.get $g) (i32.const 2)))))`,
      'SimplifyGlobalsOptimizing',
    );
    expect(text).toContain('i32.const 10');
    await same(before, after);
  });

  it("at -O4, its re-run's Flatten leaves a function with br_on as it is, as -O4's own does", () => {
    // 🔧 The re-run added its passes by name, so Flatten refused `br_on` (step 50's gate).
    const wat = `(module
      (global $g (mut i32) (i32.const 5))
      (func (export "f") (param funcref) (result i32)
        (block $l (br_on_null $l (local.get 0)) (drop))
        (global.get $g)))`;
    const m = readForPasses(wat2wasm(wat, { textForm: false, features: allFeatures() }).binary);
    new PassRunner(m, { optimizeLevel: 4, shrinkLevel: 0 }).add('SimplifyGlobalsOptimizing').run();
    const out = writeWasm(m);
    expect(wasmValidate(out, { features: allFeatures() }).errors.map((e) => e.message)).toEqual([]);
    expect(wasm2wat(out).text).toContain('i32.const 5');
  });
});
