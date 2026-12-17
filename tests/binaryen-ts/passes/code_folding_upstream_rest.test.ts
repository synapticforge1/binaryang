// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// CodeFolding, open-work 31 step 48: the rest of upstream's rules for moving a tail.
//
//   - A `return_call` ends a tail as a `return` does (upstream's `handleReturn` for calls that
//     return): what several places end with before the same `return_call` is written once.
//   - A `try` refuses item by item (upstream's `canMove`): out of a function or block holding one,
//     an item that may throw (a call, `throw`, `throw_ref`, `rethrow`) does not move, and any
//     other item does. Before, a `try` anywhere left the whole function or block alone.
//
// Each case RUNS the module before and after the pass alone; the controls are a call in the
// tail of a function that holds a `try`.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { wasm2wat } from '../../../src/tools/wasm2wat.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { wasmValidate } from '../../../src/tools/wasm-validate.ts';
import { allFeatures } from '../../../src/core/feature.ts';

function fold(wat: string) {
  const before = wat2wasm(wat, { textForm: false, features: allFeatures() }).binary;
  const m = readForPasses(before);
  new PassRunner(m, {}).add('CodeFolding').run();
  const out = writeWasm(m);
  expect(wasmValidate(out, { features: allFeatures() }).errors.map((e) => e.message)).toEqual([]);
  return { before, after: out, text: wasm2wat(out).text };
}

async function same(before: Uint8Array, after: Uint8Array) {
  const run = async (b: Uint8Array, x: number) => {
    const { instance } = await WebAssembly.instantiate(b as BufferSource, {});
    try {
      return `${x} -> ${
        ((instance.exports as Record<string, unknown>)['f'] as (x: number) => number)(x)
      }`;
    } catch (e) {
      return `${x} -> trap: ${(e as Error).message}`;
    }
  };
  for (const x of [0, 1, 2, 7]) expect(await run(after, x)).toBe(await run(before, x));
}

const count = (text: string, s: string) => text.split(s).length - 1;

// The same eight-node statement, which moves (no call in it).
const work = '(global.set $g (i32.add (i32.mul (local.get 0) (i32.const 3)) (i32.const 7)))';

describe('a return_call ends a tail', () => {
  it('what two places end with before the same return_call is written once', async () => {
    const { before, after, text } = fold(`(module
      (global $g (mut i32) (i32.const 0))
      (func $h (param i32) (result i32) (i32.add (local.get 0) (global.get $g)))
      (func (export "f") (param i32) (result i32)
        (if (i32.eqz (local.get 0)) (then ${work} (return_call $h (i32.const 5))))
        (if (i32.eq (local.get 0) (i32.const 1)) (then ${work} (return_call $h (i32.const 5))))
        (local.get 0)))`);
    expect(count(text, 'return_call')).toBe(1);
    expect(count(text, 'global.set')).toBe(1);
    await same(before, after);
  });
});

describe('a try refuses only what may throw', () => {
  const withTry = (tail: string) =>
    `(module
    (global $g (mut i32) (i32.const 0))
    (tag $t)
    (func $side (global.set $g (i32.add (global.get $g) (i32.const 1))))
    (func (export "f") (param i32) (result i32)
      (try (do (call $side)) (catch $t))
      (if (i32.eqz (local.get 0)) (then ${tail} (unreachable)))
      (if (i32.eq (local.get 0) (i32.const 1)) (then ${tail} (unreachable)))
      (global.get $g)))`;

  it('in a function holding a try, an unreachable tail without a call is written once', async () => {
    const { before, after, text } = fold(withTry(work));
    expect(count(text, 'global.set')).toBe(2); // $side's, and the one tail
    await same(before, after);
  });

  it('NOT a tail holding a call: it may throw', async () => {
    const { before, after, text } = fold(withTry(`${work} (call $side)`));
    expect(count(text, 'call 0')).toBe(3);
    await same(before, after);
  });

  it("a block's branch tails without a call move out of a block holding a try", async () => {
    const { before, after, text } = fold(`(module
      (global $g (mut i32) (i32.const 0))
      (tag $t)
      (func $side (global.set $g (i32.add (global.get $g) (i32.const 1))))
      (func (export "f") (param i32) (result i32)
        (block $b
          (try (do (call $side)) (catch $t))
          (if (i32.eqz (local.get 0)) (then ${work} (br $b)))
          ${work})
        (global.get $g)))`);
    expect(count(text, 'global.set')).toBe(2); // $side's, and the one tail
    await same(before, after);
  });

  it('NOT a branch tail holding a call, out of a block holding a try', async () => {
    const { before, after, text } = fold(`(module
      (global $g (mut i32) (i32.const 0))
      (tag $t)
      (func $side (global.set $g (i32.add (global.get $g) (i32.const 1))))
      (func (export "f") (param i32) (result i32)
        (block $b
          (try (do (call $side)) (catch $t))
          (if (i32.eqz (local.get 0)) (then ${work} (call $side) (br $b)))
          ${work} (call $side))
        (global.get $g)))`);
    expect(count(text, 'call 0')).toBe(3);
    await same(before, after);
  });
});
