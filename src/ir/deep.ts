// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module ir/deep
 *
 * Tree recursion that spends no host stack past a fixed depth (open-work 60 B2). Two shapes cover
 * the passes' helpers:
 *
 * - {@link deepFn}: a PURE function of a node, written in terms of its children's answers;
 * - {@link runSteps}: a computation whose ORDER matters (it allocates locals, or writes text),
 *   written as generators that yield the steps they need done.
 *
 * @license MIT
 */

import type { Expression } from './expressions.ts';
import { mapChildrenShallow } from './walk.ts';

/** How many levels {@link deepFn} recurses before it keeps the open nodes on a list of its own. */
const RECURSIVE_LEVELS = 200;

/**
 * `step` as a function of a node. `step(n, of)` asks `of` for a child's answer: plain recursion
 * for the first {@link RECURSIVE_LEVELS} levels, as fast as it was written by hand; below them, a
 * child with no answer yet gets `guess`, that attempt's result is thrown away, and `step` runs
 * again once the child is answered.
 *
 * So `step` must be PURE, and must not fail on `guess`'s answer. It may stop early (`&&`, `some`):
 * a guess only decides which children are asked for first, never the result.
 */
export function deepFn<N extends object, T>(
  step: (n: N, of: (child: N) => T) => T,
  guess: (child: N) => T,
): (n: N) => T {
  let depth = 0;
  const of = (n: N): T => {
    if (depth >= RECURSIVE_LEVELS) return iterate(n, step, guess);
    depth++;
    try {
      return step(n, of);
    } finally {
      depth--;
    }
  };
  return of;
}

function iterate<N extends object, T>(
  root: N,
  step: (n: N, of: (child: N) => T) => T,
  guess: (child: N) => T,
): T {
  const known = new Map<N, T>();
  const open: N[] = [root];
  const of = (c: N): T => {
    if (known.has(c)) return known.get(c)!;
    open.push(c);
    return guess(c);
  };
  while (open.length > 0) {
    const n = open[open.length - 1]!;
    if (known.has(n)) {
      open.pop(); // asked for twice, answered since
      continue;
    }
    const before = open.length;
    const answer = step(n, of);
    if (open.length > before) continue; // it used a guess
    known.set(n, answer);
    open.pop();
  }
  return known.get(root)!;
}

/** One step of an ordered computation: it yields a step it needs done, and is given its result. */
export type Steps<T> = Generator<Steps<unknown>, T, unknown>;

/** Runs `root` and every step it yields, the open ones on a list and not on the host's stack. */
export function runSteps<T>(root: Steps<T>): T {
  const open: Steps<unknown>[] = [root];
  let input: unknown;
  for (;;) {
    const step = open[open.length - 1]!.next(input);
    input = undefined;
    if (!step.done) {
      open.push(step.value);
      continue;
    }
    open.pop();
    if (open.length === 0) return step.value as T;
    input = step.value;
  }
}

/** `mapChildrenShallow(e, fn)` as a step, `fn` being one too. */
export function* mapChildrenSteps(
  e: Expression,
  fn: (child: Expression) => Steps<Expression>,
): Steps<Expression> {
  const kids: Expression[] = [];
  mapChildrenShallow(e, (c) => {
    kids.push(c);
    return c;
  });
  if (kids.length === 0) return mapChildrenShallow(e, (c) => c);
  for (const [i, c] of kids.entries()) kids[i] = (yield fn(c)) as Expression;
  let i = 0;
  return mapChildrenShallow(e, () => kids[i++]!);
}
