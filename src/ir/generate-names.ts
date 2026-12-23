// Ported from WebAssembly/wabt (https://github.com/WebAssembly/wabt)
// Original source: include/wabt/generate-names.h, src/generate-names.cc
// Copyright 2016 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module
 * Generate synthetic names for unnamed WebAssembly entities.
 *
 * The WAT pretty-printer needs names for all functions, globals, locals, etc.
 * When the module has no name section (or a partial one), `generateNames`
 * fills in generated names so the output is readable.
 *
 * Default scheme: `$f0`, `$f1`, … for functions; `$g0`, `$g1`, … for globals;
 * etc. With {@link NameOpts.AlphaNames}, names use the bijective-base-26
 * scheme from the C++ source: `a`, `b`, …, `z`, `aa`, `ba`, …
 */

import { forgetMadeUpNames, recordEveryNameReal } from './made-up-names.ts';
import { Result } from '../core/result.ts';
import { ExternalKind } from '../core/binary.ts';
import type { Expr, Func, Module } from './ir.ts';
import { countImports } from './ir.ts';

// ---------------------------------------------------------------------------
// NameOpts
// ---------------------------------------------------------------------------

/** Bit flags for {@link generateNames}. */
export const NameOpts = {
  /** Default: synthesize numeric names like `$f0` / `$g0`. */
  None: 0,
  /** Use bijective base-26 names (`a`, `b`, …, `z`, `aa`, `ab`, …) instead of numeric. */
  AlphaNames: 1, // was: 1 << 0
} as const;
/** One of {@link NameOpts}'s values. */
export type NameOpts = (typeof NameOpts)[keyof typeof NameOpts];
/** Each member as a type (`NameOpts.None`), as when NameOpts was an `enum`. */
export declare namespace NameOpts {
  type None = typeof NameOpts.None;
  type AlphaNames = typeof NameOpts.AlphaNames;
}

// ---------------------------------------------------------------------------
// generateNames — entry point
// ---------------------------------------------------------------------------

/**
 * Walk a {@link Module} and fill every unnamed entity (func, global, table,
 * memory, tag, local, type, segment) with a synthetic name like `$f0`,
 * `$g0`, `$l0`, … so the WAT writer can emit human-readable text.
 */
export function generateNames(module: Module, opts: NameOpts = NameOpts.None): Result {
  // A name a reader MADE UP is no name (owner decision 4; M7c3b b1b): clear
  // those first, so upstream's `$f0` scheme fills them, and record every name
  // real afterwards — they are all the output's now.
  const listed = forgetMadeUpNames(module);
  const namer = new NameGenerator(module, opts);
  namer.run();
  recordEveryNameReal(module, listed);
  return Result.Ok;
}

// ---------------------------------------------------------------------------
// indexToAlphaName — bijective base-26 (matches C++ IndexToAlphaName)
// ---------------------------------------------------------------------------

/**
 * Encode a non-negative integer as a bijective base-26 string (`0 → a`,
 * `25 → z`, `26 → aa`, `27 → ab`, …). Matches upstream wabt's
 * `IndexToAlphaName`.
 */
export function indexToAlphaName(index: number): string {
  let s = '';
  do {
    s += String.fromCharCode(97 + (index % 26));
    index = Math.floor(index / 26);
  } while (index-- > 0);
  return s;
}

// ---------------------------------------------------------------------------
// NameGenerator
// ---------------------------------------------------------------------------

class NameGenerator {
  private readonly module: Module;
  private readonly opts: NameOpts;

  constructor(module: Module, opts: NameOpts) {
    this.module = module;
    this.opts = opts;
  }

