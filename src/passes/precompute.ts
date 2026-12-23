// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/Precompute.cpp
// Copyright 2016 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/precompute
 *
 * Precompute pass — an expression whose value is known at compile time becomes
 * that value (open-work 23, stage E2).
 *
 * Built on the evaluator's numeric core (`interp/numeric.ts`), so a constant is
 * computed here exactly as the interpreter and OptimizeInstructions compute it,
 * and decided by the same rule (`foldedLiteral`): a trap is never folded away,
 * and a NaN only from an operator exact on the bits.
 *
 * Bottom-up, so a whole tree of constants folds in one run:
 * - a `unary` / `binary` of constants → its value;
 * - an `if` whose condition is a constant → the arm it takes (in a block
 *   carrying the `if`'s label when something branches to it), or nothing;
 * - a `select` whose condition is a constant → the operand it picks, when the
 *   other has no effect and cannot trap (both were evaluated);
 * - a `br_if` whose condition is a constant → a `br`, or its values falling
 *   through;
 * - a `br_table` whose index is a constant → a `br` to the target it picks.
 *
 * A value known behind local writes — `(local.tee $l (i64.const C))`, or a
 * block of such writes ending in a constant — folds too, the writes kept
 * before the result (open-work 31 step 25; upstream evaluates with local
 * writes allowed and keeps the children that write, divergence PC1). It is
 * what inlining leaves: a constant argument teed into the callee's local.
 *
 * What a constant flows through — locals — is ConstantPropagation's; what a
 * condition becomes once known is this pass's. Unreachable code a taken branch
 * leaves behind is DCE's. `v128` operators are not evaluated (E1's limit).
 *
 * Reference: `WebAssembly/binaryen/src/passes/Precompute.cpp`
 *
 * @license Apache-2.0
 */

import {
  asStatement,
  blockOf,
  type ConstExpr,
  type Expression,
  ExpressionKind,
  labelName,
  type Literal,
  makeBlock,
  makeBreak,
  makeConst,
  makeLocalSet,
  makeNop,
  type RegionExpr,
} from '../ir/expressions.ts';
import type { WasmFunction, WasmModule } from '../ir/module.ts';
import type { BlockResult } from '../ir/ir.ts';
import { ExternalKind } from '../core/binary.ts';
import { ValType } from '../ir/types.ts';
import { deepEffects, hasSideEffects } from '../ir/effects.ts';
import { mapExpression } from '../ir/walk.ts';
import { deepFn } from '../ir/deep.ts';
import { evalBinary, evalUnary, foldedLiteral } from '../interp/numeric.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';

// ---------------------------------------------------------------------------
// Pass class
// ---------------------------------------------------------------------------

/** Replaces expressions whose value is known at compile time with that value. */
export class PrecomputePass implements Pass {
  readonly name = 'Precompute';
  readonly description =
    'Replace expressions whose value is known at compile time with that value; a constant condition picks its arm.';
  readonly requiresNonNullableLocalFixups = false;

  run(module: WasmModule, _options: PassOptions): void {
    const constants = constantGlobals(module);
    for (const fn of module.functions) precomputeFunction(fn, constants);
  }
}

/** Precomputes in one function; whether anything changed (`PrecomputePropagate` iterates on it). */
export function precomputeFunction(
  fn: WasmFunction,
  constants: ReadonlyMap<string | number, Literal>,
): boolean {
  let changed = false;
  fn.body = mapExpression(fn.body, (e) => {
    const r = _precompute(e, constants);
    if (r !== e) changed = true;
    return r;
  });
  return changed;
}

/**
 * The value of every immutable, DEFINED global whose initialiser is one
 * constant — keyed by name and by its index in the global index space
 * (imports first), as a `global.get` may name it either way. Reading such a
 * global is reading its constant (open-work 2, step 6d; upstream's
 * Precompute and SimplifyGlobals both apply it): the read becomes the
 * constant, and what then holds only constants folds on — a function every
 * caller passes the same global's value becomes DAE's constant parameter.
 * An imported global has no known value; a mutable one may change.
 */
export function constantGlobals(module: WasmModule): Map<string | number, Literal> {
  const out = new Map<string | number, Literal>();
  let index = module.imports.filter((i) => i.kind === ExternalKind.Global).length;
  for (const g of module.globals) {
    const init = g.init?.children;
    if (!g.mutable && init?.length === 1 && init[0]!.kind === ExpressionKind.Const) {
      out.set(g.name, init[0]!.value);
      out.set(index, init[0]!.value);
    }
    index++;
  }
  return out;
}

registerPass(PrecomputePass);

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

/** The value of an `i32` constant condition: true / false, or `undefined` when not a constant. */
function _condition(e: Expression): boolean | undefined {
  if (e.kind !== ExpressionKind.Const || e.value.type !== ValType.I32) return undefined;
  return e.value.value !== 0;
}

/** The index an `i32` constant gives a `br_table`, unsigned, or `undefined`. */
function _index(e: Expression): number | undefined {
  if (e.kind !== ExpressionKind.Const || e.value.type !== ValType.I32) return undefined;
  return e.value.value >>> 0;
}

