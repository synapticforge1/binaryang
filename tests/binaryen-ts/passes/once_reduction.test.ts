// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: test/lit/passes/once-reduction.wast (version_134)
// Copyright 2026 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0
//
// The once-reduction pass (open-work 63, group 1): `src/passes/once-reduction.ts`. After
// upstream's cases (whose 32 modules this pass matches `wasm-opt --once-reduction` 134 on, call
// for call; one, with legacy `pop`, this reader does not take): a second call removed
// where the first dominates it, not where it does not; what a callee certainly does, known to its
// callers; what disqualifies a global; a once function's own body; and where this differs from
// upstream on purpose, a `return_call`. Each changed module logs the same calls to the host.

import { assert, assertEquals } from '@std/assert';
import { test } from 'node:test';

import { formatErrors, hasErrors } from '../../../src/core/error.ts';
import { ExpressionKind } from '../../../src/ir/expressions.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { walkExpression } from '../../../src/ir/walk.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';

function once(wat: string) {
  const r = wat2wasm(wat);
  assert(!hasErrors(r.errors), formatErrors(r.errors));
  const mod = readForPasses(r.binary);
  new PassRunner(mod, { optimizeLevel: 2, shrinkLevel: 0 }).add('OnceReduction').run();
  const after = writeWasm(mod);
  assert(WebAssembly.validate(after as BufferSource), 'the module stays valid');
  /** Per function: its calls and global.sets, sorted. */
  const left: Record<string, string[]> = {};
  for (const fn of mod.functions) {
    const l: string[] = [];
    walkExpression(fn.body, (e) => {
      if (e.kind === ExpressionKind.Call) l.push(`call ${(e.func as { name: string }).name}`);
      if (e.kind === ExpressionKind.GlobalSet) l.push(`set ${(e.var as { name: string }).name}`);
    });
    left[fn.name] = l.sort();
  }
  return { before: r.binary, after, left };
}

/** The host calls `log` makes when each export runs, in order, from a fresh instance each. */
function trace(bytes: Uint8Array, args: Record<string, number[]> = {}): string[] {
  const log: string[] = [];
  const env = { log: (x: number) => void log.push(String(x)) };
  const exports = new WebAssembly.Instance(new WebAssembly.Module(bytes as BufferSource), { env })
    .exports;
  for (const [name, f] of Object.entries(exports)) {
    if (typeof f !== 'function') continue;
    log.push(`${name}:`);
    (f as (...a: number[]) => void)(...(args[name] ?? []));
    log.push(`${name}:`);
    (f as (...a: number[]) => void)(...(args[name] ?? []));
  }
  return log;
}

const ONCE = `
  (import "env" "log" (func $log (param i32)))
  (global $once (mut i32) (i32.const 0))
  (func $once
    (if (global.get $once) (then (return)))
    (global.set $once (i32.const 1))
    (call $log (i32.const 1)))`;

test('OnceReduction: a second call after the first is removed', () => {
  const { before, after, left } = once(`(module ${ONCE}
    (func $caller (export "caller") (call $once) (call $once) (call $log (i32.const 2)) (call $once)))`);
  assertEquals(left['$caller'], ['call $log', 'call $once']);
  assertEquals(trace(after), trace(before));
});

test('OnceReduction: a call in one arm does not count after the if; in the dominating block it does', () => {
  const { before, after, left } = once(`(module ${ONCE}
    (func $caller (export "caller") (param i32)
      (if (local.get 0) (then (call $once)))
      (call $once)
      (if (local.get 0) (then (call $once)) (else (call $once)))))`);
  assertEquals(left['$caller'], ['call $once', 'call $once']);
  assertEquals(trace(after, { caller: [0] }), trace(before, { caller: [0] }));
  assertEquals(trace(after, { caller: [1] }), trace(before, { caller: [1] }));
});

test('OnceReduction: what a callee certainly does on entry, its callers know', () => {
  const { before, after, left } = once(`(module ${ONCE}
    (func $calls-once (call $once) (call $log (i32.const 3)))
    (func $caller (export "caller") (call $calls-once) (call $once)))`);
  assertEquals(left['$caller'], ['call $calls-once']);
  assertEquals(trace(after), trace(before));
});

test('OnceReduction: a set of the global after it is certainly set is removed', () => {
  const { left } = once(`(module ${ONCE}
    (func $caller (export "caller") (call $once) (global.set $once (i32.const 2))))`);
  assertEquals(left['$caller'], ['call $once']);
});

for (
  const [what, extra] of [
    ['a write of zero', '(func $w (global.set $once (i32.const 0)))'],
    ['a write of a negative constant', '(func $w (global.set $once (i32.const -1)))'],
    ['a write of a non-constant', '(func $w (param i32) (global.set $once (local.get 0)))'],
    ['another read', '(func $r (result i32) (global.get $once))'],
    ['an export of the global', '(export "g" (global $once))'],
  ] as const
) {
  test(`OnceReduction: ${what} disqualifies the global`, () => {
    const { left } = once(`(module ${ONCE} ${extra}
      (func $caller (export "caller") (call $once) (call $once)))`);
    assertEquals(left['$caller'], ['call $once', 'call $once']);
  });
}

