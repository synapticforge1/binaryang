// Ported from WebAssembly/wabt (https://github.com/WebAssembly/wabt)
// Original source: src/wat-writer.cc, include/wabt/wat-writer.h
// Copyright 2016 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module
 * IR-to-WAT pretty printer.
 *
 * Converts a decoded {@link Module} IR into WebAssembly Text Format (WAT).
 * Output is folded WAT by default (since 1.5.4; {@link WriteWatOptions.fold}); with `fold: false`
 * it is linear — each instruction on its own line, children written before their parent (the
 * stack-machine model).
 *
 * Usage:
 * ```ts
 * const wat = writeWatModule(module);
 * ```
 */

import type {
  BlockParams,
  BlockType,
  Catch,
  Const,
  Custom,
  DataSegment,
  ElemSegment,
  ExplicitNames,
  Export,
  Expr,
  Field,
  Func,
  FuncSignature,
  Global,
  Import,
  Limits,
  Memory,
  Module,
  RegionExpr,
  StorageType,
  Table,
  TableCatch,
  Tag,
  TypeEntry,
  Var,
} from '../ir/ir.ts';
import { ExternalKind } from '../core/binary.ts';
import { placementText } from '../core/custom-placement.ts';
import { isRealName } from '../ir/made-up-names.ts';
import { Type, typeName } from '../core/types.ts';
import {
  blockTypeOf,
  type HeapTypeRef,
  indexOf,
  isRefValueType,
  localNameEntries,
  recGroups,
  type ValueType,
  varIndex,
} from '../ir/ir.ts';
import { printF32Literal, printF64Literal } from '../core/literal.ts';
import { anyOpcodeName, naturalAlignForOpcode, PREFIX_THREADS } from '../core/opcode.ts';
import { LabelType, ModuleContext } from '../ir/ir-util.ts';
import { ExprVisitor } from '../ir/expr-visitor.ts';
import { BARE, type Form, writtenForms } from '../ir/text-form.ts';
import { withEmptyRecGroups } from '../ir/fidelity.ts';
import type { ExprVisitorDelegate } from '../ir/expr-visitor.ts';
import { Result } from '../core/result.ts';
import { pushAll } from '../core/arrays.ts';

// UTF-8 encoder reused for every writeQuotedString call. Stateless, so a
// single module-level instance is safe and avoids reallocating per string.
const TEXT_ENCODER = new TextEncoder();

/**
 * Kinds that wrap a BODY, not operands — the visitor walks their body through
 * the same dispatch, so they never take the operand path of `foldSpec` or the
 * folded-siblings fallback. `block`, `loop`, `if`, `try` and `try_table` fold
 * in `writeFoldedControl` (`try_table` since divergence W11).
 */
const STRUCTURED: ReadonlySet<string> = new Set([
  'block',
  'loop',
  'if',
  'try',
  'try_table',
  'region',
]);

/**
 * One item of a body as it was written (S7, `text-form.ts`): an instruction,
 * bare or folded around the `inner` items written inside its parens; a
 * construct's `arms` are its bodies — `then` and `else`, `do` and each catch.
 */
interface WrittenItem {
  readonly e: Expr;
  readonly folded: boolean;
  readonly inner: WrittenItem[];
  readonly arms: WrittenItem[][];
  /** A code-metadata annotation, not an instruction: always as it is. */
  readonly annotation?: true;
}

// ---------------------------------------------------------------------------
// Public options & entry point
// ---------------------------------------------------------------------------

/** Options for {@link writeWatModule}. */
export interface WriteWatOptions {
  /**
   * Emit folded s-expressions where possible instead of a flat instruction
   * sequence. Default: `true` (folded) — see the 1.5.4 note below.
   *
   * Both spellings assemble to identical bytes — folding is text-layer only —
   * so this changes readability, not the module.
   *
   * Measured on THIS writer's output over the 421-file corpus: folded is
   * **23.6% smaller** and ~9% slower to re-parse. (An earlier note said folded
   * was 28% *larger* and 25% slower — that was measured on upstream wabt's
   * rendering, whose linear form is far more compact than ours. Ours puts one
   * instruction per line, so folding compacts it.)
   *
   * 🔧 Folded became the DEFAULT in 1.5.4. Linear is the form the binary maps
   * onto one-for-one, which is why it held the default — but it is not the form
   * the ecosystem reads, and nothing that consumes folded WAT could consume our
   * output. Linear remains fully supported for inspecting execution order,
   * since it is the stack machine as written.
   *
   * Nodes that cannot be folded fall back to linear individually, so output is
   * mixed rather than uniformly folded — which is what upstream wabt produces
   * too.
   */
  fold?: boolean;
  /**
   * Write each function in the form it was WRITTEN, where the module records
   * one (S7, `text-form.ts`): every instruction bare or folded, and grouped,
   * as in the source — linear stays linear, a mix stays the same mix — even
   * under `fold`. Default: **`true`** — `wat2wasm` → `wasm2wat` transpiles
   * verbatim (owner, 2026-09-19). `false` ignores the record, so `fold` alone
   * decides. A function the module records nothing for — written as the plain
   * nested fold, or from any binary not from our `wat2wasm`, or optimized — is
   * written by `fold` either way.
   */
  asWritten?: boolean;
  /** Emit `(export "name")` inline inside func/global/table/memory declarations. Default: `true`. */
  inlineExport?: boolean;
  /** Emit `(import "m" "f")` inline inside declarations instead of standalone. Default: `false`. */
  inlineImport?: boolean;
  /**
   * Print a branch target by its label's NAME when the label has one, instead
   * of the depth the node carries. Default: `false`.
   *
   * 🔑 Only the CALLER knows whether an index-form target carries a spelling.
   * A label reference reaches this writer as one of two things, and they are
   * indistinguishable here:
   *
   * - decoded from a BINARY, where the format has only depths and the author's
   *   spelling was never in the file. Then the name (N2's, from the `name`
   *   section) is the best text there is, and `wasm2wat` sets this — which is
   *   what `wasm-tools print` does and what makes a round trip say `br $outer`.
   * - parsed from TEXT, where an index means the author WROTE a number.
   *   Printing a name there would rewrite their source, so the compat API's
   *   `toText()` leaves this off.
   *
   * (Since `resolveNames` stopped rewriting labels, those are the only two
   * cases: a name the author wrote arrives as a name and prints as one either
   * way.)
   */
  namedLabelTargets?: boolean;
  /**
   * Print a reference to a function, global, table, memory, tag, type, field
   * or segment by its entity's NAME when the definition prints one, instead
   * of the index the reference carries. Default: `false`.
   *
   * The same split as {@link namedLabelTargets}, and for the same reason: from
   * a BINARY an index is all the format holds, and `call $f` beside a
   * `(func $f …)` is the text upstream `wasm2wat` (its `ApplyNames`) and
   * `wasm-tools print` both write; `wasm2wat` sets this. Parsed from TEXT, an
   * index is what the author wrote, and `toText()` leaves it alone.
   *
   * 🔑 A reference prints a name ONLY when the definition it resolves to prints
   * that same name (the one rule, {@link WatWriter.shown}), and only when no
   * other entity in the same index space prints it too — so a printed name can
   * never re-assemble to a different entity. Anything else keeps its index,
   * which is always correct.
   */
  namedReferences?: boolean;
}

/**
 * The index space a reference resolves in — `writeVar`'s required second
 * argument, so the compiler names every reference site (a new one cannot
 * forget to say what it names). `label` and `local` never print a name here:
 * labels have their own rule (N8), locals theirs (`writeLocalVar`).
 */
type IndexSpace =
  | 'func'
  | 'table'
  | 'memory'
  | 'global'
  | 'tag'
  | 'type'
  | 'elem'
  | 'data'
  | 'label'
  | 'local';

/**
 * Convert a decoded WebAssembly {@link Module} to a WAT string.
 */
export function writeWatModule(module: Module, options: WriteWatOptions = {}): string {
  const writer = new WatWriter(module, options);
  return writer.writeModule();
}

// ---------------------------------------------------------------------------
// Char escape tables
// ---------------------------------------------------------------------------

// Bytes that must be escaped as \XX in WAT string literals.
const IS_CHAR_ESCAPED: Uint8Array = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 32; i++) t[i] = 1; // control chars
  t[0x22] = 1; // "
  t[0x5c] = 1; // backslash
  for (let i = 0x7f; i < 256; i++) t[i] = 1; // non-ASCII
  return t;
})();

// Characters permitted in a WAT identifier ($name) without quoting.
// Matches s_valid_name_chars in wat-writer.cc.
const VALID_NAME_CHARS: Uint8Array = (() => {
  const t = new Uint8Array(256);
  const allow =
    "!#$%&'*+-./:<=>?@\\^_`|~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  for (const c of allow) t[c.charCodeAt(0)] = 1;
  return t;
})();

// ---------------------------------------------------------------------------
// Next-char state (controls spacing between tokens)
// ---------------------------------------------------------------------------

const NC = {
  None: 0,
  Space: 1,
  Newline: 2,
  ForceNewline: 3,
} as const;
/** One of {@link NC}'s values. */
type NC = (typeof NC)[keyof typeof NC];
/** Each member as a type (`NC.None`), as when NC was an `enum`. */
declare namespace NC {
  type None = typeof NC.None;
  type Space = typeof NC.Space;
  type Newline = typeof NC.Newline;
  type ForceNewline = typeof NC.ForceNewline;
}

// ---------------------------------------------------------------------------
// WatWriter
// ---------------------------------------------------------------------------

class WatWriter extends ModuleContext {
  private readonly opts: Required<WriteWatOptions>;

  // Output buffer
  private out: string[] = [];

  // Whitespace control
  private indent = 0;
  private nextChar: NC = NC.None;

  // Per-kind index counters (absolute, across imports + definitions)
  private funcIdx = 0;
  private globalIdx = 0;
  private tableIdx = 0;
  private memoryIdx = 0;
  private typeIdx = 0;
  private tagIdx = 0;
  private dataSegIdx = 0;
  private elemSegIdx = 0;

  // Inline export map: "kind:index" → Export[]
  private readonly exportMap = new Map<string, Export[]>();

  // Name → absolute index map keyed by "kind:name". Built once and used by
  // resolveVarIndex to avoid linearly scanning imports + defs for every
  // name-based Var; the writer touches resolveVarIndex once per export plus
  // once per inline-export check, so the previous O(imports+defs) scan grew
  // quadratic on modules with many exports.
  private readonly nameIndexMap = new Map<string, number>();

  /**
   * The header this carrier WRITES — {@link blockTypeOf}, from the node.
   *
   * 🔧 It read the fidelity table's `blockType`, falling back to the node's. The
   * declared results and the index the header named are both on the node now
   * (S6 step 5, stage (c2)), so there is no second place to consult: the
   * declaration may differ from what the contents derive (c0e134b30), and it
   * has two spellings, an inline type and an index — the node holds both facts.
   */
  private declaredBlockType(e: Parameters<typeof blockTypeOf>[0]): BlockType {
    return blockTypeOf(e);
  }

  constructor(module: Module, opts: WriteWatOptions) {
    super(module);
    this.opts = {
      fold: opts.fold ?? true,
      asWritten: opts.asWritten ?? true,
      inlineExport: opts.inlineExport ?? true,
      inlineImport: opts.inlineImport ?? false,
      namedLabelTargets: opts.namedLabelTargets ?? false,
      namedReferences: opts.namedReferences ?? false,
    };
    this.buildNameIndexMap();
    if (this.opts.namedReferences) this.buildReferenceNames();
  }

  /**
   * index space → (index → the name its DEFINITION prints). Built once, from
   * the same {@link shown} rule the definitions use, so a reference and its
   * target always agree. A name two entities of one space would both print is
   * dropped from the map for BOTH: printing it could re-assemble to the wrong
   * one, and an index is never wrong.
   */
  private readonly referenceNames = new Map<IndexSpace, Map<number, string>>();

  private buildReferenceNames(): void {
    const add = (space: IndexSpace, names: string[]): void => {
      const seen = new Map<string, number>();
      for (const n of names) if (n !== '') seen.set(n, (seen.get(n) ?? 0) + 1);
      const byIndex = new Map<number, string>();
      names.forEach((n, i) => {
        if (n !== '' && seen.get(n) === 1) byIndex.set(i, n);
      });
      this.referenceNames.set(space, byIndex);
    };
    const m = this.module;
    const imported = (kind: ExternalKind): string[] =>
      m.imports.filter((imp) => imp.kind === kind).map((imp) => importItemName(imp));
    add(
      'func',
      [...imported(ExternalKind.Func), ...m.functions.map((f) => f.name)].map((n) =>
        this.shown((r) => r.functions, n)
      ),
    );
    add(
      'global',
      [...imported(ExternalKind.Global), ...m.globals.map((g) => g.name)].map((n) =>
        this.shown((r) => r.globals, n)
      ),
    );
    add(
      'table',
      [...imported(ExternalKind.Table), ...m.tables.map((t) => t.name)].map((n) =>
        this.shown((r) => r.tables, n)
      ),
    );
    add(
      'memory',
      [...imported(ExternalKind.Memory), ...m.memories.map((x) => x.name)].map((n) =>
        this.shown((r) => r.memories, n)
      ),
    );
    add(
      'tag',
      [...imported(ExternalKind.Tag), ...m.tags.map((t) => t.name)].map((n) =>
        this.shown((r) => r.tags, n)
      ),
    );
    add('type', m.types.map((te) => this.shown((r) => r.types, te.name)));
    add('elem', m.elements.map((s) => this.shown((r) => r.elements, s.name)));
    add('data', m.dataSegments.map((s) => this.shown((r) => r.dataSegments, s.name)));
  }

  /** The name a reference to `index` in `space` prints, or `undefined` for the index. */
  private referenceName(space: IndexSpace, index: number): string | undefined {
    return this.referenceNames.get(space)?.get(index);
  }

  private buildNameIndexMap(): void {
    const counts: Partial<Record<ExternalKind, number>> = {};
    const bump = (kind: ExternalKind): number => {
      const n = counts[kind] ?? 0;
      counts[kind] = n + 1;
      return n;
    };
    const record = (kind: ExternalKind, name: string): void => {
      const idx = bump(kind);
      if (name) this.nameIndexMap.set(`${kind}:${name}`, idx);
    };
    for (const imp of this.module.imports) record(imp.kind, importItemName(imp));
    for (const f of this.module.functions) record(ExternalKind.Func, f.name);
    for (const g of this.module.globals) record(ExternalKind.Global, g.name);
    for (const t of this.module.tables) record(ExternalKind.Table, t.name);
    for (const m of this.module.memories) record(ExternalKind.Memory, m.name);
    for (const tg of this.module.tags) record(ExternalKind.Tag, tg.name);
  }

  // -------------------------------------------------------------------------
  // Core emit helpers
  // -------------------------------------------------------------------------

  /**
   * Inside a DECLARATION's constant expression — a global's init, a segment
   * offset, an element item, a table initializer — the whole expression is
   * one line, as `wasm-tools print` writes it in both modes:
   * `(global $g i32 (i32.add (global.get $b) (i32.const 8)))`. While this is
   * above zero a pending newline is written as a space, so the instruction
   * writers need not know where they are. (Upstream wabt breaks such an
   * expression across lines, one instruction per line; the two oracles
   * disagree, and wasm-tools' is the readable one.)
   */
  private oneLine = 0;

