// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// DeadArgumentElimination as upstream's DAE (item 63 step 65): a result every call drops goes,
// in a round that removed nothing else; tail calls keep it; a constant global argument becomes a
// local; `dae-optimizing` runs the function passes on what changed. Every case RUNS the module
// before and after, and asserts the signature, so a case where nothing was removed proves nothing.
// Each expectation was checked against `wasm-opt --dae` (version 134).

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

/** The module before and after the pass, and each function's param and result counts after. */
function dae(wat: string, pass = 'DeadArgumentElimination') {
  const before = wat2wasm(wat, { textForm: false }).binary;
  const m = readForPasses(before);
  new PassRunner(m, { optimizeLevel: 2, shrinkLevel: 0 }).add(pass).run();
  const params = Object.fromEntries(m.functions.map((f) => [f.name, f.sig.params.length]));
  const results = Object.fromEntries(m.functions.map((f) => [f.name, f.sig.results.length]));
  const after = writeWasm(m);
  const { errors } = wasmValidate(after, { features: allFeatures() });
  expect(errors.map((e) => e.message)).toEqual([]);
  return { before, after, params, results };
}

/** What `run` returns and what the exported global `g` holds after, the same before and after. */
async function same(before: Uint8Array, after: Uint8Array, inputs: number[][]) {
  const run = async (b: Uint8Array, a: number[]) => {
    const { instance } = await WebAssembly.instantiate(b as BufferSource);
    const ex = instance.exports as Record<string, unknown>;
    let r: string;
    try {
      r = String((ex['run'] as Fn)(...a));
    } catch (e) {
      r = `trap: ${(e as Error).message}`;
    }
    const g = ex['g'] instanceof WebAssembly.Global ? ` g=${ex['g'].value}` : '';
    return `${a} -> ${r}${g}`;
  };
  for (const a of inputs) expect(await run(after, a)).toBe(await run(before, a));
}

const INPUTS = [[0], [1], [-1], [7]];

describe('a result every call drops goes', () => {
  it('and the calls lose their drops; the body still runs', async () => {
    const { before, after, results } = dae(`(module
      (global $g (export "g") (mut i32) (i32.const 0))
      (func $f (param i32) (result i32)
        (global.set $g (i32.add (global.get $g) (local.get 0)))
        (global.get $g))
      (func (export "run") (param i32)
        (drop (call $f (local.get 0)))
        (drop (call $f (i32.const 3)))))`);
    expect(results['$f']).toBe(0);
    // the value the body ends with is dropped where it stands: no block is made for it
    expect(wasm2wat(after).text!.includes('block')).toBe(false);
    await same(before, after, INPUTS);
  });

  it('a `return` with the value becomes the value dropped, then `return`', async () => {
    const { before, after, results } = dae(`(module
      (global $g (export "g") (mut i32) (i32.const 0))
      (func $f (param i32) (result i32)
        (if (local.get 0) (then (global.set $g (i32.const 5)) (return (local.get 0))))
        (global.set $g (i32.const 9))
        (i32.const 1))
      (func (export "run") (param i32) (drop (call $f (local.get 0)))))`);
    expect(results['$f']).toBe(0);
    const text = wasm2wat(after).text!;
    expect(text.includes('return')).toBe(true);
    // `(drop v) (return)` go into the arm's list, as binaryen writes no unnamed block
    expect(text.includes('block')).toBe(false);
    await same(before, after, INPUTS);
  });

  it('a branch to the function itself carries the value: it is dropped too', async () => {
    const { before, after, results } = dae(`(module
      (global $g (export "g") (mut i32) (i32.const 0))
      (func $f (param i32) (result i32)
        (global.set $g (i32.const 2))
        (drop (br_if 0 (i32.const 7) (local.get 0)))
        (global.set $g (i32.const 4))
        (i32.const 8))
      (func (export "run") (param i32) (drop (call $f (local.get 0)))))`);
    expect(results['$f']).toBe(0);
    await same(before, after, INPUTS);
  });

  it('with a parameter nothing reads, both go (the result in a later round)', async () => {
    const { before, after, params, results } = dae(`(module
      (func $b (param i32) (result i32) (local.get 0))
      (func (export "run") (param i32) (drop (call $b (i32.const 1)))))`);
    expect(params['$b']).toBe(0);
    expect(results['$b']).toBe(0);
    await same(before, after, INPUTS);
  });
});

