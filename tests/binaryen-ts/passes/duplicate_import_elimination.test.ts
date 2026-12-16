// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: test/passes/duplicate-import-elimination.wast (version_134)
// Copyright 2026 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0
//
// The duplicate-import-elimination pass (open-work 63, step 61):
// `src/passes/duplicate-import-elimination.ts`. Upstream's test (calls, table elements and the
// start function of a repeated import name the first; the same import under another type stays),
// then an exported import, a `ref.func`, an `exact` import against an inexact one, another module
// or field, and the module behaving as before against host functions that count their calls.

import { assert, assertEquals } from '@std/assert';
import { test } from 'node:test';

import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { formatErrors, hasErrors } from '../../../src/core/error.ts';
import { ExternalKind } from '../../../src/core/binary.ts';
import { ExpressionKind } from '../../../src/ir/expressions.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';

function die(wat: string) {
  const r = wat2wasm(wat);
  assert(!hasErrors(r.errors), formatErrors(r.errors));
  const mod = readForPasses(r.binary);
  new PassRunner(mod, { optimizeLevel: 2, shrinkLevel: 2 }).add('DuplicateImportElimination')
    .run();
  const after = writeWasm(mod);
  assert(WebAssembly.validate(after as BufferSource), 'the module stays valid');
  const imports = mod.imports.filter((i) => i.kind === ExternalKind.Func).map((i) => i.func.name);
  return { before: r.binary, after, imports, mod };
}

/** Runs `run` against host functions that log which import was called with what. */
function trace(bytes: Uint8Array): string[] {
  const log: string[] = [];
  const env = {
    waka: (...a: number[]) => {
      log.push(`waka(${a.join(',')})`);
    },
    other: () => {
      log.push('other');
    },
  };
  const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes as BufferSource), { env });
  (inst.exports['run'] as () => void)();
  return log;
}

test("DIE: upstream's test, calls, table and start name the first import", () => {
  const { imports, mod } = die(`(module
    (import "env" "waka" (func $foo))
    (import "env" "waka" (func $bar))
    (import "env" "waka" (func $wrong (param i32)))
    (table 2 2 funcref)
    (elem (i32.const 0) $foo $bar)
    (start $bar)
    (func $baz (export "baz")
      (call $foo)
      (call $bar)
      (call $wrong (i32.const 1))))`);
  assertEquals(imports.length, 2);
  const [foo, wrong] = imports;
  const callees: string[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v !== null && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      if (o['kind'] === ExpressionKind.Call) callees.push(JSON.stringify(o['func']));
      Object.values(o).forEach(walk);
    }
  };
  walk(mod.functions[0]!.body);
  assertEquals(callees.length, 3);
  assert(!callees.some((c) => c.includes('bar')), `no call names $bar: ${callees}`);
  assert(callees.filter((c) => c.includes(foo!)).length === 2, `two calls name $foo: ${callees}`);
  assert(callees.some((c) => c.includes(wrong!)), `$wrong kept: ${callees}`);
});

test('DIE: the module calls the host as before (start, table, export)', () => {
  const { before, after, imports } = die(`(module
    (import "env" "waka" (func $a (param i32)))
    (import "env" "other" (func $o))
    (import "env" "waka" (func $b (param i32)))
    (import "env" "waka" (func $c (param i32)))
    (type $v (func (param i32)))
    (table 2 2 funcref)
    (elem (i32.const 0) $b $c)
    (start $o)
    (func (export "run")
      (call $a (i32.const 1))
      (call $b (i32.const 2))
      (call_indirect (type $v) (i32.const 3) (i32.const 0))
      (call_indirect (type $v) (i32.const 4) (i32.const 1))
      (call_ref $v (i32.const 5) (ref.func $c))
      (call $o))
    (elem declare func $c)
    (export "b" (func $b)))`);
  assertEquals(imports.length, 2, 'waka once, other once');
  assertEquals(trace(after), trace(before));
  assertEquals(trace(after), [
    'other', // the start function, at instantiation
    'waka(1)',
    'waka(2)',
    'waka(3)',
    'waka(4)',
    'waka(5)',
    'other',
  ]);
});

test('DIE: an exported duplicate exports the first', () => {
  const { after, imports, mod } = die(`(module
    (import "env" "waka" (func $a))
    (import "env" "waka" (func $b))
    (export "a" (func $a))
    (export "b" (func $b)))`);
  assertEquals(imports.length, 1);
  const named = mod.exports.map((e) => JSON.stringify(e.var));
  assertEquals(named[0], named[1]);
  const m = new WebAssembly.Module(after as BufferSource);
  assertEquals(WebAssembly.Module.exports(m).length, 2);
});

test('DIE: another field, another module, another type: all kept', () => {
  const { imports } = die(`(module
    (import "env" "waka" (func $a))
    (import "env" "wakb" (func $b))
    (import "env2" "waka" (func $c))
    (import "env" "waka" (func $d (result i32)))
    (func (export "run") (call $a) (call $b) (call $c) (drop (call $d))))`);
  assertEquals(imports.length, 4);
});

test('DIE: after another type, a later import compares to that one only', () => {
  // Upstream's `seen[pair] = func->name`: an import of another type becomes the one compared to,
  // so $c meets $b (not $a) and stays, and $d then meets $c and stays.
  const { imports } = die(`(module
    (import "env" "waka" (func $a))
    (import "env" "waka" (func $b (param i32)))
    (import "env" "waka" (func $c))
    (import "env" "waka" (func $d (param i32)))
    (func (export "run") (call $a) (call $b (i32.const 0)) (call $c) (call $d (i32.const 0))))`);
  assertEquals(imports, ['$a', '$b', '$c', '$d']);
});

test('DIE: an exact import and an inexact one of the same type stay two', () => {
  const r = wat2wasm(`(module
    (type $t (func))
    (import "env" "waka" (func $a (type $t)))
    (import "env" "waka" (func $b (exact (type $t))))
    (func (export "run") (call $a) (call $b)))`);
  assert(!hasErrors(r.errors), formatErrors(r.errors));
  const mod = readForPasses(r.binary);
  new PassRunner(mod, { optimizeLevel: 2, shrinkLevel: 2 }).add('DuplicateImportElimination')
    .run();
  assertEquals(mod.imports.filter((i) => i.kind === ExternalKind.Func).length, 2);
});

// Upstream runs it right after the second DuplicateFunctionElimination; this branch has none, so
// it takes that slot: after -O1's Vacuum, and after the inlining rounds' Vacuum from -O2.
test('DIE: scheduled after the Vacuum that ends -O1 and the -O2+ inlining rounds', () => {
  for (
    const opts of [{ optimizeLevel: 1, shrinkLevel: 0 }, {
      optimizeLevel: 2,
      shrinkLevel: 2,
    }] as const
  ) {
    const mod = readForPasses(wat2wasm('(module)').binary);
    const passes = new PassRunner(mod, opts).addDefaultOptimizationPasses().queue.map((q) =>
      q.name
    );
    const at = passes.indexOf('DuplicateImportElimination');
    assert(at > 0, `scheduled at ${JSON.stringify(opts)}`);
    assertEquals(passes[at - 1], 'Vacuum');
  }
});
