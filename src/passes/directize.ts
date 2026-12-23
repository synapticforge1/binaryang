// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/Directize.cpp
// Copyright 2019 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/directize
 *
 * Directize (open-work 31, step 36): a `call_indirect` whose slot is a constant, in a table whose
 * contents are known, becomes the direct `call` of the function in that slot, or the trap the
 * call would be (a slot past the end, an empty slot, a function of another type). The passes
 * after it can then inline the call, and the table may go (RemoveUnusedModuleElements).
 *
 * A table's contents are known, as upstream decides it, when the table is defined here, neither
 * imported nor exported, no instruction changes it (`table.set / grow / fill / copy / init`), it
 * has no initializer of its own, and every active segment into it has a constant offset and fits
 * (else the module fails to instantiate and nothing here runs). A slot holds the function a
 * segment's `ref.func` puts there; a slot set by anything else is not known.
 *
 * Narrower than upstream: only in a module whose types are all plain function types (no struct or
 * array, no supertype, no open `sub`, no rec group of several). There, two signatures are the same
 * type exactly when they are equal, so a mismatch is a trap and a match a call; with GC types,
 * structurally equal function types can still be distinct. Not built: upstream's
 * `call_indirect` of a `select` of two constant slots, as an `if` of two calls.
 *
 * Reference: `WebAssembly/binaryen/src/passes/Directize.cpp`
 *
 * @license Apache-2.0
 */

import {
  type Expression,
  ExpressionKind,
  makeCall,
  makeDrop,
  makeUnreachable,
  typeOf,
} from '../ir/expressions.ts';
import type { WasmModule } from '../ir/module.ts';
import { type FuncSignature, requireName, type Var, varName } from '../ir/ir.ts';
import { ExternalKind } from '../core/binary.ts';
import { Type } from '../core/types.ts';
import { None } from '../ir/types.ts';
import { slots } from '../ir/derive-types.ts';
import { isRefType } from '../ir/gc-types.ts';
import { mapWithSequences, type Sequence, walkExpression } from '../ir/walk.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';
import { structuralJson } from '../ir/structural-json.ts';

/** Turns a `call_indirect` of a known slot into a direct call or its trap. */
export class DirectizePass implements Pass {
  readonly name = 'Directize';
  readonly description =
    'A call_indirect of a constant slot in a table with known contents becomes a direct call.';
  readonly requiresNonNullableLocalFixups = false;

  run(module: WasmModule, _options: PassOptions): void {
    if (!_plainTypes(module)) return;
    const tables = _knownTables(module);
    if (tables.size === 0) return;
    const sigOf = new Map<string, FuncSignature>();
    for (const imp of module.imports) {
      if (imp.kind === ExternalKind.Func) sigOf.set(imp.func.name, imp.func.sig);
    }
    for (const fn of module.functions) sigOf.set(fn.name, fn.sig);
    const tableName = _tableNames(module);
    for (const fn of module.functions) {
      fn.body = mapWithSequences(fn.body, (e): Expression | Sequence => {
        if (e.kind !== ExpressionKind.CallIndirect) return e;
        const slotsOf = tables.get(tableName(e.table));
        if (slotsOf === undefined) return e;
        const at = _constIndex(e.callee);
        if (at === undefined) return e;
        const entry = at < slotsOf.length ? slotsOf[Number(at)] : null;
        if (entry === undefined) return e; // a slot not known
        const target = entry === null ? undefined : sigOf.get(entry);
        if (entry !== null && target === undefined) return e;
        if (target !== undefined && _sigKey(target) === _sigKey(e.sig)) {
          return makeCall(varName(entry!), e.operands, e.type ?? None, e.isReturn === true);
        }
        // A slot past the end, an empty one, or a function of another type: the call traps,
        // after its operands run. Not where an operand is a stack value or several. 🔧 Nor where
        // either signature names a declared type: `(ref $t1)` and `(ref $t2)` are one type when
        // $t1 and $t2 are equivalent, and the call returns (spec `type-equivalence`, every level).
        if (target !== undefined && (_namesType(target) || _namesType(e.sig))) return e;
        if (e.operands.some((o) => !_droppable(o))) return e;
        return { sequence: [...e.operands.map((o) => makeDrop(o)), makeUnreachable()] };
      });
    }
  }
}

