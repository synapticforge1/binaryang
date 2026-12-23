// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/CodePushing.cpp, src/ir/effects.h (`transfersControlFlow`)
// Copyright 2016, 2017 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module passes/code-pushing
 *
 * CodePushing (open-work 63, group 1, step 64; upstream's `code-pushing`): a `local.set` moved
 * forward, past a conditional branch out of its block (`br_if`, `br_on_*`, an `if`), or into the
 * one arm of an `if` that reads it, so that it runs only when its value is used:
 *
 *   (local.set $x (…)) (br_if $out (c)) (use $x)  →  (br_if $out (c)) (local.set $x (…)) (use $x)
 *
 * Upstream's, kept: the local is single-first-assignment (not a parameter, one set, no read before
 * it in post-order) and has no reads after the block; the value has no side effects that may not
 * be removed (moved behind a condition it may not run, which only removes it; a trap may not be);
 * it may not pass code it is ordered with, the push point's own transfers of control excepted
 * (if they leave, the value was not needed); into an arm only when that arm reads the local, the
 * other does not, and nothing after the `if` does unless the other arm never ends. Blocks are seen
 * in post-order, pushed sets kept in their order; a pushed set may be pushed again in the same
 * block.
 *
 * Effects are `ir/effects.ts`'s, with upstream's notion of a transfer of control in place of its
 * coarser `branches` (which a loop, or a branch to a label inside the code, also sets): a branch
 * to a label outside the code, a `return` (or `return_call`), a throw not caught by a `catch_all`
 * around it there, a `delegate` out. Where `ir/effects.ts` is more conservative than upstream (a
 * call against an immutable global's read, a `pop` anywhere), fewer sets move.
 *
 * Upstream runs it among the function passes after precompute, from -O2 or -Oz; so does this.
 *
 * Reference: `WebAssembly/binaryen/src/passes/CodePushing.cpp`
 *
 * @license Apache-2.0
 */

import {
  type Expression,
  ExpressionKind,
  type IfExpr,
  makeNop,
  type RegionExpr,
  typeOf,
} from '../ir/expressions.ts';
import {
  deepEffects,
  type Effects,
  hasUnremovableSideEffects,
  invalidates,
  mergeEffects,
  postorder,
  transfersControlFlow,
} from '../ir/effects.ts';
import { requireIndex } from '../ir/ir.ts';
import type { WasmFunction, WasmModule } from '../ir/module.ts';
import { Unreachable } from '../ir/types.ts';
import { branchTargets, mapExpression, walkExpression } from '../ir/walk.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';

/** Pushes `local.set`s forward, past conditional branches and into `if` arms. */
export class CodePushingPass implements Pass {
  readonly name = 'CodePushing';
  readonly description = 'Push local.sets forward, past conditional branches and into if arms.';
  // A set moved into an arm may no longer dominate a read: a non-nullable local needs fixing up.
  readonly requiresNonNullableLocalFixups = true;

  run(module: WasmModule, _options: PassOptions): void {
    for (const fn of module.functions) pushFunction(fn);
  }
}

registerPass(CodePushingPass);

/**
 * The statements before a push point that may move past it, counted back from it. Upstream has no
 * limit: 8,000 sets before 8,000 `br_if`s were each looked at 8,000 times, 9 s.
 */
export const MAX_PUSHED_BACK = 500;

function pushFunction(fn: WasmFunction): void {
  const num = fn.locals.length;
  const params = fn.sig.params.length;
  // Upstream's LocalAnalyzer: single first assignment, and the reads of each local.
  const numSets = new Array<number>(num).fill(0);
  const numGets = new Array<number>(num).fill(0);
  const sfa = new Array<boolean>(num).fill(false);
  for (let i = params; i < num; i++) sfa[i] = true;
  postorder(fn.body, (e) => {
    if (e.kind === ExpressionKind.LocalGet) {
      const i = requireIndex(e.var, 'code-pushing');
      if (numSets[i] === 0) sfa[i] = false;
      numGets[i]!++;
    } else if (e.kind === ExpressionKind.LocalSet || e.kind === ExpressionKind.LocalTee) {
      const i = requireIndex(e.var, 'code-pushing');
      numSets[i]!++;
      if (numSets[i]! > 1) sfa[i] = false;
    }
  });
  for (let i = 0; i < num; i++) if (numSets[i] === 0) sfa[i] = false;

  // The reads seen so far in the walk: equal to all of a local's reads, none follow the block.
  const numGetsSoFar = new Array<number>(num).fill(0);
  const pushable = (e: Expression): boolean => {
    if (e.kind !== ExpressionKind.LocalSet) return false;
    const i = requireIndex(e.var, 'code-pushing');
    return sfa[i]! && numGetsSoFar[i] === numGets[i] && !hasUnremovableSideEffects(e.value);
  };
  fn.body = mapExpression(fn.body, (e) => {
    if (e.kind === ExpressionKind.LocalGet) {
      numGetsSoFar[requireIndex(e.var, 'code-pushing')]!++;
      return e;
    }
    if (e.kind !== ExpressionKind.Block && e.kind !== ExpressionKind.Region) return e;
    // Nothing moves but past a push point, so look for one first: whether a set may move reads its
    // whole value, which cost depth² on nested blocks (2,048 levels: 817 ms, now 2).
    if (e.children.length < 2 || !e.children.some(isPushPoint)) return e;
    const list = [...e.children];
    if (!pushList(list, pushable, numGets)) return e;
    return { ...e, children: list } as Expression;
  }) as RegionExpr;
}

/** Upstream's `Pusher` on one block's list, in place. Returns whether anything moved. */
function pushList(
  list: Expression[],
  pushable: (e: Expression) => boolean,
  numGets: readonly number[],
): boolean {
  let changed = false;
  // A statement is asked about again at each push point it is before, or was pushed past.
  const asked = new Map<Expression, boolean>();
  const isPushable = (e: Expression): boolean => {
    let is = asked.get(e);
    if (is === undefined) asked.set(e, is = pushable(e));
    return is;
  };
  const effects = new SetEffects();
  let i = 0;
  let firstPushable = -1;
  while (i < list.length) {
    if (firstPushable === -1 && isPushable(list[i]!)) {
      firstPushable = i;
      i++;
      continue;
    }
    if (firstPushable !== -1 && isPushPoint(list[i]!)) {
      firstPushable = Math.max(firstPushable, i - MAX_PUSHED_BACK);
      // Into the if first, which does not move the push point; then past the push point.
      if (optimizeIntoIf(list, firstPushable, i, isPushable, effects, numGets)) changed = true;
      // Nothing needs to pass a final element: nothing could use it after.
      if (i < list.length - 1) {
        const next = optimizeSegment(list, firstPushable, i, isPushable, effects);
        if (next !== i + 1) changed = true;
        i = next;
      }
      firstPushable = -1;
      continue;
    }
    i++;
  }
  return changed;
}

/** A conditional transfer: an `if`, a `br_on_*`, a `br_if` (through a `drop`). */
function isPushPoint(e: Expression): boolean {
  const x = e.kind === ExpressionKind.Drop ? e.value : e;
  if (x.kind === ExpressionKind.If || x.kind === ExpressionKind.BrOn) return true;
  return x.kind === ExpressionKind.Break && x.condition != null;
}

/** Past the push point, from the last pushable back. Returns where to continue. */
function optimizeSegment(
  list: Expression[],
  firstPushable: number,
  pushPoint: number,
  isPushable: (e: Expression) => boolean,
  setEffects: SetEffects,
): number {
  // The push point's own transfers do not matter: if it leaves, the value was not needed.
  const cumulative = ignoringTransfers(list[pushPoint]!);
  const toPush: Expression[] = [];
  for (let i = pushPoint - 1;; i--) {
    const e = list[i]!;
    if (isPushable(e)) {
      const effects = setEffects.of(e);
      if (invalidates(effects, cumulative, false)) mergeEffects(cumulative, effects);
      else toPush.push(e);
    } else {
      mergeEffects(cumulative, preciseEffects(e));
    }
    if (i === firstPushable) break;
  }
  if (toPush.length === 0) return pushPoint + 1;
  // Close the gaps, keeping order; the pushed go right after the push point, in their order.
  const pushed = new Set(toPush);
  const stay = list.slice(firstPushable, pushPoint + 1).filter((e) => !pushed.has(e));
  const moved = toPush.slice().reverse();
  // The same count as the segment (the pushed come from it): written over it in place.
  const segment = stay.concat(moved);
  for (let k = 0; k < segment.length; k++) list[firstPushable + k] = segment[k]!;
  // Right after the push point: the pushed may be pushed again.
  return pushPoint - toPush.length + 1;
}

/** Into the one arm of an `if` push point that reads the local. Returns whether one moved. */
function optimizeIntoIf(
  list: Expression[],
  firstPushable: number,
  pushPoint: number,
  isPushable: (e: Expression) => boolean,
  setEffects: SetEffects,
  numGets: readonly number[],
): boolean {
  const at = list[pushPoint]!;
  if (at.kind !== ExpressionKind.If) return false;
  const iff: IfExpr = at;
  // What moves into each arm, last first: joined to the arm once, at the end.
  const intoTrue: Expression[] = [], intoFalse: Expression[] = [];
  const cumulative = ignoringTransfers(iff.condition);
  const trueEffects = deepEffects(iff.ifTrue);
  const falseEffects = iff.ifFalse === null ? undefined : deepEffects(iff.ifFalse);
  // The reads of each local in each arm, counted once one is asked for.
  const readsIn = new Map<RegionExpr, Map<number, number>>();
  const readsOf = (arm: RegionExpr): Map<number, number> => {
    let reads = readsIn.get(arm);
    if (reads === undefined) {
      readsIn.set(arm, reads = new Map());
      countReads(arm, reads);
    }
    return reads;
  };
  const leavesByLabel = (arm: RegionExpr) => iff.label !== '' && branchTargets(arm).has(iff.label);
  let changed = false;
  for (let i = pushPoint; i !== firstPushable;) {
    i--;
    const e = list[i]!;
    // Not something unreachable: the block it leaves would need its type found again.
    if (!isPushable(e) || e.kind !== ExpressionKind.LocalSet || typeOf(e.value) === Unreachable) {
      mergeEffects(cumulative, preciseEffects(e));
      continue;
    }
    const effects = setEffects.of(e);
    if (invalidates(effects, cumulative, false)) {
      mergeEffects(cumulative, preciseEffects(e));
      continue;
    }
    const index = requireIndex(e.var, 'code-pushing');
    const into = (
      arm: RegionExpr | null,
      other: RegionExpr | null,
      armEffects?: Effects,
      otherEffects?: Effects,
    ) => {
      if (arm === null || armEffects === undefined || !armEffects.localsRead.has(index)) {
        return false;
      }
      if (otherEffects !== undefined && otherEffects.localsRead.has(index)) return false;
      // Read after the if: only when the other arm never gets there is every such read through this
      // arm. 🔧 A branch to the `if`'s own label gets there too (an `if` of upstream's has none).
      // A pushable set comes before every read of its local, and here none stands between it and
      // the `if`: a read not in this arm is after the `if`. 🔧 The statements after it were read
      // for each `if` of a list: 8,000 of them took 20 s (the 4.3.0 review).
      if (
        readsOf(arm).get(index)! < numGets[index]! &&
        (other === null || typeOf(other) !== Unreachable || leavesByLabel(other))
      ) return false;
      return true;
    };
    if (into(iff.ifTrue, iff.ifFalse, trueEffects, falseEffects)) {
      intoTrue.push(e);
      countReads(e, readsOf(iff.ifTrue));
      mergeEffects(trueEffects, deepEffects(e));
    } else if (iff.ifFalse !== null && into(iff.ifFalse, iff.ifTrue, falseEffects, trueEffects)) {
      intoFalse.push(e);
      countReads(e, readsOf(iff.ifFalse));
      mergeEffects(falseEffects!, deepEffects(e));
    } else {
      // Not pushed anywhere: what comes before must pass it.
      mergeEffects(cumulative, effects);
      continue;
    }
    list[i] = makeNop();
    changed = true;
  }
  if (changed) {
    const front = (arm: RegionExpr, moved: Expression[]): RegionExpr =>
      moved.length === 0 ? arm : { ...arm, children: [...moved.reverse(), ...arm.children] };
    list[pushPoint] = {
      ...iff,
      ifTrue: front(iff.ifTrue, intoTrue),
      ifFalse: iff.ifFalse === null ? null : front(iff.ifFalse, intoFalse),
    };
  }
  return changed;
}

/** Adds the reads of each local in `e` to `reads`. */
function countReads(e: Expression, reads: Map<number, number>): void {
  walkExpression(e, (x) => {
    if (x.kind !== ExpressionKind.LocalGet) return;
    const i = requireIndex(x.var, 'code-pushing');
    reads.set(i, (reads.get(i) ?? 0) + 1);
  });
}

/**
 * The effects of each pushable set, worked out once (nothing may change them): its value has no
 * transfer of control by upstream's measure.
 */
class SetEffects {
  private readonly known = new Map<Expression, Effects>();

  of(set: Expression): Effects {
    let e = this.known.get(set);
    if (e === undefined) {
      e = deepEffects(set);
      e.branches = false;
      this.known.set(set, e);
    }
    return e;
  }
}

/** Deep effects, with `branches` meaning upstream's `transfersControlFlow`. */
function preciseEffects(e: Expression): Effects {
  const effects = deepEffects(e);
  if (effects.branches) effects.branches = transfersControlFlow(e);
  return effects;
}

/** Deep effects with no transfer of control (upstream's `ignoreControlFlowTransfers`). */
function ignoringTransfers(e: Expression): Effects {
  const effects = deepEffects(e);
  effects.branches = false;
  return effects;
}
