// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/DuplicateImportElimination.cpp
// Copyright 2019 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module passes/duplicate-import-elimination
 *
 * DuplicateImportElimination (open-work 63, group 1; upstream's `duplicate-import-elimination`): a
 * function imported again under the same module and field name, with the same type, is the first
 * import: every reference to it goes to the first ({@link replaceFunctions}), and it is removed.
 * The same import under another type stays (a host may supply both). Only functions, as
 * upstream's ("TODO: non-function imports too").
 *
 * The type is the declared one (`(type $t)`) and the signature, and an `exact` import differs from
 * an inexact one: upstream compares the heap type. Narrower than upstream's: two declared types
 * at different indices that canonicalize to one type are two types here, so such imports stay
 * (never a wrong merge; a binary's own type section is deduplicated by its producers).
 *
 * Upstream runs it in the global post passes, right after the second
 * duplicate-function-elimination, at every level; so does this, in that slot (at -O1 after the
 * Vacuum, at -O2 and above after the inlining rounds): this branch has no
 * duplicate-function-elimination.
 *
 * Reference: `WebAssembly/binaryen/src/passes/DuplicateImportElimination.cpp`
 *
 * @license MIT
 */

import { ExternalKind } from '../core/binary.ts';
import type { WasmModule } from '../ir/module.ts';
import type { Var } from '../ir/ir.ts';
import { structuralJson } from '../ir/structural-json.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';
import { replaceFunctions } from './replace-functions.ts';

/** Removes a function import that repeats an earlier one, pointing its references at it. */
export class DuplicateImportEliminationPass implements Pass {
  readonly name = 'DuplicateImportElimination';
  readonly description =
    'Remove a function import that repeats an earlier one (same module, field and type).';
  // No function body changes but the names its calls use.
  readonly requiresNonNullableLocalFixups = false;

  run(module: WasmModule, _options: PassOptions): void {
    const replace = new Map<string, string>();
    const seen = new Map<string, { name: string; type: string }>();
    for (const imp of module.imports) {
      if (imp.kind !== ExternalKind.Func) continue;
      const f = imp.func;
      const type = structuralJson([
        f.typeVar === undefined ? null : _varKey(f.typeVar),
        f.sig,
        imp.exact === true,
      ]);
      const where = structuralJson([imp.module, imp.field]);
      const first = seen.get(where);
      // "It is ok to import the same thing with multiple types; we can only merge if the types
      // match, of course." A later one of another type becomes the one later imports compare to.
      if (first !== undefined && first.type === type) {
        replace.set(f.name, first.name);
        continue;
      }
      seen.set(where, { name: f.name, type });
    }
    if (replace.size === 0) return;
    module.imports = module.imports.filter(
      (imp) => imp.kind !== ExternalKind.Func || !replace.has(imp.func.name),
    );
    replaceFunctions(module, replace);
  }
}

registerPass(DuplicateImportEliminationPass);

/** A type reference without its source location. */
function _varKey(v: Var): unknown {
  return v.kind === 'name' ? ['name', v.name] : v.kind === 'index' ? ['index', v.value] : v;
}
