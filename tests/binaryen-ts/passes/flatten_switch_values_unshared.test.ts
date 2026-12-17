// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: test/core/left-to-right.wast (spec testsuite), src/passes/Flatten.cpp (version_134)
// Copyright 2026 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0
//
// Open-work 31 step 54: Flatten wrote a value-carrying `br_table`'s values into the temps of every
// target it may take, and gave each target's set THE SAME value object. A later pass that rewrote
// that object rewrote it in both places: at -O4, SimplifyLocalsNoStructure sank a call into the one
// shared `local.get`, and the spec's left-to-right `br_table` called its left operand twice.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { visitChildren } from '../../../src/ir/walk.ts';
import type { Expression } from '../../../src/ir/expressions.ts';

const LEFT_TO_RIGHT = `(module
  (memory 1)
  (func $reset (i32.store (i32.const 8) (i32.const 0)))
  (func $bump
    (i32.store8 (i32.const 11) (i32.load8_u (i32.const 10)))
    (i32.store8 (i32.const 10) (i32.load8_u (i32.const 9)))
    (i32.store8 (i32.const 9) (i32.load8_u (i32.const 8)))
    (i32.store8 (i32.const 8) (i32.const -3)))
  (func $get (result i32) (i32.load (i32.const 8)))
  (func $i32_left (result i32) (call $bump) (i32.store8 (i32.const 8) (i32.const 1)) (i32.const 0))
  (func $i32_right (result i32) (call $bump) (i32.store8 (i32.const 8) (i32.const 2)) (i32.const 1))
  (func (export "br_table") (result i32)
    (block $a (result i32)
      (call $reset)
      (drop
        (block $b (result i32)
          (br_table $a $b (call $i32_left) (call $i32_right))))
      (call $get))))`;

const binary = (): Uint8Array => wat2wasm(LEFT_TO_RIGHT, { textForm: false }).binary;

async function run(bytes: Uint8Array): Promise<number> {
  const { instance } = await WebAssembly.instantiate(bytes as BufferSource);
  return (instance.exports['br_table'] as () => number)();
}

describe('Flatten: a br_table carrying a value gives each target its own copy (open-work 31 step 54)', () => {
  it('after Flatten, no expression object appears twice in a function', () => {
    const m = readForPasses(binary());
    new PassRunner(m, {}).add('Flatten').run();
    for (const fn of m.functions) {
      const seen = new Set<Expression>();
      const shared: string[] = [];
      const walk = (e: Expression): void => {
        if (seen.has(e)) shared.push(e.kind);
        seen.add(e);
        visitChildren(e, walk);
      };
      walk(fn.body);
      expect(shared).toEqual([]);
    }
  });

  it('-O4 keeps the left-to-right order: left once, then right (0x0102)', async () => {
    expect(await run(binary())).toBe(0x0102);
    const m = readForPasses(binary());
    new PassRunner(m, { optimizeLevel: 4, shrinkLevel: 0 }).addDefaultOptimizationPasses().run();
    expect(await run(writeWasm(m))).toBe(0x0102);
  });
});