registerPass(DirectizePass);

const _sigKey = (s: FuncSignature): string => structuralJson(s);

/** Whether a signature names a declared type (a `(ref $t)`), so its text is not its identity. */
function _namesType(s: FuncSignature): boolean {
  return [...s.params, ...s.results].some((t) => isRefType(t) && t.heapType.kind !== 'abstract');
}

/** Whether an operand may be dropped in place: one value, not taken from the stack. */
function _droppable(o: Expression): boolean {
  if (slots(typeOf(o)).length !== 1) return false;
  let pop = false;
  walkExpression(o, (x) => {
    if (x.kind === ExpressionKind.Pop) pop = true;
  });
  return !pop;
}

/** Every type a plain function type, so equal signatures are the same type (see the module doc). */
function _plainTypes(module: WasmModule): boolean {
  return module.types.every((t) =>
    t.kind === 'func' && (t.sub === undefined || (t.sub.final && t.sub.supertypes.length === 0)) &&
    (t.recGroupSize === undefined || t.recGroupSize <= 1) && t.describes === undefined &&
    t.descriptor === undefined
  );
}

/** A constant slot index, unsigned; `undefined` when the index is not a constant. */
function _constIndex(e: Expression): bigint | undefined {
  if (e.kind !== ExpressionKind.Const) return undefined;
  const c = e.value;
  if (c.type === Type.I32) return BigInt(c.value >>> 0);
  if (c.type === Type.I64) return BigInt.asUintN(64, c.value);
  return undefined;
}

/** A table reference as its name (imported tables first in the index space). */
function _tableNames(module: WasmModule): (v: Var) => string {
  const all = [
    ...module.imports.flatMap((i) => (i.kind === ExternalKind.Table ? [i.table.name] : [])),
    ...module.tables.map((t) => t.name),
  ];
  return (v) => (v.kind === 'name' ? v.name : all[v.value] ?? `\u0000#${v.value}`);
}

/**
 * Each table whose contents are known, as its slots: a function's name, `null` for an empty
 * slot, `undefined` for one a segment fills with something other than a `ref.func`.
 */
function _knownTables(module: WasmModule): Map<string, (string | null | undefined)[]> {
  const tableName = _tableNames(module);
  const out = new Map<string, (string | null | undefined)[]>();
  for (const t of module.tables) {
    if (t.init !== undefined || t.limits.initial > 100_000n) continue;
    out.set(t.name, new Array<string | null | undefined>(Number(t.limits.initial)).fill(null));
  }
  for (const exp of module.exports) {
    if (exp.kind === ExternalKind.Table) out.delete(tableName(exp.var));
  }
  for (const fn of module.functions) {
    walkExpression(fn.body, (x) => {
      switch (x.kind) {
        case ExpressionKind.TableSet:
        case ExpressionKind.TableGrow:
        case ExpressionKind.TableFill:
        case ExpressionKind.TableInit:
          out.delete(tableName(x.table));
          break;
        case ExpressionKind.TableCopy:
          out.delete(tableName(x.destTable));
          break;
      }
    });
  }
  for (const seg of module.elements) {
    if (seg.kind !== 'active') continue;
    const name = tableName(seg.tableVar);
    const table = out.get(name);
    if (table === undefined) continue;
    const children = seg.offset?.children;
    const at = children?.length === 1 ? _constIndex(children[0]!) : undefined;
    if (at === undefined || at + BigInt(seg.elemExprs.length) > BigInt(table.length)) {
      out.delete(name);
      continue;
    }
    seg.elemExprs.forEach((item, i) => {
      const only = item.children.length === 1 ? item.children[0]! : undefined;
      table[Number(at) + i] = only?.kind === ExpressionKind.RefFunc
        ? requireName(only.func, 'ref.func')
        : only?.kind === ExpressionKind.RefNull
        ? null
        : undefined;
    });
  }
  return out;
}
