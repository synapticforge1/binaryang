// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: test/lit/passes/constraint-analysis*.wast (version_134)
// Copyright 2026 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0
//
// The constraint-analysis pass (open-work 31 step 31, stage 3): `src/passes/constraint-analysis.ts`.
// Cases from upstream's lit tests, each expectation upstream's output for the same input. The
// whole of those lit tests was compared with upstream 134's own output function by function
// (cmem/optimizer.md, step 31): every difference left is this IR's (a block in an operand is
// spilled to a local by the reader; a `pop` is never wrapped in a block).

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { readWat } from '../../../src/tools/read-wat.ts';
import { writeWat } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';

/** The module's text after the pass, whitespace collapsed. */
function opt(wat: string, passes: string[] = ['ConstraintAnalysis']): string {
  const m = readWat(wat);
  const runner = new PassRunner(m, { optimizeLevel: 0, shrinkLevel: 0 } as never);
  for (const p of passes) runner.add(p);
  runner.run();
  return norm(writeWat(m));
}

/** Whitespace collapsed, and no space before a closing parenthesis. */
function norm(s: string): string {
  return s.replace(/;;[^\n]*/g, '').replace(/\s+/g, ' ').replace(/ \)/g, ')').trim();
}

/** The text of function `$name`'s body after the pass. */
function body(wat: string, passes?: string[]): string {
  const text = opt(wat, passes);
  const start = text.indexOf('(func $f');
  return text.slice(start);
}