  private flushNextChar(): void {
    if (this.nextChar === NC.None) return;
    if (this.nextChar === NC.Space || this.oneLine > 0) {
      this.out.push(' ');
    } else {
      // Newline or ForceNewline
      this.out.push('\n');
      if (this.indent > 0) this.out.push(' '.repeat(this.indent));
    }
    this.nextChar = NC.None;
  }

  private puts(s: string, nc: NC): void {
    this.flushNextChar();
    this.out.push(s);
    this.nextChar = nc;
  }

  private putsSpace(s: string): void {
    this.puts(s, NC.Space);
  }
  private putsNewline(s: string): void {
    this.puts(s, NC.Newline);
  }

  private writef(s: string): void {
    this.flushNextChar();
    this.out.push(s);
    this.nextChar = NC.Space;
  }

  private newline(force: boolean): void {
    if (this.nextChar === NC.ForceNewline) this.flushNextChar();
    this.nextChar = force ? NC.ForceNewline : NC.Newline;
  }

  private open(name: string, nc: NC): void {
    this.puts('(', NC.None);
    this.puts(name, nc);
    this.indent += 2;
  }

  private openSpace(name: string): void {
    this.open(name, NC.Space);
  }

  private close(nc: NC): void {
    if (this.nextChar !== NC.ForceNewline) this.nextChar = NC.None;
    this.indent -= 2;
    this.puts(')', nc);
  }

  private closeNewline(): void {
    this.close(NC.Newline);
  }
  private closeSpace(): void {
    this.close(NC.Space);
  }

  // -------------------------------------------------------------------------
  // Name / identifier emit
  // -------------------------------------------------------------------------

  /**
   * An identifier: `$name` when every character is an idchar, otherwise the
   * QUOTED form `$"…"`, which denotes exactly the same name.
   *
   * 🔧 N1 P3: every non-idchar used to become `_`, as upstream wasm2wat does.
   * Once names are read from the binary that is a RENAME — `"foo bar"` came
   * back as `$foo_bar`, and re-assembling the text wrote a name the module
   * never had. Quoted identifiers are in the text format and binaryen prints
   * them the same way; upstream wat2wasm reads them only with
   * `--enable-annotations` (register: divergences.md).
   */
  private writeName(s: string, nc: NC): void {
    // s must begin with '$'
    const body = s.slice(1);
    if (body.length > 0 && [...body].every((c) => VALID_NAME_CHARS[c.charCodeAt(0)] === 1)) {
      this.puts(s, nc);
      return;
    }
    const hexDigits = '0123456789abcdef';
    let quoted = '$"';
    for (const b of TEXT_ENCODER.encode(body)) {
      quoted += IS_CHAR_ESCAPED[b]
        ? '\\' + hexDigits[b >> 4]! + hexDigits[b & 0xf]!
        : String.fromCharCode(b);
    }
    this.puts(quoted + '"', nc);
  }

  /**
   * `name` if it is REAL, else `''` — so a name a reader made up prints as the
   * `(;N;)` an unnamed entity always did (owner decision 4; M7c3b b1b).
   * Without it, `wasm2wat` would print `$func3` and the next `wat2wasm` would
   * write it as though the author had: the fault N1 took out of
   * `generateNames`.
   */
  /** The function whose body is being written — for its labels' record. */
  private labelFunc = '';

  /**
   * A carrier's label if it is REAL, else `''` — a made-up label prints as an
   * unnamed one always did, `;; label = @N` and all (M7c3c).
   */
  private shownLabel(label: string): string {
    return this.shown((r) => r.labels.get(this.labelFunc), label);
  }

  /**
   * `;; label = @N` after an UNNAMED carrier's header — the depth a branch's
   * `(;@N;)` refers to. Written before the carrier's own label is pushed, as
   * upstream prints it. One rule for linear and folded: the folded writers
   * (and S7's as-written path) never wrote it, so a folded `br 1 (;@2;)`
   * pointed at an `@2` the text never showed; upstream `--fold-exprs` and
   * `wasm-tools --fold-instructions` both print it.
   */
  private writeLabelComment(label: string): void {
    if (!this.shownLabel(label)) this.writef(` ;; label = @${this.labelStackSize}`);
  }

  private shown(set: (r: ExplicitNames) => ReadonlySet<string> | undefined, name: string): string {
    const r = this.module.explicitNames;
    return isRealName(r, r === undefined ? undefined : set(r), name) ? name : '';
  }

  private writeNameOrIndex(name: string, idx: number, nc: NC): void {
    if (name.length > 0) {
      this.writeName(name, nc);
    } else {
      this.writef(`(;${idx};)`);
      this.nextChar = nc;
    }
  }

  // -------------------------------------------------------------------------
  // Quoted strings and data
  // -------------------------------------------------------------------------

  private writeQuotedData(data: Uint8Array): void {
    const hexDigits = '0123456789abcdef';
    this.flushNextChar();
    this.out.push('"');
    for (const b of data) {
      if (IS_CHAR_ESCAPED[b]) {
        this.out.push('\\', hexDigits[b >> 4]!, hexDigits[b & 0xf]!);
      } else {
        this.out.push(String.fromCharCode(b));
      }
    }
    this.out.push('"');
    this.nextChar = NC.Space;
  }

  private writeQuotedString(s: string, nc: NC): void {
    this.writeQuotedData(TEXT_ENCODER.encode(s));
    this.nextChar = nc;
  }

  // -------------------------------------------------------------------------
  // Var / type emit
  // -------------------------------------------------------------------------

  /**
   * A reference: by the NAME its target's definition prints, when
   * `namedReferences` is on and that name is unambiguous in `space`; else as
   * written — a name as a name, an index as an index.
   */
  private writeVar(v: Var, space: IndexSpace, nc: NC): void {
    if (v.kind === 'index') {
      const name = this.referenceName(space, v.value);
      if (name !== undefined) {
        this.writeName(name, nc);
        return;
      }
      this.writef(`${v.value}`);
      this.nextChar = nc;
    } else {
      this.writeName(v.name, nc);
    }
  }

  /**
   * A struct field reference (`struct.get $t $field`): by the field's name
   * when its TYPE's definition prints it — field names live per type, as the
   * definition writes them — and it is unique within that type.
   */
  private writeFieldVar(typeVar: Var, fieldVar: Var, nc: NC): void {
    if (this.opts.namedReferences && fieldVar.kind === 'index') {
      const typeIdx = typeVar.kind === 'index'
        ? typeVar.value
        : this.module.types.findIndex((te) => te.name === typeVar.name);
      const te = this.module.types[typeIdx];
      if (te !== undefined && te.kind === 'struct') {
        const names = te.fields.map((f) => this.shown((r) => r.fields.get(te.name), f.name));
        const name = names[fieldVar.value];
        if (name && names.filter((n) => n === name).length === 1) {
          this.writeName(name, nc);
          return;
        }
      }
    }
    this.writeVar(fieldVar, 'label', nc); // 'label': never renamed here
  }

  /**
   * Write a heap-type immediate: a bare abstract keyword (`func`, `i31`), a
   * `$T` identifier, or a resolved type index.
   *
   * Those were two cases, not three — `name` covered both a keyword and an
   * identifier — so every name had to be written VERBATIM and `writeName`
   * could not be used at all, because it is `$`-aware and mangled bare
   * keywords. With the abstract case its own arm, a `$T` goes through the
   * quoting path like every other identifier.
   */
  private writeHeapType(h: HeapTypeRef, nc: NC): void {
    if (h.kind === 'abstract') {
      this.writef(h.name);
      this.nextChar = nc;
      return;
    }
    if (h.kind === 'exact') {
      this.puts('(', NC.None);
      this.puts('exact', NC.Space);
      this.writeVar(h.type, 'type', NC.None);
      this.puts(')', nc);
      return;
    }
    this.writeVar(h, 'type', nc);
  }
  private writeVarUnlessZero(v: Var, space: IndexSpace, nc: NC): void {
    if (v.kind === 'index' && v.value === 0) {
      this.nextChar = nc;
      return;
    }
    this.writeVar(v, space, nc);
  }

  /** Resolves a Var to an absolute index for the given kind. */
  private resolveVarIndex(v: Var, kind: ExternalKind): number {
    if (v.kind === 'index') return v.value;
    return this.nameIndexMap.get(`${kind}:${v.name}`) ?? 0;
  }

  private writeMemoryVarUnlessZero(v: Var, nc: NC): void {
    if (this.resolveVarIndex(v, ExternalKind.Memory) !== 0) {
      this.writeVar(v, 'memory', nc);
    } else {
      this.nextChar = nc;
    }
  }

  private writeTwoMemVarsUnlessBothZero(src: Var, dest: Var, nc: NC): void {
    const si = this.resolveVarIndex(src, ExternalKind.Memory);
    const di = this.resolveVarIndex(dest, ExternalKind.Memory);
    if (si !== 0 || di !== 0) {
      this.writeVar(src, 'memory', NC.Space);
      this.writeVar(dest, 'memory', nc);
    } else {
      this.nextChar = nc;
    }
  }

  private writeBrVar(v: Var, nc: NC): void {
    if (v.kind === 'index') {
      const depth = v.value;
      const stackSize = this.labelStackSize;
      // A target whose label HAS a name is printed by name, as `wasm-tools`
      // does: a binary holds only depths, so a branch read from one is an
      // index, but N2 gives its target a name from the `name` section and we
      // were printing `br 1` beside a block we had just called `$outer`.
      // `labelNameAtDepth` returns undefined when a nearer label shadows the
      // name, where printing it would retarget the branch.
      //
      // ⚠️ Only when the CALLER says the index is a depth with no spelling
      // behind it (`namedLabelTargets`). Parsed from text, an index is what
      // the author WROTE, and printing a name would rewrite their source.
      const name = this.opts.namedLabelTargets ? this.labelNameAtDepth(depth) : undefined;
      if (name !== undefined) {
        this.writeName(name, nc);
        return;
      }
      if (depth < stackSize) {
        this.writef(`${depth} (;@${stackSize - depth - 1};)`);
      } else {
        this.writef(`${depth} (; INVALID ;)`);
      }
      this.nextChar = nc;
    } else {
      this.writeName(v.name, nc);
    }
  }

  /** A value type — or a field's storage type, which prints by name the same way. */
  private writeType(t: StorageType, nc: NC): void {
    if (isRefValueType(t)) {
      // `(ref $T)` / `(ref null $T)`. Printing typeName() on a concrete typed
      // ref used to be impossible — the IR coarsened them away before they
      // ever reached here.
      this.puts('(', NC.None);
      this.puts('ref', NC.Space);
      if (t.nullable) this.puts('null', NC.Space);
      // Through writeHeapType, as every other heap type: a type REFERENCE,
      // named when its definition is (namedReferences), and quoted like any
      // identifier. `heapTypeText` printed the index raw, so `(local (ref
      // null 1))` stayed numeric beside a named `(type $arr …)`.
      this.writeHeapType(t.heapType, NC.None);
      this.puts(')', nc);
      return;
    }
    this.puts(typeName(t), nc);
  }

  private writeTypes(types: ValueType[], label: string | null): void {
    if (types.length === 0) return;
    if (label !== null) this.openSpace(label);
    for (const t of types) this.writeType(t, NC.Space);
    if (label !== null) this.closeSpace();
  }

  private writeFuncSig(sig: FuncSignature): void {
    this.writeTypes(sig.params, 'param');
    this.writeTypes(sig.results, 'result');
  }

  private writeBlockType(bt: BlockType): void {
    if (bt.kind === 'void') return;
    if (bt.kind === 'value') {
      this.openSpace('result');
      this.writeType(bt.type, NC.Space);
      this.closeSpace();
    } else {
      // func_type — write as (type N), a type reference like any other.
      this.openSpace('type');
      this.writeVar(varIndex(bt.typeIdx), 'type', NC.None);
      this.closeSpace();
    }
  }

  // -------------------------------------------------------------------------
  // Const / init-expr emit
  // -------------------------------------------------------------------------

  private writeConst(c: Const): void {
    switch (c.type) {
      case Type.I32:
        this.putsSpace('i32.const');
        this.writef(`${c.value | 0}`);
        this.newline(false);
        break;
      case Type.I64:
        this.putsSpace('i64.const');
        this.writef(`${c.value}`);
        this.newline(false);
        break;
      case Type.F32: {
        this.putsSpace('f32.const');
        const lit = printF32Literal(c.bits);
        this.putsSpace(lit);
        const fv = new DataView(new ArrayBuffer(4));
        fv.setUint32(0, c.bits, true);
        this.writef(`(;=${fv.getFloat32(0, true)};)`);
        this.newline(false);
        break;
      }
      case Type.F64: {
        this.putsSpace('f64.const');
        const lit = printF64Literal(c.bits);
        this.putsSpace(lit);
        const fv = new DataView(new ArrayBuffer(8));
        const lo = Number(c.bits & 0xffffffffn);
        const hi = Number((c.bits >> 32n) & 0xffffffffn);
        fv.setUint32(0, lo, true);
        fv.setUint32(4, hi, true);
        this.writef(`(;=${fv.getFloat64(0, true)};)`);
        this.newline(false);
        break;
      }
      case Type.V128: {
        this.putsSpace('v128.const');
        const dv = new DataView(c.bytes.buffer, c.bytes.byteOffset, 16);
        this.writef(
          `i32x4 0x${dv.getUint32(0, true).toString(16).padStart(8, '0')} ` +
            `0x${dv.getUint32(4, true).toString(16).padStart(8, '0')} ` +
            `0x${dv.getUint32(8, true).toString(16).padStart(8, '0')} ` +
            `0x${dv.getUint32(12, true).toString(16).padStart(8, '0')}`,
        );
        this.newline(false);
        break;
      }
    }
  }

  // The three below take a constant expression as the region it is held in
  // (S6 step 5 item 6 (M2)). An EMPTY one is invalid but well-formed, and it
  // must still print as something the parser reads back to the same module:
  // - a segment offset prints `(offset)` — printing nothing turned an ACTIVE
  //   segment into a PASSIVE one (flag 0 → 1), a different module;
  // - an element item prints `(item)` — printing nothing dropped the item, so
  //   the segment came back one entry short;
  // - a global's init prints nothing — `(global i32)` reads back as the same
  //   empty init.
  // wasm-tools prints exactly these (`(offset )`, `(item )`); upstream
  // `wasm2wat` had the first two wrong and printed nothing at all for the
  // third (M2a, closed 2026-09-29).
  private writeInitExpr(r: RegionExpr | undefined): void {
    const exprs = r?.children ?? [];
    if (exprs.length === 0) return;
    // A constant expression is `instr*`. Wrapping the WHOLE list in one paren
    // is only correct for a SINGLE instruction: `(i32.const 1)` is a folded
    // expression, but `(i32.const 1 ref.i31)` is not — it reads as `i32.const`
    // with a bogus operand and fails to reparse. Anything longer is emitted in
    // LINEAR form, which the parser accepts for init expressions.
    // The expression VISITOR emits linear (post-order) instructions, not
    // folded s-expressions, so a tree of more than one instruction comes out
    // as `i32.const 1  ref.i31`. Wrapping that in a paren makes it read as one
    // folded expression with a bogus operand, and it fails to reparse — which
    // is why `(global anyref (ref.i31 (i32.const 1)))` did not round-trip.
    // A constant expression is `instr*`; the linear form needs no wrapper and
    // is what the parser reads back.
    this.oneLine++;
    this.writeExprList(exprs);
    this.oneLine--;
    this.nextChar = NC.Space;
  }

