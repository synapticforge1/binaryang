// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: test/passes/duplicate-function-elimination_*.wast (version_134)
// Copyright 2026 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0
//
// The duplicate-function-elimination pass (open-work 31, step 34):
// `src/passes/duplicate-function-elimination.ts`. Cases after upstream's tests: what is the same
// (labels named differently, exports, chains merged over rounds) and what is not (a local's type,
// a constant, a declared type); every reference to a removed function — call, `ref.func`, table
// element, export, start — names the one kept, and the module behaves as before.

import { assert, assertEquals } from '@std/assert';
import { test } from 'node:test';

import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import type { PassOptions } from '../../../src/passes/pass.ts';
import { formatErrors, hasErrors } from '../../../src/core/error.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';

const O1 = { optimizeLevel: 1, shrinkLevel: 0 } as const;
const OZ = { optimizeLevel: 2, shrinkLevel: 2 } as const;

function dfe(wat: string, level: Partial<PassOptions> = OZ) {
  const r = wat2wasm(wat);
  assert(!hasErrors(r.errors), formatErrors(r.errors));
  const mod = readForPasses(r.binary);
  const before = mod.functions.length;
  new PassRunner(mod, level).add('DuplicateFunctionElimination').run();
  const after = writeWasm(mod);
  assert(WebAssembly.validate(after as BufferSource), 'the module stays valid');
  return { before: r.binary, after, removed: before - mod.functions.length, mod };
}

/** Each export called with each input; a trap as 'trap'. */
function calls(bytes: Uint8Array, inputs: number[]): Record<string, (number | string)[]> {
  const exports = new WebAssembly.Instance(new WebAssembly.Module(bytes as BufferSource)).exports;
  const out: Record<string, (number | string)[]> = {};
  for (const [name, f] of Object.entries(exports)) {
    if (typeof f !== 'function') continue;
    out[name] = inputs.map((x) => {
      try {
        return (f as (x: number) => number)(x);
      } catch (e) {
        return e instanceof WebAssembly.RuntimeError ? 'trap' : String(e);
      }
    });
  }
  return out;
}

const INPUTS = [0, 1, -1, 7, 100];

test('DFE: two identical exported functions become one, both exports naming it', () => {
  const { before, after, removed, mod } = dfe(`(module
    (func (export "eq") (param i32 i32) (result i32) (i32.eq (local.get 0) (local.get 1)))
    (func (export "strictEq") (param i32 i32) (result i32) (i32.eq (local.get 0) (local.get 1)))
    (func (export "ne") (param i32 i32) (result i32) (i32.ne (local.get 0) (local.get 1))))`);
  assertEquals(removed, 1);
  const named = mod.exports.map((e) => (e.var as { name: string }).name);
  assertEquals(named[0], named[1]);
  assertEquals(calls(after, INPUTS), calls(before, INPUTS));
});

test('DFE: labels compare by position, not by name', () => {
  const { removed } = dfe(`(module
    (func (export "a") (param i32) (result i32)
      (block $x (br_if $x (local.get 0))) (i32.const 1))
    (func (export "b") (param i32) (result i32)
      (block $y (br_if $y (local.get 0))) (i32.const 1)))`);
  assertEquals(removed, 1);
});

test('DFE: a local of another type, a constant, a declared type: not the same', () => {
  const { removed } = dfe(`(module
    (type $t1 (sub (func (param i32) (result i32))))
    (type $t2 (sub (func (param i32) (result i32))))
    (func (export "a") (param i32) (result i32) (local i32) (local.get 0))
    (func (export "b") (param i32) (result i32) (local i64) (local.get 0))
    (func (export "c") (param i32) (result i32) (i32.add (local.get 0) (i32.const 1)))
    (func (export "d") (param i32) (result i32) (i32.add (local.get 0) (i32.const 2)))
    (func (export "e") (type $t1) (local.get 0))
    (func (export "f") (type $t2) (local.get 0)))`);
  assertEquals(removed, 0);
});

const CHAIN = `(module
  (func $x (param i32) (result i32) (i32.mul (local.get 0) (i32.const 3)))
  (func $y (param i32) (result i32) (i32.mul (local.get 0) (i32.const 3)))
  (func $a (export "a") (param i32) (result i32) (i32.add (call $x (local.get 0)) (i32.const 1)))
  (func $b (export "b") (param i32) (result i32) (i32.add (call $y (local.get 0)) (i32.const 1))))`;

test('DFE: functions the same once their callees merged, in the next round (-Oz)', () => {
  const { before, after, removed } = dfe(CHAIN);
  assertEquals(removed, 2);
  assertEquals(calls(after, INPUTS), calls(before, INPUTS));
});

test('DFE: one round below -O2, as upstream', () => {
  assertEquals(dfe(CHAIN, O1).removed, 1);
});

test('DFE: table elements, ref.func, a global and the start function name the one kept', () => {
  const { before, after, removed, mod } = dfe(`(module
    (type $f (func (result i32)))
    (global $g (mut i32) (i32.const 0))
    (global $r funcref (ref.func $two))
    (table 2 funcref)
    (elem (i32.const 0) func $one $two)
    (func $one (type $f) (global.set $g (i32.add (global.get $g) (i32.const 1))) (global.get $g))
    (func $two (type $f) (global.set $g (i32.add (global.get $g) (i32.const 1))) (global.get $g))
    (func $start (global.set $g (i32.const 10)))
    (func $start2 (global.set $g (i32.const 10)))
    (start $start2)
    (func (export "viaTable") (param i32) (result i32) (call_indirect (type $f) (local.get 0)))
    (func (export "viaRef") (param i32) (result i32)
      (drop (ref.func $two)) (call $two)))`);
  assertEquals(removed, 2);
  const names = new Set(mod.functions.map((f) => f.name));
  assert(names.has((mod.start as { name: string }).name), 'start names a function kept');
  assertEquals(calls(after, [0, 1]), calls(before, [0, 1]));
});