describe('a result stays', () => {
  it('when one call uses the value', async () => {
    const { before, after, results } = dae(`(module
      (func $f (param i32) (result i32) (i32.add (local.get 0) (i32.const 1)))
      (func (export "run") (param i32) (result i32)
        (drop (call $f (local.get 0)))
        (call $f (local.get 0))))`);
    expect(results['$f']).toBe(1);
    await same(before, after, INPUTS);
  });

  it('when the function makes a tail call', async () => {
    const { before, after, results } = dae(`(module
      (func $t (param i32) (result i32) (i32.mul (local.get 0) (i32.const 2)))
      (func $f (param i32) (result i32) (return_call $t (local.get 0)))
      (func (export "run") (param i32) (result i32)
        (drop (call $f (local.get 0)))
        (call $t (local.get 0))))`);
    expect(results['$f']).toBe(1);
    await same(before, after, INPUTS);
  });

  it('when the function is a tail call’s target', async () => {
    const { before, after, results } = dae(`(module
      (func $t (param i32) (result i32) (i32.mul (local.get 0) (i32.const 2)))
      (func $u (param i32) (result i32) (return_call $t (local.get 0)))
      (func (export "run") (param i32) (result i32)
        (drop (call $t (local.get 0)))
        (call $u (local.get 0))))`);
    expect(results['$t']).toBe(1);
    await same(before, after, INPUTS);
  });

  it('when the function is reached other than by a call (ref.func, export)', async () => {
    const { before, after, results } = dae(`(module
      (table 1 funcref)
      (elem declare func $r)
      (func $r (param i32) (result i32) (local.get 0))
      (func $e (export "e") (param i32) (result i32) (local.get 0))
      (func (export "run") (param i32)
        (drop (ref.func $r))
        (drop (call $r (local.get 0)))
        (drop (call $e (local.get 0)))))`);
    expect(results['$r']).toBe(1);
    expect(results['$e']).toBe(1);
    await same(before, after, INPUTS);
  });
});

describe('the arguments', () => {
  it('an immutable global, the same at every call, becomes a local set from it', async () => {
    const { before, after, params } = dae(`(module
      (global $k i32 (i32.const 40))
      (func $f (param i32 i32) (result i32) (i32.add (local.get 0) (local.get 1)))
      (func (export "run") (param i32) (result i32)
        (i32.add (call $f (local.get 0) (global.get $k)) (call $f (i32.const 1) (global.get $k)))))`);
    expect(params['$f']).toBe(1);
    await same(before, after, INPUTS);
  });

  it('NOT for an exported function: a caller outside may pass another value', async () => {
    const { before, after, params } = dae(`(module
      (func $e (export "e") (param i32 i32) (result i32) (i32.add (local.get 0) (local.get 1)))
      (func (export "run") (param i32) (result i32)
        (i32.add (call $e (local.get 0) (i32.const 40)) (call $e (i32.const 1) (i32.const 40)))))`);
    expect(params['$e']).toBe(2);
    await same(before, after, INPUTS);
    // and called from outside with another value, it still adds what it is given
    const { instance } = await WebAssembly.instantiate(after as BufferSource);
    expect(((instance.exports as Record<string, unknown>)['e'] as Fn)(1, 2)).toBe(3);
  });

  it('a mutable global stays an argument', async () => {
    const { before, after, params } = dae(`(module
      (global $k (mut i32) (i32.const 40))
      (func $f (param i32 i32) (result i32) (i32.add (local.get 0) (local.get 1)))
      (func (export "run") (param i32) (result i32)
        (i32.add (call $f (local.get 0) (global.get $k)) (call $f (i32.const 1) (global.get $k)))))`);
    expect(params['$f']).toBe(2);
    await same(before, after, INPUTS);
  });

  // The call is not reached: it becomes its operands, then the parameter goes, and then the result,
  // as the one call left is dropped.
  it('an operand of type unreachable: the call it stops is localized away', async () => {
    const { before, after, params, results } = dae(`(module
      (func $f (param i32) (result i32) (i32.const 3))
      (func (export "run") (param i32) (result i32)
        (drop (call $f (local.get 0)))
        (call $f (unreachable))))`);
    expect(params['$f']).toBe(0);
    expect(results['$f']).toBe(0);
    await same(before, after, INPUTS);
  });
});

describe('dae-optimizing', () => {
  // Round 1 removes the constant parameter and re-optimizes, which turns the final `return v` into
  // the fallthrough `v`; round 2 removes the result, and `v` must be dropped (the 52_VoidExpr
  // corpus module, where the body's own type still said `unreachable`).
  it('a result removed after the function passes dropped a final return: the value is dropped', async () => {
    const { before, after, params, results } = dae(
      `(module
      (global $g (export "g") (mut i32) (i32.const 0))
      (func $f (param i32) (result i32)
        (global.set $g (i32.add (global.get $g) (local.get 0)))
        (return (global.get $g)))
      (func (export "run") (param i32) (drop (call $f (i32.const 10)))))`,
      'dae-optimizing',
    );
    expect(params['$f']).toBe(0);
    expect(results['$f']).toBe(0);
    await same(before, after, INPUTS);
  });

  it('is upstream’s name, and the function passes then run on what changed', async () => {
    const wat = `(module
      (func $f (param i32 i32) (result i32)
        (i32.add (local.get 0) (i32.mul (local.get 1) (i32.const 1))))
      (func (export "run") (param i32) (result i32)
        (i32.add (call $f (local.get 0) (i32.const 2)) (call $f (i32.const 5) (i32.const 2)))))`;
    const plain = dae(wat, 'dae');
    const opt = dae(wat, 'dae-optimizing');
    expect(opt.params['$f']).toBe(1);
    // the constant, set to a local on entry, is folded into the body: `(i32.add (local.get 0) (i32.const 2))`
    expect(opt.after.length).toBeLessThan(plain.after.length);
    await same(opt.before, opt.after, INPUTS);
  });
});