  /**
   * Write a segment offset as an explicit `(offset instr*)`.
   *
   * Unlike a global's initializer, a data/elem offset cannot be emitted bare:
   * the parser distinguishes it from the rest of the segment by seeing a `(`.
   * `(offset …)` wraps a whole instruction SEQUENCE, so it stays correct for
   * multi-instruction offsets where a plain paren would not.
   */
  private writeElemExpr(r: RegionExpr): void {
    const exprs = r.children;
    // `(item instr*)` wraps a whole instruction SEQUENCE — empty included,
    // which prints `(item)` rather than nothing (see above). The bare folded
    // abbreviation `(ref.func 0)` only works when the element expression is a
    // SINGLE instruction — and one expression tree can be several
    // (`(ref.i31 (i32.const 1))` is two), so `item` is used uniformly.
    this.oneLine++;
    this.openSpace('item');
    this.writeExprList(exprs);
    this.closeSpace();
    this.oneLine--;
  }

  /** Called for ACTIVE segments only: an empty or missing offset still prints `(offset)`. */
  private writeOffsetExpr(r: RegionExpr | undefined): void {
    const exprs = r?.children ?? [];
    this.oneLine++;
    this.openSpace('offset');
    this.writeExprList(exprs);
    this.closeSpace();
    this.oneLine--;
  }

  // -------------------------------------------------------------------------
  // Memory arg emit helpers
  // -------------------------------------------------------------------------

  private writeMemarg(
    opName: string,
    offset: bigint,
    align: number,
    naturalAlign: number,
    memidx: Var,
  ): void {
    this.putsSpace(opName);
    this.writeMemoryVarUnlessZero(memidx, NC.Space);
    if (offset !== 0n) this.writef(`offset=${offset}`);
    if (align !== naturalAlign) this.writef(`align=${alignText(align)}`);
    this.newline(false);
  }

  // -------------------------------------------------------------------------
  // Inline export map
  // -------------------------------------------------------------------------

  /**
   * Decide whether the inline `(export "n")` abbreviation is usable for this
   * module, and if so index the exports by the item they name.
   *
   * Inlining is not always faithful, and both ways it fails are round-trip
   * bugs rather than cosmetic ones (T10.1 / T10.2):
   *
   * - **An inline export is legal only on a DEFINITION.** Emitting one inside
   *   `(import "M" "f" (func $f0 (export "n") …))` produces WAT our own parser
   *   rejects — the abbreviation has no place in the import grammar.
   * - **Inlining re-orders the export section.** Each export moves to the item
   *   it names, so re-parsing rebuilds the section grouped per item —
   *   `a, b, ac` comes back as `a, ac, b`. Export order is observable through
   *   `WebAssembly.Module.exports()`, so that is a changed module.
   *
   * The order test is exact rather than conservative: under full inlining the
   * emitted sequence is a STABLE SORT of `module.exports` by the position at
   * which `writeModule` visits each item, and a stable sort is the identity
   * exactly when those positions are non-decreasing.
   *
   * When either test fails the map stays empty, so every export falls back to
   * a standalone `(export "n" (func $f))` field written in the module's own
   * order — always legal, always faithful. It is all-or-nothing on purpose:
   * standalone exports are emitted after every item, so inlining *some* of
   * them would push the rest to the end and re-order the section again.
   */
  private buildExportMap(): void {
    if (!this.opts.inlineExport) return;

    // Position at which writeModule visits each item, and which items are
    // imports. Mirrors the emission order below: imports in declaration
    // order, then funcs, tables, memories, globals, tags.
    const emitPos = new Map<string, number>();
    const imported = new Set<string>();
    const counts: Partial<Record<ExternalKind, number>> = {};
    let pos = 0;
    const visit = (kind: ExternalKind, isImport: boolean): void => {
      const idx = counts[kind] ?? 0;
      counts[kind] = idx + 1;
      const key = `${kind}:${idx}`;
      emitPos.set(key, pos++);
      if (isImport) imported.add(key);
    };
    for (const imp of this.module.imports) visit(imp.kind, true);
    for (let i = 0; i < this.module.functions.length; i++) visit(ExternalKind.Func, false);
    for (let i = 0; i < this.module.tables.length; i++) visit(ExternalKind.Table, false);
    for (let i = 0; i < this.module.memories.length; i++) {
      visit(ExternalKind.Memory, false);
    }
    for (let i = 0; i < this.module.globals.length; i++) {
      visit(ExternalKind.Global, false);
    }
    for (let i = 0; i < this.module.tags.length; i++) visit(ExternalKind.Tag, false);

    const keys: string[] = [];
    for (const exp of this.module.exports) {
      const key = `${exp.kind}:${this.resolveVarIndex(exp.var, exp.kind)}`;
      // An export naming an item the writer never emits cannot be inlined
      // onto anything; bail rather than silently drop it.
      if (!emitPos.has(key) || imported.has(key)) return;
      keys.push(key);
    }
    for (let i = 1; i < keys.length; i++) {
      if (emitPos.get(keys[i - 1]!)! > emitPos.get(keys[i]!)!) return;
    }

    for (const [i, exp] of this.module.exports.entries()) {
      const key = keys[i]!;
      const arr = this.exportMap.get(key);
      if (arr) arr.push(exp);
      else this.exportMap.set(key, [exp]);
    }
  }

  private writeInlineExports(kind: ExternalKind, idx: number): void {
    if (!this.opts.inlineExport) return;
    const arr = this.exportMap.get(`${kind}:${idx}`);
    if (!arr) return;
    for (const exp of arr) {
      this.openSpace('export');
      this.writeQuotedString(exp.name, NC.None);
      this.closeSpace();
    }
  }

  private isInlineExport(exp: Export): boolean {
    if (!this.opts.inlineExport) return false;
    const idx = this.resolveVarIndex(exp.var, exp.kind);
    return this.exportMap.has(`${exp.kind}:${idx}`);
  }

  // -------------------------------------------------------------------------
  // ExprVisitor delegate — writes linear WAT for each instruction
  // -------------------------------------------------------------------------