  run(): void {
    const m = this.module;

    // Per-namespace sets of names already in use, so a synthetic name never
    // collides with a user-supplied one (e.g. user named func 1 `$f0` while
    // func 0 is unnamed — both would otherwise become `$f0`, a duplicate
    // binding / invalid WAT). Each WAT namespace is independent.
    const used = {
      type: new Set<string>(),
      func: new Set<string>(),
      global: new Set<string>(),
      table: new Set<string>(),
      memory: new Set<string>(),
      tag: new Set<string>(),
      elem: new Set<string>(),
      data: new Set<string>(),
    };
    const seed = (set: Set<string>, name: string | undefined) => {
      if (name) set.add(name);
    };
    for (const t of m.types) seed(used.type, t.name);
    for (const imp of m.imports) {
      if (imp.kind === ExternalKind.Func) seed(used.func, imp.func.name);
      else if (imp.kind === ExternalKind.Global) seed(used.global, imp.global.name);
      else if (imp.kind === ExternalKind.Table) seed(used.table, imp.table.name);
      else if (imp.kind === ExternalKind.Memory) seed(used.memory, imp.memory.name);
      else if (imp.kind === ExternalKind.Tag) seed(used.tag, imp.tag.name);
    }
    for (const f of m.functions) seed(used.func, f.name);
    for (const g of m.globals) seed(used.global, g.name);
    for (const t of m.tables) seed(used.table, t.name);
    for (const mem of m.memories) seed(used.memory, mem.name);
    for (const tag of m.tags) seed(used.tag, tag.name);
    for (const seg of m.elements) seed(used.elem, seg.name);
    for (const seg of m.dataSegments) seed(used.data, seg.name);

    // 🔧 Upstream's ORDER (generate-names.cc `VisitModule`): imports, then exports, give the
    // better names, derived from what the module says — an import `$module.field`, an exported
    // entity its export name — and only what is still unnamed gets an index name below. This
    // gave `$f0` to every one of them, and no param, local or label kind its own prefix
    // (open-work 50, divergence CL6, 2026-10-28).
    this.nameImports(used);
    this.nameExports(used);

    // Types
    for (const [i, t] of m.types.entries()) {
      if (!t.name) t.name = this.uniqueName(used.type, 't', i);
    }

    // Funcs (imports first, then defined — unified index space)
    let funcIdx = 0;
    for (const imp of m.imports) {
      if (imp.kind === ExternalKind.Func) {
        if (!imp.func.name) imp.func.name = this.uniqueName(used.func, 'f', funcIdx);
        funcIdx++;
      }
    }
    const importedFuncs = countImports(m, ExternalKind.Func);
    for (const [i, func] of m.functions.entries()) {
      if (!func.name) {
        func.name = this.uniqueName(used.func, 'f', importedFuncs + i);
      }
    }

    // Globals
    let globalIdx = 0;
    for (const imp of m.imports) {
      if (imp.kind === ExternalKind.Global) {
        if (!imp.global.name) imp.global.name = this.uniqueName(used.global, 'g', globalIdx);
        globalIdx++;
      }
    }
    const importedGlobals = countImports(m, ExternalKind.Global);
    for (const [i, g] of m.globals.entries()) {
      if (!g.name) {
        g.name = this.uniqueName(used.global, 'g', importedGlobals + i);
      }
    }

    // Tables
    let tableIdx = 0;
    for (const imp of m.imports) {
      if (imp.kind === ExternalKind.Table) {
        if (!imp.table.name) imp.table.name = this.uniqueName(used.table, 'T', tableIdx);
        tableIdx++;
      }
    }
    const importedTables = countImports(m, ExternalKind.Table);
    for (const [i, t] of m.tables.entries()) {
      if (!t.name) {
        t.name = this.uniqueName(used.table, 'T', importedTables + i);
      }
    }

    // Memories
    let memIdx = 0;
    for (const imp of m.imports) {
      if (imp.kind === ExternalKind.Memory) {
        if (!imp.memory.name) imp.memory.name = this.uniqueName(used.memory, 'M', memIdx);
        memIdx++;
      }
    }
    const importedMemories = countImports(m, ExternalKind.Memory);
    for (const [i, mem] of m.memories.entries()) {
      if (!mem.name) {
        mem.name = this.uniqueName(used.memory, 'M', importedMemories + i);
      }
    }

    // Tags
    let tagIdx = 0;
    for (const imp of m.imports) {
      if (imp.kind === ExternalKind.Tag) {
        if (!imp.tag.name) imp.tag.name = this.uniqueName(used.tag, 'e', tagIdx);
        tagIdx++;
      }
    }
    const importedTags = countImports(m, ExternalKind.Tag);
    for (const [i, tag] of m.tags.entries()) {
      if (!tag.name) {
        tag.name = this.uniqueName(used.tag, 'e', importedTags + i);
      }
    }

    // Segments
    for (const [i, seg] of m.elements.entries()) {
      if (!seg.name) seg.name = this.uniqueName(used.elem, 'e', i);
    }
    for (const [i, seg] of m.dataSegments.entries()) {
      if (!seg.name) seg.name = this.uniqueName(used.data, 'd', i);
    }

    // Labels within function bodies
    const allFuncs: Func[] = [];
    for (const imp of m.imports) {
      if (imp.kind === ExternalKind.Func) allFuncs.push(imp.func);
    }
    for (const func of m.functions) allFuncs.push(func);

    for (const func of m.functions) this.nameLocals(func);
    for (const func of allFuncs) {
      this.generateLabelNames(func.body.children);
    }
  }

