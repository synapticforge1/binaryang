// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// Inlining a call whose first operands are values a multi-value call left on the stack.
//
// The decoder keeps a multi-value call as the node for its LAST value; the values before it
// stay on the stack and the next consumer takes them through `pop`s. After
// `(local.set $l (call $g))` the call that takes all three reads
// `(call $h (pop) (pop) (local.get $l))`. Inlining refused any call with a `pop` operand, since
// the callee's body would land between the pop and the stack it reads, so $h was never inlined;
// upstream's reader has no pops and inlines it (open-work 31, step 32: corpus math helpers of
// type (f64,f64)->(f64,f64,i32) and (f64,f64,i32)->f64 had one caller each). The leading
// pops are now spilled to locals just before the statement, which makes the call inlineable.

import { assert, assertEquals } from '@std/assert';
import { test } from 'node:test';

import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import type { PassOptions } from '../../../src/passes/pass.ts';
import { formatErrors, hasErrors } from '../../../src/core/error.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';

function inlined(wat: string, level: Partial<PassOptions>) {
  const r = wat2wasm(wat);
  assert(!hasErrors(r.errors), formatErrors(r.errors));
  const mod = readForPasses(r.binary);
  const before = mod.functions.length;
  new PassRunner(mod, level).add('Inlining').run();
  return { before: r.binary, after: writeWasm(mod), functions: [before, mod.functions.length] };
}

function run(bytes: Uint8Array, inputs: number[]): (number | string)[] {
  const f = new WebAssembly.Instance(new WebAssembly.Module(bytes as BufferSource))
    .exports['f'] as (x: number) => number;
  return inputs.map((x) => {
    try {
      return f(x);
    } catch (e) {
      return e instanceof WebAssembly.RuntimeError ? 'trap' : String(e);
    }
  });
}

// $g is exported, so it stays; $h has one caller, whose first two operands are pops.
const CASES: Record<string, string> = {
  'two pops and a local': `(module
    (func $g (export "g") (param i32) (result i32 i32 i32)
      (local.get 0) (i32.mul (local.get 0) (i32.const 3)) (i32.add (local.get 0) (i32.const 7)))
    (func $h (param i32 i32 i32) (result i32)
      (i32.sub (i32.mul (local.get 0) (local.get 1)) (local.get 2)))
    (func (export "f") (param i32) (result i32) (local $l i32)
      (call $g (local.get 0))
      (local.set $l)
      (local.get $l)
      (call $h)))`,
  'one pop and a computed operand, under a drop of a sum': `(module
    (func $g (export "g") (param i32) (result i32 i32)
      (i32.sub (i32.const 100) (local.get 0)) (local.get 0))
    (func $h (param i32 i32) (result i32)
      (i32.div_s (local.get 0) (local.get 1)))
    (func (export "f") (param i32) (result i32) (local $l i32)
      (call $g (local.get 0))
      (local.set $l)
      (i32.add (local.get $l) (i32.const 1))
      (call $h)
      (i32.const 5)
      (i32.add)))`,
  // A multi-value call passed whole: `(call $h (pop) (call $g …))` (step 33).
  'a two-value call as both operands': `(module
    (func $g (export "g") (param i32) (result i32 i32)
      (i32.sub (i32.const 100) (local.get 0)) (i32.add (local.get 0) (i32.const 9)))
    (func $h (param i32 i32) (result i32)
      (i32.sub (local.get 0) (i32.mul (local.get 1) (i32.const 3))))
    (func (export "f") (param i32) (result i32)
      (call $h (call $g (local.get 0)))))`,
  'a three-value call as all operands, under an add': `(module
    (func $g (export "g") (param i32) (result i32 i32 i32)
      (local.get 0) (i32.mul (local.get 0) (i32.const 5)) (i32.const 11))
    (func $h (param i32 i32 i32) (result i32)
      (i32.add (i32.sub (local.get 0) (local.get 1)) (i32.rem_s (local.get 1) (local.get 2))))
    (func (export "f") (param i32) (result i32)
      (i32.add (i32.const 1) (call $h (call $g (local.get 0))))))`,
};

for (const [name, wat] of Object.entries(CASES)) {
  for (
    const level of [{ optimizeLevel: 2, shrinkLevel: 2 }, {
      optimizeLevel: 3,
      shrinkLevel: 0,
    }] as const
  ) {
    test(`Inlining a call with leading pop operands (${name}, -O${level.optimizeLevel}/s${level.shrinkLevel})`, () => {
      const { before, after, functions } = inlined(wat, level);
      assertEquals(functions[1], functions[0] - 1, 'the one-caller callee was inlined away');
      const inputs = [0, 1, -1, 7, 99, 100, 2147483647, -2147483648];
      assertEquals(run(after, inputs), run(before, inputs));
    });
  }
}

// The value a leading `pop` takes can come from INSIDE a later operand: `(call $h (pop) (i32.add
// (call $pair …) …))`, the pair's first value the `pop`'s. Spilled before the statement, the
// `local.set` found the stack empty: twelve corpus math modules invalid at -O3. Such a call is
// left alone; the module must stay valid and behave the same.
test('Inlining leaves a call whose pop takes a value a later operand pushes', () => {
  const wat = `(module
    (func $pair (export "pair") (param i32) (result i32 i32)
      (i32.sub (i32.const 100) (local.get 0)) (local.get 0))
    (func $h (param i32 i32) (result i32)
      (i32.sub (local.get 0) (i32.mul (local.get 1) (i32.const 3))))
    (func (export "f") (param i32) (result i32)
      (call $pair (local.get 0))
      (i32.const 1)
      (i32.add)
      (call $h)))`;
  for (
    const level of [{ optimizeLevel: 2, shrinkLevel: 2 }, {
      optimizeLevel: 3,
      shrinkLevel: 0,
    }] as const
  ) {
    const { before, after } = inlined(wat, level);
    assert(WebAssembly.validate(after as BufferSource), 'the module stays valid');
    const inputs = [0, 1, -1, 7, 99, 100, 2147483647, -2147483648];
    assertEquals(run(after, inputs), run(before, inputs));
  }
});