  private makeDelegate(): ExprVisitorDelegate {
    const opname = (op: number) => anyOpcodeName(op);

    return {
      onNopExpr: () => {
        // Same rule as the binary writer: only a real `nop` reaches here. A
        // slot-filler is a `pop`, and printing `nop` for one would re-enter
        // the parser as a real instruction (T10.8).
        this.putsNewline('nop');
        return Result.Ok;
      },
      onUnreachableExpr: () => {
        this.putsNewline('unreachable');
        return Result.Ok;
      },
      onDropExpr: () => {
        this.putsNewline('drop');
        return Result.Ok;
      },
      onReturnExpr: () => {
        this.putsNewline('return');
        return Result.Ok;
      },

      onConstExpr: (e) => {
        this.writeConst(e.value);
        return Result.Ok;
      },

      onLocalGetExpr: (e) => {
        this.putsSpace('local.get');
        this.writeLocalVar(e.var);
        return Result.Ok;
      },
      onLocalSetExpr: (e) => {
        this.putsSpace('local.set');
        this.writeLocalVar(e.var);
        return Result.Ok;
      },
      onLocalTeeExpr: (e) => {
        this.putsSpace('local.tee');
        this.writeLocalVar(e.var);
        return Result.Ok;
      },
      onGlobalGetExpr: (e) => {
        this.putsSpace('global.get');
        this.writeVar(e.var, 'global', NC.Newline);
        return Result.Ok;
      },
      onGlobalSetExpr: (e) => {
        this.putsSpace('global.set');
        this.writeVar(e.var, 'global', NC.Newline);
        return Result.Ok;
      },

      onUnaryExpr: (e) => {
        this.putsNewline(opname(e.opcode));
        return Result.Ok;
      },
      onBinaryExpr: (e) => {
        this.putsNewline(opname(e.opcode));
        return Result.Ok;
      },
      onTernaryExpr: (e) => {
        this.putsNewline(opname(e.opcode));
        return Result.Ok;
      },
      onQuaternaryExpr: (e) => {
        this.putsNewline(opname(e.opcode));
        return Result.Ok;
      },

      onSelectExpr: (e) => {
        this.putsSpace('select');
        const declared = this.module.fidelity.get(e.nodeId)?.selectResultType ?? e.resultType;
        if (declared.length > 0) this.writeTypes([...declared], 'result');
        this.newline(false);
        return Result.Ok;
      },

      onLoadExpr: (e) => {
        const na = naturalAlignForOpcode(e.opcode);
        this.writeMemarg(opname(e.opcode), e.offset, e.align, na, e.memidx);
        return Result.Ok;
      },
      onStoreExpr: (e) => {
        const na = naturalAlignForOpcode(e.opcode);
        this.writeMemarg(opname(e.opcode), e.offset, e.align, na, e.memidx);
        return Result.Ok;
      },

      onMemorySizeExpr: (e) => {
        this.putsSpace('memory.size');
        this.writeMemoryVarUnlessZero(e.memidx, NC.Newline);
        this.newline(false);
        return Result.Ok;
      },
      onMemoryGrowExpr: (e) => {
        this.putsSpace('memory.grow');
        this.writeMemoryVarUnlessZero(e.memidx, NC.Newline);
        this.newline(false);
        return Result.Ok;
      },
      onMemoryCopyExpr: (e) => {
        this.putsSpace('memory.copy');
        this.writeTwoMemVarsUnlessBothZero(e.destMemidx, e.srcMemidx, NC.Space);
        this.newline(false);
        return Result.Ok;
      },
      onMemoryFillExpr: (e) => {
        this.putsSpace('memory.fill');
        this.writeMemoryVarUnlessZero(e.memidx, NC.Space);
        this.newline(false);
        return Result.Ok;
      },
      onMemoryInitExpr: (e) => {
        this.putsSpace('memory.init');
        // TEXT order is `memory.init $memidx $dataidx` — memory FIRST — which
        // is the reverse of the binary encoding (dataidx then memidx). This
        // wrote the binary order, so a wasm2wat round-trip of any non-zero
        // memory re-parsed with the two indices transposed and V8 rejected it
        // ("invalid data segment index"). A zero memory index is omitted,
        // leaving the one-var form, which already means "data segment".
        // -1 means "not a plain index", which this comparison treats as
        // non-zero and so prints the memory explicitly.
        const memIdx = indexOf(e.memidx) ?? -1;
        if (memIdx !== 0) this.writeVar(e.memidx, 'memory', NC.Space);
        this.writeVar(e.segment, 'data', NC.Space);
        this.newline(false);
        return Result.Ok;
      },
      onDataDropExpr: (e) => {
        this.putsSpace('data.drop');
        this.writeVar(e.segment, 'data', NC.Newline);
        return Result.Ok;
      },

      onCallExpr: (e) => {
        this.putsSpace(e.isReturn ? 'return_call' : 'call');
        this.writeVar(e.func, 'func', NC.Newline);
        return Result.Ok;
      },
      onCallIndirectExpr: (e) => {
        this.putsSpace(e.isReturn ? 'return_call_indirect' : 'call_indirect');
        this.writeVarUnlessZero(e.table, 'table', NC.Space);
        if (e.typeVar !== undefined) {
          this.openSpace('type');
          this.writeVar(e.typeVar, 'type', NC.Newline);
          this.closeNewline();
        } else {
          // No type index yet: the inline signature says the same thing.
          this.writeFuncSig(e.sig);
          this.newline(true);
        }
        return Result.Ok;
      },
      onCallRefExpr: (e) => {
        this.putsSpace(e.isReturn ? 'return_call_ref' : 'call_ref');
        this.writeVar(e.sigType, 'type', NC.Newline);
        return Result.Ok;
      },

      onRefNullExpr: (e) => {
        this.putsSpace('ref.null');
        // `ref.null 3` is valid WAT; an earlier version printed the type
        // entry's KIND (`func` / `struct`) for the index case, which silently
        // retargeted the null to the abstract supertype.
        this.writeHeapType(e.refType, NC.Newline);
        return Result.Ok;
      },
      onRefIsNullExpr: () => {
        this.putsNewline('ref.is_null');
        return Result.Ok;
      },
      onRefFuncExpr: (e) => {
        this.putsSpace('ref.func');
        this.writeVar(e.func, 'func', NC.Newline);
        return Result.Ok;
      },
      onRefAsNonNullExpr: () => {
        this.putsNewline('ref.as_non_null');
        return Result.Ok;
      },
      onRefEqExpr: () => {
        this.putsNewline('ref.eq');
        return Result.Ok;
      },
      onExternConvertExpr: (e) => {
        this.putsNewline(e.kind);
        return Result.Ok;
      },
      onRefI31Expr: () => {
        this.putsNewline('ref.i31');
        return Result.Ok;
      },
      onI31GetExpr: (e) => {
        this.putsNewline(e.signed ? 'i31.get_s' : 'i31.get_u');
        return Result.Ok;
      },
      onStructNewExpr: (e) => {
        const base = e.defaultInit ? 'struct.new_default' : 'struct.new';
        this.putsSpace(e.desc === undefined ? base : `${base}_desc`);
        this.writeVar(e.typeVar, 'type', NC.Newline);
        return Result.Ok;
      },
      onStructGetExpr: (e) => {
        this.putsSpace(
          e.signed === true ? 'struct.get_s' : e.signed === false ? 'struct.get_u' : 'struct.get',
        );
        this.writeVar(e.typeVar, 'type', NC.Space);
        this.writeFieldVar(e.typeVar, e.fieldVar, NC.Newline);
        return Result.Ok;
      },
      onStructSetExpr: (e) => {
        this.putsSpace('struct.set');
        this.writeVar(e.typeVar, 'type', NC.Space);
        this.writeFieldVar(e.typeVar, e.fieldVar, NC.Newline);
        return Result.Ok;
      },
      onArrayNewExpr: (e) => {
        this.putsSpace(e.init === undefined ? 'array.new_default' : 'array.new');
        this.writeVar(e.typeVar, 'type', NC.Newline);
        return Result.Ok;
      },
      onArrayNewFixedExpr: (e) => {
        this.putsSpace('array.new_fixed');
        this.writeVar(e.typeVar, 'type', NC.Space);
        this.puts(String(e.operands.length), NC.Newline);
        return Result.Ok;
      },
      onArrayNewDataExpr: (e) => {
        this.putsSpace('array.new_data');
        this.writeVar(e.typeVar, 'type', NC.Space);
        this.writeVar(e.dataVar, 'data', NC.Newline);
        return Result.Ok;
      },
      onArrayNewElemExpr: (e) => {
        this.putsSpace('array.new_elem');
        this.writeVar(e.typeVar, 'type', NC.Space);
        this.writeVar(e.elemVar, 'elem', NC.Newline);
        return Result.Ok;
      },
      onArrayGetExpr: (e) => {
        this.putsSpace(
          e.signed === true ? 'array.get_s' : e.signed === false ? 'array.get_u' : 'array.get',
        );
        this.writeVar(e.typeVar, 'type', NC.Newline);
        return Result.Ok;
      },
      onArraySetExpr: (e) => {
        this.putsSpace('array.set');
        this.writeVar(e.typeVar, 'type', NC.Newline);
        return Result.Ok;
      },
      onArrayFillExpr: (e) => {
        this.putsSpace('array.fill');
        this.writeVar(e.typeVar, 'type', NC.Newline);
        return Result.Ok;
      },
      onArrayCopyExpr: (e) => {
        this.putsSpace('array.copy');
        this.writeVar(e.destTypeVar, 'type', NC.Space);
        this.writeVar(e.srcTypeVar, 'type', NC.Newline);
        return Result.Ok;
      },
      onArrayInitSegmentExpr: (e) => {
        this.putsSpace(e.kind);
        this.writeVar(e.typeVar, 'type', NC.Space);
        this.writeVar(e.segment, e.kind === 'array.init_data' ? 'data' : 'elem', NC.Newline);
        return Result.Ok;
      },
      onArrayLenExpr: () => {
        this.putsNewline('array.len');
        return Result.Ok;
      },
      onRefTestExpr: (e) => {
        this.putsSpace('ref.test');
        this.openSpace('ref');
        if (e.nullable) this.putsSpace('null');
        this.writeHeapType(e.heapType, NC.None);
        this.closeNewline();
        return Result.Ok;
      },
      onRefCastExpr: (e) => {
        this.putsSpace(e.desc === undefined ? 'ref.cast' : 'ref.cast_desc_eq');
        this.openSpace('ref');
        if (e.nullable) this.putsSpace('null');
        this.writeHeapType(e.heapType, NC.None);
        this.closeNewline();
        return Result.Ok;
      },
      onRefGetDescExpr: (e) => {
        this.putsSpace('ref.get_desc');
        this.writeVar(e.typeVar, 'type', NC.Newline);
        return Result.Ok;
      },

      onTableGetExpr: (e) => {
        this.putsSpace('table.get');
        this.writeVar(e.table, 'table', NC.Newline);
        return Result.Ok;
      },
      onTableSetExpr: (e) => {
        this.putsSpace('table.set');
        this.writeVar(e.table, 'table', NC.Newline);
        return Result.Ok;
      },
      onTableGrowExpr: (e) => {
        this.putsSpace('table.grow');
        this.writeVar(e.table, 'table', NC.Newline);
        return Result.Ok;
      },
      onTableSizeExpr: (e) => {
        this.putsSpace('table.size');
        this.writeVar(e.table, 'table', NC.Newline);
        return Result.Ok;
      },
      onTableFillExpr: (e) => {
        this.putsSpace('table.fill');
        this.writeVar(e.table, 'table', NC.Newline);
        return Result.Ok;
      },
      onTableCopyExpr: (e) => {
        this.putsSpace('table.copy');
        if (
          e.destTable.kind !== 'index' || e.destTable.value !== 0 ||
          e.sourceTable.kind !== 'index' ||
          e.sourceTable.value !== 0
        ) {
          this.writeVar(e.destTable, 'table', NC.Space);
          this.writeVar(e.sourceTable, 'table', NC.Space);
        }
        this.newline(false);
        return Result.Ok;
      },
      onTableInitExpr: (e) => {
        this.putsSpace('table.init');
        this.writeVarUnlessZero(e.table, 'table', NC.Space);
        this.writeVar(e.segment, 'elem', NC.Newline);
        return Result.Ok;
      },
      onElemDropExpr: (e) => {
        this.putsSpace('elem.drop');
        this.writeVar(e.segment, 'elem', NC.Newline);
        return Result.Ok;
      },

      onThrowExpr: (e) => {
        this.putsSpace('throw');
        this.writeVar(e.tag, 'tag', NC.Newline);
        return Result.Ok;
      },
      onThrowRefExpr: () => {
        this.putsNewline('throw_ref');
        return Result.Ok;
      },
      onRethrowExpr: (e) => {
        this.putsSpace('rethrow');
        this.writeBrVar(e.target, NC.Newline);
        return Result.Ok;
      },

      onBrExpr: (e) => {
        this.putsSpace(e.condition !== undefined ? 'br_if' : 'br');
        this.writeBrVar(e.target, NC.Newline);
        return Result.Ok;
      },
      onBrOnExpr: (e) => {
        // The sub-op is the keyword, for all four.
        this.putsSpace(anyOpcodeName(e.opcode));
        if (e.from === undefined || e.to === undefined) {
          this.writeBrVar(e.target, NC.Newline);
          return Result.Ok;
        }
        this.writeBrVar(e.target, NC.Space);
        // Always the explicit `(ref [null] H)` spelling for both types —
        // the abbreviated `anyref` form only covers the nullable case.
        for (const [i, rt] of [e.from, e.to].entries()) {
          this.openSpace('ref');
          if (rt.nullable) this.putsSpace('null');
          this.writeHeapType(rt.heapType, NC.None);
          if (i === 0) this.closeSpace();
          else this.closeNewline();
        }
        return Result.Ok;
      },
      onBrTableExpr: (e) => {
        this.putsSpace('br_table');
        for (const t of e.targets) this.writeBrVar(t, NC.Space);
        this.writeBrVar(e.defaultTarget, NC.Newline);
        return Result.Ok;
      },

      // --- Block-like ---
      beginBlockExpr: (e) => {
        this.putsSpace('block');
        if (this.shownLabel(e.label)) this.writeName(this.shownLabel(e.label), NC.Space);
        this.writeBlockType(this.declaredBlockType(e));
        this.writeLabelComment(e.label);
        this.newline(true);
        this.beginBlock(this.shownLabel(e.label), LabelType.Block, this.declaredBlockType(e));
        this.indent += 2;
        return Result.Ok;
      },
      endBlockExpr: (_e) => {
        this.indent -= 2;
        this.endBlock();
        this.putsNewline('end');
        return Result.Ok;
      },

      beginLoopExpr: (e) => {
        this.putsSpace('loop');
        if (this.shownLabel(e.label)) this.writeName(this.shownLabel(e.label), NC.Space);
        this.writeBlockType(this.declaredBlockType(e));
        this.writeLabelComment(e.label);
        this.newline(true);
        this.beginBlock(this.shownLabel(e.label), LabelType.Loop, this.declaredBlockType(e));
        this.indent += 2;
        return Result.Ok;
      },
      endLoopExpr: () => {
        this.indent -= 2;
        this.endBlock();
        this.putsNewline('end');
        return Result.Ok;
      },

      beginIfExpr: (e) => {
        this.putsSpace('if');
        if (this.shownLabel(e.label)) this.writeName(this.shownLabel(e.label), NC.Space);
        this.writeBlockType(this.declaredBlockType(e));
        this.writeLabelComment(e.label);
        this.newline(true);
        this.beginBlock(this.shownLabel(e.label), LabelType.If, this.declaredBlockType(e));
        this.indent += 2;
        return Result.Ok;
      },
      afterIfTrueExpr: (e) => {
        // Only an else WITH instructions is printed: text cannot spell an empty
        // one apart from none, and upstream wasm2wat prints neither.
        if ((e.ifFalse?.children.length ?? 0) > 0) {
          this.indent -= 2;
          this.putsSpace('else');
          this.indent += 2;
          this.newline(true);
        }
        return Result.Ok;
      },
      endIfExpr: () => {
        this.indent -= 2;
        this.endBlock();
        this.putsNewline('end');
        return Result.Ok;
      },

      beginTryExpr: (e) => {
        this.putsSpace('try');
        if (this.shownLabel(e.label)) this.writeName(this.shownLabel(e.label), NC.Space);
        this.writeBlockType(this.declaredBlockType(e));
        this.newline(true);
        this.beginBlock(this.shownLabel(e.label), LabelType.Try, this.declaredBlockType(e));
        this.indent += 2;
        return Result.Ok;
      },
      onCatchExpr: (_te, c) => {
        this.writeCatch(c);
        return Result.Ok;
      },
      onDelegateExpr: (e) => {
        if (e.delegate !== undefined) {
          this.indent -= 2;
          // `delegate` ends the `try` in place of its `end`. 🔧 Its label stayed, and every label
          // after it was named one level off: `br 1` was printed `br $b`, the label at depth 0, and
          // read back as another branch (the 4.3.0 review; in 4.2.0 too).
          this.endBlock();
          this.putsSpace('delegate');
          this.writeBrVar(e.delegate, NC.Newline);
        }
        return Result.Ok;
      },
      endTryExpr: () => {
        this.indent -= 2;
        this.endBlock();
        this.putsNewline('end');
        return Result.Ok;
      },

      beginTryTableExpr: (e) => {
        this.putsSpace('try_table');
        if (this.shownLabel(e.label)) this.writeName(this.shownLabel(e.label), NC.Space);
        this.writeBlockType(this.declaredBlockType(e));
        this.writeLabelComment(e.label);
        this.newline(true);
        this.indent += 2;
        for (const tc of e.catches) {
          this.writeTableCatch(tc);
        }
        this.beginBlock(this.shownLabel(e.label), LabelType.TryTable, this.declaredBlockType(e));
        return Result.Ok;
      },
      endTryTableExpr: () => {
        this.indent -= 2;
        this.endBlock();
        this.putsNewline('end');
        return Result.Ok;
      },

      // --- Atomic memory ops ---
      onAtomicLoadExpr: (e) => {
        this.writeMemarg(
          opname(e.opcode),
          e.offset,
          e.align,
          naturalAlignForOpcode(e.opcode),
          e.memidx,
        );
        return Result.Ok;
      },
      onAtomicStoreExpr: (e) => {
        this.writeMemarg(
          opname(e.opcode),
          e.offset,
          e.align,
          naturalAlignForOpcode(e.opcode),
          e.memidx,
        );
        return Result.Ok;
      },
      onAtomicRmwExpr: (e) => {
        this.writeMemarg(
          opname(e.opcode),
          e.offset,
          e.align,
          naturalAlignForOpcode(e.opcode),
          e.memidx,
        );
        return Result.Ok;
      },
      onAtomicRmwCmpxchgExpr: (e) => {
        this.writeMemarg(
          opname(e.opcode),
          e.offset,
          e.align,
          naturalAlignForOpcode(e.opcode),
          e.memidx,
        );
        return Result.Ok;
      },
      onAtomicWaitExpr: (e) => {
        this.writeMemarg(
          opname(e.opcode),
          e.offset,
          e.align,
          naturalAlignForOpcode(e.opcode),
          e.memidx,
        );
        return Result.Ok;
      },
      onAtomicNotifyExpr: (e) => {
        this.writeMemarg(
          'memory.atomic.notify',
          e.offset,
          e.align,
          naturalAlignForOpcode((PREFIX_THREADS << 16) | 0x00),
          e.memidx,
        );
        return Result.Ok;
      },
      onAtomicFenceExpr: () => {
        this.putsNewline('atomic.fence');
        return Result.Ok;
      },

      // --- SIMD ---
      onSimdExtractExpr: (e) => {
        this.putsSpace(opname(e.opcode));
        this.writef(`${e.lane}`);
        this.newline(false);
        return Result.Ok;
      },
      onSimdReplaceExpr: (e) => {
        this.putsSpace(opname(e.opcode));
        this.writef(`${e.lane}`);
        this.newline(false);
        return Result.Ok;
      },
      onSimdShuffleOpExpr: (e) => {
        this.putsSpace('i8x16.shuffle');
        const lanes = [...e.lanes].map((b) => b.toString()).join(' ');
        this.writef(lanes);
        this.newline(false);
        return Result.Ok;
      },
      onSimdLoadLaneExpr: (e) => {
        const na = naturalAlignForOpcode(e.opcode);
        this.putsSpace(opname(e.opcode));
        this.writeMemoryVarUnlessZero(e.memidx, NC.Space);
        if (e.offset !== 0n) this.writef(`offset=${e.offset}`);
        if (e.align !== na) this.writef(`align=${alignText(e.align)}`);
        this.writef(`${e.lane}`);
        this.newline(false);
        return Result.Ok;
      },
      onLoadSplatExpr: (e) => {
        const na = naturalAlignForOpcode(e.opcode);
        this.writeMemarg(opname(e.opcode), e.offset, e.align, na, e.memidx);
        return Result.Ok;
      },

      onCodeMetadataExpr: (e) => {
        this.openSpace(`@metadata.code.${e.name}`);
        this.writeQuotedData(e.data);
        this.closeSpace();
        return Result.Ok;
      },
    };
  }

  private writeCatch(c: Catch): void {
    // Emits only the `catch $tag` / `catch_all` clause header. The handler
    // body is walked by the ExprVisitor's `try` case (visitExprList(c.body)
    // runs right after onCatchExpr), so writing it here too would duplicate
    // every handler instruction.
    this.indent -= 2;
    if (c.tag !== undefined) {
      this.putsSpace(c.isRef ? 'catch_ref' : 'catch');
      this.writeVar(c.tag, 'tag', NC.Newline);
    } else {
      this.putsNewline(c.isRef ? 'catch_all_ref' : 'catch_all');
    }
    this.indent += 2;
    this.newline(true);
  }

  private writeTableCatch(tc: TableCatch): void {
    this.puts('(', NC.None);
    if (tc.tag !== undefined) {
      this.putsSpace(tc.isRef ? 'catch_ref' : 'catch');
      this.writeVar(tc.tag, 'tag', NC.Space);
    } else {
      this.putsSpace(tc.isRef ? 'catch_all_ref' : 'catch_all');
    }
    this.writeBrVar(tc.target, NC.None);
    this.puts(')', NC.Newline);
  }

  // -------------------------------------------------------------------------
  // Expression list writer (uses ExprVisitor)
  // -------------------------------------------------------------------------

  private writeExprList(exprs: Expr[]): void {
    runWriteSteps(this.writeExprListSteps(exprs));
  }

  private *writeExprListSteps(exprs: Expr[]): WriteSteps<void> {
    if (this.opts.fold) {
      // Decide per TOP-LEVEL expression, and only after `canFold` has walked the
      // whole subtree. Committing output first and discovering a decline halfway
      // down would leave a half-written `(` behind -- which is why this asks
      // before it writes rather than unwinding after.
      //
      // Falling back per expression rather than per list keeps the foldable
      // parts folded: a body with one control-flow construct still folds its
      // arithmetic.
      let anyFolded = false;
      for (const e of exprs) {
        if (this.canFold(e)) {
          (yield this.writeFoldedExprSteps(e)) as boolean;
          anyFolded = true;
        } else {
          this.writeExprListLinear([e]);
        }
      }
      if (anyFolded) return;
      return;
    }
    this.writeExprListLinear(exprs);
  }

  /** The linear (stack-machine) rendering: children before parents, one per line. */
  private writeExprListLinear(exprs: Expr[]): void {
    const delegate = this.makeDelegate();
    const visitor = new ExprVisitor(delegate);
    visitor.visitExprList(exprs);
  }