  /** `$module.field` for each unnamed imported entity, disambiguated `_1`, `_2`, … as upstream. */
  private nameImports(used: Record<string, Set<string>>): void {
    for (const imp of this.module.imports) {
      const [set, item] = imp.kind === ExternalKind.Func
        ? [used['func']!, imp.func]
        : imp.kind === ExternalKind.Global
        ? [used['global']!, imp.global]
        : imp.kind === ExternalKind.Table
        ? [used['table']!, imp.table]
        : imp.kind === ExternalKind.Memory
        ? [used['memory']!, imp.memory]
        : [used['tag']!, imp.tag];
      if (!item.name) this.useName(set, item, `${imp.module}.${imp.field}`);
    }
  }

  /** The export's name for each unnamed exported entity — the first export, as upstream. */
  private nameExports(used: Record<string, Set<string>>): void {
    const m = this.module;
    const pick = <T>(
      kind: ExternalKind,
      defined: T[],
      ofImport: (i: (typeof m.imports)[number]) => T | undefined,
    ) => {
      const imported = m.imports.filter((i) => i.kind === kind).map((i) => ofImport(i)!);
      return [...imported, ...defined];
    };
    const spaces: Record<number, [Set<string>, { name?: string }[]]> = {
      [ExternalKind.Func]: [
        used['func']!,
        pick(
          ExternalKind.Func,
          m.functions,
          (i) => i.kind === ExternalKind.Func ? i.func : undefined,
        ),
      ],
      [ExternalKind.Global]: [
        used['global']!,
        pick(
          ExternalKind.Global,
          m.globals,
          (i) => i.kind === ExternalKind.Global ? i.global : undefined,
        ),
      ],
      [ExternalKind.Table]: [
        used['table']!,
        pick(
          ExternalKind.Table,
          m.tables,
          (i) => i.kind === ExternalKind.Table ? i.table : undefined,
        ),
      ],
      [ExternalKind.Memory]: [
        used['memory']!,
        pick(
          ExternalKind.Memory,
          m.memories,
          (i) => i.kind === ExternalKind.Memory ? i.memory : undefined,
        ),
      ],
      [ExternalKind.Tag]: [
        used['tag']!,
        pick(ExternalKind.Tag, m.tags, (i) => i.kind === ExternalKind.Tag ? i.tag : undefined),
      ],
    };
    for (const exp of m.exports) {
      if (exp.var.kind !== 'index') continue; // a name already names it
      const [set, items] = spaces[exp.kind]!;
      const item = items[exp.var.value];
      if (item !== undefined && !item.name) this.useName(set, item, exp.name);
    }
  }

  /** `$p<i>` for an unnamed param, `$l<i>` for an unnamed local, as upstream. */
  private nameLocals(func: Func): void {
    const taken = new Set(func.locals.flatMap((l) => (l.name ? [l.name] : [])));
    const params = func.sig.params.length;
    for (const [i, local] of func.locals.entries()) {
      if (!local.name) local.name = this.uniqueName(taken, i < params ? 'p' : 'l', i);
    }
  }

