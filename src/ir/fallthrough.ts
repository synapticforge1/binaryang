// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/ir/properties.h
// Copyright 2016 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module ir/fallthrough
 *
 * Upstream's `Properties::getImmediateFallthrough` / `getFallthrough` (its `AllowTeeBrIf`
 * behaviour): the value an expression passes on unchanged, if it is one of its children. Shared by
 * ConstraintAnalysis and RedundantSetElimination (open-work 31, step 57; it was
 * ConstraintAnalysis' own until then).
 *
 * Where this IR differs: a LABELLED `if` or `try` may be the target of a branch carrying another
 * value (binaryen gives such a target a block of its own), so neither is looked through; the
 * extern conversions are kinds of their own here, never a `ref.as`; and a `try`'s body is
 * "cannot throw" when its effects show no call, branch or unclassified operation (this IR's
 * effects keep no separate throw).
 *
 * @license Apache-2.0
 */

import { type Expression, ExpressionKind } from './expressions.ts';
import { deepEffects, invalidates } from './effects.ts';
import { Unreachable } from './types.ts';

/** The child whose value `e` passes on unchanged, or `e` itself when there is none. */
export function immediateFallthrough(e: Expression): Expression {
  if (e.type === Unreachable) return e;
  switch (e.kind) {
    case ExpressionKind.LocalTee:
      return e.value;
    case ExpressionKind.Block:
      return e.label === '' && e.children.length > 0 ? e.children[e.children.length - 1]! : e;
    case ExpressionKind.Region:
      return e.children.length > 0 ? e.children[e.children.length - 1]! : e;
    case ExpressionKind.Loop:
      return e.body;
    case ExpressionKind.If:
      if (e.label !== '' || e.ifFalse === null) return e;
      if (e.ifTrue.type === Unreachable) return e.ifFalse;
      if (e.ifFalse.type === Unreachable) return e.ifTrue;
      return e;
    case ExpressionKind.Break: {
      // The value is evaluated BEFORE the condition: it falls through only when the two may change
      // places (upstream `canReorder`) — `(br_if (local.get $x) (local.tee $x …))` passes on $x's
      // EARLIER value.
      const value = e.values[0];
      if (e.condition === undefined || value === undefined || e.values.length !== 1) return e;
      return invalidates(deepEffects(e.condition), deepEffects(value), false) ? e : value;
    }
    case ExpressionKind.Try: {
      if (e.label !== '') return e;
      const fx = deepEffects(e.body);
      return fx.calls || fx.branches || fx.unknown ? e : e.body;
    }
    case ExpressionKind.RefCast:
      return e.desc === undefined ? e.ref : e;
    case ExpressionKind.RefAs:
      return e.value;
    case ExpressionKind.BrOn:
      return e.desc === undefined ? e.ref : e;
    default:
      return e;
  }
}

/** The value that finally falls through `e`, through every intermediate expression. */
export function fallthrough(e: Expression): Expression {
  for (;;) {
    const next = immediateFallthrough(e);
    if (next === e) return e;
    e = next;
  }
}
