// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module ir/phantoms
 *
 * What a PHANTOM operand may stand for, and where it must not execute.
 *
 * After a transfer (`br`, `return`, `throw`, …) the wasm stack is polymorphic:
 * an instruction may take values that were never pushed. A tree must still fill
 * those operand slots, and both front ends fill them with a phantom — the
 * decoder with `unreachable`, the reader with a `pop` that has nothing behind it
 * (which the spill turns into `unreachable` when a pass will run).
 *
 * `unreachable` IS the right value for a phantom — of the bottom type, and it
 * never returns — as long as the code holding it is already dead. It is not when
 * the transfer that makes it dead is a LATER operand of the same consumer:
 *
 *     br 0            ⟶  (i32.add (unreachable) (br 0))
 *     i32.add
 *
 * The bytes run `br 0` and never reach `i32.add`; the tree evaluates its left
 * operand first and TRAPS. `spec/br/br.0.wasm`'s `type-i32-i32` did exactly
 * that, on route A with no pass at all and on route B once optimized.
 *
 * So such a consumer is taken apart: it never runs, and what it stood for is its
 * real operands up to the transfer, evaluated in order, then the transfer —
 * several statements where one expression stood, which `mapWithSequences`
 * places. The transfer may stand deeper, in an operand's own operands: `(select (pop) (call $two)
 * (i32.xor (throw $e) (i32.const 4)))` is typed by its `xor` and never runs either. A consumer
 * whose transfer is a bare `unreachable`, with nothing real before it, is left alone: the
 * phantom traps first instead of it, and a trap is a trap (upstream decodes
 * `unreachable; i32.add` as `(i32.add (unreachable) (unreachable))`, and the
 * fixture pinning that stays a fixed point).
 */

import {
  type Expression,
  ExpressionKind,
  makeDrop,
  makeUnreachable,
  type RegionExpr,
  typeOf,
} from './expressions.ts';
import { slots } from './derive-types.ts';
import { None, Unreachable } from './types.ts';
import { mapWithSequences, visitChildren } from './walk.ts';

/**
 * `e`'s operands in EVALUATION order — its children other than the sequences it
 * owns. ⚠️ Not `visitChildren`'s order for a branch: that visits a `br_if`'s and
 * a `br_table`'s condition before their values, and wasm pushes the values
 * first.
 */
export function operandsInOrder(e: Expression): Expression[] {
  switch (e.kind) {
    case ExpressionKind.Break:
      return e.condition === undefined || e.condition === null
        ? [...e.values]
        : [...e.values, e.condition];
    case ExpressionKind.Switch:
      return [...e.values, e.condition];
    case ExpressionKind.Block:
      return [...(e.params?.values ?? [])]; // its children are a sequence, not operands
    case ExpressionKind.Region:
      // A sequence, never operands. 🔧 Missing at first, so `visitChildren`
      // handed a region's STATEMENTS back as operands, and a loop body
      // `[pop, pop, …, return]` read as a consumer with phantoms before a
      // transfer: it was taken apart (`spec/fac/fac.0.wasm`, route A, -O1).
      return [];
    default: {
      const out: Expression[] = [];
      visitChildren(e, (c) => {
        if (c.kind !== ExpressionKind.Region) out.push(c);
      });
      return out;
    }
  }
}

/**
 * What `code`, emitted in order, takes from the stack below it and leaves on it; `undefined` when
 * something in it never returns. The emitted code simulated: a node takes one stack value per
 * operand ({@link operandsInOrder}: a construct's own operands only, its body being balanced by
 * validation) and pushes its result's slots; a `pop` pushes nothing, as it emits nothing.
 *
 * Its TYPE does not say it: `(local.set $x (call $two))` is typed none and leaves the call's first
 * value for a later `pop`. Code put into a block of its own, or taken out of one, asks this.
 */
export function stackUse(
  code: readonly Expression[],
): { takes: number; leaves: number } | undefined {
  // Post-order on an explicit stack (an operand may be deep: nesting option 2). A node is pushed
  // twice: first to push its operands, then, `done`, to be emitted after them.
  let depth = 0;
  let takes = 0;
  const work: { n: Expression; done: boolean }[] = [];
  for (let i = code.length - 1; i >= 0; i--) work.push({ n: code[i]!, done: false });
  while (work.length > 0) {
    const { n, done } = work.pop()!;
    if (n.kind === ExpressionKind.Pop) continue;
    const ops = operandsInOrder(n);
    if (!done) {
      work.push({ n, done: true });
      for (let i = ops.length - 1; i >= 0; i--) work.push({ n: ops[i]!, done: false });
      continue;
    }
    const t = typeOf(n);
    if (t === Unreachable) return undefined;
    depth -= ops.length;
    if (depth < 0) {
      takes -= depth;
      depth = 0;
    }
    depth += slots(t).length;
  }
  return { takes, leaves: depth };
}

/**
 * Whether `e`, emitted on its own, takes nothing from the stack below it and leaves its one value:
 * every `pop` in it stands for a value made inside it. Any `unreachable` node: no.
 */
export function isSealed(e: Expression): boolean {
  const use = stackUse([e]);
  return use !== undefined && use.takes === 0 && use.leaves === 1;
}

/** Whether `code`, emitted in order, leaves the stack as it found it, and falls through. */
export function leavesStackAsItWas(code: readonly Expression[]): boolean {
  const use = stackUse(code);
  return use !== undefined && use.takes === 0 && use.leaves === 0;
}

/**
 * Whether `code` is statements that each push nothing, and none leaves a value for a later one: what
 * must hold of the code before a branch for the branch to go, as it also DISCARDS what is there.
 */
export function pushesNothing(code: readonly Expression[]): boolean {
  return code.every((c) => typeOf(c) === None) && leavesStackAsItWas(code);
}

/** An operand as a statement that still evaluates it: one value is dropped. */
export function evaluated(e: Expression): Expression {
  const t = typeOf(e);
  return t === None || t === Unreachable || Array.isArray(t) ? e : makeDrop(e);
}

/**
 * Whether evaluating `e` never gets to its end: it, or something among its operands at any depth,
 * is typed `unreachable`. Its own type does not say: `(i32.xor (throw $e) (i32.const 4))` is an
 * `i32`. Not what stands in a construct's body, after which the stack is as its header says.
 */
export function neverReturns(e: Expression): boolean {
  const work = [e];
  for (let n = work.pop(); n !== undefined; n = work.pop()) {
    if (typeOf(n) === Unreachable) return true;
    for (const o of operandsInOrder(n)) work.push(o);
  }
  return false;
}

/**
 * Takes apart every consumer in `body` whose leading operands are phantoms
 * (`isPhantom`) followed by a transfer that is not a bare `unreachable` — see
 * the module doc. Returns the body, rebuilt where anything changed.
 */
export function collapsePhantomConsumers(
  body: RegionExpr,
  isPhantom: (e: Expression) => boolean,
): RegionExpr {
  return mapWithSequences(body, (n) => {
    const ops = operandsInOrder(n);
    if (!ops.some(isPhantom)) return n; // nothing runs early
    // 🔧 It asked for an operand TYPED unreachable, so the `select` above kept its phantom: from
    // -O2 the program trapped before its call and its throw (random programs, 2026-12-23).
    const t = ops.findIndex((o) => !isPhantom(o) && neverReturns(o));
    if (t <= 0) return n;
    const transfer = ops[t]!;
    const before = ops.slice(0, t);
    if (!before.some(isPhantom)) return n; // real values below it: nothing runs early
    const real = before.filter((o) => !isPhantom(o));
    if (transfer.kind === ExpressionKind.Unreachable && real.length === 0) return n;
    const sequence = [...real.map(evaluated), evaluated(transfer)];
    // A sequence's last statement must never fall through. The `transfer` is
    // only TYPED unreachable — that may be because ITS operands do not return,
    // and its own instruction still pushes when written: `unreachable
    // unreachable unreachable select` leaves a value, and a void function then
    // ended with one (open-work 13, the code lens: a valid mutant of
    // `spec/unreached-valid`, `drop (i64.div_u (select (unreachable)))`).
    if (!isTransfer(transfer)) sequence.push(makeUnreachable());
    return { sequence };
  });
}

/** Whether `e`'s own instruction never falls through — not merely typed so by an operand. */
function isTransfer(e: Expression): boolean {
  switch (e.kind) {
    case ExpressionKind.Unreachable:
    case ExpressionKind.Return:
    case ExpressionKind.Switch:
    case ExpressionKind.Throw:
    case ExpressionKind.ThrowRef:
    case ExpressionKind.Rethrow:
      return true;
    case ExpressionKind.Break:
      return e.condition === undefined || e.condition === null;
    default:
      return 'isReturn' in e && e.isReturn === true;
  }
}