  /**
   * `$<text>` for `item`, disambiguated against `used` — upstream's `MaybeUseAndBindName`. An
   * empty text gives no name (a bare `$` is no identifier), and the index pass names it.
   */
  private useName(used: Set<string>, item: { name?: string }, text: string): void {
    if (text === '') return;
    const base = `$${text}`;
    // Names only join `used`, so the suffixes below the last one given are still taken. 🔧 Each
    // began at `_1` again: 20,000 imports of one name took 41 s (the 4.3.0 review).
    let next = this.nextSuffix.get(used);
    if (next === undefined) this.nextSuffix.set(used, next = new Map());
    let name = base;
    let n = next.get(base) ?? 1;
    for (; used.has(name); n++) name = `${base}_${n}`;
    if (name !== base) next.set(base, n);
    used.add(name);
    item.name = name;
  }
  private readonly nextSuffix = new WeakMap<Set<string>, Map<string, number>>();

  private generateLabelNames(exprs: readonly Expr[]): void {
    // What is left to name, the next at the end: a node, or one whose entry values are done.
    const left: { e: Expr; entered: boolean }[] = [];
    const later = (list: readonly Expr[]): void => {
      for (let i = list.length - 1; i >= 0; i--) left.push({ e: list[i]!, entered: false });
    };
    later(exprs);
    let count = 0;
    while (left.length > 0) {
      const { e, entered } = left.pop()!;
      // A carrier's entry values come first in the text, and were its preceding
      // siblings before S6 step 5 stage (c1) moved them into the node — so a
      // block among them is named, and numbered, before the carrier.
      if (!entered && 'params' in e && e.params !== undefined) {
        left.push({ e, entered: true });
        later(e.params.values);
        continue;
      }
      // Each kind its own prefix, one counter per function, as upstream: `$B` block, `$L` loop,
      // `$I` if, `$T` try and try_table (every one was `$B`).
      switch (e.kind) {
        case 'block':
        case 'loop': {
          const prefix = e.kind === 'block' ? 'B' : 'L';
          if (!e.label) (e as { label: string }).label = this.make(prefix, count++);
          later(e.kind === 'block' ? e.children : e.body.children);
          break;
        }
        case 'if': {
          if (!e.label) (e as { label: string }).label = this.make('I', count++);
          later(e.ifFalse?.children ?? []);
          later(e.ifTrue.children);
          break;
        }
        case 'try':
        case 'try_table': {
          if (!e.label) (e as { label: string }).label = this.make('T', count++);
          later(e.body.children);
          break;
        }
      }
    }
  }

  /**
   * Generate a synthetic name and disambiguate it against `used` (names already
   * taken in that namespace), appending `_1`, `_2`, … until unique. Records the
   * result in `used`.
   */
  private uniqueName(used: Set<string>, prefix: string, index: number): string {
    const base = this.make(prefix, index);
    let name = base;
    let n = 1;
    while (used.has(name)) name = `${base}_${n++}`;
    used.add(name);
    return name;
  }

  private make(prefix: string, index: number): string {
    // Synthetic names MUST carry the leading `$`: the binary reader and WAT
    // parser store names WITH it, and the WAT writer emits them verbatim
    // ("s must begin with '$'"). Emitting `f0` instead of `$f0` produced
    // invalid WAT that failed to round-trip through wat2wasm. Include the
    // per-namespace `prefix` in alpha mode too, so a func and a global at the
    // same index don't both collapse to `$a`.
    // Alpha names as upstream: `_` between prefix and letters (`$f_a`), and NO prefix for a param
    // or local (`$a`).
    if (this.opts & NameOpts.AlphaNames) {
      const letters = indexToAlphaName(index);
      return prefix === 'p' || prefix === 'l' ? `$${letters}` : `$${prefix}_${letters}`;
    }
    return `$${prefix}${index}`;
  }
}