test('OnceReduction: a function with a parameter, or a guard other than a bare return, is not once', () => {
  const { left } = once(`(module
    (import "env" "log" (func $log (param i32)))
    (global $a (mut i32) (i32.const 0))
    (global $b (mut i32) (i32.const 0))
    (func $p (param i32)
      (if (global.get $a) (then (return)))
      (global.set $a (i32.const 1))
      (call $log (local.get 0)))
    (func $e
      (if (global.get $b) (then (return)) (else (nop)))
      (global.set $b (i32.const 1))
      (call $log (i32.const 1)))
    (func $caller (export "caller") (call $p (i32.const 1)) (call $p (i32.const 2)) (call $e) (call $e)))`);
  assertEquals(left['$caller'], ['call $e', 'call $e', 'call $p', 'call $p']);
});

test("OnceReduction: a once function's own body: nothing after the guard; only another once call", () => {
  const { before, after, left } = once(`(module ${ONCE}
    (global $empty (mut i32) (i32.const 0))
    (global $outer (mut i32) (i32.const 0))
    (func $empty
      (if (global.get $empty) (then (return)))
      (global.set $empty (i32.const 1)))
    (func $outer
      (if (global.get $outer) (then (return)))
      (global.set $outer (i32.const 1))
      (call $once))
    (func $caller (export "caller") (call $empty) (call $outer)))`);
  assertEquals(left['$empty'], []);
  assertEquals(left['$outer'], ['call $once']);
  assertEquals(trace(after), trace(before));
});

test('OnceReduction: a once function that does more than call another keeps its guard', () => {
  const { before, after, left } = once(`(module ${ONCE}
    (global $outer (mut i32) (i32.const 0))
    (func $outer
      (if (global.get $outer) (then (return)))
      (global.set $outer (i32.const 1))
      (call $once)
      (call $log (i32.const 5)))
    (func $caller (export "caller") (call $outer) (call $outer)))`);
  assertEquals(left['$outer'], ['call $log', 'call $once', 'set $outer']);
  assertEquals(trace(after), trace(before));
});

test('OnceReduction: unreachable code is left alone (to DCE)', () => {
  const { left } = once(`(module ${ONCE}
    (func $caller (export "caller") (param i32)
      (if (local.get 0) (then (return)) (else (return)))
      ;; One basic block (a call would end it): a set, then the call it would make redundant.
      (global.set $once (i32.const 1))
      (call $once)))`);
  assertEquals(left['$caller'], ['call $once', 'set $once']);
});

test('OnceReduction: of two once functions calling each other, one keeps its guard', () => {
  const { before, after, left } = once(`(module
    (import "env" "log" (func $log (param i32)))
    (global $a (mut i32) (i32.const 0))
    (global $b (mut i32) (i32.const 0))
    (func $a
      (if (global.get $a) (then (return)))
      (global.set $a (i32.const 1))
      (call $b))
    (func $b
      (if (global.get $b) (then (return)))
      (global.set $b (i32.const 1))
      (call $a))
    (func $caller (export "caller") (call $a) (call $log (i32.const 7))))`);
  assertEquals(left['$a'], ['call $b']);
  assertEquals(left['$b'], ['call $a', 'set $b']);
  assertEquals(trace(after), trace(before));
});

test('OnceReduction: a return_call is kept (upstream makes it a nop, and the code after it runs)', () => {
  const { before, after, left } = once(`(module ${ONCE}
    (func $caller (export "caller") (param i32)
      (call $once)
      (block $b
        (br_if $b (local.get 0))
        (return_call $once))
      (call $log (i32.const 2))))`);
  assertEquals(left['$caller'], ['call $log', 'call $once', 'call $once']);
  assertEquals(trace(after, { caller: [0] }), trace(before, { caller: [0] }));
  assertEquals(trace(after, { caller: [0] }).filter((x) => x === '2').length, 0);
});

test('OnceReduction: scheduled after the first RemoveUnusedModuleElements from -O2', () => {
  const at = (o: 0 | 1 | 2 | 3 | 4, s: 0 | 1 | 2) => {
    const mod = readForPasses(wat2wasm('(module)').binary);
    const q = new PassRunner(mod, { optimizeLevel: o, shrinkLevel: s })
      .addDefaultOptimizationPasses()
      .queue.map((p) => p.name);
    return q.includes('OnceReduction') ? q[q.indexOf('OnceReduction') - 1] : undefined;
  };
  assertEquals(at(1, 0), undefined);
  assertEquals(at(2, 0), 'RemoveUnusedModuleElements');
  assertEquals(at(2, 2), 'RemoveUnusedModuleElements');
});
