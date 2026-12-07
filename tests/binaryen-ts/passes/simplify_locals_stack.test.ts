// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// SimplifyLocals, open-work 31 step 19: the values the wasm stack holds. A multi-value call's
// first values reach the tree as `pop`s; a `pop`'s set sinks into the first get of its local
// when nothing is emitted before that get, and the call itself into its local's one get on the
// same terms — so `call; local.set; local.set; local.get; local.get; f64.add` is `call; f64.add`.
// What would change which values the stack holds refuses it. Each case RUNS the module before
// and after.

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
/** SimplifyLocals alone, at -Oz's levels. */
function simplify(wat: string) {
  const before = wat2wasm(wat, { textForm: false }).binary;
  const m = readForPasses(before);
  new PassRunner(m, { optimizeLevel: 2, shrinkLevel: 2 }).add('SimplifyLocals').run();
  const out = writeWasm(m);
  const { errors } = wasmValidate(out, { features: allFeatures() });
  expect(errors.map((e) => e.message)).toEqual([]);
  return { before, after: out, text: wasm2wat(out).text };
}
async function same(before: Uint8Array, after: Uint8Array, inputs: number[][]) {
  const run = async (b: Uint8Array, a: number[]) => {
    const { instance } = await WebAssembly.instantiate(b as BufferSource);
    try {
      return String((instance.exports['f'] as Fn)(...a));
    } catch (e) {
      return `trap: ${(e as Error).message}`;
    }
  };
  for (const a of inputs) expect(await run(after, a)).toBe(await run(before, a));
}
const count = (text: string, op: string) => text.split(op).length - 1;
const TWO = `(func $two (param f64) (result f64 f64)
  (f64.mul (local.get 0) (f64.const 3)) (f64.sub (local.get 0) (f64.const 2)))`;
const INPUTS = [[0, 1], [1.5, -2], [-7, 4], [1e300, 3]];

