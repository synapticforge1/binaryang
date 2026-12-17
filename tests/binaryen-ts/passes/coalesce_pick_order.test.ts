// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// Open-work 31 (ssa-nomerge): CoalesceLocals picks slots as upstream's `pickIndices` does. Copies
// weigh pairs of locals — a set of a `local.get`, or of an `if` with an arm that is one — and the
// variables go most-copied first, in the natural order and again in the reverse, each into the
// fitting slot it shares the most copy weight with; the order removing more copies wins. Before,
// one pass in index order took a copy partner's slot (a bare `local.get` only) or the lowest.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { type Expression, ExpressionKind } from '../../../src/ir/expressions.ts';
import { requireIndex } from '../../../src/ir/ir.ts';
import { walkExpression } from '../../../src/ir/walk.ts';

function coalesce(wat: string) {
  const m = readForPasses(wat2wasm(wat, { textForm: false }).binary);
  new PassRunner(m, {}).add('CoalesceLocals').run();
  return m;
}
async function run(wat: string, ...args: number[]): Promise<number> {
  const bytes = writeWasm(coalesce(wat));
  const { instance } = await WebAssembly.instantiate(bytes as BufferSource);
  return (instance.exports['f'] as (...a: number[]) => number)(...args);
}

// $1 and $2 are live together, so they take two slots; $3, set once both are dead, fits either.
// Its value is an `if` whose `then` arm reads $2: a copy, so $3 goes to $2's slot, not the lower
// one that merely fits.
const IF_COPY = `(module (func (export "f") (param i32) (result i32) (local i32 i32 i32)
  (local.set 1 (i32.add (local.get 0) (i32.const 1)))
  (local.set 2 (i32.mul (local.get 0) (i32.const 3)))
  (local.set 3 (if (result i32) (i32.eqz (local.get 1))
    (then (local.get 2))
    (else (i32.const 5))))
  (i32.add (local.get 3) (local.get 0))))`;

describe("an if's arm that reads a local is a copy", () => {
  it('the set of the if takes the slot its arm reads', () => {
    const m = coalesce(IF_COPY);
    let pair: [number, number] | undefined;
    walkExpression(m.functions[0]!.body, (e: Expression) => {
      if (e.kind !== ExpressionKind.LocalSet || e.value.kind !== ExpressionKind.If) return;
      const arm = e.value.ifTrue.children[0];
      if (arm?.kind === ExpressionKind.LocalGet) {
        pair = [requireIndex(e.var, 'local index'), requireIndex(arm.var, 'local index')];
      }
    });
    expect(pair).toBeDefined();
    expect(pair![0]).toBe(pair![1]);
  });

  it('and computes what it did', async () => {
    expect(await run(IF_COPY, 4)).toBe(9); // $1 = 5: the else arm, 5 + 4
    expect(await run(IF_COPY, -1)).toBe(-4); // $1 = 0: $2 = -3, -3 + -1
  });
});