  /**
   * A body as it was WRITTEN (S7, `text-form.ts`): its instructions, in binary
   * order, grouped by `forms` — a folded instruction takes the `k` folded items
   * written just before it — into the items the text had. `null` when the
   * forms do not fit the body (a count that differs, a fold around more items
   * than precede it, or around a bare one), decided before anything is written.
   */
  private writtenItems(body: Expr[], forms: readonly Form[]): WrittenItem[] | null {
    const top: WrittenItem[] = [];
    // The item lists being filled: the body, then each open construct's arm.
    const lists: WrittenItem[][] = [top];
    const open: WrittenItem[] = [];
    let at = 0;
    let fits = true;
    const current = (): WrittenItem[] => lists[lists.length - 1]!;
    const take = (e: Expr): WrittenItem => {
      const form = forms[at++];
      if (form === undefined) {
        fits = false;
        return { e, folded: false, inner: [], arms: [] };
      }
      if (form === BARE) return { e, folded: false, inner: [], arms: [] };
      const list = current();
      const inner = list.splice(list.length - (form - 1), form - 1);
      if (inner.length !== form - 1 || inner.some((i) => !i.folded)) fits = false;
      return { e, folded: true, inner, arms: [] };
    };
    const instr = (e: Expr): Result => {
      current().push(take(e));
      return Result.Ok;
    };
    const begin = (e: Expr): Result => {
      const item = take(e);
      // Only `(if` has folded items before its arms. 🔧 Those a section gave a `(block` or a
      // `(loop` were not written at all: the instructions were gone from the text (the 4.3.0 review).
      if (item.inner.length > 0 && e.kind !== 'if') fits = false;
      current().push(item);
      open.push(item);
      const arm: WrittenItem[] = [];
      item.arms.push(arm);
      lists.push(arm);
      return Result.Ok;
    };
    const nextArm = (): Result => {
      const arm: WrittenItem[] = [];
      open[open.length - 1]!.arms.push(arm);
      lists[lists.length - 1] = arm;
      return Result.Ok;
    };
    const end = (): Result => {
      open.pop();
      lists.pop();
      return Result.Ok;
    };
    const handlers: Record<string, (e: Expr) => Result> = {
      afterIfTrueExpr: nextArm,
      onCatchExpr: nextArm,
      // `delegate` closes a `try` in place of its `end`.
      onDelegateExpr: end,
      onCodeMetadataExpr: (e) => {
        current().push({ e, folded: true, inner: [], arms: [], annotation: true });
        return Result.Ok;
      },
    };
    const delegate = new Proxy({} as ExprVisitorDelegate, {
      get: (_t, name) => {
        if (typeof name !== 'string') return undefined;
        if (handlers[name]) return handlers[name];
        if (name.startsWith('begin')) return begin;
        if (name.startsWith('end')) return end;
        if (name.startsWith('on')) return instr;
        return undefined;
      },
    });
    new ExprVisitor(delegate).visitExprList(body);
    return fits && at === forms.length && lists.length === 1 ? top : null;
  }

  /** Write {@link writtenItems}' items, each in the form it was written. */
  private *writeItems(items: readonly WrittenItem[]): WriteSteps<void> {
    for (const item of items) {
      if (item.annotation || (!item.folded && !STRUCTURED.has(item.e.kind))) this.writeFlat(item);
      else yield this.writeItem(item);
    }
  }

  /** An item with none inside it: an annotation, or a plain instruction written bare. */
  private writeFlat(item: WrittenItem): void {
    const d = this.itemDelegate ??= this.makeDelegate();
    if (item.annotation) {
      d.onCodeMetadataExpr?.(
        item.e as Parameters<NonNullable<typeof d.onCodeMetadataExpr>>[0],
      );
      return;
    }
    new ExprVisitor(d).visitShallow(item.e, () => {});
  }

  /** One delegate for every item: its callbacks read the writer's state as they run. */
  private itemDelegate: ExprVisitorDelegate | undefined;

  private *writeItem(item: WrittenItem): WriteSteps<void> {
    const d = this.itemDelegate ??= this.makeDelegate();
    const e = item.e;
    if (!STRUCTURED.has(e.kind)) {
      this.puts('(', NC.None);
      this.indent += 2;
      new ExprVisitor(d).visitShallow(e, () => {});
      yield this.writeItems(item.inner);
      this.close(NC.Newline);
      return;
    }
    const [first = [], ...rest] = item.arms;
    switch (e.kind) {
      case 'block':
      case 'loop': {
        const isLoop = e.kind === 'loop';
        if (!item.folded) {
          if (isLoop) d.beginLoopExpr?.(e);
          else d.beginBlockExpr?.(e);
          yield this.writeItems(first);
          if (isLoop) d.endLoopExpr?.(e);
          else d.endBlockExpr?.(e);
          return;
        }
        this.puts('(', NC.None);
        this.putsSpace(isLoop ? 'loop' : 'block');
        if (this.shownLabel(e.label)) this.writeName(this.shownLabel(e.label), NC.Space);
        this.writeBlockType(this.declaredBlockType(e));
        this.writeLabelComment(e.label);
        this.newline(true);
        this.beginBlock(
          this.shownLabel(e.label),
          isLoop ? LabelType.Loop : LabelType.Block,
          this.declaredBlockType(e),
        );
        this.indent += 2;
        yield this.writeItems(first);
        this.endBlock();
        this.close(NC.Newline);
        return;
      }
      case 'try_table': {
        if (!item.folded) {
          d.beginTryTableExpr?.(e);
          yield this.writeItems(first);
          d.endTryTableExpr?.(e);
          return;
        }
        this.puts('(', NC.None);
        this.putsSpace('try_table');
        if (this.shownLabel(e.label)) this.writeName(this.shownLabel(e.label), NC.Space);
        this.writeBlockType(this.declaredBlockType(e));
        this.writeLabelComment(e.label);
        this.newline(true);
        this.indent += 2;
        for (const tc of e.catches) this.writeTableCatch(tc);
        this.beginBlock(this.shownLabel(e.label), LabelType.TryTable, this.declaredBlockType(e));
        yield this.writeItems(first);
        this.endBlock();
        this.close(NC.Newline);
        return;
      }
      case 'try': {
        if (!item.folded) {
          d.beginTryExpr?.(e);
          yield this.writeItems(first);
          if (e.delegate !== undefined) {
            d.onDelegateExpr?.(e);
            return;
          }
          for (const [i, c] of e.catches.entries()) {
            d.onCatchExpr?.(e, c, i);
            yield this.writeItems(rest[i] ?? []);
          }
          d.endTryExpr?.(e);
          return;
        }
        this.puts('(', NC.None);
        this.putsSpace('try');
        if (this.shownLabel(e.label)) this.writeName(this.shownLabel(e.label), NC.Space);
        this.writeBlockType(this.declaredBlockType(e));
        this.newline(true);
        this.beginBlock(this.shownLabel(e.label), LabelType.Try, this.declaredBlockType(e));
        this.indent += 2;
        this.puts('(', NC.None);
        this.putsNewline('do');
        this.indent += 2;
        yield this.writeItems(first);
        this.close(NC.Newline);
        if (e.delegate !== undefined) {
          this.puts('(', NC.None);
          this.putsSpace('delegate');
          this.indent += 2;
          this.writeVar(e.delegate, 'label', NC.None);
          this.close(NC.Newline);
        } else {
          for (const [i, c] of e.catches.entries()) {
            this.puts('(', NC.None);
            if (c.tag !== undefined) {
              this.putsSpace(c.isRef ? 'catch_ref' : 'catch');
              this.writeVar(c.tag, 'tag', NC.Newline);
            } else {
              this.putsNewline(c.isRef ? 'catch_all_ref' : 'catch_all');
            }
            this.indent += 2;
            yield this.writeItems(rest[i] ?? []);
            this.close(NC.Newline);
          }
        }
        this.endBlock();
        this.close(NC.Newline);
        return;
      }
      case 'if': {
        const [elseArm = []] = rest;
        if (!item.folded) {
          d.beginIfExpr?.(e);
          yield this.writeItems(first);
          d.afterIfTrueExpr?.(e);
          yield this.writeItems(elseArm);
          d.endIfExpr?.(e);
          return;
        }
        this.puts('(', NC.None);
        this.putsSpace('if');
        if (this.shownLabel(e.label)) this.writeName(this.shownLabel(e.label), NC.Space);
        this.writeBlockType(this.declaredBlockType(e));
        this.writeLabelComment(e.label);
        this.newline(true);
        this.indent += 2;
        // `(if bt foldedinstr* (then …))`: the items written before `(then`.
        yield this.writeItems(item.inner);
        this.beginBlock(this.shownLabel(e.label), LabelType.If, this.declaredBlockType(e));
        if (item.inner.length > 0) this.newline(true);
        this.puts('(', NC.None);
        this.putsNewline('then');
        this.indent += 2;
        yield this.writeItems(first);
        this.close(NC.Newline);
        if (e.ifFalse !== null && e.ifFalse.children.length > 0) {
          this.newline(true);
          this.puts('(', NC.None);
          this.putsNewline('else');
          this.indent += 2;
          yield this.writeItems(elseArm);
          this.close(NC.Newline);
        }
        this.endBlock();
        this.close(NC.Newline);
        return;
      }
    }
  }

  /**
   * Emit a constant expression as ONE folded s-expression, e.g.
   * `(ref.func $f)` or `(ref.i31 (global.get $g))`.
   *
   * This writer is linear (post-order) everywhere else, and deliberately so —
   * see {@link writeInitExpr}. But a few grammar slots take a single folded
   * instruction and have no `(item …)` / `(offset …)` wrapper to hold a linear
   * sequence; the table initializer is one, and losing it is not cosmetic (see
   * {@link writeTableDecl}).
   *
   * Only CONSTANT expressions are foldable here, which is what makes the
   * operand table below closed rather than a second copy of the instruction
   * set: the spec limits a constant expression to the const family, the `ref`
   * forms, `global.get`, extended-const arithmetic and the GC allocations, and
   * the validator enforces exactly that list. Anything else is rejected before
   * it reaches a slot that needs folding.
   *
   * The instruction's own text still comes from the ordinary delegate — the
   * `onXExpr` callbacks write a node's opcode and immediates and never touch
   * its children, so folding needs the operand ORDER and nothing else. No
   * immediate formatting is duplicated.
   *
   * Returns false when `e` is not a constant expression, leaving the output
   * untouched so the caller can fail loudly rather than emit something that
   * will not reparse.
   */
  private *writeFoldedConstExpr(e: Expr): WriteSteps<boolean> {
    const operands = constExprOperands(e);
    if (operands === null) return false;
    for (const operand of operands) {
      if (constExprOperands(operand) === null) return false;
    }

    // A table initializer is one line, as every declaration's constant
    // expression is (`oneLine`); released on EVERY exit, early ones included.
    this.oneLine++;
    try {
      this.puts('(', NC.None);
      this.indent += 2;
      // A leaf is a head with zero operands, so both cases are the same write.
      //
      // 🔧 The leaf used to go through `writeExprList([e])`, on the reasoning
      // that "a leaf's linear rendering IS its head". That held only while
      // linear was the default. Once folding became the default in 1.5.4 that
      // call emitted `(ref.func 0)` — already parenthesised — inside the parens
      // opened here, giving `(table $T0 10 funcref ((ref.func 0)))`, which does
      // not parse. `writeInstrHead` is what was meant: the head alone.
      this.writeInstrHead(e);
      for (const operand of operands) {
        if (!(yield this.writeFoldedConstExpr(operand))) return false;
      }
      this.close(NC.Space);
      return true;
    } finally {
      this.oneLine--;
    }
  }

