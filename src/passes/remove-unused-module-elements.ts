// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/RemoveUnusedModuleElements.cpp
// Copyright 2016 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/remove-unused-module-elements
 *
 * RemoveUnusedModuleElements pass — global dead-code elimination.
 *
 * Removes function definitions and global variable definitions that are
 * provably unreachable from the module's public interface (exports and
 * element segments). Imported globals are never removed; an imported function
 * goes when nothing references it, as upstream's pass removes it.
 *
 * **Reachability algorithm**:
 * 1. Seed the live set with all functions referenced by exports (kind
 *    `"function"`) and by element segments (indirect-call tables).
 * 2. Repeat until fixed point: for each live function, walk its body
 *    and add any directly called function names to the live set.
 * 3. Remove all non-imported functions not in the live set.
 * 4. Collect all global names referenced by live functions and global
 *    initialisers; remove non-imported globals not in that set.
 * 5. Remove exports that refer to removed functions or globals.
 *
 * **Tables only this module can see** (open-work 30, step 3; upstream's
 * "referenced but not used"): a function that sits in an active element
 * segment of a table that is neither imported nor exported, and that no
 * instruction reads or changes (`table.get / set / grow / fill / copy / init`),
 * can only ever be called by a `call_indirect` on that table with ITS
 * signature (the engine checks it). If no live code makes such a call, the
 * function keeps its slot — the segment and every other index stay as they
 * are — but its body becomes `unreachable`, and what only it called or read
 * goes. Zig fills its vtables this way: `Io.Writer.unimplementedSendFile`,
 * `heap.BrkAllocator.remap`. Not when any type declares a supertype (a
 * `call_indirect` of a supertype could reach a subtype's function).
 *
 * **Limitations**: functions in the segments of any other table are kept
 * unconditionally (they are potential indirect-call targets). Dynamic
 * global access patterns introduced by host imports are assumed to be
 * visible and are not analysed.
 *
 * Reference: `WebAssembly/binaryen/src/passes/RemoveUnusedModuleElements.cpp`
 *
 * @license Apache-2.0
 */

import { type Expression, ExpressionKind, makeRegion, makeUnreachable } from '../ir/expressions.ts';
import { elemFuncNames, type WasmModule } from '../ir/module.ts';
import type { FuncSignature, Var } from '../ir/ir.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';
import { walkExpression } from '../ir/walk.ts';
import { deepEffects } from '../ir/effects.ts';
import { requireName } from '../ir/ir.ts';
import { ExternalKind } from '../core/binary.ts';
import { Type } from '../core/types.ts';
import { structuralJson } from '../ir/structural-json.ts';

// ---------------------------------------------------------------------------
// Pass class
// ---------------------------------------------------------------------------

/** Removes unreachable functions and globals from the module. */
export class RemoveUnusedModuleElementsPass implements Pass {
  readonly name = 'RemoveUnusedModuleElements';
  readonly description =
    'Removes functions and globals not reachable from exports or element segments.';
  readonly requiresNonNullableLocalFixups = false;

  run(module: WasmModule, _options: PassOptions): void {
    _removeUnused(module);
  }
}

registerPass(RemoveUnusedModuleElementsPass);

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

function _removeUnused(module: WasmModule): void {
  // Imported FUNCTIONS need no set of their own. Only definitions are ever
  // pruned (`module.functions`), and the walk looks a name up among
  // definitions, so an imported callee is simply not found and not walked.
  // An `importedFuncs` set used to guard both; an M4 mutant emptying it
  // changed nothing (EQUIVALENT), and it was deleted in the scheduled cleanup,
  // measured to move no optimizer output. Its one other use kept a DEFINITION
  // that shared an import's name — in no well-formed module: function names are
  // unique across the index space (the decoder names by index and renames a
  // duplicate from a name section; WAT rejects a duplicate `$name`). Over the
  // corpora the only such module was the spec's `func.74`, an
  // `assert_malformed` "duplicate func".
  const importedGlobals = new Set<string>(
    module.imports
      .filter((imp) => imp.kind === ExternalKind.Global)
      .map((imp) => imp.global.name),
  );

  // Index local function definitions for quick lookup
  const funcMap = new Map(module.functions.map((f) => [f.name, f]));

  // --- Step 1: seed with exported functions ---
  const liveFuncs = new Set<string>();

  for (const exp of module.exports) {
    if (exp.kind === ExternalKind.Func) liveFuncs.add(requireName(exp.var, 'export'));
  }

  // Functions referenced in element segments (indirect-call targets): live,
  // unless the table is one only this module can see — then only a matching
  // `call_indirect` makes them live (step 2, `reachIndirect`).
  const tableName = _tableNames(module);
  const closed = _closedTables(module);
  const closedTableFuncs = new Map<string, string[]>();
  const tableOnly = new Set<string>();
  for (const seg of module.elements) {
    const table = seg.kind === 'active' ? tableName(seg.tableVar) : '';
    for (const name of elemFuncNames(seg)) {
      if (closed.has(table)) {
        closedTableFuncs.set(table, [...(closedTableFuncs.get(table) ?? []), name]);
        tableOnly.add(name);
      } else liveFuncs.add(name);
    }
  }
  for (const name of liveFuncs) tableOnly.delete(name);

  // The start function runs at instantiation, so it is a reachability root
  // exactly like an export. Without this seed a start function that nothing
  // else references is pruned here, and the encoder then fails to resolve
  // `mod.start` — or, worse, the module instantiates without ever running it.
  if (module.start !== undefined) liveFuncs.add(requireName(module.start, 'start'));

  // --- Step 2: fixed-point reachability walk ---
  const queue = [...liveFuncs];
  // A `call_indirect` on a closed table reaches the functions there of its
  // signature, whatever slot it names.
  const seenIndirect = new Set<string>();
  const reachIndirect = (tableVar: Var, sig: FuncSignature): void => {
    const table = tableName(tableVar);
    const key = `${table}\u0000${_sigKey(sig)}`;
    if (seenIndirect.has(key)) return;
    seenIndirect.add(key);
    for (const name of closedTableFuncs.get(table) ?? []) {
      const fn = funcMap.get(name);
      // An imported function in the table: always kept, nothing to empty.
      if (fn !== undefined && _sigKey(fn.sig) !== _sigKey(sig)) continue;
      if (liveFuncs.has(name)) continue;
      liveFuncs.add(name);
      queue.push(name);
    }
  };
  // A `ref.func` in a global's or a table's initializer is a root too: the
  // value exists from instantiation, and what reads it is not ours to see.
  for (const g of module.globals) {
    if (g.init) _collectCallTargets(g.init, liveFuncs, queue, reachIndirect);
  }
  for (const t of module.tables) {
    if (t.init) _collectCallTargets(t.init, liveFuncs, queue, reachIndirect);
  }
  while (queue.length > 0) {
    const name = queue.pop()!;
    const fn = funcMap.get(name);
    if (!fn) continue; // imported or unknown
    _collectCallTargets(fn.body, liveFuncs, queue, reachIndirect);
  }
  // A closed table nothing live names at all — no `call_indirect`, no `table.size` — goes, with
  // its active segments, as upstream's pass removes it (open-work 31, step 35): Zig and
  // AssemblyScript leave a one-slot table whose only function traps. Only when no segment of it
  // can trap at instantiation (a constant offset, every element in its initial size), and only
  // tables after every table kept, so no index reference shifts.
  const unused = _unusedTables(module, closed, liveFuncs, funcMap, tableName);
  if (unused.size > 0) {
    module.tables = module.tables.filter((t) => !unused.has(t.name));
    module.elements = module.elements.filter(
      (seg) => seg.kind !== 'active' || !unused.has(tableName(seg.tableVar)),
    );
    const held = new Set<string>();
    for (const seg of module.elements) for (const name of elemFuncNames(seg)) held.add(name);
    for (const name of tableOnly) if (!held.has(name)) tableOnly.delete(name);
  }

  // A function only a closed table holds, that no call can reach: its slot
  // stays (so every index means what it did), its body traps, and what only
  // it called or read is no longer kept for it.
  for (const name of tableOnly) {
    const fn = funcMap.get(name);
    if (fn === undefined || liveFuncs.has(name)) continue;
    fn.body = makeRegion([makeUnreachable()]);
    // `locals` is every local, the parameters first: the parameters stay.
    fn.locals = fn.locals.slice(0, fn.sig.params.length);
  }
  const kept = new Set([...liveFuncs, ...tableOnly]);

  // --- Step 3: collect referenced globals (from live functions + global inits) ---
  const liveGlobals = new Set<string>();

  // Globals referenced by live functions
  for (const [name, fn] of funcMap) {
    if (liveFuncs.has(name)) _collectGlobalRefs(fn.body, liveGlobals);
  }

  // Globals referenced by other global initialisers (globals can depend on each other)
  for (const global of module.globals) {
    if (importedGlobals.has(global.name) || global.init === undefined) continue;
    _collectGlobalRefs(global.init, liveGlobals);
  }

  // A global whose initializer can TRAP stays: the trap is the instance failing to instantiate
  // (`struct.new_desc` with a null descriptor, custom descriptors), and removing the global would
  // let a module the spec says is uninstantiable instantiate (spec testsuite
  // `proposals/custom-descriptors/struct_new_desc.wast`, the three `assert_trap (module …)`).
  // Upstream's pass keeps it too.
  for (const global of module.globals) {
    if (importedGlobals.has(global.name) || global.init === undefined) continue;
    if (deepEffects(global.init).trap) liveGlobals.add(global.name);
  }

  // Globals read by the module's other constant expressions. 🔧 Missing: an
  // element segment at `(global.get $g2)` kept its offset while `$g2` was
  // removed, and the encoder refused the module ("unresolved global.get
  // reference") — `spec/global/global.50.wasm`, every level, both routes.
  for (const seg of module.elements) {
    if (seg.offset) _collectGlobalRefs(seg.offset, liveGlobals);
    for (const item of seg.elemExprs) _collectGlobalRefs(item, liveGlobals);
  }
  for (const seg of module.dataSegments) {
    if (seg.offset) _collectGlobalRefs(seg.offset, liveGlobals);
  }
  for (const t of module.tables) if (t.init) _collectGlobalRefs(t.init, liveGlobals);

  // Always keep globals that are exported
  for (const exp of module.exports) {
    if (exp.kind === ExternalKind.Global) liveGlobals.add(requireName(exp.var, 'export'));
  }

  // --- Step 4: prune non-live, non-imported definitions ---
  const removedFuncs = new Set<string>();
  module.functions = module.functions.filter((fn) => {
    if (kept.has(fn.name)) return true;
    removedFuncs.add(fn.name);
    return false;
  });

  // An imported function nothing references goes too, as upstream's pass removes it (open-work 31
  // step 26): every reference — an export, the start function, an element segment, a call or
  // `ref.func` in live code or in an initializer — made it live above. The instance then asks
  // the host for one import fewer; an import object that still supplies it is unaffected.
  module.imports = module.imports.filter(
    (imp) => imp.kind !== ExternalKind.Func || kept.has(imp.func.name),
  );

  module.globals = module.globals.filter(
    (g) => importedGlobals.has(g.name) || liveGlobals.has(g.name),
  );

  // --- Step 5: prune exports pointing to removed functions/globals ---
  module.exports = module.exports.filter((exp) => {
    if (exp.kind === ExternalKind.Func) return !removedFuncs.has(requireName(exp.var, 'export'));
    return true;
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The instructions that name a table, and the fields they name it in. */
const TABLE_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  [ExpressionKind.CallIndirect, ['table']],
  [ExpressionKind.TableGet, ['table']],
  [ExpressionKind.TableSet, ['table']],
  [ExpressionKind.TableSize, ['table']],
  [ExpressionKind.TableGrow, ['table']],
  [ExpressionKind.TableFill, ['table']],
  [ExpressionKind.TableInit, ['table']],
  [ExpressionKind.TableCopy, ['destTable', 'sourceTable']],
]);

/**
 * The closed tables that may go (see the caller): named by no instruction of a live function,
 * every active segment into them unable to trap, and all of them after every table kept.
 */
function _unusedTables(
  module: WasmModule,
  closed: ReadonlySet<string>,
  liveFuncs: ReadonlySet<string>,
  funcMap: ReadonlyMap<string, { body: Expression }>,
  tableName: (v: Var) => string,
): Set<string> {
  const candidates = new Set([...closed].filter((name) => {
    const t = module.tables.find((x) => x.name === name);
    return t !== undefined && t.init === undefined;
  }));
  if (candidates.size === 0) return candidates;
  for (const name of liveFuncs) {
    const fn = funcMap.get(name);
    if (fn === undefined) continue;
    walkExpression(fn.body, (e) => {
      const fields = TABLE_FIELDS.get(e.kind);
      if (fields === undefined) return;
      for (const f of fields) {
        candidates.delete(tableName((e as unknown as Record<string, Var>)[f]!));
      }
    });
  }
  for (const seg of module.elements) {
    if (seg.kind !== 'active') continue;
    const table = tableName(seg.tableVar);
    if (!candidates.has(table)) continue;
    const t = module.tables.find((x) => x.name === table)!;
    const offset = seg.offset?.children;
    const c = offset?.length === 1 && offset[0]!.kind === ExpressionKind.Const
      ? offset[0]!.value
      : undefined;
    const at = c === undefined
      ? undefined
      : c.type === Type.I32
      ? BigInt(c.value >>> 0)
      : c.type === Type.I64
      ? BigInt.asUintN(64, c.value)
      : undefined;
    if (at === undefined || at + BigInt(seg.elemExprs.length) > t.limits.initial) {
      candidates.delete(table);
    }
  }
  // Only a run of tables at the END: removing one before a kept table would shift its index.
  for (let i = module.tables.length - 1; i >= 0; i--) {
    if (!candidates.has(module.tables[i]!.name)) {
      for (const t of module.tables.slice(0, i)) candidates.delete(t.name);
      break;
    }
  }
  if (candidates.size === 0) return candidates;
  // 🔧 Their segments go too, and segments are numbered: `table.init`, `elem.drop` and
  // `array.new_elem` / `array.init_elem` name one by index. So the segments removed must all
  // come after every segment kept, and none may be named by any instruction (an `elem.drop` of
  // an active segment is valid). Else nothing goes: the spec's `table_init.11` and
  // `table_init64.14` were invalid at every level ("invalid element segment index: 2").
  const goes = (i: number): boolean => {
    const seg = module.elements[i]!;
    return seg.kind === 'active' && candidates.has(tableName(seg.tableVar));
  };
  const named = new Set<number>();
  const segmentIndex = (v: Var): number =>
    v.kind === 'index'
      ? v.value
      : module.elements.findIndex((s) => s.name === requireName(v, 'element segment'));
  for (const fn of module.functions) {
    walkExpression(fn.body, (e) => {
      const field = SEGMENT_FIELD.get(e.kind);
      if (field !== undefined) {
        named.add(segmentIndex((e as unknown as Record<string, Var>)[field]!));
      }
    });
  }
  let suffix = true;
  let seenKept = false;
  for (let i = module.elements.length - 1; i >= 0; i--) {
    if (goes(i)) {
      if (seenKept || named.has(i)) suffix = false;
    } else seenKept = true;
  }
  if (!suffix) candidates.clear();
  if (candidates.size === 0) return candidates;
  // 🔧 A segment is also a function's DECLARATION, which a `ref.func` in code needs: removed, the
  // module was invalid ("undeclared reference to function"; spec `type-equivalence.7` at -O1,
  // once Directize left its table unused). Nothing goes while a `ref.func` names a function only
  // these segments hold.
  const declaredElsewhere = new Set<string>();
  const removedHold = new Set<string>();
  module.elements.forEach((seg, i) => {
    for (const name of elemFuncNames(seg)) (goes(i) ? removedHold : declaredElsewhere).add(name);
  });
  const refNamed = (e: Expression): boolean => {
    let found = false;
    walkExpression(e, (x) => {
      if (x.kind === ExpressionKind.RefFunc && x.func.kind === 'name') {
        const n = x.func.name;
        if (removedHold.has(n) && !declaredElsewhere.has(n)) found = true;
      }
    });
    return found;
  };
  if (
    module.functions.some((fn) => refNamed(fn.body)) ||
    module.globals.some((g) => g.init !== undefined && refNamed(g.init)) ||
    module.tables.some((t) => t.init !== undefined && refNamed(t.init))
  ) candidates.clear();
  return candidates;
}

/** The instructions that name an element segment, and the field they name it in. */
const SEGMENT_FIELD: ReadonlyMap<string, string> = new Map([
  [ExpressionKind.TableInit, 'segment'],
  [ExpressionKind.ElemDrop, 'segment'],
  [ExpressionKind.ArrayNewElem, 'elemVar'],
  [ExpressionKind.ArrayInitElem, 'segment'],
]);

function _collectCallTargets(
  expr: Expression,
  live: Set<string>,
  queue: string[],
  reachIndirect: (table: Var, sig: FuncSignature) => void,
): void {
  // A newly live name is queued; the queue skips one with no definition (an
  // import), so imports need no check here.
  const reach = (target: string): void => {
    if (live.has(target)) return;
    live.add(target);
    queue.push(target);
  };
  walkExpression(expr, (e) => {
    // The liveness sets are keyed by NAME, so the reference is read as one.
    // This pass runs before any index resolution; an index-form target here
    // would mean the module was built by a path that skipped naming, which
    // requireName says rather than silently missing the entity.
    if (e.kind === ExpressionKind.Call) reach(requireName(e.func, 'call target'));
    if (e.kind === ExpressionKind.RefFunc) reach(requireName(e.func, 'ref.func'));
    if (e.kind === ExpressionKind.CallIndirect) {
      reachIndirect(e.table, e.sig);
    }
  });
}

/**
 * A table reference, by name or by INDEX (instructions may hold either; imported
 * tables first in the index space), as the table's name. An index past the end
 * gives a key no table has, so whatever it names counts as visible.
 */
function _tableNames(module: WasmModule): (v: Var) => string {
  const all = [
    ...module.imports.flatMap((i) => (i.kind === ExternalKind.Table ? [i.table.name] : [])),
    ...module.tables.map((t) => t.name),
  ];
  return (v) => (v.kind === 'name' ? v.name : all[v.value] ?? `\u0000#${v.value}`);
}

/** A signature as a string: equal strings for structurally equal signatures. */
const _sigKey = (s: FuncSignature): string => structuralJson(s);

/**
 * The tables only this module can see and that hold their initial contents:
 * defined here, not exported, and no instruction or constant expression reads
 * or changes them. Empty when any type declares a supertype.
 */
function _closedTables(module: WasmModule): Set<string> {
  if (module.types.some((t) => (t.sub?.supertypes.length ?? 0) > 0)) return new Set();
  const tableName = _tableNames(module);
  const closed = new Set(module.tables.map((t) => t.name));
  // Defence only: an imported table is an import, not in `module.tables`, so
  // this changes nothing today (its mutant is equivalent, 2026-10-15). It keeps
  // the rule true if the two lists are ever joined.
  for (const imp of module.imports) {
    if (imp.kind === ExternalKind.Table) closed.delete(imp.table.name);
  }
  for (const exp of module.exports) {
    if (exp.kind === ExternalKind.Table) closed.delete(tableName(exp.var));
  }
  const touched = (e: Expression): void => {
    walkExpression(e, (x) => {
      switch (x.kind) {
        case ExpressionKind.TableGet:
        case ExpressionKind.TableSet:
        case ExpressionKind.TableGrow:
        case ExpressionKind.TableFill:
        case ExpressionKind.TableInit:
          closed.delete(tableName(x.table));
          break;
        case ExpressionKind.TableCopy:
          closed.delete(tableName(x.destTable));
          closed.delete(tableName(x.sourceTable));
          break;
      }
    });
  };
  for (const fn of module.functions) touched(fn.body);
  for (const g of module.globals) if (g.init) touched(g.init);
  return closed;
}

function _collectGlobalRefs(expr: Expression, liveGlobals: Set<string>): void {
  walkExpression(expr, (e) => {
    if (e.kind === ExpressionKind.GlobalGet) liveGlobals.add(requireName(e.var, 'global.get'));
    if (e.kind === ExpressionKind.GlobalSet) liveGlobals.add(requireName(e.var, 'global.set'));
  });
}