describe('constraint-analysis: what branches prove about locals', () => {
  it('an if on x == 10 decides comparisons of x in its arm, and x is 10 there', () => {
    const out = body(`(module (func $f (param $x i32)
      (if (i32.eq (local.get $x) (i32.const 10)) (then
        (drop (i32.ne (local.get $x) (i32.const 0)))
        (drop (i32.eq (local.get $x) (i32.const 20)))
        (drop (local.get $x))))))`);
    expect(out).toBe(norm(`(func $f (type 0) (param $x i32)
      (if (i32.eq (local.get $x) (i32.const 10)) (then
        (drop (i32.const 1))
        (drop (i32.const 0))
        (drop (i32.const 10))))))`));
  });

  it('the else arm has the negation', () => {
    const out = body(`(module (func $f (param $x i32)
      (if (i32.lt_s (local.get $x) (i32.const 10))
        (then (nop))
        (else (drop (i32.lt_s (local.get $x) (i32.const 5)))))))`);
    expect(out).toContain('(else (drop (i32.const 0)))');
  });

  it('a var starts at zero', () => {
    const out = body(`(module (func $f (local $y i32) (drop (i32.eqz (local.get $y)))))`);
    expect(out).toContain('(drop (i32.const 1))');
  });

  it('a br_if not taken proves the negation after it', () => {
    const out = body(`(module (func $f (param $x i32)
      (block $b
        (br_if $b (i32.eq (local.get $x) (i32.const 5)))
        (drop (i32.eq (local.get $x) (i32.const 5))))))`);
    expect(out).toContain('(drop (i32.const 0))');
  });

  it('a write forgets what a branch proved', () => {
    const out = body(`(module (import "a" "b" (func $get (result i32))) (func $f (param $x i32)
      (if (i32.eq (local.get $x) (i32.const 10)) (then
        (local.set $x (call $get))
        (drop (i32.eq (local.get $x) (i32.const 10)))))))`);
    expect(out).toContain('(drop (i32.eq (local.get $x) (i32.const 10)))');
  });

  it('a copy carries the constraints of its source', () => {
    const out = body(`(module (func $f (param $x i32) (local $y i32)
      (if (i32.gt_u (local.get $x) (i32.const 10)) (then
        (local.set $y (local.get $x))
        (drop (i32.eqz (local.get $y)))))))`);
    expect(out).toContain('(drop (i32.const 0))');
  });

  it('a contradiction marks the code unreachable', () => {
    const out = body(`(module (func $f (param $x i32)
      (if (i32.eq (local.get $x) (i32.const 1)) (then
        (if (i32.eq (local.get $x) (i32.const 2)) (then
          (drop (i32.add (local.get $x) (i32.const 3)))))))))`);
    expect(out).toContain('(if (i32.const 0) (then (drop (unreachable))))');
  });

  it('a loop counter: the range jumps ahead to the bound, not one iteration at a time', () => {
    const out = body(`(module (func $f (local $i i32)
      (loop $l
        (drop (i32.ge_s (local.get $i) (i32.const 0)))
        (drop (i32.lt_s (local.get $i) (i32.const 100)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br_if $l (i32.lt_s (local.get $i) (i32.const 100))))))`);
    expect(out).toContain('(loop $l (drop (i32.const 1)) (drop (i32.const 1))');
  });

  it('a nullable var starts null; a non-null write makes it non-null', () => {
    const out = body(`(module (func $f (param $p anyref) (local $a anyref)
      (drop (ref.is_null (local.get $a)))
      (local.set $a (ref.as_non_null (local.get $p)))
      (drop (ref.is_null (local.get $a)))))`);
    expect(out).toBe(norm(`(func $f (type 0) (param $p anyref)
      (local $a anyref)
      (drop (i32.const 1))
      (local.set $a (ref.as_non_null (local.get $p)))
      (drop (i32.const 0))))`));
  });

  it('a contradiction found through a copy of a parameter known null', () => {
    const out = body(`(module (func $f (param $p anyref) (local $a anyref) (local $b anyref)
      (local.set $a (ref.as_non_null (local.get $p)))
      (if (ref.is_null (local.get $p)) (then
        (local.set $b (ref.as_non_null (local.get $a)))
        (drop (ref.is_null (local.get $b)))))))`);
    expect(out).toContain('(drop (unreachable))');
  });

  it('a folded child is what its parent sees (upstream replaces in place)', () => {
    const out = body(`(module (func $f (local $x i32) (local $e eqref)
      (drop (i32.lt_u (local.get $x) (ref.eq (local.get $e) (ref.null none))))))`);
    expect(out).toContain('(drop (i32.const 1))');
  });

  it('a child with effects is kept when its parent folds', () => {
    const out = body(`(module (import "a" "b" (func $get (result i32))) (func $f (param $x i32)
      (if (i32.eq (local.get $x) (i32.const 42)) (then
        (drop (i32.eq (local.tee $x (call 0)) (i32.const 42)))))))`);
    expect(out).toContain('(i32.eq (local.tee $x (call 0)) (i32.const 42))');
  });

  it('floats are not tracked (upstream: only under fast-math)', () => {
    const out = body(`(module (func $f (param $x f64)
      (if (f64.eq (local.get $x) (f64.const 1)) (then
        (drop (f64.eq (local.get $x) (f64.const 1)))))))`);
    expect(out).toContain('(then (drop (f64.eq (local.get $x)');
  });

  it('a pop stays first in its catch, even where no throw reaches it', () => {
    const out = body(`(module (tag $t (param i32)) (func $f (local $x i32)
      try
      catch $t
        local.set $x
      end))`);
    expect(out).toContain('(catch 0 (local.set $x))');
    expect(out).not.toContain('(block');
  });

  it('a deep nest of loops settles quickly (union-find in the WTO), and its guard folds', () => {
    const depth = 200;
    const loops = '(loop '.repeat(depth) + '(nop)' + ')'.repeat(depth);
    const wat = `(module (func $f (param $x i32) (result i32)
      (if (i32.eqz (local.get $x)) (then (return (i32.const 0))))
      (if (i32.eqz (local.get $x)) (then ${loops}))
      (local.get $x)))`;
    const t = performance.now();
    const out = body(wat);
    expect(performance.now() - t).toBeLessThan(5000);
    expect(out).toContain('(if (i32.const 0) (then (loop');
  });
});
