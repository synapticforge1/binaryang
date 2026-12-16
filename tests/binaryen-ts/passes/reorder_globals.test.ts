// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: test/lit/passes/reorder-globals.wast (version_134)
// Copyright 2026 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0
//
// The reorder-globals pass (open-work 63, step 62): `src/passes/reorder-globals.ts`. Upstream's
// eighteen modules for `--reorder-globals-always`, each with the order `wasm-opt` 134 gives (its
// comments dropped, its text on one line); then the 128-global threshold, imported globals among
// other imports, a module behaving as before, and the schedule.

import { assert, assertEquals } from '@std/assert';
import { test } from 'node:test';

import { ExternalKind } from '../../../src/core/binary.ts';
import { formatErrors, hasErrors } from '../../../src/core/error.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { minSort } from '../../../src/passes/reorder-globals.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';

function reorder(wat: string, pass = 'ReorderGlobalsAlways') {
  const r = wat2wasm(wat);
  assert(!hasErrors(r.errors), formatErrors(r.errors));
  const mod = readForPasses(r.binary);
  new PassRunner(mod, { optimizeLevel: 2, shrinkLevel: 0 }).add(pass).run();
  const after = writeWasm(mod);
  assert(WebAssembly.validate(after as BufferSource), 'the module stays valid');
  const order = [
    ...mod.imports.filter((i) => i.kind === ExternalKind.Global).map((i) => i.global.name),
    ...mod.globals.map((g) => g.name),
  ].map((n) => n.replace(/^\$/, ''));
  return { before: r.binary, after, order, mod };
}

/** Upstream's modules and the order `wasm-opt -all --reorder-globals-always` gives each. */
const UPSTREAM: [string[], string][] = [
  [
    ['b', 'a'],
    '(module (global $a i32 (i32.const 10)) (global $b i32 (i32.const 20)) (func $uses (drop (global.get $b))))',
  ],
  [
    ['b', 'a'],
    '(module (global $a (mut i32) (i32.const 10)) (global $b (mut i32) (i32.const 20)) (func $uses (global.set $b (i32.const 30)) (global.set $b (i32.const 40)) (drop (global.get $a))))',
  ],
  [
    ['a', 'b'],
    '(module (global $a (mut i32) (i32.const 10)) (global $b (mut i32) (i32.const 20)) (func $uses (global.set $a (i32.const 30)) (global.set $a (i32.const 40)) (drop (global.get $b))))',
  ],
  [
    ['a', 'b'],
    '(module (global $a i32 (i32.const 10)) (global $b i32 (global.get $a)) (func $uses (drop (global.get $b))))',
  ],
  [
    ['a', 'b', 'c'],
    '(module (global $a i32 (i32.const 10)) (global $b i32 (global.get $a)) (global $c i32 (global.get $b)) (func $uses (drop (global.get $b)) (drop (global.get $c)) (drop (global.get $c))))',
  ],
  [
    ['c', 'b', 'a'],
    '(module (global $a i32 (i32.const 10)) (global $b i32 (i32.const 20)) (global $c i32 (i32.const 30)) (func $uses (drop (global.get $b)) (drop (global.get $c)) (drop (global.get $c))))',
  ],
  [
    ['c', 'a', 'b'],
    '(module (global $a i32 (i32.const 10)) (global $b i32 (global.get $a)) (global $c i32 (i32.const 30)) (func $uses (drop (global.get $b)) (drop (global.get $b)) (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $c))))',
  ],
  [
    ['a', 'b', 'c'],
    '(module (global $a i32 (i32.const 10)) (global $b i32 (global.get $a)) (global $c i32 (i32.const 30)) (func $uses (drop (global.get $b)) (drop (global.get $b)) (drop (global.get $b)) (drop (global.get $c)) (drop (global.get $c))))',
  ],
  [
    ['a', 'b', 'c'],
    '(module (global $a i32 (i32.const 10)) (global $b i32 (global.get $a)) (global $c i32 (i32.const 30)) (func $uses (drop (global.get $b)) (drop (global.get $b))))',
  ],
  [
    ['c', 'a', 'b'],
    '(module (global $a i32 (i32.const 10)) (global $b i32 (global.get $a)) (global $c i32 (i32.const 30)) (func $uses (drop (global.get $c)) (drop (global.get $c))))',
  ],
  [
    ['a', 'b', 'c'],
    '(module (global $a i32 (i32.const 10)) (global $b i32 (global.get $a)) (global $c i32 (i32.const 30)) (func $uses (drop (global.get $a)) (drop (global.get $b))))',
  ],
  [
    ['a', 'c', 'b'],
    '(module (global $a i32 (i32.const 10)) (global $b i32 (global.get $a)) (global $c i32 (i32.const 30)) (func $uses (drop (global.get $a)) (drop (global.get $c))))',
  ],
  [
    ['a', 'b'],
    '(module (import "a" "b" (global $a i32)) (global $b i32 (i32.const 10)) (func $uses (drop (global.get $b))))',
  ],
  [
    ['b', 'a'],
    '(module (import "a" "b" (global $b i32)) (global $a i32 (i32.const 10)) (func $uses (drop (global.get $a))))',
  ],
  [
    ['b', 'd', 'a', 'c', 'e'],
    '(module (global $a i32 (i32.const 10)) (global $b i32 (i32.const 20)) (global $c i32 (global.get $a)) (global $d i32 (global.get $b)) (global $e i32 (i32.add (global.get $c) (global.get $d))) (func $uses (drop (global.get $e)) (drop (global.get $e)) (drop (global.get $e)) (drop (global.get $e)) (drop (global.get $e)) (drop (global.get $d)) (drop (global.get $d)) (drop (global.get $d)) (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $b))))',
  ],
  [
    ['b', 'a', 'd', 'c', 'e'],
    '(module (global $a i32 (i32.const 10)) (global $b i32 (i32.const 20)) (global $c i32 (global.get $a)) (global $d i32 (i32.add (global.get $b) (global.get $a))) (global $e i32 (i32.add (global.get $c) (global.get $d))) (func $uses (drop (global.get $e)) (drop (global.get $e)) (drop (global.get $e)) (drop (global.get $e)) (drop (global.get $e)) (drop (global.get $e)) (drop (global.get $d)) (drop (global.get $d)) (drop (global.get $d)) (drop (global.get $d)) (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $b)) (drop (global.get $b))))',
  ],
  [
    ['a', 'b', 'c', 'other'],
    '(module (global $a i32 (i32.const 0)) (global $b i32 (global.get $a)) (global $c i32 (global.get $b)) (global $other i32 (i32.const 1)) (func $uses (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $other)) (drop (global.get $other))))',
  ],
  [
    ['a', 'b', 'c', 'other'],
    '(module (global $a i32 (i32.const 0)) (global $b i32 (global.get $a)) (global $other i32 (i32.const 1)) (global $c i32 (global.get $b)) (func $uses (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $c)) (drop (global.get $other)) (drop (global.get $other))))',
  ],
];

