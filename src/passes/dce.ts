// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/DeadCodeElimination.cpp
// Copyright 2016 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/dce
 *
 * Dead Code Elimination (DCE) pass.
 *
 * Removes expressions that provably cannot be reached at runtime.
 * Specifically, any expression that follows an `unreachable`, `return`,
 * `throw`, `throw_ref`, or `rethrow` within a block is dead and can be
 * dropped. The pass recurses into the bodies of `if`, `loop`, `try`, and
 * `try_table` so dead code buried in nested control flow is reached too.
 *
 * A structured node can end control too: a block, `if` or `try` that no
 * branch targets and whose every path ends in a terminator, or a loop whose
 * body never reaches its `end`. What follows one is dead as well, but its
 * `end` is a join point, so the stack after it is NOT polymorphic: the dead
 * tail becomes one `unreachable`, which keeps the list valid whatever its
 * own `end` expects (upstream decides by the unreachable TYPE, and its
 * writer adds the same `unreachable`; open-work 31).
 *
 * This mirrors the `DeadCodeElimination` pass in `WebAssembly/binaryen/src/passes/DeadCodeElimination.cpp`
 * in the upstream Binaryen C++ library (the simplified post-order tail-trim
 * variant — full liveness-based DCE is deferred).
 *
 * @license Apache-2.0
 */

import {
  type BlockExpr,
  type Expression,
  ExpressionKind,
  makeUnreachable,
  neverFallsThrough,
  type RegionExpr,
} from '../ir/expressions.ts';
import type { WasmModule } from '../ir/module.ts';
import { branchTargets, mapChildrenShallow } from '../ir/walk.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';

/**
 * Dead Code Elimination pass.
 *
 * After a child expression has type `unreachable`, any sibling expressions
 * later in the same block are unreachable and may be removed. `throw`,
 * `throw_ref`, and `rethrow` are typed `unreachable` so they trim the block
 * tail the same way `unreachable` and `return` do.
 */
export class DCEPass implements Pass {
  readonly name = 'DCE';
  readonly description =
    'Removes dead code — expressions that follow unreachable instructions in a block.';
  readonly requiresNonNullableLocalFixups = true;

  run(module: WasmModule, _options: PassOptions): void {
    for (const fn of module.functions) {
      // The targets before trimming: a dead branch still names its label, which only keeps a
      // tail until the next DCE (each function-pass round starts with one). Collecting again
      // until nothing changes was measured: six modules -Oz +19 bytes, corpus 0 (open-work 31).
      fn.body = eliminateDeadList(fn.body, branchTargets(fn.body));
    }
  }
}

registerPass(DCEPass);

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

/**
 * Runs DCE's steps on an explicit stack (nesting option 2, 2026-11-30): each `yield c` asks for
 * `c` with its dead code removed, and gets it. Recursing, DCE held ~2,240 levels of operand
 * chain on V8 at -O1.
 */
function runDead<R>(steps: Generator<Expression, R, Expression>, targets: Set<string>): R {
  const open: Generator<Expression, unknown, Expression>[] = [steps];
  let input: Expression | undefined;
  for (;;) {
    const top = open[open.length - 1]!;
    const step = top.next(input!);
    if (step.done) {
      open.pop();
      if (open.length === 0) return step.value as R;
      input = step.value as Expression;
    } else {
      open.push(deadSteps(step.value, targets));
      input = undefined;
    }
  }
}

/** Dead code removed from one node: each child it needs cleaned is yielded. */
function* deadSteps(
  expr: Expression,
  targets: Set<string>,
): Generator<Expression, Expression, Expression> {
  switch (expr.kind) {
    // ⚠️ Region and Block are the same operation on the same field. Region MUST
    // be listed: every loop / if / try / function body is one, and before
    // regions were a kind those bodies were unnamed Blocks and got trimmed here.
    // With only `Block` listed, `default` below returned them untouched — DCE
    // would have quietly stopped working on every region, and nothing typed
    // would have said so.
    case ExpressionKind.Block:
    case ExpressionKind.Region:
      return yield* deadListSteps(expr, targets);

    case ExpressionKind.If: {
      const condition = yield expr.condition;
      const ifTrue = yield* deadListSteps(expr.ifTrue, targets);
      const ifFalse = expr.ifFalse ? yield* deadListSteps(expr.ifFalse, targets) : null;
      return { ...expr, condition, ifTrue, ifFalse };
    }

    case ExpressionKind.Loop:
      return { ...expr, body: yield* deadListSteps(expr.body, targets) };

    case ExpressionKind.Try: {
      const body = yield* deadListSteps(expr.body, targets);
      const catches = [];
      for (const c of expr.catches) {
        catches.push({ ...c, body: yield* deadListSteps(c.body, targets) });
      }
      return { ...expr, body, catches };
    }

    case ExpressionKind.TryTable:
      return { ...expr, body: yield* deadListSteps(expr.body, targets) };

    default: {
      // A block can be an OPERAND — `(local.tee (block …))`, as stack code read back often is —
      // and its dead code is as dead there (open-work 31: zig-debug's had stayed). Rebuilt only
      // when a child changed.
      const kids: Expression[] = [];
      mapChildrenShallow(expr, (c) => {
        kids.push(c);
        return c;
      });
      const done: Expression[] = [];
      let changed = false;
      for (const c of kids) {
        const d = yield c;
        if (d !== c) changed = true;
        done.push(d);
      }
      let j = 0;
      return changed ? mapChildrenShallow(expr, () => done[j++]!) : expr;
    }
  }
}

