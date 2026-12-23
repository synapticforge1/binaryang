// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/RedundantSetElimination.cpp, src/support/unique_deferring_queue.h
// Copyright 2017 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/redundant-set-elimination
 *
 * RedundantSetElimination (upstream `rse`): a `local.set` that writes the value the local already
 * holds is removed — a set becomes a `drop` of its value, a tee its value. The common case is a
 * loop counter set to zero, which a variable already is. Values are tracked as upstream's: a
 * constant by its literal, a copy (`local.get`) as its source's, anything else as a value of its
 * own; at a merge of different values, a new value for that block and local. They flow over the
 * CFG to a fixed point, each block taken FIFO from a queue that holds it once.
 *
 * Upstream runs it near the end of the function passes, after every CoalesceLocals (it lengthens
 * live ranges: a removed set leaves the local's older write live), and a Vacuum after it.
 *
 * Not ported: upstream also points a `local.get` of a reference local at another local holding
 * the same value with a more refined type (GC only). This IR's passes have no subtype check;
 * leaving it out keeps the less refined read, which is always correct.
 *
 * Bounded as CoalesceLocals is (security review round 2): a function whose locals × blocks pass
 * {@link RSE_MAX_CELLS} is left as it is. Upstream has no such bound.
 *
 * Reference: `WebAssembly/binaryen/src/passes/RedundantSetElimination.cpp`
 *
 * @license Apache-2.0
 */

import { asRegion, type Expression, ExpressionKind, makeDrop } from '../ir/expressions.ts';
import { fallthrough } from '../ir/fallthrough.ts';
import { requireIndex } from '../ir/ir.ts';
import type { WasmFunction, WasmModule } from '../ir/module.ts';
import { mapExpression } from '../ir/walk.ts';
import { type BasicBlock, buildCFG } from './cfg.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';
import { ValueNumbering } from './value-numbering.ts';

/** The most locals × CFG blocks a function may have for this pass to run on it. */
export const RSE_MAX_CELLS = 1 << 23;

export class RedundantSetEliminationPass implements Pass {
  readonly name = 'RedundantSetElimination';
  readonly description = 'Removes local.sets that write the value the local already holds.';
  // A removed set may have been what made a non-nullable local's later read valid by the
  // validator's structural rule (upstream: the fixups after every pass that asks for them).
  readonly requiresNonNullableLocalFixups = true;

  run(module: WasmModule, _options: PassOptions): void {
    for (const fn of module.functions) rseFunction(fn);
  }
}

registerPass(RedundantSetEliminationPass);

/**
 * Upstream's `UniqueDeferredQueue`: FIFO, and an item pushed again while still queued is taken
 * only at its LATEST position — a block reached by two blocks runs once, after both.
 */
class UniqueDeferredQueue<T> {
  readonly #items: T[] = [];
  #head = 0;
  readonly #count = new Map<T, number>();
  push(x: T): void {
    this.#items.push(x);
    this.#count.set(x, (this.#count.get(x) ?? 0) + 1);
  }
  /** The next item, or undefined when none is left. */
  pop(): T | undefined {
    while (this.#head < this.#items.length) {
      const x = this.#items[this.#head++]!;
      const n = this.#count.get(x)!;
      if (n === 1) {
        this.#count.delete(x);
        return x;
      }
      this.#count.set(x, n - 1); // a later copy is queued: take that one
    }
    return undefined;
  }
}

/** A marker stamped on each set to remove (see CoalesceLocals' `_rewriteBody`: why a marker). */
const REDUNDANT = Symbol('redundant set');

function rseFunction(fn: WasmFunction): void {
  const numLocals = fn.locals.length;
  if (numLocals === 0) return;
  const numParams = fn.sig.params.length;
  const cfg = buildCFG(fn.body, fn.bodyFrameLabel);
  if (numLocals * cfg.blocks.length > RSE_MAX_CELLS) return;

  const numbering = new ValueNumbering();
  // Marks a location not yet reached by the flow.
  const unseen = numbering.unique();
  /** Each block's merge value for a local, made once. */
  const mergeValues = new Map<BasicBlock, Map<number, number>>();
  const mergeValue = (block: BasicBlock, local: number): number => {
    let m = mergeValues.get(block);
    if (m === undefined) mergeValues.set(block, m = new Map());
    let v = m.get(local);
    if (v === undefined) m.set(local, v = numbering.unique());
    return v;
  };
  const isMergeValue = (block: BasicBlock, local: number, value: number): boolean =>
    mergeValues.get(block)?.get(local) === value;

  /** The value a set writes: its value's fallthrough, a copy being its source's current value. */
  const setValue = (set: Expression, current: Uint32Array): number => {
    if (set.kind !== ExpressionKind.LocalSet && set.kind !== ExpressionKind.LocalTee) {
      throw new Error(`RedundantSetElimination: a set action's origin is a ${set.kind}`);
    }
    const value = fallthrough(set.value);
    return value.kind === ExpressionKind.LocalGet
      ? current[requireIndex(value.var, 'local index')]!
      : numbering.of(value);
  };

  // Flow: the entry starts with the params' own values and the variables' zeros; every other
  // location starts unseen.
  const start = new Map<BasicBlock, Uint32Array>();
  const end = new Map<BasicBlock, Uint32Array>();
  for (const block of cfg.blocks) {
    const s = new Uint32Array(numLocals);
    if (block === cfg.entry) {
      for (let i = 0; i < numLocals; i++) {
        s[i] = i < numParams ? numbering.unique() : numbering.ofZero(fn.locals[i]!.type);
      }
    } else {
      s.fill(unseen);
    }
    start.set(block, s);
    end.set(block, new Uint32Array(numLocals).fill(unseen));
  }
  const work = new UniqueDeferredQueue<BasicBlock>();
  work.push(cfg.entry);
  for (let curr = work.pop(); curr !== undefined; curr = work.pop()) {
    const s = start.get(curr)!;
    if (curr.in.length === 1) {
      s.set(end.get(curr.in[0]!)!);
    } else if (curr.in.length > 1) {
      for (let i = 0; i < numLocals; i++) {
        // A merge value, once made, stays: upstream's simple proof of convergence.
        if (isMergeValue(curr, i, s[i]!)) continue;
        let value = end.get(curr.in[0]!)![i]!;
        for (let k = 1; k < curr.in.length; k++) {
          const other = end.get(curr.in[k]!)![i]!;
          if (value === unseen) value = other;
          else if (other !== unseen && other !== value) {
            value = mergeValue(curr, i);
            break;
          }
        }
        s[i] = value;
      }
    }
    const current = s.slice();
    for (const a of curr.actions) {
      if (a.kind === 'set') current[a.index] = setValue(a.origin, current);
    }
    const e = end.get(curr)!;
    if (current.every((v, i) => v === e[i])) continue;
    end.set(curr, current);
    for (const next of curr.out) work.push(next);
  }

  // Remove: in each block, run the values through its sets; a set of the value already there goes.
  let any = false;
  for (const block of cfg.blocks) {
    const current = start.get(block)!.slice();
    for (const a of block.actions) {
      if (a.kind !== 'set') continue;
      const value = setValue(a.origin, current);
      if (value === current[a.index]) {
        (a.origin as unknown as Record<symbol, true>)[REDUNDANT] = true;
        any = true;
      } else {
        current[a.index] = value;
      }
    }
  }
  if (!any) return;
  fn.body = asRegion(
    mapExpression(fn.body, (e) => {
      if (!(e as unknown as Record<symbol, true>)[REDUNDANT]) return e;
      if (e.kind === ExpressionKind.LocalSet) return makeDrop(e.value);
      if (e.kind === ExpressionKind.LocalTee) return e.value;
      return e;
    }),
  );
}
