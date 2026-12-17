// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: test/lit/passes/code-pushing_into_if.wast, test/passes/code-pushing*.wast
//   (version_134)
// Copyright 2026 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0
//
// The code-pushing pass (open-work 63, group 1): `src/passes/code-pushing.ts`. Checked against
// `wasm-opt --code-pushing` 134 on upstream's lit files function for function: the same but for
// the `call.without.effects` intrinsic (supported nowhere here), calls under exception handling
// (which may throw there; here, as upstream without it, they do not) and a fixed-up local's type
// written long-hand. Here: past a `br_if`, a `br_on_*`, an `if`; into the arm that reads it; and
// what stops it. Each changed module computes what it did.

import { assert, assertEquals } from '@std/assert';
import { test } from 'node:test';

import { formatErrors, hasErrors } from '../../../src/core/error.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { wasm2wat } from '../../../src/tools/wasm2wat.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';

function push(wat: string) {
  const r = wat2wasm(wat);
  assert(!hasErrors(r.errors), formatErrors(r.errors));
  const mod = readForPasses(r.binary);
  new PassRunner(mod, { optimizeLevel: 2, shrinkLevel: 0 }).add('CodePushing').run();
  const after = writeWasm(mod);
  assert(WebAssembly.validate(after as BufferSource), 'the module stays valid');
  const text = wasm2wat(after).text!;
  return { before: r.binary, after, text };
}

/** Whether `a` is printed before `b` (both present). */
function earlier(text: string, a: string, b: string): boolean {
  const i = text.indexOf(a), j = text.indexOf(b);
  assert(i >= 0 && j >= 0, `${a} and ${b} in:\n${text}`);
  return i < j;
}

/** `run` called with each input, from a fresh instance each time; a trap as 'trap'. */
function results(bytes: Uint8Array, inputs: number[]): (number | string)[] {
  return inputs.map((x) => {
    const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes as BufferSource));
    try {
      return (inst.exports['run'] as (x: number) => number)(x);
    } catch (e) {
      return e instanceof WebAssembly.RuntimeError ? 'trap' : String(e);
    }
  });
}

const INPUTS = [0, 1, 2, 7, -1];

test('CodePushing: a set moves past a br_if out of its block', () => {
  const { before, after, text } = push(`(module
    (func (export "run") (param i32) (result i32) (local i32)
      (block $out
        (local.set 1 (i32.add (local.get 0) (i32.const 10)))
        (br_if $out (local.get 0))
        (return (local.get 1)))
      (i32.const -1)))`);
  assert(earlier(text, 'br_if', 'local.set 1'), text);
  assertEquals(results(after, INPUTS), results(before, INPUTS));
});

test('CodePushing: several sets move together, in their order', () => {
  const { before, after, text } = push(`(module
    (func (export "run") (param i32) (result i32) (local i32 i32)
      (block $out
        (local.set 1 (i32.const 3))
        (local.set 2 (i32.mul (local.get 0) (i32.const 5)))
        (br_if $out (local.get 0))
        (return (i32.add (local.get 1) (local.get 2))))
      (i32.const -1)))`);
  assert(earlier(text, 'br_if', 'local.set 1'), text);
  assert(earlier(text, 'local.set 1', 'local.set 2'), text);
  assertEquals(results(after, INPUTS), results(before, INPUTS));
});

test('CodePushing: not past a store when the value reads memory; not a value that may trap', () => {
  const { text } = push(`(module (memory 1)
    (func (export "run") (param i32) (result i32) (local i32 i32)
      (block $out
        (local.set 1 (i32.load (i32.const 0)))
        (local.set 2 (i32.div_s (i32.const 7) (local.get 0)))
        (i32.store (i32.const 0) (local.get 0))
        (br_if $out (local.get 0))
        (return (i32.add (local.get 1) (local.get 2))))
      (i32.const -1)))`);
  assert(earlier(text, 'local.set 1', 'i32.store'), text);
  assert(earlier(text, 'local.set 2', 'br_if'), text);
});

test('CodePushing: past code in between that only reads', () => {
  const { before, after, text } = push(`(module (memory 1)
    (func (export "run") (param i32) (result i32) (local i32)
      (block $out
        (local.set 1 (local.get 0))
        (drop (local.get 0))
        (br_if $out (local.get 0))
        (return (local.get 1)))
      (i32.const -1)))`);
  assert(earlier(text, 'br_if', 'local.set 1'), text);
  assertEquals(results(after, INPUTS), results(before, INPUTS));
});

test('CodePushing: a value that may trap stays (behind the branch, the trap would not happen)', () => {
  const { before, after, text } = push(`(module
    (func (export "run") (param i32) (result i32) (local i32)
      (block $out
        (local.set 1 (i32.div_s (i32.const 7) (local.get 0)))
        (br_if $out (i32.eqz (local.get 0)))
        (return (local.get 1)))
      (i32.const -1)))`);
  assert(earlier(text, 'local.set 1', 'br_if'), text);
  assertEquals(results(after, INPUTS), results(before, INPUTS));
  assertEquals(results(after, [0]), ['trap']);
});

test('CodePushing: a parameter is not single-first-assignment', () => {
  const { text } = push(`(module
    (func (export "run") (param i32 i32) (result i32)
      (block $out
        (local.set 1 (i32.const 2))
        (br_if $out (local.get 0))
        (return (local.get 1)))
      (i32.const -1)))`);
  assert(earlier(text, 'local.set 1', 'br_if'), text);
});