/**
 * Whether control never leaves `e` forward through its own `end`: a structured node no branch
 * targets (`targets`) whose every path ends in a terminator — the loop's back edge is not a way
 * out. Only the kinds {@link neverFallsThrough} names make the stack after them polymorphic, so a
 * tail after one of these is replaced, not only cut.
 */
function endsUnreached(root: Expression, targets: Set<string>): boolean {
  // On an explicit stack (nesting option 2, 2026-11-30): each node's question is a generator
  // that yields a node it needs `terminates` of and is resumed with the answer — the same
  // short-circuits as the recursion, which held ~1,660 nested blocks on V8 at -O1.
  const open: Generator<Expression, boolean, boolean>[] = [endsSteps(root, targets)];
  let answer = false;
  for (;;) {
    const top = open[open.length - 1]!;
    const step = top.next(answer);
    if (step.done) {
      open.pop();
      if (open.length === 0) return step.value;
      answer = step.value;
    } else if (neverFallsThrough(step.value)) {
      answer = true; // `terminates`, at once
    } else {
      open.push(endsSteps(step.value, targets));
      answer = false; // unused: a fresh generator ignores its first `next`
    }
  }
}

/** {@link endsUnreached}'s question for one node: each `yield c` asks whether `c` terminates. */
function* endsSteps(e: Expression, targets: Set<string>): Generator<Expression, boolean, boolean> {
  const targeted = (label: string) => label !== '' && targets.has(label);
  switch (e.kind) {
    case ExpressionKind.Block:
      return !targeted(e.label) && (yield* listSteps(e.children));
    case ExpressionKind.Region:
      return yield* listSteps(e.children);
    case ExpressionKind.Loop:
      return yield* listSteps(e.body.children);
    case ExpressionKind.If:
      return (yield e.condition) ||
        (e.ifFalse !== null && !targeted(e.label) &&
          (yield* listSteps(e.ifTrue.children)) &&
          (yield* listSteps(e.ifFalse.children)));
    case ExpressionKind.Try: {
      // A delegating `try` has no handler of its own: its body is the only way to its `end`.
      if (targeted(e.label) || !(yield* listSteps(e.body.children))) return false;
      if (e.delegate !== undefined) return true;
      for (const c of e.catches) if (!(yield* listSteps(c.body.children))) return false;
      return true;
    }
    case ExpressionKind.TryTable:
      // A catch goes to its own destination, which `targets` holds when it is this label.
      return !targeted(e.label) && (yield* listSteps(e.body.children));
    default:
      return false;
  }
}

/** Whether some instruction of `children` terminates — asked one at a time, stopping at a yes. */
function* listSteps(children: readonly Expression[]): Generator<Expression, boolean, boolean> {
  for (const c of children) if (yield c) return true;
  return false;
}

function eliminateDeadList<T extends BlockExpr | RegionExpr>(block: T, targets: Set<string>): T {
  return runDead(deadListSteps(block, targets), targets);
}

/** {@link eliminateDeadList} as steps: each child it needs cleaned is yielded. */
function* deadListSteps<T extends BlockExpr | RegionExpr>(
  block: T,
  targets: Set<string>,
): Generator<Expression, T, Expression> {
  const newChildren: Expression[] = [];
  let trimmed = false;
  for (let i = 0; i < block.children.length; i++) {
    // Recurse before deciding the tail — a child may contain inner dead code
    // (e.g. unreachable buried in a Try body) without itself being typed
    // unreachable, but we still want to clean inside it.
    const processed = yield block.children[i]!; // cleaned on the driver's stack
    newChildren.push(processed);
    if (i === block.children.length - 1) break;
    // 🔧 This asked whether the child's TYPE is unreachable. A node with an
    // unreachable OPERAND is typed unreachable and still pushes its value in
    // the bytes, so the tail it trimmed was carrying that value to the
    // enclosing `end`: `(select (unreachable) …)` in the spec's
    // `unreached-valid.0` left "1 element for fallthru" where 0 were expected
    // — invalid output from `wasm-opt` (see `neverFallsThrough`).
    if (neverFallsThrough(processed)) {
      trimmed = true;
      // Everything after this point is dead — stop collecting.
      break;
    }
    if (endsUnreached(processed, targets)) {
      // The tail is dead, but the stack after a structured node is not polymorphic: one
      // terminator stands for the tail. When the tail already starts with one, it is kept.
      const next = block.children[i + 1]!;
      if (neverFallsThrough(next)) {
        newChildren.push(yield next);
        trimmed = i + 2 < block.children.length;
      } else {
        newChildren.push(makeUnreachable());
        trimmed = true;
      }
      break;
    }
  }
  // Reference-equality short-circuit: only rebuild when something changed.
  if (
    !trimmed &&
    newChildren.length === block.children.length &&
    newChildren.every((c, i) => c === block.children[i])
  ) {
    return block;
  }
  return { ...block, children: newChildren };
}
