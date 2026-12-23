// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// One node as several operands, which a program that builds IR may do (`x + x` with one `x`).
// Past the depth that runs operands ahead, the interpreter took the second use for the first and
// refused with "left an operand it was given unread" (the release review of 4.3.0).

import { describe, it } from 'node:test';
import { assertEquals } from '@std/assert';

import {
  BinaryOp,
  type Expression,
  makeBinary,
  makeI32Const,
} from '../../../src/ir/expressions.ts';
import { ModuleBuilder } from '../../../src/ir/module.ts';
import { ValType } from '../../../src/ir/types.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { Interpreter } from '../../../src/interp/interpreter.ts';

const add = (a: Expression, b: Expression) => makeBinary(BinaryOp.AddI32, a, b);
const chain = (n: number, from: Expression) => {
  for (let i = 0; i < n; i++) from = add(from, makeI32Const(1));
  return from;
};

/** What the interpreter gives for `body`, and what the engine does. */
function both(body: Expression): [unknown, unknown] {
  const b = new ModuleBuilder();
  b.addFunction('f', [], [ValType.I32], body);
  b.addExport('f', 'f');
  const m = b.build();
  const { exports } = new WebAssembly.Instance(
    new WebAssembly.Module(writeWasm(m) as BufferSource),
  );
  const value = new Interpreter(m).invoke('f', [])[0] as { value: unknown };
  return [value.value, (exports['f'] as () => number)()];
}

describe('interpreter: one node as several operands, deep', () => {
  for (const depth of [4, 40, 120]) {
    it(`both operands, over ${depth} levels`, () => {
      const x = chain(depth, makeI32Const(1));
      const [ours, engine] = both(add(x, x));
      assertEquals(engine, 2 * (depth + 1));
      assertEquals(ours, engine);
    });
    it(`used again further up, over ${depth} levels`, () => {
      const x = chain(depth, makeI32Const(1));
      const [ours, engine] = both(add(chain(depth, add(x, x)), add(x, chain(3, x))));
      assertEquals(ours, engine);
    });
  }
});