test('CodePushing: not a local read after the block, nor a parameter, nor one set twice', () => {
  const { text } = push(`(module
    (func (export "run") (param i32) (result i32) (local i32 i32)
      (block $out
        (local.set 1 (i32.const 1))
        (local.set 0 (i32.const 2))
        (local.set 2 (i32.const 3))
        (local.set 2 (i32.const 4))
        (br_if $out (local.get 0))
        (drop (local.get 2)))
      (local.get 1)))`);
  assert(earlier(text, 'local.set 1', 'br_if'), text);
  assert(earlier(text, 'local.set 0', 'br_if'), text);
  assert(earlier(text, 'local.set 2', 'br_if'), text);
});

test('CodePushing: not past a write of what the value reads', () => {
  const { text } = push(`(module
    (func (export "run") (param i32) (result i32) (local i32)
      (block $out
        (local.set 1 (local.get 0))
        (local.set 0 (i32.const 9))
        (br_if $out (local.get 0))
        (return (local.get 1)))
      (i32.const -1)))`);
  assert(earlier(text, 'local.set 1', 'local.set 0'), text);
});

test('CodePushing: into the if arm that reads it', () => {
  const { before, after, text } = push(`(module
    (func (export "run") (param i32) (result i32) (local i32)
      (local.set 1 (i32.mul (local.get 0) (i32.const 3)))
      (if (local.get 0)
        (then (return (local.get 1)))
        (else (return (i32.const 5))))
      (i32.const 0)))`);
  assert(earlier(text, '(then', 'local.set 1'), text);
  assert(earlier(text, 'local.set 1', '(else'), text);
  assertEquals(results(after, INPUTS), results(before, INPUTS));
});

test('CodePushing: into the else arm', () => {
  const { before, after, text } = push(`(module
    (func (export "run") (param i32) (result i32) (local i32)
      (local.set 1 (i32.mul (local.get 0) (i32.const 3)))
      (if (local.get 0)
        (then (return (i32.const 5)))
        (else (return (local.get 1))))
      (i32.const 0)))`);
  assert(earlier(text, '(else', 'local.set 1'), text);
  assertEquals(results(after, INPUTS), results(before, INPUTS));
});

test('CodePushing: not into an arm when the other arm reads it too', () => {
  const { text } = push(`(module
    (func (export "run") (param i32) (result i32) (local i32)
      (local.set 1 (i32.mul (local.get 0) (i32.const 3)))
      (if (local.get 0)
        (then (return (local.get 1)))
        (else (return (i32.add (local.get 1) (i32.const 1)))))
      (i32.const 0)))`);
  assert(earlier(text, 'local.set 1', '(if'), text);
});

test('CodePushing: read after the if, into the arm only when the other never ends', () => {
  const ends = push(`(module
    (func (export "run") (param i32) (result i32) (local i32)
      (local.set 1 (i32.mul (local.get 0) (i32.const 3)))
      (if (local.get 0) (then (drop (local.get 1))) (else (nop)))
      (local.get 1)))`);
  assert(earlier(ends.text, 'local.set 1', '(if'), ends.text);
  const never = push(`(module
    (func (export "run") (param i32) (result i32) (local i32)
      (local.set 1 (i32.mul (local.get 0) (i32.const 3)))
      (if (local.get 0) (then (drop (local.get 1))) (else (return (i32.const 4))))
      (local.get 1)))`);
  assert(earlier(never.text, '(then', 'local.set 1'), never.text);
  assertEquals(results(never.after, INPUTS), results(never.before, INPUTS));
});

test("CodePushing: a branch inside the value to the value's own label does not stop it", () => {
  const { before, after, text } = push(`(module
    (func (export "run") (param i32) (result i32) (local i32)
      (block $out
        (local.set 1 (block $v (result i32) (drop (br_if $v (i32.const 7) (local.get 0))) (i32.const 8)))
        (br_if $out (local.get 0))
        (return (local.get 1)))
      (i32.const -1)))`);
  assert(earlier(text, 'br_if 0 (;@1;)', 'local.set 1'), text);
  assertEquals(results(after, INPUTS), results(before, INPUTS));
});

test('CodePushing: not past code in between that may branch out; past code that branches inside', () => {
  const out = push(`(module
    (func (export "run") (param i32) (result i32) (local i32)
      (block $out
        (local.set 1 (i32.const 1))
        (block $in (br_if $out (i32.eqz (local.get 0))))
        (br_if $out (local.get 0))
        (return (local.get 1)))
      (i32.const -1)))`);
  assert(earlier(out.text, 'local.set 1', 'i32.eqz'), out.text);
  const inside = push(`(module
    (func (export "run") (param i32) (result i32) (local i32)
      (block $out
        (local.set 1 (i32.const 1))
        (block $in (br_if $in (i32.eqz (local.get 0))))
        (br_if $out (local.get 0))
        (return (local.get 1)))
      (i32.const -1)))`);
  assert(earlier(inside.text, 'br_if 0 (;@1;)', 'local.set 1'), inside.text);
  assertEquals(results(inside.after, INPUTS), results(inside.before, INPUTS));
});

test('CodePushing: scheduled after PrecomputePropagate and OptimizeInstructions, -O2 / -Oz', () => {
  const at = (o: 0 | 1 | 2 | 3 | 4, s: 0 | 1 | 2) => {
    const mod = readForPasses(wat2wasm('(module)').binary);
    const q = new PassRunner(mod, { optimizeLevel: o, shrinkLevel: s })
      .addDefaultOptimizationPasses()
      .queue.map((p) => p.name);
    const i = q.indexOf('CodePushing');
    return i < 0 ? undefined : q.slice(i - 2, i).join(' ');
  };
  assertEquals(at(1, 0), undefined);
  assertEquals(at(2, 0), 'PrecomputePropagate OptimizeInstructions');
  assertEquals(at(2, 2), 'PrecomputePropagate OptimizeInstructions');
});
