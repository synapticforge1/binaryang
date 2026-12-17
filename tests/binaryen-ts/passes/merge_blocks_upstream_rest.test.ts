// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: test/lit/passes/merge-blocks*.wast (version_134)
// Copyright 2026 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0
//
// merge-blocks, the rest of upstream's (open-work 31, step 51): a block at a later operand when
// what runs before it allows, a block in a list, a dropped block whose branches carry values, and
// a `throw`'s operands. Every case that runs is RUN before and after.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { wasm2wat } from '../../../src/tools/wasm2wat.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { wasmValidate } from '../../../src/tools/wasm-validate.ts';
import { allFeatures } from '../../../src/core/feature.ts';

function merge(wat: string) {
  const before = wat2wasm(wat, { textForm: false, features: allFeatures() }).binary;
  const m = readForPasses(before);
  new PassRunner(m, {}).add('MergeBlocks').run();
  m.optimizeStackBlocks = false; // the pass's own blocks, not the writer's (open-work 31 step 68)
  const after = writeWasm(m);
  expect(wasmValidate(after, { features: allFeatures() }).errors.map((e) => e.message)).toEqual([]);
  return { before, after, text: wasm2wat(after).text };
}

/** The export `f` called with each argument, before and after: the same result or the same trap. */
async function same(before: Uint8Array, after: Uint8Array, args: number[]) {
  const run = async (b: Uint8Array) => {
    const { instance } = await WebAssembly.instantiate(b as BufferSource, {});
    const f = instance.exports['f'] as (x: number) => unknown;
    const g = instance.exports['g'] as () => unknown;
    return args.map((x) => {
      try {
        return `${String(f(x))} ${String(g())}`;
      } catch (e) {
        return e instanceof WebAssembly.RuntimeError ? 'trap' : 'threw';
      }
    });
  };
  expect(await run(after)).toEqual(await run(before));
}

const count = (text: string, s: string) => text.split(s).length - 1;

const MODULE = (body: string, results = '(result i32)', locals = '(local i32 i32)') =>
  `(module
  (global $g (mut i32) (i32.const 0))
  (tag $e (param i32))
  (func $tick (global.set $g (i32.add (global.get $g) (i32.const 1))))
  (func (export "g") (result i32) (global.get $g))
  (func (export "f") (param i32) ${results} ${locals} ${body}))`;

describe('merge-blocks: a block at a later operand', () => {
  it('lifted past an operand it can change places with', async () => {
    const { before, after, text } = merge(
      MODULE(`(i32.sub (local.get 0) (block (result i32) (call $tick) (i32.const 3)))`),
    );
    expect(count(text, '(block')).toBe(0);
    await same(before, after, [0, 5]);
  });

  it('two blocks, the second past what is left of the first', async () => {
    const { before, after, text } = merge(
      MODULE(`(i32.sub
        (block (result i32) (call $tick) (local.get 0))
        (block (result i32) (local.set 1 (i32.const 4)) (local.get 1)))`),
    );
    expect(count(text, '(block')).toBe(0);
    await same(before, after, [0, 5]);
  });

  it('not past an operand that reads what it writes (control)', async () => {
    const { before, after, text } = merge(
      MODULE(
        `(i32.sub (local.get 0) (block (result i32) (local.set 0 (i32.const 9)) (i32.const 3)))`,
      ),
    );
    expect(count(text, '(block')).toBe(1);
    await same(before, after, [0, 5]);
  });
});

describe('merge-blocks: a block in a list', () => {
  it('a void block with a label gives up what runs before its first branch to it', async () => {
    const { before, after, text } = merge(
      MODULE(
        `(block $b (call $tick) (call $tick) (br_if $b (local.get 0)) (call $tick)) (global.get $g)`,
      ),
    );
    const block = text.indexOf('(block');
    expect(count(text.slice(text.indexOf('(func (;2;)'), block), 'call')).toBe(2);
    await same(before, after, [0, 1]);
  });
});

describe('merge-blocks: a dropped block', () => {
  it('its branches lose their values, kept as drops, and it loses its result', async () => {
    const { before, after, text } = merge(
      MODULE(`(drop (block $b (result i32)
          (call $tick)
          (if (local.get 0) (then (br $b (i32.const 1))))
          (call $tick)
          (i32.const 2)))
        (global.get $g)`),
    );
    expect(count(text, '(block (result i32)')).toBe(0);
    expect(count(text, '(drop')).toBe(2);
    await same(before, after, [0, 1]);
  });

  it('not when a br_if to it gives its value to something (control)', async () => {
    const { before, after, text } = merge(
      MODULE(`(drop (block $b (result i32)
          (local.set 1 (br_if $b (i32.const 1) (local.get 0)))
          (call $tick)
          (local.get 1)))
        (global.get $g)`),
    );
    expect(count(text, '(block (result i32)')).toBe(1);
    await same(before, after, [0, 1]);
  });
});

describe('merge-blocks: a throw', () => {
  it('a block among its operands up to the first with side effects', () => {
    const { text } = merge(MODULE(`(throw $e (block (result i32) (nop) (local.get 0)))`));
    expect(count(text, '(block')).toBe(0);
  });

  it('not past one with side effects (control)', () => {
    const { text } = merge(MODULE(`(throw $e (block (result i32) (call $tick) (local.get 0)))`));
    expect(count(text, '(block')).toBe(1);
  });
});