for (const [k, [order, wat]] of UPSTREAM.entries()) {
  test(`ReorderGlobals: upstream's module ${k + 1}: ${order.join(' ')}`, () => {
    assertEquals(reorder(wat).order, order);
  });
}

/** n globals; global i read `uses(i)` times by the exported `run`, which returns their sum. */
function many(n: number, uses: (i: number) => number, extra = ''): string {
  const globals = Array.from({ length: n }, (_, i) => `(global $g${i} i32 (i32.const ${i}))`);
  const body: string[] = [];
  for (let i = 0; i < n; i++) {
    for (let u = 0; u < uses(i); u++) {
      body.push(`(local.set 0 (i32.add (local.get 0) (global.get $g${i})))`);
    }
  }
  return `(module ${extra} ${globals.join(' ')}
    (func (export "run") (result i32) (local i32) ${body.join(' ')} (local.get 0)))`;
}

test('ReorderGlobals: below 128 globals, nothing moves; from 128, the most used first', () => {
  const few = reorder(many(127, (i) => i), 'ReorderGlobals');
  assertEquals(few.order[0], 'g0');
  const enough = reorder(many(130, (i) => (i === 129 ? 3 : 1)), 'ReorderGlobals');
  assertEquals(enough.order[0], 'g129');
  assertEquals(enough.order.length, 130);
});

test('ReorderGlobals: the module returns what it did, and is smaller', () => {
  const { before, after } = reorder(many(200, (i) => (i >= 150 ? 4 : 1)), 'ReorderGlobals');
  const run = (b: Uint8Array) =>
    (new WebAssembly.Instance(new WebAssembly.Module(b as BufferSource)).exports['run'] as () =>
      number)();
  assertEquals(run(after), run(before));
  assert(after.length < before.length, `${after.length} < ${before.length}`);
});

test('ReorderGlobals: imported globals first, in their places among the other imports', () => {
  const { mod, order, after } = reorder(`(module
    (import "m" "f" (func $f))
    (import "m" "a" (global $a i32))
    (import "m" "t" (table 1 funcref))
    (import "m" "b" (global $b i32))
    (global $c i32 (i32.const 1))
    (func (export "run") (result i32)
      (call $f)
      (i32.add (i32.add (global.get $c) (global.get $c)) (i32.add (global.get $b) (global.get $c)))))`);
  assertEquals(order, ['b', 'a', 'c']);
  assertEquals(mod.imports.map((i) => i.kind), [
    ExternalKind.Func,
    ExternalKind.Global,
    ExternalKind.Table,
    ExternalKind.Global,
  ]);
  // Each import keeps its module and field: $b is still "m" "b".
  const imports = WebAssembly.Module.imports(new WebAssembly.Module(after as BufferSource));
  assertEquals(imports.filter((i) => i.kind === 'global').map((i) => i.name), ['b', 'a']);
  const inst = new WebAssembly.Instance(new WebAssembly.Module(after as BufferSource), {
    m: {
      f: () => {},
      a: new WebAssembly.Global({ value: 'i32' }, 10),
      b: new WebAssembly.Global({ value: 'i32' }, 100),
      t: new WebAssembly.Table({ initial: 1, element: 'anyfunc' }),
    },
  });
  assertEquals((inst.exports['run'] as () => number)(), 103);
});

test('minSort: the least available vertex at each place', () => {
  // 2 must follow 0; 1 and 3 are free. By value descending: 3, then 1, then 0 (2 is not yet free).
  assertEquals(minSort([[2], [], [], []], (a, b) => a > b), [3, 1, 0, 2]);
});

test('ReorderGlobals: scheduled after RemoveUnusedModuleElements from -O2 or -Os', () => {
  const at = (o: 0 | 1 | 2 | 3 | 4, s: 0 | 1 | 2) => {
    const mod = readForPasses(wat2wasm('(module)').binary);
    const q = new PassRunner(mod, { optimizeLevel: o, shrinkLevel: s })
      .addDefaultOptimizationPasses()
      .queue.map((p) => p.name);
    return q.includes('ReorderGlobals') ? q[q.indexOf('ReorderGlobals') - 1] : undefined;
  };
  assertEquals(at(1, 0), undefined);
  assertEquals(at(2, 0), 'RemoveUnusedModuleElements');
  assertEquals(at(2, 1), 'RemoveUnusedModuleElements');
  assertEquals(at(2, 2), 'RemoveUnusedModuleElements');
});