  /**
   * Folded rendering for one expression: its operands AND how to write its head,
   * from a SINGLE switch.
   *
   * ⚠️ The existing const-expr folder splits these across two functions —
   * `constExprOperands` and `writeInstrHead` — and `const_expr_head_coupling.test.ts`
   * exists because nothing made them agree. A kind present in one and absent
   * from the other emits its operands TWICE, and the result still reparses as a
   * different module. That test is a guard against a hazard the shape created.
   *
   * This returns both halves from the same `case`, so the hazard cannot occur
   * here rather than being tested for. Returning `null` declines, and the caller
   * falls back to the linear renderer — which is always correct, just less
   * folded.
   *
   * A placeholder operand (`operandPlaceholder`, "the value is already on the
   * stack") folds when the placeholders form a PREFIX: they are omitted, and an
   * all-placeholder node folds to its head alone. Only a SCATTERED mix declines
   * (see the end of this function). (Until 2026-09-01 every placeholder declined;
   * this comment said so until code lens pass 2, 2026-10-28.)
   *
   * Control flow (block / loop / if / try / try_table) is not in this table: it
   * folds around a BODY rather than operands, in `writeFoldedControl`.
   */
  private foldSpec(
    e: Expr,
  ): { operands: Expr[]; head: (d: ExprVisitorDelegate) => void } | null {
    // A synthesized slot-filler means the operand is not structurally present.
    const usable = (x: Expr | undefined): boolean => x !== undefined && x.kind !== 'pop';

    const spec = ((): { operands: Expr[]; head: (d: ExprVisitorDelegate) => void } | null => {
      switch (e.kind) {
        // ---- leaves: no operands, so the folded form is `(instr imm*)` --------
        case 'const':
          return { operands: [], head: (d) => void d.onConstExpr?.(e) };
        case 'local.get':
          return { operands: [], head: (d) => void d.onLocalGetExpr?.(e) };
        case 'global.get':
          return { operands: [], head: (d) => void d.onGlobalGetExpr?.(e) };
        case 'ref.null':
          return { operands: [], head: (d) => void d.onRefNullExpr?.(e) };
        case 'ref.func':
          return { operands: [], head: (d) => void d.onRefFuncExpr?.(e) };
        case 'nop':
          return { operands: [], head: (d) => void d.onNopExpr?.(e) };
        case 'unreachable':
          return { operands: [], head: (d) => void d.onUnreachableExpr?.(e) };
        case 'memory.size':
          return { operands: [], head: (d) => void d.onMemorySizeExpr?.(e) };
        case 'table.size':
          return { operands: [], head: (d) => void d.onTableSizeExpr?.(e) };
        case 'data.drop':
          return { operands: [], head: (d) => void d.onDataDropExpr?.(e) };

        // ---- one operand ------------------------------------------------------
        case 'unary':
          return { operands: [e.value], head: (d) => void d.onUnaryExpr?.(e) };
        case 'drop':
          return { operands: [e.value], head: (d) => void d.onDropExpr?.(e) };
        case 'local.set':
          return { operands: [e.value], head: (d) => void d.onLocalSetExpr?.(e) };
        case 'local.tee':
          return { operands: [e.value], head: (d) => void d.onLocalTeeExpr?.(e) };
        case 'global.set':
          return { operands: [e.value], head: (d) => void d.onGlobalSetExpr?.(e) };
        case 'load':
          return { operands: [e.address], head: (d) => void d.onLoadExpr?.(e) };
        case 'ref.is_null':
          return { operands: [e.value], head: (d) => void d.onRefIsNullExpr?.(e) };
        case 'ref.as':
          return { operands: [e.value], head: (d) => void d.onRefAsNonNullExpr?.(e) };
        case 'any.convert_extern':
        case 'extern.convert_any':
          return { operands: [e.value], head: (d) => void d.onExternConvertExpr?.(e) };
        case 'ref.i31':
          return { operands: [e.value], head: (d) => void d.onRefI31Expr?.(e) };
        case 'memory.grow':
          return { operands: [e.delta], head: (d) => void d.onMemoryGrowExpr?.(e) };
        case 'array.len':
          return { operands: [e.ref], head: (d) => void d.onArrayLenExpr?.(e) };
        case 'ref.test':
          return { operands: [e.ref], head: (d) => void d.onRefTestExpr?.(e) };
        case 'ref.cast':
          // `ref.cast_desc_eq`'s descriptor is its second operand.
          return {
            operands: e.desc === undefined ? [e.ref] : [e.ref, e.desc],
            head: (d) => void d.onRefCastExpr?.(e),
          };
        case 'struct.get':
          return { operands: [e.ref], head: (d) => void d.onStructGetExpr?.(e) };
        case 'table.get':
          return { operands: [e.index], head: (d) => void d.onTableGetExpr?.(e) };

        // ---- two operands -----------------------------------------------------
        case 'binary':
          return { operands: [e.left, e.right], head: (d) => void d.onBinaryExpr?.(e) };
        case 'store':
          return { operands: [e.address, e.value], head: (d) => void d.onStoreExpr?.(e) };
        case 'ref.eq':
          return { operands: [e.left, e.right], head: (d) => void d.onRefEqExpr?.(e) };
        case 'struct.set':
          return { operands: [e.ref, e.value], head: (d) => void d.onStructSetExpr?.(e) };
        case 'array.get':
          return { operands: [e.ref, e.index], head: (d) => void d.onArrayGetExpr?.(e) };
        case 'array.new':
          return {
            operands: e.init === undefined ? [e.length] : [e.init, e.length],
            head: (d) => void d.onArrayNewExpr?.(e),
          };
        case 'table.set':
          return { operands: [e.index, e.value], head: (d) => void d.onTableSetExpr?.(e) };

        // ---- br / br_if / return are DELIBERATELY absent ----------------------
        //
        // Tried and reverted, because the differential caught it. All three
        // transfer a value that sits on the stack, put there by a PRECEDING
        // SIBLING rather than held as a child — `(br $l)` is legal folded WAT,
        // but the value it carries is not inside the parens.
        //
        // Folding them produced output that did not assemble at all:
        //
        //     (i32.const 1
        //       br
        //
        // The preceding sibling's closing paren was still pending when the leaf
        // path re-entered the linear writer for the branch. `br_if` was worse —
        // it assembled and produced DIFFERENT BYTES, which is the failure mode
        // that gets shipped.
        //
        // Reverting cost the folded form nothing it can express correctly: a
        // stack-carried value has no folded spelling here (placeholder operands
        // fold only as an omitted prefix, see `foldSpec`). Corpus equivalence went
        // 4/421 back to 421/421.
        // ---- branch and return -----------------------------------------------
        //
        // All four carry `values: Expr[]` — the operands pushed before the
        // transfer — and the ones with a condition or index put THAT on top of
        // them. So the folded operand order is `values…` then `cond`/`value`,
        // which is the order `(br_if $l v1 v2 cond)` spells.
        //
        // ⚠️ An earlier pass declared these unfoldable, on the reading that a
        // branch's value lives on the stack and cannot be a child. That was
        // wrong: it came from reading the interfaces with `grep -A 9`, which
        // stops inside the docstrings that precede `values` — so the field was
        // never seen. Folding them with `operands: []` then emitted the head
        // while the linear writer still rendered the value, producing
        // `(i32.const 1 br 0)`. The fix was the field list, not the concept.
        //
        // `BrTableExpr`'s own docstring records the same mistake being made
        // once before: "the first child landed in the index slot and the real
        // index was dropped".
        case 'br':
          // The condition is the LAST operand when there is one — a folded
          // `br_if` writes its carried values first, then the condition.
          return {
            operands: e.condition !== undefined ? [...e.values, e.condition] : [...e.values],
            head: (d) => void d.onBrExpr?.(e),
          };
        case 'return':
          return { operands: [...e.values], head: (d) => void d.onReturnExpr?.(e) };
        case 'br_table':
          return { operands: [...e.values, e.condition], head: (d) => void d.onBrTableExpr?.(e) };

        // ---- three operands ---------------------------------------------------
        case 'select':
          return {
            operands: [e.val1, e.val2, e.condition],
            head: (d) => void d.onSelectExpr?.(e),
          };
        case 'memory.copy':
          return {
            operands: [e.dest, e.source, e.size],
            head: (d) => void d.onMemoryCopyExpr?.(e),
          };
        case 'memory.fill':
          return {
            operands: [e.dest, e.value, e.size],
            head: (d) => void d.onMemoryFillExpr?.(e),
          };

        // ---- variadic ---------------------------------------------------------
        case 'call':
          return { operands: [...e.operands], head: (d) => void d.onCallExpr?.(e) };
        case 'struct.new':
          // The `_desc` form's descriptor is the last operand.
          return {
            operands: e.desc === undefined ? [...e.operands] : [...e.operands, e.desc],
            head: (d) => void d.onStructNewExpr?.(e),
          };
        case 'array.new_fixed':
          return { operands: [...e.operands], head: (d) => void d.onArrayNewFixedExpr?.(e) };
        case 'throw':
          return { operands: [...e.operands], head: (d) => void d.onThrowExpr?.(e) };
        // `rethrow N` carries no operands — it re-raises the exception caught by
        // the handler at depth N — so it folds as a leaf, `(rethrow 0)`.
        case 'rethrow':
          return { operands: [], head: (d) => void d.onRethrowExpr?.(e) };
        // `call_indirect`'s callee is the table index and comes LAST in the
        // operand order, after the arguments -- the same order the stack sees.
        case 'call_indirect':
          return {
            operands: [...e.operands, e.callee],
            head: (d) => void d.onCallIndirectExpr?.(e),
          };

        default:
          // Every other PLAIN instruction nests too (divergence W11): the
          // visitor hands over its operands in evaluation order — the order a
          // folded form writes them — and writes its head alone. The cases
          // above predate this and agree with it. A structured kind wraps a
          // body, not operands, and still declines here.
          // A `pop` is not an instruction: it writes nothing, and nests nowhere.
          if (STRUCTURED.has(e.kind) || e.kind === 'pop') return null;
          return {
            operands: this.plainOperands(e),
            head: (d) => void new ExprVisitor(d).visitShallow(e, () => {}),
          };
      }
    })();

    if (spec === null) return null;

    // A placeholder operand means "this value is already on the stack". Folded
    // WAT CAN say that — `(local.set 0)` with no operand is legal, and both
    // upstream wabt and upstream binaryen accept it — so a node whose operands
    // are ALL stack-sourced folds to its head alone rather than declining.
    //
    // This used to decline, dropping the whole subtree to the linear writer and
    // emitting a bare `local.set 0`. That is equally legal WAT and equally
    // correct, but nothing downstream that reads folded input could consume it.
    //
    // A MIX folds too, so long as the placeholders form a PREFIX — which they
    // always do, because the reader fills operands from the top of the stack
    // down, so the DEEPEST slots are the ones that run out.
    //
    // 🔧 Corrected 2026-09-01. This used to decline every mix, arguing that
    // `(i32.store (value))` gives one operand for two slots and "a reader
    // assigns it to the FIRST", filling the address with the value. That is
    // backwards. Folding is defined by UNFOLDING: `(instr a b)` is `a b instr`,
    // so the written operands land in the LAST slots and the stack supplies the
    // rest. Measured, not argued — with a non-commutative callee to make slot
    // order observable:
    //
    //     (i32.const 3) (call $sub (i32.const 1))          => 2, i.e. 3 - 1
    //     (i32.const 16) (i32.store (i32.const 42))        stores 42 AT 16
    //
    // Both are the very cases the old comment named as unsafe. So a prefix of
    // stack-sourced operands is expressed by OMITTING it, and the all-stack case
    // is just the whole list omitted rather than a rule of its own.
    //
    // ⚠️ A SCATTERED mix is inexpressible — positional operands cannot skip a
    // hole in the middle — so that case declines, and `writeFoldedSiblings`
    // writes it as its operands then a bare head. Our binary reader DOES make
    // it: a multi-value producer's earlier values are `pop`s mid-list
    // (`(call $cmp (call $pair …) (call $pair …))`). S7's prediction counts
    // those siblings as items of the enclosing fold (`text-form.ts`, `items`).
    const firstUsable = spec.operands.findIndex((op) => usable(op));
    if (firstUsable === -1) return { operands: [], head: spec.head };
    if (!spec.operands.slice(firstUsable).every((op) => usable(op))) return null;
    return firstUsable === 0
      ? spec
      : { operands: spec.operands.slice(firstUsable), head: spec.head };
  }

  /**
   * Write `e` folded, returning false if it (or anything beneath it) declines.
   *
   * ⚠️ A false return may come AFTER output has been written, so the caller must
   * not treat it as "nothing happened". `writeExprList` therefore decides
   * foldability for the whole expression up front via {@link canFold} and only
   * then commits — the same reason `writeFoldedConstExpr` pre-checks its
   * operands rather than discovering the problem halfway through.
   */
  private *writeFoldedExprSteps(e: Expr): WriteSteps<boolean> {
    // A `pop` is a value already on the stack: folded, as linear, it writes
    // nothing — `(if (then …))` takes its condition from the stack.
    if (e.kind === 'pop') return true;
    if (
      e.kind === 'block' || e.kind === 'loop' || e.kind === 'if' || e.kind === 'try' ||
      e.kind === 'try_table'
    ) {
      return ((yield this.writeFoldedControlSteps(e)) as boolean);
    }
    const spec = this.foldSpec(e);
    if (spec === null) return ((yield this.writeFoldedSiblingsSteps(e)) as boolean);
    this.puts('(', NC.None);
    this.indent += 2;
    if (spec.operands.length === 0) {
      // A leaf's linear rendering IS its head — nothing to interleave. Uses the
      // LINEAR path directly: going through writeExprList would re-enter the
      // folding branch and wrap the leaf in a second pair of parens.
      this.writeExprListLinear([e]);
    } else {
      spec.head(this.makeDelegate());
      for (const op of spec.operands) {
        if (!((yield this.writeFoldedExprSteps(op)) as boolean)) return false;
      }
    }
    this.close(NC.Newline);
    return true;
  }

  /**
   * A plain instruction `foldSpec` cannot nest — no operand spec for its kind,
   * or placeholders scattered through its operands — written FOLDED all the
   * same: its operands as folded siblings, in evaluation order, then its head
   * in parentheses, `(a) (b) (op imm*)`. That unfolds to exactly `a b op`.
   *
   * The owner rule (cmem/best-practices.md, 2026-09-10): "anything written
   * linearly can be written folded by putting parentheses around the
   * instruction" — "this has no folded form" is never a reason. This used to
   * DECLINE instead, and a decline sent the whole top-level expression, and
   * every block in it, to the linear writer (divergence W11). A `pop` operand
   * is already on the stack and writes nothing, as in linear form.
   */
  private *writeFoldedSiblingsSteps(e: Expr): WriteSteps<boolean> {
    if (STRUCTURED.has(e.kind)) return false; // its body is not operands
    for (const op of this.plainOperands(e)) {
      if (op.kind !== 'pop' && !((yield this.writeFoldedExprSteps(op)) as boolean)) return false;
    }
    this.puts('(', NC.None);
    this.indent += 2;
    new ExprVisitor(this.makeDelegate()).visitShallow(e, () => {});
    this.close(NC.Newline);
    return true;
  }

  /** A plain instruction's operands, in evaluation order. */
  private plainOperands(e: Expr): Expr[] {
    const out: Expr[] = [];
    new ExprVisitor({}).visitShallow(e, (op) => out.push(op));
    return out;
  }

