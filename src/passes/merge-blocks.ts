// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/MergeBlocks.cpp
// Copyright 2015 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/merge-blocks
 *
 * MergeBlocks (open-work 31, step 37): a block a statement evaluates FIRST — reached from the
 * statement through first operands alone — gives its leading children to the list the statement
 * stands in, and is replaced by its last child:
 *
 *     (local.set $x (block (call $f) (local.get $y)))  →  (call $f) (local.set $x (local.get $y))
 *
 * Nothing of the statement runs before the block, so its children run in the same order before
 * the statement as inside it. A multi-value block works the same way: its earlier values, pushed
 * by its leading children, stay on the stack for the `pop`s after it, as the reader's own shape
 * for a multi-value call. Upstream's MergeBlocks does this (and merges nested blocks, which
 * Vacuum's splice does here); after inlining, a callee's wrapper block is the usual case, and the
 * passes after it then remove the copies the block forced.
 *
 * Not lifted: a block some branch targets (its label means a jump to the end); one with block
 * parameters; one whose last child does not fall through with the block's last value.
 *
 * Reference: `WebAssembly/binaryen/src/passes/MergeBlocks.cpp`
 *
 * @license MIT
 */

import {
  blockParamsOf,
  type Expression,
  ExpressionKind,
  makeRegion,
  typeOf,
} from '../ir/expressions.ts';
import type { WasmModule } from '../ir/module.ts';
import { None, Unreachable } from '../ir/types.ts';
import { slots } from '../ir/derive-types.ts';
import { branchTargets, mapChildrenShallow, mapExpression } from '../ir/walk.ts';
import { operandsInOrder } from '../ir/phantoms.ts';
import { deepEffects } from '../ir/effects.ts';
import { pushAll } from '../core/arrays.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';

/** Lifts the leading children of a block a statement evaluates first out of the statement. */
export class MergeBlocksPass implements Pass {
  readonly name = 'MergeBlocks';
  readonly description =
    "A block a statement evaluates first gives its leading children to the statement's list.";
  readonly requiresNonNullableLocalFixups = false;

  run(module: WasmModule, _options: PassOptions): void {
    for (const fn of module.functions) {
      fn.body = mapExpression(fn.body, (e) => {
        if (e.kind !== ExpressionKind.Block && e.kind !== ExpressionKind.Region) return e;
        let out: Expression[] | undefined;
        e.children.forEach((s, i) => {
          const lifted = s.kind === ExpressionKind.Loop ? _loopTail(s) : _lift(s);
          if (lifted === undefined) {
            out?.push(s);
            return;
          }
          out ??= e.children.slice(0, i);
          pushAll(out, lifted);
        });
        return out === undefined ? e : { ...e, children: out } as Expression;
      });
    }
  }
}

registerPass(MergeBlocksPass);

/**
 * The kinds a statement's first-evaluated operand is followed through: each evaluates its
 * `operandsInOrder(e)[0]` before anything else of its own.
 */
const FIRST_OPERAND_KINDS: ReadonlySet<string> = new Set<string>([
  ExpressionKind.LocalSet,
  ExpressionKind.LocalTee,
  ExpressionKind.GlobalSet,
  ExpressionKind.Drop,
  ExpressionKind.Unary,
  ExpressionKind.Binary,
  ExpressionKind.Load,
  ExpressionKind.Store,
  ExpressionKind.Select,
  ExpressionKind.Call,
  ExpressionKind.CallIndirect,
  ExpressionKind.Return,
  ExpressionKind.If,
  ExpressionKind.Break,
]);

/** The statement as the statements it becomes, or `undefined` when no block can be lifted. */
function _lift(statement: Expression): Expression[] | undefined {
  let s = statement;
  let out: Expression[] | undefined;
  // A lifted block's last child may be a block again: lift until none is left.
  for (;;) {
    const once = _liftOnce(s);
    if (once === undefined) return out === undefined ? undefined : [...out, s];
    out ??= [];
    pushAll(out, once.head);
    s = once.statement;
  }
}

function _liftOnce(s: Expression): { head: Expression[]; statement: Expression } | undefined {
  const path: Expression[] = [];
  let e = s;
  for (;;) {
    if (path.length > 0 && e.kind === ExpressionKind.Block) break;
    if (!FIRST_OPERAND_KINDS.has(e.kind)) return undefined;
    const first = operandsInOrder(e)[0];
    if (first === undefined) return undefined;
    path.push(e);
    e = first;
  }
  const block = e as Extract<Expression, { kind: typeof ExpressionKind.Block }>;
  const children = block.children;
  if (children.length === 0 || blockParamsOf(block) !== undefined) return undefined;
  if (block.label !== '' && children.some((c) => branchTargets(c).has(block.label))) {
    return undefined;
  }
  const last = children[children.length - 1]!;
  const blockSlots = slots(typeOf(block));
  const lastType = typeOf(last);
  if (lastType === Unreachable || blockSlots.length === 0) return undefined;
  const lastSlots = slots(lastType);
  if (
    lastSlots.length !== 1 || JSON.stringify(lastSlots[0]) !== JSON.stringify(blockSlots.at(-1))
  ) {
    return undefined;
  }
  let rebuilt: Expression = last;
  let child: Expression = block;
  for (let i = path.length - 1; i >= 0; i--) {
    const parent = path[i]!;
    const from = child;
    const to = rebuilt;
    rebuilt = mapChildrenShallow(parent, (c) => (c === from ? to : c));
    child = parent;
  }
  return { head: children.slice(0, -1), statement: rebuilt };
}

/**
 * A loop's TAIL — the statements after the last one that branches back to it — runs once, after
 * the last time round, so it can follow the loop instead (open-work 31 step 43, upstream's
 * loop-tail merge):
 *
 *     (loop $in A… (br_if $in c) T…)   →   (loop $in A… (br_if $in c)) T…
 *
 * Out of the loop, a `br` ending T… leaves the code after it dead, which DCE removes. Only a loop
 * without a result or parameters whose statements all leave nothing on the stack (the last may not
 * fall through) and hold no `pop`; a statement that cannot fall through before the last one
 * (dead code after it) leaves the loop as it is, as upstream's does.
 */
function _loopTail(
  loop: Extract<Expression, { kind: typeof ExpressionKind.Loop }>,
): Expression[] | undefined {
  if (loop.type !== None || blockParamsOf(loop) !== undefined || loop.label === '') {
    return undefined;
  }
  const body = loop.body.children;
  const n = body.length;
  if (n === 0) return undefined;
  for (let i = 0; i < n - 1; i++) if (body[i]!.type !== None) return undefined;
  const t = body[n - 1]!.type;
  if (t !== None && t !== Unreachable) return undefined;
  let keep = n;
  while (keep > 0 && !branchTargets(body[keep - 1]!).has(loop.label)) keep--;
  if (keep === n || keep === 0) return undefined;
  const tail = body.slice(keep);
  if (tail.some((c) => deepEffects(c).pop)) return undefined;
  return [{ ...loop, body: makeRegion(body.slice(0, keep), None) }, ...tail];
}