describe('SimplifyLocals: the values the stack holds (open-work 31 step 19)', () => {
  it('a multi-value call and its pop sink: call; f64.sub, no locals', async () => {
    const { before, after, text } = simplify(`(module ${TWO}
      (func (export "f") (param f64 f64) (result f64) (local f64 f64)
        local.get 0
        call $two
        local.set 3
        local.set 2
        local.get 2
        local.get 3
        f64.sub))`);
    expect(count(text, 'local.set')).toBe(0);
    expect(count(text, 'local.get 2')).toBe(0);
    await same(before, after, INPUTS);
  });

  it('a pop sinks into its first get as a tee when the local is read again', async () => {
    const { before, after, text } = simplify(`(module ${TWO}
      (func (export "f") (param f64 f64) (result f64) (local f64 f64)
        local.get 0
        call $two
        local.set 3
        local.set 2
        local.get 2
        local.get 3
        f64.sub
        local.get 2
        f64.mul))`);
    expect(count(text, 'local.tee 2')).toBe(1);
    await same(before, after, INPUTS);
  });

  it('the pop waits past a statement that leaves the stack alone', async () => {
    const { before, after, text } = simplify(`(module ${TWO}
      (global $g (mut f64) (f64.const 0))
      (func (export "f") (param f64 f64) (result f64) (local f64 f64)
        local.get 0
        call $two
        local.set 3
        local.set 2
        (global.set $g (local.get 1))
        local.get 2
        local.get 3
        f64.div
        global.get $g
        f64.add))`);
    expect(count(text, 'local.set 2')).toBe(0);
    await same(before, after, INPUTS);
  });

  it('a get that comes after another value is emitted: the pop stays', async () => {
    const { before, after, text } = simplify(`(module ${TWO}
      (func (export "f") (param f64 f64) (result f64) (local f64 f64)
        local.get 0
        call $two
        local.set 3
        local.set 2
        local.get 1
        local.get 2
        f64.sub
        local.get 3
        f64.add))`);
    expect(count(text, 'local.set 2')).toBe(1);
    await same(before, after, INPUTS);
  });

  it('a call whose get follows another value stays where it is (it would go under that value)', async () => {
    // The first value waits under the call's set until the last line: a call sunk into the
    // `f64.mul` would push both its values above `local.get 1`.
    const { before, after } = simplify(`(module ${TWO}
      (func (export "f") (param f64 f64) (result f64) (local f64 f64 f64)
        local.get 0
        call $two
        local.set 3
        local.get 1
        local.get 3
        f64.mul
        local.set 4
        local.set 2
        local.get 2
        local.get 4
        f64.sub))`);
    await same(before, after, INPUTS);
  });

  it('a bare pop (a multi-value result at the end) stops no set: the sum sinks into the call', async () => {
    const { before, after, text } = simplify(`(module
      (func $pair (param f64 f64) (result f64 f64)
        (f64.mul (local.get 0) (local.get 1)) (f64.sub (local.get 0) (local.get 1)))
      (func (export "f") (param f64 f64 f64 f64) (result f64 f64)
        local.get 0
        local.get 2
        call $pair
        local.set 0
        local.set 2
        local.get 0
        local.get 1
        local.get 3
        f64.add
        f64.add
        local.set 0
        local.get 2
        local.get 0
        call $pair))`);
    expect(count(text, 'local.set')).toBe(1);
    expect(count(text, 'local.get 2')).toBe(1);
    await same(before, after, [[0, 1, 2, 3], [1.5, -2, 4, 0.25], [-7, 4, 9, -1]]);
  });

  it('a call whose two values are read together waits past constants: no locals (step 20)', async () => {
    const { before, after, text } = simplify(`(module ${TWO}
      (func $four (param f64 f64 f64 f64) (result f64)
        (f64.sub (f64.mul (local.get 0) (local.get 1)) (f64.div (local.get 2) (local.get 3))))
      (func (export "f") (param f64 f64) (result f64) (local f64 f64)
        local.get 0
        call $two
        local.set 3
        local.set 2
        f64.const 7
        local.get 1
        local.get 2
        local.get 3
        call $four))`);
    expect(count(text, 'local.set')).toBe(0);
    await same(before, after, INPUTS);
  });

  it('the pair stays when a store runs between the call and its reads', async () => {
    const { before, after, text } = simplify(`(module ${TWO}
      (global $g (mut f64) (f64.const 0))
      (func $four (param f64 f64 f64) (result f64)
        (f64.sub (f64.mul (local.get 0) (local.get 1)) (local.get 2)))
      (func (export "f") (param f64 f64) (result f64) (local f64 f64)
        local.get 0
        call $two
        local.set 3
        local.set 2
        (global.set $g (local.get 1))
        f64.const 7
        local.get 2
        local.get 3
        call $four
        global.get $g
        f64.add))`);
    // The call may not move past the global's write; it moves past nothing else here, so the
    // sets stay.
    expect(count(text, 'local.set 3')).toBe(1);
    await same(before, after, INPUTS);
  });

  it('locals reused for two calls: each set has one reader in its window, so both pairs go', async () => {
    const { before, after, text } = simplify(`(module ${TWO}
      (func $four (param f64 f64 f64 f64) (result f64)
        (f64.sub (f64.mul (local.get 0) (local.get 1)) (f64.div (local.get 2) (local.get 3))))
      (global $g (mut f64) (f64.const 0))
      (func (export "f") (param f64 f64) (result f64) (local f64 f64)
        local.get 0
        call $two
        local.set 3
        local.set 2
        (global.set $g (call $four (f64.const 7) (local.get 1) (local.get 2) (local.get 3)))
        local.get 1
        call $two
        local.set 3
        local.set 2
        (f64.add
          (call $four (local.get 0) (f64.const 2) (local.get 2) (local.get 3))
          (global.get $g))))`);
    expect(count(text, 'local.set')).toBe(0);
    await same(before, after, INPUTS);
  });

  it('a local read again after a loop comes back keeps its sets', async () => {
    const { before, after, text } = simplify(`(module ${TWO}
      (func $four (param f64 f64 f64 f64) (result f64)
        (f64.sub (f64.mul (local.get 0) (local.get 1)) (f64.div (local.get 2) (local.get 3))))
      (func (export "f") (param f64 f64) (result f64) (local f64 f64 i32)
        (loop $l
          (local.set 1 (f64.add (local.get 1) (local.get 2)))
          local.get 0
          call $two
          local.set 3
          local.set 2
          (local.set 0 (call $four (f64.const 7) (f64.const 1) (local.get 2) (local.get 3)))
          (local.set 4 (i32.add (local.get 4) (i32.const 1)))
          (br_if $l (i32.lt_u (local.get 4) (i32.const 3))))
        (f64.add (local.get 0) (local.get 1))))`);
    // Local 2 is read at the loop's top, before its set: its value lives round the loop.
    expect(count(text, 'local.set 2')).toBe(1);
    await same(before, after, INPUTS);
  });

  it('one sink per stretch per round: a tee of a pop is not left inside a call that moves', async () => {
    // 38_MathHyperbolic at -O3: the first call's pop was sunk as a tee into the second call's
    // argument, and in the same round the second call moved past `local.get 1; local.get 2`,
    // where the pop read the wrong value.
    const { before, after } = simplify(`(module ${TWO}
      (func $quad (param f64 f64 f64 f64) (result f64 f64)
        (f64.add (local.get 0) (local.get 2)) (f64.mul (local.get 1) (local.get 3)))
      (func $four (param f64 f64 f64 f64) (result f64)
        (f64.sub (f64.mul (local.get 0) (local.get 1)) (f64.div (local.get 2) (local.get 3))))
      (func (export "f") (param f64 f64) (result f64) (local f64 f64 f64)
        local.get 0
        call $two
        local.set 2
        local.set 1
        local.get 1
        local.get 2
        f64.const 2
        f64.const 0.5
        call $quad
        local.set 3
        local.set 4
        local.get 1
        local.get 2
        local.get 4
        local.get 3
        call $four))`);
    await same(before, after, INPUTS);
  });

  it('a pop never moves into a block', async () => {
    const { before, after, text } = simplify(`(module ${TWO}
      (func (export "f") (param f64 f64) (result f64) (local f64 f64)
        local.get 0
        call $two
        local.set 3
        local.set 2
        (block (result f64) (f64.add (local.get 2) (local.get 3)))))`);
    expect(count(text, 'local.set 2')).toBe(1);
    await same(before, after, INPUTS);
  });
});