  /**
   * Folded rendering for the block-structured expressions.
   *
   * These fold around a BODY rather than around operands, so they do not fit
   * {@link foldSpec}. The distinction matters in one useful way: a folded
   * `(block …)` wraps an instruction SEQUENCE, so its body may itself be linear
   * — which means block and loop always fold, whatever they contain. Only the
   * `if` condition is an operand, and only that can force a decline.
   *
   * The label stack is pushed and popped exactly as the linear path does. `br`
   * depths are resolved against it, so skipping that would silently renumber
   * every branch inside the body — the folded form drops the `end` keyword, not
   * the scope it delimited.
   *
   * Indentation: each `(` is followed by `indent += 2`, and `close()` takes the
   * 2 back. 🔧 Every construct here also subtracted 2 by hand before closing,
   * so the indentation drifted two columns LEFT per block, clause and `if` —
   * nested code ran into the margin. Bytes were never affected; it was hidden
   * while `generateNames` labelled every block, because a labelled one wrapped
   * onto a fresh line.
   */
  private *writeFoldedControlSteps(e: Expr): WriteSteps<boolean> {
    switch (e.kind) {
      case 'block':
      case 'loop': {
        const isLoop = e.kind === 'loop';
        // Entry values run BEFORE the construct, so they fold as its preceding
        // siblings: `(i32.const 7) (block (param i32) …)`.
        for (const v of e.params?.values ?? []) {
          if (v.kind !== 'pop') (yield this.writeFoldedExprSteps(v)) as boolean;
        }
        this.puts('(', NC.None);
        this.putsSpace(isLoop ? 'loop' : 'block');
        if (this.shownLabel(e.label)) this.writeName(this.shownLabel(e.label), NC.Space);
        this.writeBlockType(this.declaredBlockType(e));
        this.writeLabelComment(e.label);
        this.newline(true);
        this.beginBlock(
          this.shownLabel(e.label),
          isLoop ? LabelType.Loop : LabelType.Block,
          this.declaredBlockType(e),
        );
        this.indent += 2;
        yield this.writeExprListSteps(isLoop ? e.body.children : e.children);
        this.endBlock();
        this.close(NC.Newline);
        return true;
      }
      case 'try_table': {
        // `(try_table $l (result T) (catch $tag $target)* instr*)` (divergence
        // W11: it never folded, and a `try_table` sent its whole expression
        // linear). The catch clauses name ENCLOSING labels, so they are written
        // BEFORE this one's label is pushed — as the linear writer does.
        for (const v of e.params?.values ?? []) {
          if (v.kind !== 'pop') (yield this.writeFoldedExprSteps(v)) as boolean;
        }
        this.puts('(', NC.None);
        this.putsSpace('try_table');
        if (this.shownLabel(e.label)) this.writeName(this.shownLabel(e.label), NC.Space);
        this.writeBlockType(this.declaredBlockType(e));
        this.writeLabelComment(e.label);
        this.newline(true);
        this.indent += 2;
        for (const tc of e.catches) this.writeTableCatch(tc);
        this.beginBlock(this.shownLabel(e.label), LabelType.TryTable, this.declaredBlockType(e));
        yield this.writeExprListSteps(e.body.children);
        this.endBlock();
        this.close(NC.Newline);
        return true;
      }
      case 'try': {
        // `(try $l (result T) (do instr*) (catch $tag instr*) (catch_all instr*))`
        //
        // Unlike `block`, the arms are named CLAUSES rather than a bare
        // sequence, so each gets its own paren. A `delegate` replaces the
        // handlers entirely.
        for (const v of e.params?.values ?? []) {
          if (v.kind !== 'pop') (yield this.writeFoldedExprSteps(v)) as boolean;
        }
        this.puts('(', NC.None);
        this.putsSpace('try');
        if (this.shownLabel(e.label)) this.writeName(this.shownLabel(e.label), NC.Space);
        this.writeBlockType(this.declaredBlockType(e));
        this.newline(true);
        this.beginBlock(this.shownLabel(e.label), LabelType.Try, this.declaredBlockType(e));
        this.indent += 2;

        this.puts('(', NC.None);
        this.putsNewline('do');
        this.indent += 2;
        yield this.writeExprListSteps(e.body.children);
        this.close(NC.Newline);

        if (e.delegate !== undefined) {
          this.puts('(', NC.None);
          this.putsSpace('delegate');
          this.indent += 2;
          this.writeVar(e.delegate, 'label', NC.None);
          this.close(NC.Newline);
        } else {
          for (const c of e.catches) {
            this.puts('(', NC.None);
            if (c.tag !== undefined) {
              this.putsSpace(c.isRef ? 'catch_ref' : 'catch');
              this.writeVar(c.tag, 'tag', NC.Newline);
            } else {
              this.putsNewline(c.isRef ? 'catch_all_ref' : 'catch_all');
            }
            this.indent += 2;
            yield this.writeExprListSteps(c.body.children);
            this.close(NC.Newline);
          }
        }

        this.endBlock();
        this.close(NC.Newline);
        return true;
      }
      case 'if': {
        // `(if blocktype? folded-cond (then instr*) (else instr*)?)`. The
        // condition is an OPERAND; a placeholder there — the value is already on
        // the stack — writes nothing, `(if (then …))` (divergence W11: it used
        // to decline, sending the construct linear).
        if (!this.canFold(e.condition) || !this.canFoldEntry(e)) return false;
        this.puts('(', NC.None);
        this.putsSpace('if');
        if (this.shownLabel(e.label)) this.writeName(this.shownLabel(e.label), NC.Space);
        this.writeBlockType(this.declaredBlockType(e));
        this.writeLabelComment(e.label);
        this.newline(true);
        this.indent += 2;
        // `(if bt foldedinstr* (then …))`: the entry values, then the condition.
        for (const v of e.params?.values ?? []) {
          if (v.kind !== 'pop') (yield this.writeFoldedExprSteps(v)) as boolean;
        }
        (yield this.writeFoldedExprSteps(e.condition)) as boolean;
        this.beginBlock(this.shownLabel(e.label), LabelType.If, this.declaredBlockType(e));
        // Nothing written before `(then` when every one of those is a `pop`: no
        // blank line for it.
        const wroteHead = e.condition.kind !== 'pop' ||
          (e.params?.values ?? []).some((v) => v.kind !== 'pop');
        if (wroteHead) this.newline(true);
        this.puts('(', NC.None);
        this.putsNewline('then');
        this.indent += 2;
        yield this.writeExprListSteps(e.ifTrue.children);
        this.close(NC.Newline);
        if (e.ifFalse !== null && e.ifFalse.children.length > 0) {
          this.newline(true);
          this.puts('(', NC.None);
          this.putsNewline('else');
          this.indent += 2;
          yield this.writeExprListSteps(e.ifFalse.children);
          this.close(NC.Newline);
        }
        this.endBlock();
        this.close(NC.Newline);
        return true;
      }
      default:
        return false;
    }
  }

  /**
   * Whether a carrier's entry values fold. A `pop` among them is a value
   * already on the stack: it writes nothing, folded as in linear form, so it
   * no longer declines (divergence W11 — it sent the block linear).
   */
  /** A carrier's entry values: each must fold too (a `pop` writes nothing). */
  private entryValues(e: { readonly params?: BlockParams }): readonly Expr[] {
    return e.params?.values ?? [];
  }

  private canFoldEntry(e: { readonly params?: BlockParams }): boolean {
    return this.entryValues(e).every((v) => this.canFold(v));
  }

  /**
   * Whether `e` and every descendant can be folded — checked before committing output. Every
   * node that must fold goes on a worklist (nesting option 2, 2026-11-30: recursing, a deep
   * operand chain spent one host frame per level); the answer is no at the first that cannot.
   */
  private canFold(root: Expr): boolean {
    const work: Expr[] = [root];
    while (work.length > 0) {
      const e = work.pop()!;
      if (e.kind === 'pop') continue; // writes nothing (`writeFoldedExpr`)
      // A folded block or loop wraps an instruction SEQUENCE, so its body may be
      // linear inside — there is nothing about its contents that can prevent the
      // wrapper. `if` is different only because its condition is an operand.
      // `try` wraps CLAUSES, each holding an instruction sequence, so like block
      // and loop nothing in its contents can prevent the wrapper.
      if (e.kind === 'block' || e.kind === 'loop' || e.kind === 'try' || e.kind === 'try_table') {
        pushAll(work, this.entryValues(e));
        continue;
      }
      if (e.kind === 'if') {
        work.push(e.condition);
        pushAll(work, this.entryValues(e));
        continue;
      }
      const spec = this.foldSpec(e);
      if (spec === null) {
        // `writeFoldedSiblings`: every plain instruction folds, as siblings.
        if (STRUCTURED.has(e.kind)) return false;
        pushAll(work, this.plainOperands(e));
        continue;
      }
      pushAll(work, spec.operands);
    }
    return true;
  }

  /**
   * Write one instruction's opcode and immediates WITHOUT its operands.
   *
   * The delegate callbacks already have exactly this shape — the post-order
   * visitor is what supplies children, not the callback — so this dispatches
   * to the same method the linear path uses. Only the kinds that can carry an
   * operand inside a constant expression need an entry.
   *
   * INTENT — THIS SWITCH IS COUPLED TO `constExprOperands`, and the coupling is
   * not visible from either side. Every kind that function returns a NON-EMPTY
   * operand list for must have a case here. If one is missing, the `default`
   * below writes the instruction *and* its operands (a full linear rendering),
   * and `writeFoldedConstExpr` then writes the operands a second time — so the
   * emitted WAT carries a duplicated operand and still REPARSES, producing a
   * different module with no diagnostic. Same shape as the `writeCatch`
   * duplication (T10.6). Verified by deleting the `ref.i31` case: a table
   * initializer came out as `(i32.const 7 ref.i31 (i32.const 7))`.
   *
   * Gated by `tests/wabt-ts/writer/const_expr_head_coupling.test.ts` (T13.21), which
   * reads both switches out of this file and fails if they drift.
   */
  private writeInstrHead(e: Expr): void {
    const d = this.makeDelegate();
    switch (e.kind) {
      case 'ref.i31':
        d.onRefI31Expr?.(e);
        return;
      case 'any.convert_extern':
      case 'extern.convert_any':
        d.onExternConvertExpr?.(e);
        return;
      case 'binary':
        d.onBinaryExpr?.(e);
        return;
      case 'struct.new':
        d.onStructNewExpr?.(e);
        return;
      case 'array.new':
        d.onArrayNewExpr?.(e);
        return;
      case 'array.new_fixed':
        d.onArrayNewFixedExpr?.(e);
        return;
      default:
        // Every other constant-expression head is a LEAF — `i32.const`,
        // `ref.func`, `ref.null`, `global.get` — and a leaf's head is exactly
        // its linear rendering.
        //
        // ⚠️ This must be the LINEAR writer, not `writeExprList`. Since 1.5.4
        // that folds by default, so it would parenthesise the head inside the
        // parens the caller has already opened: `((ref.func 0))`, which does not
        // parse. The old comment here called this branch unreachable, which was
        // true only while `writeFoldedConstExpr` special-cased leaves — it no
        // longer does, and the two mistakes cancelled out into valid output for
        // exactly as long as linear was the default.
        this.writeExprListLinear([e]);
    }
  }

  // -------------------------------------------------------------------------
  // Module-level section writers
  // -------------------------------------------------------------------------

  private writeTypeEntry(te: TypeEntry): void {
    this.openSpace('type');
    this.writeNameOrIndex(this.shown((r) => r.types, te.name), this.typeIdx++, NC.Space);
    // `(sub final? $super*)` wraps the comptype. Absent means the bare
    // shorthand, which already implies `sub final` with no supertypes.
    if (te.sub !== undefined) {
      this.openSpace('sub');
      if (te.sub.final) this.puts('final', NC.Space);
      for (const sup of te.sub.supertypes) this.writeVar(sup, 'type', NC.Space);
    }
    // Custom descriptors: siblings of the comptype, describes first.
    if (te.describes !== undefined) {
      this.openSpace('describes');
      this.writeVar(te.describes, 'type', NC.None);
      this.closeSpace();
    }
    if (te.descriptor !== undefined) {
      this.openSpace('descriptor');
      this.writeVar(te.descriptor, 'type', NC.None);
      this.closeSpace();
    }
    switch (te.kind) {
      case 'func':
        this.openSpace('func');
        this.writeFuncSig(te.sig);
        this.closeSpace();
        break;
      case 'struct': {
        this.openSpace('struct');
        let fi = 0;
        for (const f of te.fields) {
          this.openSpace('field');
          this.writeNameOrIndex(this.shown((r) => r.fields.get(te.name), f.name), fi++, NC.Space);
          this.writeField(f);
          this.closeSpace();
        }
        this.closeSpace();
        break;
      }
      case 'array': {
        this.openSpace('array');
        // The spec's form is `(array fieldtype)`, and `wasm-tools` takes only
        // that — so the `(field …)` wrapper goes in ONLY when the field has a
        // name, which that form is the sole way to write (A1). Upstream wabt
        // and binaryen read both.
        const fieldName = this.shown((r) => r.fields.get(te.name), te.field.name);
        if (fieldName !== '') {
          this.openSpace('field');
          this.writeName(fieldName, NC.Space);
          this.writeField(te.field);
          this.closeSpace();
        } else {
          this.writeField(te.field);
        }
        this.closeSpace();
        break;
      }
    }
    if (te.sub !== undefined) this.closeSpace(); // closes (sub …)
    this.closeNewline();
  }

  private writeField(f: Field): void {
    if (f.mutable) {
      this.openSpace('mut');
      this.writeType(f.type, NC.Space);
      this.closeSpace();
    } else {
      this.writeType(f.type, NC.Space);
    }
  }

  private writeLimits(lim: Limits): void {
    if (lim.is64) this.writef('i64');
    this.writef(`${lim.initial}`);
    if (lim.max !== undefined) this.writef(`${lim.max}`);
    if (lim.isShared) this.writef('shared');
    // `(pagesize N)` trails the limits, AFTER `shared`, and N is the size in
    // BYTES while the IR holds its log2.
    if (lim.pageSizeLog2 !== undefined) {
      this.openSpace('pagesize');
      this.writef(`${2 ** lim.pageSizeLog2}`);
      this.closeSpace();
    }
  }

  /** Write standalone `(import "m" "f" ...)` entry. */
  private writeImport(imp: Import): void {
    this.openSpace('import');
    this.writeQuotedString(imp.module, NC.Space);
    this.writeQuotedString(imp.field, NC.Space);
    switch (imp.kind) {
      case ExternalKind.Func:
        this.writeFuncBegin(imp.func, /*isImport*/ true, imp.exact === true);
        this.closeSpace();
        break;
      case ExternalKind.Table:
        this.writeTableDecl(imp.table);
        break;
      case ExternalKind.Memory:
        this.writeMemoryDecl(imp.memory);
        break;
      case ExternalKind.Global:
        this.writeGlobalBegin(imp.global, /*isImport*/ true);
        this.closeSpace();
        break;
      case ExternalKind.Tag:
        this.writeTagDecl(imp.tag);
        break;
    }
    this.closeNewline();
  }

  /**
   * Emit the function's `(type N)` type-use.
   *
   * A SIGNATURE does not identify a type: `(sub (func))` and
   * `(sub final (func))` are both `() -> ()` but are not interchangeable. So
   * printing only the inline `(param …) (result …)` loses which type the
   * function actually has, and re-parsing picks whichever entry a structural
   * match lands on. That was invisible while `synthesizeTypes` re-derived the
   * index on both sides — both were equally wrong, so the bytes agreed — and
   * surfaced as soon as an explicit type-use became authoritative (T7.14).
   * wabt's own `wasm2wat` prints it for the same reason.
   */
  private writeFuncTypeUse(func: Func): void {
    // Absent: no type index yet, and the inline signature says it all.
    if (func.typeVar === undefined || func.typeVar.kind !== 'index') return;
    this.openSpace('type');
    this.writeVar(func.typeVar, 'type', NC.None);
    this.closeSpace();
  }

  /**
   * Write the `(func ...)` header of an IMPORTED function: name, inline
   * exports, type use, and its signature — with its param names (N1), which an
   * import can carry like any function.
   */
  private writeFuncBegin(func: Func, _isImport: boolean, exact = false): void {
    this.openSpace('func');
    this.writeNameOrIndex(this.shown((r) => r.functions, func.name), this.funcIdx, NC.Space);
    this.writeInlineExports(ExternalKind.Func, this.funcIdx);
    // An exact import's type use sits in `(exact …)` (custom descriptors).
    if (exact) this.openSpace('exact');
    this.writeFuncTypeUse(func);
    this.writeParams(func.sig.params, new Map(localNameEntries(func.locals)));
    this.writeTypes(func.sig.results, 'result');
    if (exact) this.closeSpace();
    this.funcIdx++;
  }

  private writeFunc(func: Func): void {
    this.openSpace('func');
    this.writeNameOrIndex(this.shown((r) => r.functions, func.name), this.funcIdx, NC.Space);
    this.writeInlineExports(ExternalKind.Func, this.funcIdx);
    this.writeFuncTypeUse(func);
    this.funcIdx++;
    // Params: a named one on its own, consecutive unnamed ones as one group.
    const localNames = new Map(localNameEntries(func.locals));
    this.writeParams(func.sig.params, localNames);
    this.writeTypes(func.sig.results, 'result');
    this.newline(false);
    // Locals. 🔧 N1: a NAMED local is written with its name — it had none to
    // write, the parser having discarded it ("local might have no name —
    // that's fine" stood here). An unnamed one keeps this writer's one-per-group
    // form.
    const declared = func.locals.slice(func.sig.params.length);
    if (declared.length > 0) {
      for (const local of declared) {
        this.openSpace('local');
        if (local.name !== undefined) this.writeName(local.name, NC.Space);
        this.writeType(local.type, NC.Space);
        this.closeSpace();
      }
      this.newline(false);
    }
    // Body
    this.beginFunc(func);
    this.labelFunc = func.name;
    this.bodyLocalNames = localNames;
    // S7: a body is written back as it was written — bare, folded, or any mix
    // (`text-form.ts`). Forms that do not fit the body fall back to `fold`.
    const forms = this.opts.asWritten ? writtenForms(this.module, func) : undefined;
    const written = forms === undefined ? null : this.writtenItems(func.body.children, forms);
    if (written !== null) {
      runWriteSteps(this.writeItems(written));
    } else {
      this.writeExprList(func.body.children);
    }
    this.bodyLocalNames = undefined;
    this.endFunc();
    this.closeNewline();
  }

