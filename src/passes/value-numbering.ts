// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/ir/numbering.h
// Copyright 2021 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/value-numbering
 *
 * Upstream's `ValueNumbering` (`src/ir/numbering.h`), shared by CoalesceLocals and
 * RedundantSetElimination: a constant's number is its literal's, so two locals given the same
 * constant hold one value; any other expression gets a number of its own, the same each time it
 * is asked for (an analysis that revisits a block must see one number for one expression).
 * Numeric constants only: a reference constant (`ref.null`, `ref.func`, `ref.i31`) and a
 * reference local's default get numbers of their own here, which can only keep apart values
 * upstream would find equal.
 *
 * @license Apache-2.0
 */

import { type Expression, ExpressionKind } from '../ir/expressions.ts';
import {
  type Const,
  constF32,
  constF64,
  constI32,
  constI64,
  constV128,
  type ValueType,
} from '../ir/ir.ts';
import { Type } from '../core/types.ts';

export class ValueNumbering {
  #next = 0;
  readonly #literals = new Map<string, number>();
  readonly #expressions = new Map<Expression, number>();

  /** A number no other value has. */
  unique(): number {
    return this.#next++;
  }

  #ofKey(key: string): number {
    let v = this.#literals.get(key);
    if (v === undefined) this.#literals.set(key, v = this.#next++);
    return v;
  }

  /** An expression's number: a constant's literal's, else its own (by identity). */
  of(e: Expression): number {
    if (e.kind === ExpressionKind.Const) return this.#ofKey(literalKey(e.value));
    let v = this.#expressions.get(e);
    if (v === undefined) this.#expressions.set(e, v = this.#next++);
    return v;
  }

  /** A variable's value at the function's entry: its type's zero (upstream `makeZeros`). */
  ofZero(type: ValueType): number {
    const zero = ZEROS.get(type);
    return zero === undefined ? this.unique() : this.#ofKey(literalKey(zero));
  }
}

const ZEROS = new Map<unknown, Const>([
  [Type.I32, constI32(0)],
  [Type.I64, constI64(0n)],
  [Type.F32, constF32(0)],
  [Type.F64, constF64(0n)],
  [Type.V128, constV128(new Uint8Array(16))],
]);

/** A numeric literal as a key: its type and its bits. */
function literalKey(c: Const): string {
  switch (c.type) {
    case Type.I32:
      return `i32 ${c.value | 0}`;
    case Type.I64:
      return `i64 ${BigInt.asIntN(64, c.value)}`;
    case Type.F32:
      return `f32 ${c.bits >>> 0}`;
    case Type.F64:
      return `f64 ${BigInt.asUintN(64, c.bits)}`;
    case Type.V128:
      return `v128 ${c.bytes.join(',')}`;
  }
}
