// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module ir/phantoms
 *
 * What a tree's code does to the wasm stack, which its shape and types do not say: a `pop` takes a
 * value some earlier instruction left, a call of several results leaves more than its node's one,
 * and after a transfer (`br`, `return`, `throw` …) the stack is polymorphic, so an operand may be a
 * PHANTOM that nothing pushed. Code that is moved, or put into a block of its own, asks here.
 *
 * A phantom is right only in code that never runs. The tree evaluates it before a transfer that
 * stands later among the same operands:
 *
 *     br 0            ⟶  (i32.add (pop) (br 0))
 *     i32.add
 *
 * and as the `unreachable` it stands for it would trap where the bytes branch. So the spill cuts
 * such code before any pass sees it (`cutDeadCode`, passes/spill-stack-values.ts).
 */

import { type Expression, ExpressionKind, typeOf } from './expressions.ts';
import { slots } from './derive-types.ts';
import { None, Unreachable } from './types.ts';
import { visitChildren } from './walk.ts';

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

/** Whether `e`'s own instruction never falls through — not merely typed so by an operand. */
export function isTransfer(e: Expression): boolean {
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
