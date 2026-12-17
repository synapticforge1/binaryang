// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: test/lit/passes/merge-blocks*.wast (version_134)
// Copyright 2026 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0
//
// The merge-blocks pass (open-work 31, step 37): `src/passes/merge-blocks.ts`. A block a
// statement evaluates first gives its leading children to the statement's list; every case is
// RUN before and after, and what is not lifted (a branch to the block, an operand evaluated
// before it, a last child that does not fall through) is asserted to stay.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { wasm2wat } from '../../../src/tools/wasm2wat.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { type Expression, ExpressionKind } from '../../../src/ir/expressions.ts';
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
    const g = instance.exports['g'] as (() => unknown) | undefined;
    return args.map((x) => {
      try {
        return `${String(f(x))} ${g === undefined ? '' : String(g())}`;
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
  (func $tick (global.set $g (i32.add (global.get $g) (i32.const 1))))
  (func (export "g") (result i32) (global.get $g))
  (func (export "f") (param i32) ${results} ${locals} ${body}))`;

describe('merge-blocks: a block evaluated first', () => {
  it('the value of a local.set: its leading children go before the set', async () => {
    const { before, after, text } = merge(
      MODULE(`(local.set 1 (block (result i32) (call $tick) (i32.add (local.get 0) (i32.const 2))))
        (local.get 1)`),
    );
    expect(count(text, '(block')).toBe(0);
    await same(before, after, [0, 5]);
  });

  it('through first operands, several levels down', async () => {
    const { before, after, text } = merge(
      MODULE(`(i32.add (i32.mul (block (result i32) (call $tick) (local.get 0)) (i32.const 3))
        (global.get $g))`),
    );
    expect(count(text, '(block')).toBe(0);
    await same(before, after, [0, 5]);
  });

  it('a block with two results: its first value stays on the stack for the pop after it', async () => {
    const { before, after, text } = merge(
      MODULE(
        `(block (result i32 i32) (call $tick) (local.get 0) (i32.mul (local.get 0) (i32.const 3)))
        (local.set 1) (local.set 2) (i32.sub (local.get 2) (local.get 1))`,
      ),
    );
    expect(count(text, '(block')).toBe(0);
    await same(before, after, [0, 5, -7]);
  });
});

describe('merge-blocks: what stays', () => {
  it('a block a branch targets', async () => {
    const { before, after, text } = merge(
      MODULE(`(local.set 1 (block $b (result i32)
          (drop (br_if $b (i32.const 9) (local.get 0))) (call $tick) (i32.const 4)))
        (local.get 1)`),
    );
    expect(count(text, '(block')).toBe(1);
    await same(before, after, [0, 1]);
  });

  it('a block that is not evaluated first: an operand before it runs first', async () => {
    const { before, after, text } = merge(
      MODULE(`(i32.sub (global.get $g) (block (result i32) (call $tick) (local.get 0)))`),
    );
    expect(count(text, '(block')).toBe(1);
    await same(before, after, [0, 5]);
  });

  it('a block whose last child does not fall through', () => {
    const { text } = merge(
      MODULE(`(local.set 1 (block (result i32) (call $tick) (unreachable))) (local.get 1)`),
    );
    expect(count(text, '(block')).toBe(1);
  });
});

// Step 43: a loop's tail, after the last statement that branches back, follows the loop instead.
describe('merge-blocks: a loop tail', () => {
  const LOOP = (tail: string, result = '') =>
    MODULE(`(block $out
        (loop $in ${result}
          (call $tick)
          (local.set 1 (i32.add (local.get 1) (i32.const 1)))
          (br_if $in (i32.lt_u (local.get 1) (local.get 0)))
          ${tail}))
      (local.get 1)`);

  /**
   * Kinds of the loop's statements and of those after it in the body, after MergeBlocks: `$out`
   * merges into the body (step 51), all of it when nothing branches to it.
   */
  const shape = (wat: string) => {
    const m = readForPasses(wat2wasm(wat, { textForm: false, features: allFeatures() }).binary);
    new PassRunner(m, {}).add('MergeBlocks').run();
    const body = m.functions[2]!.body.children;
    const loop = body[0] as { body: { children: Expression[] } };
    return {
      inLoop: loop.body.children.map((c) => c.kind),
      after: body.slice(1).map((c) => c.kind),
    };
  };

  it('the statements after the last br_if back go after the loop', async () => {
    const wat = LOOP('(call $tick) (local.set 1 (i32.mul (local.get 1) (i32.const 3)))');
    expect(shape(wat)).toEqual({
      inLoop: [ExpressionKind.Call, ExpressionKind.LocalSet, ExpressionKind.Break],
      after: [ExpressionKind.Call, ExpressionKind.LocalSet, ExpressionKind.LocalGet],
    });
    const { before, after } = merge(wat);
    await same(before, after, [0, 1, 4]);
  });

  it('a br out ending the tail goes too', async () => {
    const wat = LOOP('(call $tick) (br $out)');
    // `$out` keeps only the `br` to it; the call before it goes into the body.
    expect(shape(wat).after).toEqual([
      ExpressionKind.Call,
      ExpressionKind.Block,
      ExpressionKind.LocalGet,
    ]);
    const { before, after } = merge(wat);
    await same(before, after, [0, 1, 4]);
  });

  it('not a loop with a result (control)', () => {
    const wat = MODULE(`(block $out
        (drop (loop $in (result i32)
          (local.set 1 (i32.add (local.get 1) (i32.const 1)))
          (br_if $in (i32.lt_u (local.get 1) (local.get 0)))
          (call $tick)
          (local.get 1))))
      (local.get 1)`);
    const m = readForPasses(wat2wasm(wat, { textForm: false, features: allFeatures() }).binary);
    new PassRunner(m, {}).add('MergeBlocks').run();
    const drop = m.functions[2]!.body.children[0] as { value: { body: { children: unknown[] } } };
    expect(drop.value.body.children.length).toBe(4);
  });
});
