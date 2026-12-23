// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module ir/placeholders
 *
 * The operand stack both front ends build trees from, and what stands on it with no instruction of
 * its own: a `pop` for an operand that is not there, for a region's parameter, for each earlier
 * value of a call that gives several. A module's bytes do not bound how many it asks for, so each
 * reader keeps a {@link PlaceholderBudget}, and {@link commitPending} never walks them twice.
 *
 * @license MIT
 */

import type { Expr } from './ir.ts';

/**
 * The placeholders any module may ask for; past them it may have one for each byte (or token) of
 * its own. 🔧 They had no limit: `array.new_fixed $a 100000000` in 30 bytes ran the process out of
 * memory, and so would many calls of a function of 1,000 results (the 4.3.0 review).
 */
export const FREE_PLACEHOLDERS = 100_000;

/** The placeholders made for one module, held to {@link FREE_PLACEHOLDERS} plus its `size`. */
export class PlaceholderBudget {
  /** Those asked for so far. A pass over the same text again sets it back. */
  made = 0;
  readonly max: number;

  constructor(size: number) {
    this.max = FREE_PLACEHOLDERS + size;
  }

  /** Whether `n` more may be made. `refuse` is told why the first time they may not. */
  take(n: number, refuse: (why: string) => void): boolean {
    if (n <= 0) return true;
    const before = this.made;
    this.made += n;
    if (this.made <= this.max) return true;
    if (before <= this.max) {
      refuse(
        `too many operand placeholders: ${this.made} in the module so far exceeds the limit of ` +
          `${this.max} for a module of its size`,
      );
    }
    return false;
  }
}

/** How many placeholders the text parser made for a module: see {@link notePlaceholders}. */
const MADE = new WeakMap<object, number>();

/**
 * Records that parsing `module` made `count` placeholders. A text has more tokens than its binary
 * has bytes, so a module within the text's budget can be over its binary's: `wat2wasm` asks
 * {@link placeholdersMade}, and past {@link FREE_PLACEHOLDERS} reads its own output back.
 */
export function notePlaceholders(module: object, count: number): void {
  MADE.set(module, count);
}

/** The count {@link notePlaceholders} recorded for `module`, or 0. */
export function placeholdersMade(module: object): number {
  return MADE.get(module) ?? 0;
}

/** For each stack, the placeholders at its bottom: known not to be pending values. */
const HELD = new WeakMap<Expr[], Expr[]>();

/**
 * Moves the pending values of `stack` to `stmts`, in order, and leaves its placeholders: they stand
 * for values a later instruction consumes, and write nothing. 🔧 Every statement walked every
 * placeholder again: 42 KB of a valid module, forty calls of 1,000 results and 40,000 `nop`s, took
 * 26 s to read. What stands below the last placeholder still in its place has not changed.
 */
export function commitPending(stack: Expr[], stmts: Expr[]): void {
  if (stack.length === 0) return;
  const held = HELD.get(stack) ?? [];
  while (held.length > 0 && stack[held.length - 1] !== held[held.length - 1]) held.pop();
  const known = held.length;
  for (let i = known; i < stack.length; i++) {
    const e = stack[i]!;
    if (e.kind === 'pop') held.push(e);
    else stmts.push(e);
  }
  for (let i = known; i < held.length; i++) stack[i] = held[i]!;
  stack.length = held.length;
  if (held.length > 0) HELD.set(stack, held);
}
