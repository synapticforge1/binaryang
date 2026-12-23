// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/opt-utils.h (`replaceFunctions`)
// Copyright 2018 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module passes/replace-functions
 *
 * Every reference to a function, pointed at another (upstream's `OptUtils::replaceFunctions`):
 * calls and `ref.func`s in function bodies, global and table initializers and element segments,
 * exports and the start function. The caller removes the functions replaced. Shared by
 * DuplicateFunctionElimination (open-work 31 step 34, where it was written) and
 * DuplicateImportElimination (step 61).
 *
 * @license Apache-2.0
 */

import { type Expression, ExpressionKind, type RegionExpr } from '../ir/expressions.ts';
import type { WasmModule } from '../ir/module.ts';
import type { Var } from '../ir/ir.ts';
import { ExternalKind } from '../core/binary.ts';
import { mapExpression } from '../ir/walk.ts';

/** Points every reference to a function named in `replace` at the function it maps to. */
export function replaceFunctions(module: WasmModule, replace: ReadonlyMap<string, string>): void {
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
}
