// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// Open-work 31 step 46. LocalCSE keys a node by its structure, not the order its fields were
// made in, so a node a pass built equals the same node from the reader. That lets it reuse an
// `if`'s condition inside the arm, as `local.tee L (comparison)`; ConstraintAnalysis then knows
// L is 1 in the arm the comparison holds in and 0 in the other, and still knows the comparison.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { readWat } from '../../../src/tools/read-wat.ts';
import { writeWat } from '../../../src/ir/write-wasm.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { type Expression, ExpressionKind, makeLocalGet } from '../../../src/ir/expressions.ts';
import { visitChildren } from '../../../src/ir/walk.ts';
import { ValType } from '../../../src/ir/types.ts';
import { wasm2wat } from '../../../src/tools/wasm2wat.ts';

function norm(s: string): string {
  return s.replace(/;;[^\n]*/g, '').replace(/\s+/g, ' ').replace(/ \)/g, ')').trim();
}

function ca(wat: string): string {
  const m = readWat(wat);
  new PassRunner(m, { optimizeLevel: 0, shrinkLevel: 0 } as never).add('ConstraintAnalysis').run();
  const text = norm(writeWat(m));
  return text.slice(text.indexOf('(func $f'));
}

async function run(bin: Uint8Array, x: number): Promise<number> {
  const { instance } = await WebAssembly.instantiate(bin as BufferSource, {});
  return ((instance.exports as Record<string, unknown>)['f'] as (x: number) => number)(x);
}

describe('ConstraintAnalysis: a condition that tees a comparison', () => {
  it('the local is 1 in the arm taken, 0 after the arm that returns', () => {
    const out = ca(`(module (func $f (param $x i32) (result i32) (local $c i32)
      (if (local.tee $c (i32.lt_u (local.get $x) (i32.const 13)))
        (then (return (i32.add (local.get $c) (local.get $c)))))
      (local.get $c)))`);
    expect(out).toContain('(then (return (i32.add (i32.const 1) (i32.const 1))))');
    expect(out).toMatch(/\(i32\.const 0\)\)\)$/);
  });

  it('what the comparison proves still holds in the arm', () => {
    const out = ca(`(module (func $f (param $x i32) (result i32) (local $c i32)
      (if (result i32) (local.tee $c (i32.lt_u (local.get $x) (i32.const 13)))
        (then (i32.lt_u (local.get $x) (i32.const 20)))
        (else (i32.lt_u (local.get $x) (i32.const 10))))))`);
    expect(out).toContain('(then (i32.const 1))');
    expect(out).toContain('(else (i32.const 0))');
  });

  it('a br_if on it: 0 when it falls through', () => {
    const out = ca(`(module (func $f (param $x i32) (result i32) (local $c i32)
      (block $b
        (br_if $b (local.tee $c (i32.eq (local.get $x) (i32.const 5))))
        (return (local.get $c)))
      (local.get $c)))`);
    expect(out).toContain('(return (i32.const 0))');
    expect(out).toMatch(/\(i32\.const 1\)\)\)$/);
  });

  it('a comparison of the teed local itself says nothing about its new value', async () => {
    const wat = `(module (func $f (export "f") (param $x i32) (result i32)
      (if (result i32) (local.tee $x (i32.lt_u (local.get $x) (i32.const 13)))
        (then (i32.add (i32.lt_u (local.get $x) (i32.const 13)) (local.get $x)))
        (else (i32.add (i32.lt_u (local.get $x) (i32.const 13)) (i32.const 10))))))`;
    const before = wat2wasm(wat, { textForm: false }).binary;
    const m = readForPasses(before);
    new PassRunner(m, { optimizeLevel: 0, shrinkLevel: 0 } as never).add('ConstraintAnalysis')
      .run();
    const after = writeWasm(m);
    for (const x of [0, 12, 13, 99]) expect(await run(after, x)).toBe(await run(before, x));
  });
});

describe('LocalCSE: nodes equal by structure', () => {
  it('a node a pass built is seen as equal to the same node read', async () => {
    const wat = `(module (memory 1) (func $f (export "f") (param $x i32) (result i32)
      (i32.add
        (i32.mul (i32.load (local.get $x)) (i32.const 3))
        (i32.mul (i32.load (local.get $x)) (i32.const 3)))))`;
    const before = wat2wasm(wat, { textForm: false }).binary;
    const m = readForPasses(before);
    // Rebuild the second operand's `local.get` with the factory: same node, other field order.
    const loads: (Expression & { address: Expression & { var: never } })[] = [];
    const find = (e: Expression) => {
      if (e.kind === ExpressionKind.Load) loads.push(e as never);
      visitChildren(e, find);
    };
    find(m.functions[0]!.body);
    expect(loads.length).toBe(2);
    loads[1]!.address = makeLocalGet(loads[1]!.address.var, ValType.I32) as never;
    new PassRunner(m, { shrinkLevel: 2 } as never).add('LocalCSE').run();
    const text = wasm2wat(writeWasm(m)).text;
    expect(text.split('i32.load').length - 1).toBe(1);
    for (const x of [0, 4, 8]) expect(await run(writeWasm(m), x)).toBe(await run(before, x));
  });
});
