// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// ReorderLocals, open-work 31 step 42: a function's locals sorted by use (most first, ties by
// first use in post-order), the unused dropped, the parameters left in place — then grouped by
// type, as upstream's writer lays them out. Each case RUNS the module before and after.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { reorderLocals } from '../../../src/passes/reorder-locals.ts';
import { wasmValidate } from '../../../src/tools/wasm-validate.ts';
import { allFeatures } from '../../../src/core/feature.ts';
import { ValType } from '../../../src/ir/types.ts';

type Fn = (...a: number[]) => unknown;

function reorder(wat: string) {
  const before = wat2wasm(wat, { textForm: false, features: allFeatures() }).binary;
  const m = readForPasses(before);
  new PassRunner(m, {}).add('ReorderLocals').run();
  const after = writeWasm(m);
  expect(wasmValidate(after, { features: allFeatures() }).errors.map((e) => e.message)).toEqual([]);
  return { before, after, fn: m.functions[0]! };
}

async function same(before: Uint8Array, after: Uint8Array) {
  const call = async (b: Uint8Array, x: number) => {
    const { instance } = await WebAssembly.instantiate(b as BufferSource, {});
    return String(((instance.exports as Record<string, unknown>)['f'] as Fn)(x));
  };
  for (const x of [0, 1, 5, -3]) expect(await call(after, x)).toBe(await call(before, x));
}

/** The locals' names, after the parameters. */
const names = (fn: { locals: { name?: string }[]; sig: { params: unknown[] } }) =>
  fn.locals.slice(fn.sig.params.length).map((l) => l.name);

describe('ReorderLocals', () => {
  it('puts the most used local first', async () => {
    const { before, after, fn } = reorder(`(module
      (func (export "f") (param $p i32) (result i32) (local $a i32) (local $b i32)
        (local.set $a (local.get $p))
        (local.set $b (i32.add (local.get $p) (i32.const 1)))
        (local.set $b (i32.mul (local.get $b) (local.get $b)))
        (i32.add (local.get $a) (local.get $b))))`);
    expect(names(fn)).toEqual(['$b', '$a']);
    expect(fn.locals[0]!.name).toBe('$p');
    await same(before, after);
  });

  it('breaks a tie by first use, children before their parent', async () => {
    const { before, after, fn } = reorder(`(module
      (func (export "f") (param i32) (result i32) (local $a i32) (local $b i32)
        (local.set $a (local.tee $b (local.get 0)))
        (i32.add (local.get $a) (local.get $b))))`);
    // The tee of $b ends before the set of $a does.
    expect(names(fn)).toEqual(['$b', '$a']);
    await same(before, after);
  });

  it('drops a local nothing names', async () => {
    const { before, after, fn } = reorder(`(module
      (func (export "f") (param i32) (result i32) (local $unused i64) (local $a i32)
        (local.set $a (i32.add (local.get 0) (i32.const 2)))
        (local.get $a)))`);
    expect(names(fn)).toEqual(['$a']);
    await same(before, after);
  });

  it('groups the locals by type, each type where the sort first meets it', async () => {
    const { before, after, fn } = reorder(`(module
      (func (export "f") (param i32) (result i32)
        (local $x i32) (local $d f64) (local $y i32)
        (local.set $x (local.get 0))
        (local.set $x (i32.add (local.get $x) (local.get $x)))
        (local.set $d (f64.convert_i32_s (local.get $x)))
        (local.set $d (f64.add (local.get $d) (local.get $d)))
        (local.set $y (i32.trunc_f64_s (local.get $d)))
        (local.get $y)))`);
    // By use alone: $x (4), $d (4), $y (2); grouped: the two i32s, then the f64.
    expect(names(fn)).toEqual(['$x', '$y', '$d']);
    expect(fn.locals.slice(1).map((l) => l.type)).toEqual([ValType.I32, ValType.I32, ValType.F64]);
    expect(after.length).toBeLessThan(before.length);
    await same(before, after);
  });

  it('leaves locals already in order as they are (control)', () => {
    const m = readForPasses(
      wat2wasm(
        `(module
      (func (export "f") (param i32) (result i32) (local i32)
        (local.set 1 (local.get 0))
        (local.get 1)))`,
        { textForm: false, features: allFeatures() },
      ).binary,
    );
    expect(reorderLocals(m.functions[0]!)).toBe(false);
  });
});

describe('ReorderLocals in the -O1 pipeline', () => {
  // As upstream runs it at every level: at -O1 it is the one pass that drops an unused local
  // and groups the rest by type (corpus -O1 −1,717).
  it('drops an unused local and groups the rest by type', async () => {
    const before = wat2wasm(
      `(module
      (func (export "f") (param i32) (result i32)
        (local $x i32) (local $unused i64) (local $d f64) (local $y i32)
        (local.set $x (i32.add (local.get 0) (i32.const 1)))
        (local.set $d (f64.convert_i32_s (local.get $x)))
        (local.set $y (i32.trunc_f64_s (f64.add (local.get $d) (local.get $d))))
        (i32.add (local.get $x) (local.get $y))))`,
      { textForm: false, features: allFeatures() },
    ).binary;
    const m = readForPasses(before);
    new PassRunner(m, { optimizeLevel: 1 }).addDefaultOptimizationPasses().run();
    const types = m.functions[0]!.locals.slice(1).map((l) => l.type);
    expect(types).not.toContain(ValType.I64);
    expect(types.indexOf(ValType.F64)).toBe(types.length - 1);
    await same(before, writeWasm(m));
  });
});