  /**
   * A function's params, as upstream wasm2wat writes them: a NAMED param on
   * its own, `(param $a i32)`; a run of consecutive unnamed ones as one group,
   * `(param i32 i64)`. With no names at all that is the single group this
   * wrote before N1 — whose placeholder comment promised "individually
   * ($name i32)" and never did, having no names to write.
   */
  private writeParams(types: ValueType[], names: Map<number, string> | undefined): void {
    let i = 0;
    while (i < types.length) {
      this.openSpace('param');
      const name = names?.get(i);
      if (name !== undefined) {
        this.writeName(name, NC.Space);
        this.writeType(types[i++]!, NC.Space);
      } else {
        while (i < types.length && names?.get(i) === undefined) {
          this.writeType(types[i++]!, NC.Space);
        }
      }
      this.closeSpace();
    }
  }

  /** The param/local names of the function whose body is being written. */
  private bodyLocalNames: Map<number, string> | undefined;

  /** A local reference by its NAME where it has one (as upstream prints it), else by index. */
  private writeLocalVar(v: Var): void {
    const name = v.kind === 'index' ? this.bodyLocalNames?.get(v.value) : undefined;
    if (name !== undefined) this.writeName(name, NC.Newline);
    else this.writeVar(v, 'local', NC.Newline);
  }

  private writeGlobalBegin(g: Global, _isImport: boolean): void {
    this.openSpace('global');
    this.writeNameOrIndex(this.shown((r) => r.globals, g.name), this.globalIdx, NC.Space);
    this.writeInlineExports(ExternalKind.Global, this.globalIdx);
    this.globalIdx++;
    if (g.mutable) {
      this.openSpace('mut');
      this.writeType(g.type, NC.Space);
      this.closeSpace();
    } else {
      this.writeType(g.type, NC.Space);
    }
  }

  private writeGlobal(g: Global): void {
    this.writeGlobalBegin(g, false);
    this.writeInitExpr(g.init);
    this.closeNewline();
  }

  private writeTableDecl(t: Table): void {
    this.openSpace('table');
    this.writeNameOrIndex(this.shown((r) => r.tables, t.name), this.tableIdx, NC.Space);
    this.writeInlineExports(ExternalKind.Table, this.tableIdx);
    this.tableIdx++;
    this.writeLimits(t.limits);
    this.writeType(t.elemType, NC.Space);
    // T10.3. Dropping `t.init` here was not cosmetic: a NON-NULLABLE element
    // type has no default value, so the spec REQUIRES the `0x40` init form
    // for it, and the re-encoded plain form is rejected outright.
    //
    // The table grammar takes ONE FOLDED instruction here and has no
    // `(item …)` wrapper to hold a linear sequence, which is why this needed
    // `writeFoldedConstExpr` rather than the usual `writeInitExpr`.
    const init = t.init?.children ?? [];
    if (init.length === 1) {
      if (!runWriteSteps(this.writeFoldedConstExpr(init[0]!))) {
        throw new Error(
          `wat writer: table initializer is not a constant expression ` +
            `(${init[0]!.kind}); it cannot be written in the folded form ` +
            `the table grammar requires`,
        );
      }
    } else if (init.length > 1) {
      // A constant expression is `instr*`, but the table slot holds exactly
      // one folded instruction — and the IR stores one expression TREE per
      // element, so more than one is a decoder bug rather than valid input.
      throw new Error(
        `wat writer: table initializer has ${init.length} expressions; ` +
          `the table grammar holds exactly one`,
      );
    }
    this.closeNewline();
  }

  private writeMemoryDecl(m: Memory): void {
    this.openSpace('memory');
    this.writeNameOrIndex(this.shown((r) => r.memories, m.name), this.memoryIdx, NC.Space);
    this.writeInlineExports(ExternalKind.Memory, this.memoryIdx);
    this.memoryIdx++;
    this.writeLimits(m.limits);
    this.closeNewline();
  }

  private writeTagDecl(tag: Tag): void {
    this.openSpace('tag');
    this.writeNameOrIndex(this.shown((r) => r.tags, tag.name), this.tagIdx, NC.Space);
    this.writeInlineExports(ExternalKind.Tag, this.tagIdx);
    this.tagIdx++;
    // Its `(type N)` then its signature, as upstream wasm2wat prints a tag and
    // as a function's type-use is printed: of several identical types, the
    // signature alone does not say which (Q9).
    if (tag.typeVar?.kind === 'index') {
      this.openSpace('type');
      this.writeVar(tag.typeVar, 'type', NC.None);
      this.closeSpace();
    }
    this.writeFuncSig(tag.sig);
    this.closeNewline();
  }

  private writeExport(exp: Export): void {
    if (this.isInlineExport(exp)) return;
    this.openSpace('export');
    this.writeQuotedString(exp.name, NC.Space);
    // The keyword IS the index space the export names.
    const kindStr: IndexSpace = exp.kind === ExternalKind.Func
      ? 'func'
      : exp.kind === ExternalKind.Global
      ? 'global'
      : exp.kind === ExternalKind.Table
      ? 'table'
      : exp.kind === ExternalKind.Memory
      ? 'memory'
      : 'tag';
    this.openSpace(kindStr);
    this.writeVar(exp.var, kindStr, NC.Space);
    this.closeSpace();
    this.closeNewline();
  }

  private writeElemSegment(seg: ElemSegment): void {
    this.openSpace('elem');
    this.writeNameOrIndex(this.shown((r) => r.elements, seg.name), this.elemSegIdx++, NC.Space);

    if (seg.kind === 'active') {
      // Emit table ref unless it's table 0
      const tableIdx = this.resolveVarIndex(seg.tableVar, ExternalKind.Table);
      if (tableIdx !== 0) {
        this.openSpace('table');
        this.writeVar(seg.tableVar, 'table', NC.Space);
        this.closeSpace();
      }
      this.writeOffsetExpr(seg.offset);
    } else if (seg.kind === 'declared') {
      this.putsSpace('declare');
    }

    // Element type and values
    // The `func $a $b` shorthand IS the funcidx elemlist, whose element type
    // is the non-nullable `(ref func)`. Gating it on the NULLABLE `funcref`
    // was backwards: it printed a `funcref` segment in a spelling that means
    // `(ref func)`, so the declared nullability was lost in the text and the
    // re-encode came back a different segment.
    const useFuncShorthand = isRefValueType(seg.elemType) && !seg.elemType.nullable &&
      seg.elemType.heapType.kind === 'abstract' && seg.elemType.heapType.name === 'func' &&
      seg.elemExprs.every((ee) => ee.children.length === 1 && ee.children[0]?.kind === 'ref.func');

    if (useFuncShorthand) {
      this.putsSpace('func');
      for (const ee of seg.elemExprs) {
        const e = ee.children[0];
        if (e?.kind === 'ref.func') this.writeVar(e.func, 'func', NC.Space);
      }
    } else {
      this.writeType(seg.elemType, NC.Space);
      for (const ee of seg.elemExprs) {
        this.writeElemExpr(ee);
      }
    }
    this.closeNewline();
  }

  private writeDataSegment(seg: DataSegment): void {
    this.openSpace('data');
    this.writeNameOrIndex(this.shown((r) => r.dataSegments, seg.name), this.dataSegIdx++, NC.Space);
    if (seg.kind === 'active') {
      const memIdx = this.resolveVarIndex(seg.memoryVar, ExternalKind.Memory);
      if (memIdx !== 0) {
        this.openSpace('memory');
        this.writeVar(seg.memoryVar, 'memory', NC.Space);
        this.closeSpace();
      }
      this.writeOffsetExpr(seg.offset);
    }
    this.writeQuotedData(seg.data);
    this.closeNewline();
  }

  private writeStartFunction(v: Var): void {
    this.openSpace('start');
    this.writeVar(v, 'func', NC.None);
    this.closeNewline();
  }

  private writeCustom(c: Custom): void {
    // The `name` section's place (M2f): its names are written as the `$` ids,
    // and the text format has no spelling for where the section sat.
    if (c.data === null) return;
    const data = c.data;
    this.openSpace('@custom');
    this.writeQuotedString(c.name, NC.Space);
    // The position the section held (C2): printed so the text assembles back
    // to the same binary. A custom with no recorded position prints none and
    // is appended, as it would have been.
    if (c.precedingSection !== undefined) {
      this.putsSpace(placementText(c.precedingSection));
    }
    this.writeQuotedData(data);
    this.closeNewline();
  }

  // -------------------------------------------------------------------------
  // Top-level module writer
  // -------------------------------------------------------------------------

  writeModule(): string {
    this.buildExportMap();

    this.openSpace('module');
    if (this.module.name.length > 0) {
      this.writeName(this.module.name, NC.Newline);
    } else {
      this.newline(false);
    }

    // 1. Type section, walked as REC GROUPS. Writing the entries flat dropped
    //    both the `(rec …)` wrapper and — via writeTypeEntry — the `(sub …)`
    //    declarations, so a wasm2wat round-trip silently lost the recursion
    //    and the subtype relations. It still REPARSED, which is why a
    //    "does it round-trip" check did not catch it.
    //    An EMPTY `(rec)`, which only the fidelity table holds, is written
    //    where it was (CL23).
    const typeGroups = withEmptyRecGroups(
      recGroups(this.module.types),
      this.module.fidelity,
      this.module.types.length,
    );
    for (const g of typeGroups) {
      if (g.explicit) {
        this.openSpace('rec');
        for (let i = g.start; i < g.start + g.count; i++) {
          this.writeTypeEntry(this.module.types[i]!);
        }
        this.closeNewline();
      } else {
        this.writeTypeEntry(this.module.types[g.start]!);
      }
    }

    // 2. All imports (in declaration order)
    for (const imp of this.module.imports) {
      if (this.opts.inlineImport) {
        // Skip standalone — they'll be emitted inline with their definition
      } else {
        // Track indices while writing imports
        this.writeImport(imp);
        // Advance the corresponding kind counter
        // (funcIdx/globalIdx/etc. were already advanced in writeFuncBegin etc.)
        // But writeImport calls writeFuncBegin which advances funcIdx already, EXCEPT
        // for Table/Memory/Global/Tag whose Begin methods advance the counters.
        // So we need to not double-count. The counters are advanced inside each write*Decl/writeGlobalBegin.
      }
    }

    // 3. Defined funcs
    for (const func of this.module.functions) {
      this.writeFunc(func);
    }

    // 4. Defined tables
    for (const table of this.module.tables) {
      this.writeTableDecl(table);
    }

    // 5. Defined memories
    for (const mem of this.module.memories) {
      this.writeMemoryDecl(mem);
    }

    // 6. Defined globals
    for (const g of this.module.globals) {
      this.writeGlobal(g);
    }

    // 7. Defined tags
    for (const tag of this.module.tags) {
      this.writeTagDecl(tag);
    }

    // 8. Exports (non-inlined)
    for (const exp of this.module.exports) {
      this.writeExport(exp);
    }

    // 9. Start
    if (this.module.start !== undefined) {
      this.writeStartFunction(this.module.start);
    }

    // 10. Element segments
    for (const seg of this.module.elements) {
      this.writeElemSegment(seg);
    }

    // 11. Data segments
    for (const seg of this.module.dataSegments) {
      this.writeDataSegment(seg);
    }

    // 12. Custom sections
    for (const custom of this.module.customSections) {
      this.writeCustom(custom);
    }

    this.closeNewline();
    this.flushNextChar();
    return this.out.join('');
  }
}

// ---------------------------------------------------------------------------
// Module-level helpers
// ---------------------------------------------------------------------------

/**
 * An alignment's text: its exact decimal. An alignment is a power of two, which a number holds
 * exactly up to 2^63 — but `String(2 ** 63)` is `9223372036854776000`, JavaScript's SHORTEST
 * round-tripping digits, not the integer; `BigInt` prints the integer (open-work 50, 2026-10-28).
 */
function alignText(align: number): string {
  return Number.isSafeInteger(align) ? String(align) : String(BigInt(align));
}

/**
 * Operand sub-expressions of a CONSTANT expression, in stack order, or `null`
 * when `e` is not one.
 *
 * Kept to the constant-expression grammar on purpose — that list is closed by
 * the spec (const family, `ref` forms, `global.get`, extended-const
 * arithmetic, GC allocations) and is the same one the validator's
 * constant-expression check enforces. It is not a general operand table for
 * the instruction set, and should not grow into one: the only callers are
 * grammar slots that take a single folded instruction.
 *
 * INTENT — ADDING A CASE HERE THAT RETURNS OPERANDS OBLIGES YOU TO ADD ONE TO
 * `WatWriter.writeInstrHead` TOO. The two are coupled and neither signature
 * shows it: a kind with operands here but no head-writer case emits the
 * instruction with its operands AND then the operands again, which reparses
 * cleanly as a different module. Returning `[]` (a leaf) carries no such
 * obligation — that path never calls `writeInstrHead`. Gated by
 * `tests/wabt-ts/writer/const_expr_head_coupling.test.ts` (T13.21).
 */
function constExprOperands(e: Expr): Expr[] | null {
  switch (e.kind) {
    case 'const':
    case 'ref.null':
    case 'ref.func':
    case 'global.get':
      // Leaves: no operands.
      return [];
    case 'ref.i31':
    case 'any.convert_extern':
    case 'extern.convert_any':
      return [e.value];
    case 'array.new':
      return e.init === undefined ? [e.length] : [e.init, e.length];
    case 'binary':
      // Extended-const arithmetic: i32/i64 add, sub, mul.
      return [e.left, e.right];
    case 'struct.new':
      // `struct.new(_default)_desc` is constant too; its descriptor is last.
      return e.desc === undefined ? e.operands : [...e.operands, e.desc];
    case 'array.new_fixed':
      return e.operands;
    default:
      return null;
  }
}

function importItemName(imp: Import): string {
  switch (imp.kind) {
    case ExternalKind.Func:
      return imp.func.name;
    case ExternalKind.Table:
      return imp.table.name;
    case ExternalKind.Memory:
      return imp.memory.name;
    case ExternalKind.Global:
      return imp.global.name;
    case ExternalKind.Tag:
      return imp.tag.name;
  }
}

// ---------------------------------------------------------------------------
// Folded output, written without recursion (nesting option 2, 2026-11-30)
// ---------------------------------------------------------------------------

/** A writing step: it yields the (unstarted) steps it needs written, and gets their result. */
type WriteSteps<R> = Generator<WriteSteps<unknown>, R, unknown>;

/**
 * Runs `steps` and everything it yields on an explicit stack: the folded writer's control
 * constructs wrote their bodies through the expression list, one host frame each, and
 * `wasm2wat` gave up at ~1,310 nested blocks on V8.
 */
function runWriteSteps<R>(steps: WriteSteps<R>): R {
  const open: WriteSteps<unknown>[] = [steps];
  let input: unknown;
  for (;;) {
    const top = open[open.length - 1]!;
    const step = top.next(input);
    if (step.done) {
      open.pop();
      if (open.length === 0) return step.value as R;
      input = step.value;
    } else {
      open.push(step.value);
      input = undefined;
    }
  }
}
