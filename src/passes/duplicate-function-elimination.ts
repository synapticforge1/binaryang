// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/DuplicateFunctionElimination.cpp
// Copyright 2015 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/duplicate-function-elimination
 *
 * DuplicateFunctionElimination (open-work 31, step 34): of functions that are the same — the same
 * type, the same locals, the same body — one is kept and every reference to the others, calls,
 * `ref.func`s, table elements, exports and the start function, is pointed at it. Repeated while
 * it finds any: two functions that differ only in calling two functions just merged are the same
 * on the next round.
 *
 * Upstream's rules, kept: defined functions only; the first of a class in module order is kept;
 * as many rounds as there are functions at -O3, -Os and -Oz, ten at -O2, one below. Upstream runs
 * it first among the global pre-passes and again after `inlining-optimizing`, before
 * `merge-similar-functions`; so does this. Bodies compare as `deepKey` gives them (labels by
 * position, locals by index). Not merged here: a function that names a local by name (a name
 * means different slots in different functions), or two whose declared types differ even where
 * their signatures agree (GC types are nominal).
 *
 * Reference: `WebAssembly/binaryen/src/passes/DuplicateFunctionElimination.cpp`
 *
 * @license MIT
 */

import { type Expression, ExpressionKind, makeBlock, type RegionExpr } from '../ir/expressions.ts';
import type { WasmFunction, WasmModule } from '../ir/module.ts';
import type { Var } from '../ir/ir.ts';
import { ExternalKind } from '../core/binary.ts';
import { mapExpression, walkExpression } from '../ir/walk.ts';
import { deepKey } from './code-folding.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';
import { structuralJson } from '../ir/structural-json.ts';

/** Removes functions identical to an earlier one, pointing their references at it. */
export class DuplicateFunctionEliminationPass implements Pass {
  readonly name = 'DuplicateFunctionElimination';
  readonly description =
    'Functions identical to an earlier one are removed and their uses redirected.';
  readonly requiresNonNullableLocalFixups = false;

  run(module: WasmModule, options: PassOptions): void {
    // Upstream's limit: a chain of N duplicates needs N rounds.
    let limit = options.optimizeLevel >= 3 || options.shrinkLevel >= 1
      ? module.functions.length
      : options.optimizeLevel >= 2
      ? 10
      : 1;
    while (limit-- > 0 && _round(module)) { /* again */ }
  }
}

registerPass(DuplicateFunctionEliminationPass);

const _json = (v: unknown): string => structuralJson(v);

/** A kind's small number, for {@link _hash}. */
const _kindCode = new Map<string, number>();

/**
 * Upstream's hash before its equality test: what two functions must share to be the same, cheaply
 * (the type, the locals' types, the body's node kinds in order); `null` for one this pass leaves
 * alone. Only a class of two or more is keyed in full — `deepKey` for every function cost the
 * optimizer 10% on rust-debug.
 */
function _hash(fn: WasmFunction): string | null {
  let byName = false;
  let h = 0;
  let n = 0;
  walkExpression(fn.body, (e) => {
    if (
      (e.kind === ExpressionKind.LocalGet || e.kind === ExpressionKind.LocalSet ||
        e.kind === ExpressionKind.LocalTee) && e.var.kind !== 'index'
    ) byName = true;
    let code = _kindCode.get(e.kind);
    if (code === undefined) _kindCode.set(e.kind, code = _kindCode.size + 1);
    h = (Math.imul(h, 31) + code) | 0;
    n++;
  });
  if (byName) return null;
  const type = fn.typeVar === undefined ? '' : _json(_varKey(fn.typeVar));
  return `${type}|${_json(fn.sig)}|${_json(fn.locals.map((l) => l.type))}|${n}:${h}`;
}

/** The body as `deepKey` gives it: equal for bodies that are the same. */
function _bodyKey(fn: WasmFunction): string {
  // The frame label as a DECLARED one, so a branch to it compares by position: each function's
  // frame has its own name.
  return deepKey(makeBlock((fn.body as RegionExpr).children, fn.bodyFrameLabel ?? null));
}

/** A type reference without its source location. */
function _varKey(v: Var): unknown {
  return v.kind === 'name' ? ['name', v.name] : v.kind === 'index' ? ['index', v.value] : v;
}

/** One round: finds the duplicates, redirects their uses, removes them. Whether any was found. */
function _round(module: WasmModule): boolean {
  const classes = new Map<string, WasmFunction[]>();
  for (const fn of module.functions) {
    const hash = _hash(fn);
    if (hash === null) continue;
    const c = classes.get(hash);
    if (c === undefined) classes.set(hash, [fn]);
    else c.push(fn);
  }
  const replace = new Map<string, string>();
  for (const c of classes.values()) {
    if (c.length < 2) continue;
    // In module order: the first of each body is kept.
    const first = new Map<string, string>();
    for (const fn of c) {
      const key = _bodyKey(fn);
      const kept = first.get(key);
      if (kept === undefined) first.set(key, fn.name);
      else replace.set(fn.name, kept);
    }
  }
  if (replace.size === 0) return false;
  module.functions = module.functions.filter((fn) => !replace.has(fn.name));
  const to = (v: Var): Var => {
    if (v.kind !== 'name') return v;
    const name = replace.get(v.name);
    return name === undefined ? v : { ...v, name };
  };
  const redirect = (e: Expression): Expression => {
    if (e.kind === ExpressionKind.Call || e.kind === ExpressionKind.RefFunc) {
      const v = to(e.func);
      return v === e.func ? e : { ...e, func: v } as Expression;
    }
    return e;
  };
  const inRegion = (r: RegionExpr): RegionExpr => mapExpression(r, redirect) as RegionExpr;
  for (const fn of module.functions) fn.body = inRegion(fn.body);
  for (const g of module.globals) if (g.init !== undefined) g.init = inRegion(g.init);
  for (const t of module.tables) if (t.init !== undefined) t.init = inRegion(t.init);
  for (const seg of module.elements) {
    seg.elemExprs = seg.elemExprs.map(inRegion);
    if (seg.offset !== undefined) seg.offset = inRegion(seg.offset);
  }
  for (const exp of module.exports) if (exp.kind === ExternalKind.Func) exp.var = to(exp.var);
  if (module.start !== undefined) module.start = to(module.start);
  return true;
}