const _removable = (e: Expression): boolean => !hasSideEffects(deepEffects(e));

/**
 * A value known as a constant once some local writes are done (upstream
 * Precompute evaluates with local writes allowed and keeps the children that
 * write): a constant; `(local.tee $l v)` of such a value; an unlabeled block
 * of plain `local.set`s ending in one. `stmts` are the writes, in order.
 */
const _settled = deepFn<Expression, Settled | undefined>((e, of) => {
  switch (e.kind) {
    case ExpressionKind.Const:
      return { stmts: [], value: e };
    case ExpressionKind.LocalTee: {
      const v = of(e.value);
      if (v === undefined) return undefined;
      return { stmts: [...v.stmts, makeLocalSet(e.var, makeConst(v.value.value))], value: v.value };
    }
    case ExpressionKind.Block: {
      if (e.label !== '' || e.children.length < 2) return undefined;
      const last = of(e.children[e.children.length - 1]!);
      if (last === undefined) return undefined;
      const stmts = e.children.slice(0, -1);
      if (
        !stmts.every((s) => s.kind === ExpressionKind.LocalSet && of(s.value) !== undefined)
      ) {
        return undefined;
      }
      return { stmts: [...stmts, ...last.stmts], value: last.value };
    }
  }
  return undefined;
}, () => undefined);

interface Settled {
  stmts: Expression[];
  value: ConstExpr;
}

/** `value` after the writes `stmts`: the value alone when there are none. */
function _after(stmts: Expression[], value: Expression): Expression {
  return stmts.length === 0 ? value : makeBlock([...stmts, value], null, value.type as BlockResult);
}

function _precompute(e: Expression, constants: ReadonlyMap<string | number, Literal>): Expression {
  switch (e.kind) {
    case ExpressionKind.GlobalGet: {
      const lit = constants.get(e.var.kind === 'name' ? e.var.name : e.var.value);
      return lit === undefined ? e : makeConst(lit);
    }

    case ExpressionKind.Unary: {
      if (e.value.kind !== ExpressionKind.Const) {
        const v = _settled(e.value);
        if (v === undefined) return e;
        const lit = foldedLiteral(e.opcode, evalUnary(e.opcode, v.value.value));
        return lit === null ? e : _after(v.stmts, makeConst(lit));
      }
      const lit = foldedLiteral(e.opcode, evalUnary(e.opcode, e.value.value));
      return lit === null ? e : makeConst(lit);
    }

    case ExpressionKind.Binary: {
      if (e.left.kind !== ExpressionKind.Const || e.right.kind !== ExpressionKind.Const) {
        const l = _settled(e.left);
        const r = l === undefined ? undefined : _settled(e.right);
        if (l === undefined || r === undefined) return e;
        const lit = foldedLiteral(e.opcode, evalBinary(e.opcode, l.value.value, r.value.value));
        return lit === null ? e : _after([...l.stmts, ...r.stmts], makeConst(lit));
      }
      const lit = foldedLiteral(e.opcode, evalBinary(e.opcode, e.left.value, e.right.value));
      return lit === null ? e : makeConst(lit);
    }

    case ExpressionKind.If: {
      if (e.condition.kind !== ExpressionKind.Const) {
        // A condition known behind local writes: the writes first, then the arm it takes.
        const c = _settled(e.condition);
        if (c === undefined) return e;
        const folded = _precompute({ ...e, condition: c.value }, constants);
        return makeBlock([...c.stmts, folded], null, e.type as BlockResult);
      }
      const taken = _condition(e.condition);
      if (taken === undefined) return e;
      const arm: RegionExpr | null = taken ? e.ifTrue : e.ifFalse;
      const type = e.type as BlockResult;
      if (arm === null) return makeNop(); // no else: a `none` if, nothing runs
      // A branch to the `if`'s label leaves the arm: keep the label on a block.
      // Unreferenced labels are RemoveUnusedNames' to drop.
      if (e.label !== '') return blockOf(arm, type, e.label);
      return arm.children.length === 0 ? makeNop() : asStatement(arm, type);
    }

    case ExpressionKind.Select: {
      const taken = _condition(e.condition);
      if (taken === undefined) return e;
      const [kept, other] = taken ? [e.val1, e.val2] : [e.val2, e.val1];
      // Both operands were evaluated, in order; the one not picked may go only
      // when it does nothing — no effect, no trap.
      return _removable(other) ? kept : e;
    }

    case ExpressionKind.Break: {
      if (e.condition === undefined) return e;
      const taken = _condition(e.condition);
      if (taken === undefined) return e;
      if (taken) return makeBreak(labelName(e.target), undefined, e.values);
      // Not taken: its values fall through, which is all a `br_if` leaves.
      if (e.values.length === 0) return makeNop();
      return e.values.length === 1 ? e.values[0]! : e;
    }

    case ExpressionKind.Switch: {
      const i = _index(e.condition);
      if (i === undefined) return e;
      const target = i < e.targets.length ? e.targets[i]! : e.defaultTarget;
      return makeBreak(labelName(target), undefined, e.values);
    }

    default:
      return e;
  }
}
