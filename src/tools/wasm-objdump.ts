// Based on WebAssembly/wabt (https://github.com/WebAssembly/wabt)
// Original source: src/tools/wasm-objdump.cc
// Copyright 2016 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module
 * `wasm-objdump` — inspect the section layout and item counts of a `.wasm`
 * binary, similar to upstream wabt's `wasm-objdump`.
 *
 * Library entry point ({@link wasmObjdump}) returns `{ text, errors, result }`
 * with a human-readable section dump. Section counts are derived from the
 * decoded `module.*` arrays rather than `SectionMeta.count` (the reader
 * does not currently populate the meta-count field).
 *
 * CLI form, through the package root's dispatcher (`main.ts`):
 *
 * ```sh
 * deno run -A jsr:@jrmarcum/binaryang wasm-objdump input.wasm
 * ```
 *
 * Library usage:
 *
 * ```ts
 * import { wasmObjdump } from "jsr:@jrmarcum/binaryang/wasm-objdump";
 *
 * const bytes = await Deno.readFile("module.wasm");
 * const { text } = wasmObjdump(bytes, { details: true });
 * console.log(text);
 * ```
 */

import { indexOf, recGroups, valueTypeName } from '../ir/ir.ts';
import { type Expression, ExpressionKind, refNullType } from '../ir/expressions.ts';
import { visitChildren } from '../ir/walk.ts';
import { decodeS32Leb128, decodeU32Leb128 } from '../core/leb128.ts';
import {
  LINKING_SECTION_NAME,
  RELOC_SECTION_PREFIX,
  relocHasAddend,
  RelocType,
  relocTypeName,
} from '../core/linking.ts';
import { type Opcode, opcodeName } from '../core/opcode.ts';
import { ValType } from '../core/types.ts';
import { withEmptyRecGroups } from '../ir/fidelity.ts';
import { readBinaryIr } from '../reader/binary-reader.ts';
import { Result } from '../core/result.ts';
import { printable as madePrintable } from '../core/printable.ts';
import {
  addWarning,
  type ErrorList,
  formatErrors,
  hasErrors,
  isStackExhausted,
  makeErrorList,
  nestingTooDeep,
  unknownLocation,
} from '../core/error.ts';
import { BinarySection, binarySectionName, ExternalKind } from '../core/binary.ts';
import type { Limits, Module, RegionExpr, SectionMeta, ValueType, Var } from '../ir/ir.ts';
import { cliError, cliExit, cliProcess, cliRead } from '../host.ts';
import { helpText, type ToolHelp, wantsHelp } from '../cli/help.ts';
import { countImports } from '../ir/ir.ts';

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Options for {@link wasmObjdump}. */
export interface WasmObjdumpOptions {
  /** Source filename shown in headers. Default: `'<input>'`. */
  filename?: string;
  /** Show section headers table. Default: `true`. */
  headers?: boolean;
  /** Show section detail (imports, exports, functions, …). Default: `false`. */
  details?: boolean;
}

/** Return value from {@link wasmObjdump}. */
export interface WasmObjdumpResult {
  /** The rendered text dump. */
  text: string;
  /** Accumulated decode errors, and warnings: a custom section that stops making sense is one. */
  errors: ErrorList;
  /** `Result.Ok` on success; `Result.Error` if the binary fails to decode. */
  result: Result;
}

/**
 * Dump section information from a wasm binary.
 *
 * Output mirrors the format of the `wasm-objdump` C++ tool.
 */
export function wasmObjdump(
  binary: Uint8Array,
  opts: WasmObjdumpOptions = {},
): WasmObjdumpResult {
  // Too deeply nested to walk: REPORTED, never a bare RangeError (open-work 13).
  try {
    return dump(binary, opts);
  } catch (e) {
    if (!isStackExhausted(e)) throw e;
    return { text: '', errors: nestingTooDeep(opts.filename), result: Result.Error };
  }
}

function dump(binary: Uint8Array, opts: WasmObjdumpOptions): WasmObjdumpResult {
  const errors = makeErrorList();
  const filename = opts.filename ?? '<input>';

  const module = readBinaryIr(binary, errors, { filename, readDebugNames: true });

  if (hasErrors(errors)) {
    return { text: '', errors, result: Result.Error };
  }

  // Upstream's output starts with a blank line (CL7, 2026-11-30).
  const lines: string[] = [''];
  // The file name is the caller's (a CLI path): escaped here, as every module name below is
  // (review round 4, security). readBinaryIr gets it raw; formatError escapes it itself.
  lines.push(`${madePrintable(filename)}:\tfile format wasm 0x1`);
  // Upstream's prepass prints the module's name, whatever was asked for.
  nameBudget = 0; // it prints nothing
  const names = prepass(module, binary);
  nameBudget = NAME_BUDGET + 8 * binary.length;
  if (names.module !== undefined) lines.push(`module name: <${printable(names.module)}>`);
  lines.push('');

  const showHeaders = opts.headers !== false;
  const showDetails = opts.details === true;

  if (showHeaders) {
    lines.push('Sections:');
    lines.push('');
    // Upstream's `-h` line, field for field (CL8, 2026-11-30): `%9s start=%#010x end=%#010x
    // (size=%#010x) ` and then the section's count, `start: N`, or a custom section's quoted
    // name. The line was the lower-case name padded to 14, no `start:`, the custom name in the
    // name column, and a blank line after the table.
    for (const meta of module.sectionMeta) {
      let tail: string;
      if (meta.section === BinarySection.Custom) {
        tail = `"${printable(readCustom(binary, meta)?.name ?? '')}"`;
      } else if (meta.section === BinarySection.Start) {
        const i = module.start === undefined ? undefined : indexOf(module.start);
        tail = `start: ${i ?? '?'}`;
      } else if (meta.section === BinarySection.DataCount) {
        tail = `count: ${decodeU32Leb128(binary, meta.offset)[0]}`;
      } else {
        tail = `count: ${sectionCount(meta, module)}`;
      }
      lines.push(
        `${sectionTitle(meta.section).padStart(9)} start=${hex010(meta.offset)} end=${
          hex010(meta.offset + meta.size)
        } (size=${hex010(meta.size)}) ${tail}`,
      );
    }
    if (showDetails) lines.push('');
  }

  if (showDetails) {
    lines.push('Section Details:');
    lines.push('');
    appendDetails(lines, module, binary, names, (offset, message) => {
      addWarning(errors, { ...unknownLocation(filename), offset }, message);
    });
  }

  return { text: lines.join('\n'), errors, result: Result.Ok };
}

// ---------------------------------------------------------------------------
// Detail output
// ---------------------------------------------------------------------------

// Upstream's `-x` lines, field for field (`binary-reader-objdump.cc`, wabt 1.0.41): a function or
// tag result list is `nil`, one type, or `(a, b)`; limits print `max=` only when there is one and
// ` i64` for a 64-bit table or memory; a global says `mutable=0|1`; a function and a tag carry
// their type index as `sig=`. CL7 (2026-11-05) — the lines were `-> ()`, `sig=?`, `<$add>`, and
// limits without their maximum or address type.
//
// Every section is printed, in the order the binary has them (CL7's second part, open-work 50,
// 2026-11-30: Table, Memory, Global, Start, Elem, Code, Data, DataCount, Tag and Custom were not
// printed at all). Upstream's own quirks are kept, since the lines are its lines: a memory and a
// defined tag carry no name; a passive data segment's dump, and one whose offset is not a
// constant, starts at the LAST constant offset seen (`data_offset_` is never reset), as an
// element entry's index does (`elem_offset_`); and a table's name stands before its ` i64`.
// ⚖️ Deliberate differences, all from upstream's STALE init-expression state: a `v128` global's
// init prints whatever type the expression before it left (`<INVALID>`, `ref.null any`: its
// `OnV128ConstExpr` is never hooked), where we print the `v128=0x… ` line its own
// `PrintInitExpr` has for that case; an instruction no constant expression may hold (a `call`, in
// an invalid module) prints the previous expression's value (`i32=0`), where we print
// `<INVALID>`. And names are made printable (`named`), where upstream writes their bytes raw.
// Measured 2026-11-30 against wabt 1.0.41: the 400 corpus modules identical, and 4,533 of the
// 4,545 spec-testsuite modules both read — the other 12 are these.
// Not printed yet: the `dylink.0` and code-metadata details (their ` - name:` line is).
function appendDetails(
  lines: string[],
  m: Module,
  binary: Uint8Array,
  names: Names,
  warn: Warn,
): void {
  const imported = (kind: ExternalKind) => countImports(m, kind);
  let dataOffset = 0n; // upstream's `data_offset_`: carried from segment to segment
  let elemOffset = 0n; // and `elem_offset_`

  for (const meta of m.sectionMeta) {
    const header = (label: string) => lines.push(`${label}[${sectionCount(meta, m)}]:`);
    switch (meta.section) {
      case BinarySection.Type:
        header('Type');
        for (const [i, t] of m.types.entries()) {
          if (t.kind === 'func') {
            const params = t.sig.params.map(valueTypeName).join(', ');
            lines.push(` - type[${i}] (${params}) -> ${resultList(t.sig.results)}`);
          } else {
            lines.push(` - type[${i}] (${t.kind})`);
          }
        }
        break;

      case BinarySection.Import: {
        header('Import');
        let fi = 0, ti = 0, mi = 0, gi = 0, tgi = 0;
        for (const imp of m.imports) {
          const from = ` <- ${printable(imp.module)}.${printable(imp.field)}`;
          switch (imp.kind) {
            case ExternalKind.Func: {
              const i = fi++;
              lines.push(
                ` - func[${i}] sig=${sigOf(imp.func.typeVar)}${named(names.func[i])}${from}`,
              );
              break;
            }
            case ExternalKind.Table:
              lines.push(
                ` - table[${ti++}] type=${valueTypeName(imp.table.elemType)} initial=${
                  limitsText(imp.table.limits)
                }${from}`,
              );
              break;
            case ExternalKind.Memory:
              lines.push(
                ` - memory[${mi++}] pages: initial=${limitsText(imp.memory.limits)}${from}`,
              );
              break;
            case ExternalKind.Global:
              lines.push(
                ` - global[${gi++}] ${valueTypeName(imp.global.type)} mutable=${
                  imp.global.mutable ? 1 : 0
                }${from}`,
              );
              break;
            case ExternalKind.Tag: {
              const i = tgi++;
              lines.push(` - tag[${i}] sig=${sigOf(imp.tag.typeVar)}${named(names.tag[i])}${from}`);
              break;
            }
          }
        }
        break;
      }

      case BinarySection.Function: {
        header('Function');
        const base = imported(ExternalKind.Func);
        for (const [i, f] of m.functions.entries()) {
          lines.push(` - func[${base + i}] sig=${sigOf(f.typeVar)}${named(names.func[base + i])}`);
        }
        break;
      }

      case BinarySection.Table: {
        header('Table');
        const base = imported(ExternalKind.Table);
        for (const [i, t] of m.tables.entries()) {
          const l = t.limits;
          lines.push(
            ` - table[${base + i}] type=${valueTypeName(t.elemType)} initial=${l.initial}` +
              (l.max !== undefined ? ` max=${l.max}` : '') +
              named(names.table[base + i]) + (l.is64 ? ' i64' : ''),
          );
        }
        break;
      }

      case BinarySection.Memory: {
        header('Memory');
        const base = imported(ExternalKind.Memory);
        for (const [i, mem] of m.memories.entries()) {
          lines.push(` - memory[${base + i}] pages: initial=${limitsText(mem.limits)}`);
        }
        break;
      }

      case BinarySection.Tag: {
        header('Tag');
        const base = imported(ExternalKind.Tag);
        for (const [i, t] of m.tags.entries()) {
          lines.push(` - tag[${base + i}] sig=${sigOf(t.typeVar)}`);
        }
        break;
      }

      case BinarySection.Global: {
        header('Global');
        const base = imported(ExternalKind.Global);
        for (const [i, g] of m.globals.entries()) {
          lines.push(
            ` - global[${base + i}] ${valueTypeName(g.type)} mutable=${g.mutable ? 1 : 0}` +
              `${named(names.global[base + i])} - init ${initExpr(g.init, false, names)}`,
          );
        }
        break;
      }

      case BinarySection.Export:
        header('Export');
        // Upstream names only an exported FUNCTION.
        for (const exp of m.exports) {
          const idx = indexOf(exp.var);
          const name = exp.kind === ExternalKind.Func && idx !== undefined
            ? named(names.func[idx])
            : '';
          lines.push(
            ` - ${extKindName(exp.kind)}[${idx ?? '?'}]${name} -> "${printable(exp.name)}"`,
          );
        }
        break;

      case BinarySection.Start: {
        lines.push('Start:');
        const i = m.start === undefined ? undefined : indexOf(m.start);
        lines.push(` - start function: ${i ?? '?'}${i === undefined ? '' : named(names.func[i])}`);
        break;
      }

      case BinarySection.DataCount:
        lines.push('DataCount:');
        lines.push(` - data count: ${decodeU32Leb128(binary, meta.offset)[0]}`);
        break;

      case BinarySection.Elem:
        header('Elem');
        for (const [i, seg] of m.elements.entries()) {
          const flags = seg.loc === undefined ? 0 : decodeU32Leb128(binary, seg.loc.offset)[0];
          const passive = (flags & 0x01) !== 0;
          const table = passive ? 0 : (indexOf(seg.tableVar) ?? 0);
          lines.push(
            ` - segment[${i}] flags=${flags} table=${table} count=${seg.elemExprs.length}` +
              (passive ? '' : ` - init ${initExpr(seg.offset, true, names)}`),
          );
          if (!passive) elemOffset = constOffset(seg.offset) ?? elemOffset;
          for (const [j, item] of seg.elemExprs.entries()) {
            lines.push(`  - elem[${elemOffset + BigInt(j)}] = ${initExpr(item, false, names)}`);
          }
        }
        break;

      case BinarySection.Code: {
        header('Code');
        const base = imported(ExternalKind.Func);
        // The body sizes are the binary's: the IR keeps the bodies, not their encoding.
        let p = meta.offset;
        const [count, n] = decodeU32Leb128(binary, p);
        p += n;
        for (let i = 0; i < count && p < meta.offset + meta.size; i++) {
          const [size, k] = decodeU32Leb128(binary, p);
          p += k + size;
          lines.push(` - func[${base + i}] size=${size}${named(names.func[base + i])}`);
        }
        break;
      }

      case BinarySection.Data:
        header('Data');
        for (const [i, seg] of m.dataSegments.entries()) {
          const passive = seg.kind === 'passive';
          lines.push(
            ` - segment[${i}]${named(names.dataSeg[i])}` +
              (passive ? ' passive' : ` memory=${indexOf(seg.memoryVar) ?? '?'}`) +
              ` size=${seg.data.length}` +
              (passive ? '' : ` - init ${initExpr(seg.offset, true, names)}`),
          );
          if (!passive) dataOffset = constOffset(seg.offset) ?? dataOffset;
          memoryDump(lines, seg.data, dataOffset, '  - ');
        }
        break;

      case BinarySection.Custom: {
        lines.push('Custom:');
        const custom = readCustom(binary, meta);
        lines.push(` - name: "${printable(custom?.name ?? '')}"`);
        if (custom?.name === 'name') {
          nameSection(new Cur(binary, custom.start, custom.end, warn), undefined, lines);
        } else if (custom?.name === 'target_features') {
          targetFeatures(new Cur(binary, custom.start, custom.end, warn), lines);
        } else if (custom?.name === LINKING_SECTION_NAME) {
          const c = new Cur(binary, custom.start, custom.end, warn);
          linkingSection(c, m, names, undefined, lines);
        } else if (custom?.name.startsWith(RELOC_SECTION_PREFIX)) {
          const c = new Cur(binary, custom.start, custom.end, warn);
          relocSection(c, m, binary, meta, names, lines);
        }
        break;
      }
    }
  }
}

/** The names upstream's details print, by index space. */
interface Names {
  func: (string | undefined)[];
  global: (string | undefined)[];
  table: (string | undefined)[];
  tag: (string | undefined)[];
  dataSeg: (string | undefined)[];
  module?: string;
  /** The `linking` symbol table, by symbol index — what a relocation names ({@link symbolName}). */
  symbols?: LinkSymbol[];
}

/** One linking symbol: what it names, and the name it carried. */
interface LinkSymbol {
  readonly space: 'func' | 'global' | 'tag' | 'table' | 'data' | 'section';
  readonly index: number;
  readonly name: string;
}

/**
 * A symbol's name as upstream's `GetSymbolName` gives it: a data or section symbol its own; a
 * function, global, tag or table symbol the entity's FINAL name — a `name` section after the
 * `linking` one has the last word, as everywhere else.
 */
function symbolName(names: Names, i: number): string {
  const sym = names.symbols?.[i];
  if (sym === undefined) return '<illegal_symbol_index>';
  if (sym.space === 'data' || sym.space === 'section') return sym.name;
  return names[sym.space][sym.index] ?? '';
}

/**
 * Upstream's prepass (`BinaryReaderObjdumpPrepass`), a later source overriding an earlier, in the
 * binary's order: an imported function, global, table or tag is `module.field`; an exported
 * function or global takes its export name; the `name` section has the last word. Its entries are
 * read from the BYTES, as upstream reads them: the IR makes up a name for every entity the section
 * did not name (owner decision 4), and those are not the module's.
 */
function prepass(m: Module, binary: Uint8Array): Names {
  const names: Names = { func: [], global: [], table: [], tag: [], dataSeg: [] };
  for (const meta of m.sectionMeta) {
    if (meta.section === BinarySection.Import) {
      const next = { func: 0, global: 0, table: 0, tag: 0 };
      for (const imp of m.imports) {
        const name = `${imp.module}.${imp.field}`;
        if (imp.kind === ExternalKind.Func) names.func[next.func++] = name;
        else if (imp.kind === ExternalKind.Global) names.global[next.global++] = name;
        else if (imp.kind === ExternalKind.Table) names.table[next.table++] = name;
        else if (imp.kind === ExternalKind.Tag) names.tag[next.tag++] = name;
      }
    } else if (meta.section === BinarySection.Export) {
      for (const exp of m.exports) {
        const idx = indexOf(exp.var);
        if (idx === undefined) continue;
        if (exp.kind === ExternalKind.Func) names.func[idx] = exp.name;
        else if (exp.kind === ExternalKind.Global) names.global[idx] = exp.name;
      }
    } else if (meta.section === BinarySection.Custom) {
      const custom = readCustom(binary, meta);
      if (custom?.name === 'name') {
        nameSection(new Cur(binary, custom.start, custom.end), names, undefined);
      }
      if (custom?.name === LINKING_SECTION_NAME) {
        linkingSection(new Cur(binary, custom.start, custom.end), m, names, names, undefined);
      }
    }
  }
  return names;
}

/** Reports what is wrong with a custom section, and where. */
type Warn = (offset: number, message: string) => void;

/** What {@link Cur} throws at the first thing in a custom section that makes no sense. */
class Malformed extends Error {
  readonly offset: number;
  constructor(offset: number, message: string) {
    super(message);
    this.offset = offset;
  }
}

/**
 * A bounded reader over a custom section's payload, or one subsection of it: whatever does not fit
 * in it throws {@link Malformed}.
 */
class Cur {
  readonly bytes: Uint8Array;
  p: number;
  readonly end: number;
  private readonly warn: Warn | undefined;
  constructor(bytes: Uint8Array, p: number, end: number, warn?: Warn) {
    this.bytes = bytes;
    this.p = p;
    this.end = end;
    this.warn = warn;
  }
  get done(): boolean {
    return this.p >= this.end;
  }
  u8(what: string): number {
    if (this.p >= this.end) throw new Malformed(this.p, `unable to read ${what}`);
    return this.bytes[this.p++]!;
  }
  u32(what: string): number {
    return this.leb(decodeU32Leb128, what);
  }
  s32(what: string): number {
    return this.leb(decodeS32Leb128, what);
  }
  private leb(decode: (bytes: Uint8Array, p: number) => [number, number], what: string): number {
    let read: [number, number] | undefined;
    try {
      read = decode(this.bytes, this.p);
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
    }
    if (read === undefined || this.p + read[1] > this.end) {
      throw new Malformed(this.p, `unable to read ${what}`);
    }
    this.p += read[1];
    return read[0];
  }
  str(what: string): string {
    const len = this.u32(`length of ${what}`);
    if (len > this.end - this.p) throw new Malformed(this.p, `unable to read ${what}`);
    const s = NAME_DECODER.decode(this.bytes.subarray(this.p, this.p + len));
    this.p += len;
    return s;
  }
  /** How many `what` follow, each at least `size` bytes long. */
  count(what: string, size: number): number {
    const at = this.p;
    const count = this.u32(`${what} count`);
    const left = this.end - this.p;
    if (count > left / size) {
      throw new Malformed(at, `invalid ${what} count ${count}, only ${left} bytes left`);
    }
    return count;
  }
  /**
   * The next subsection's own reader, this one moved past it. 🔧 A subsection was read to the end of
   * the section, whatever length it gave: overlapping ones made 106 KB print 8.6 GB (the 4.3.0
   * review).
   */
  subsection(): Cur {
    const at = this.p;
    const len = this.u32('sub-section size');
    if (len > this.end - this.p) {
      throw new Malformed(at, 'invalid sub-section size: extends past end');
    }
    const sub = new Cur(this.bytes, this.p, this.p + len, this.warn);
    this.p += len;
    return sub;
  }
  /** Runs `read`, which stops at the first thing malformed: said in the details, as upstream does. */
  guard(read: () => void): void {
    try {
      read();
    } catch (e) {
      if (!(e instanceof Malformed)) throw e;
      this.warn?.(e.offset, e.message);
    }
  }
}

/** A section's name by its index in the file, customs counted (upstream's `GetSectionName`). */
function sectionNameAt(m: Module, binary: Uint8Array, index: number): string {
  const meta = m.sectionMeta[index];
  if (meta === undefined) return '';
  if (meta.section !== BinarySection.Custom) return sectionTitle(meta.section);
  let name = customNames.get(meta);
  if (name === undefined) customNames.set(meta, name = readCustom(binary, meta)?.name ?? '');
  return name;
}

/** The custom sections' names as {@link sectionNameAt} read them: many symbols may ask for one. */
const customNames = new WeakMap<SectionMeta, string>();

/** A section kind as upstream spells it (`GetSectionName`): capitalized, where ours is lower case. */
function sectionTitle(s: BinarySection): string {
  return UPSTREAM_SECTION_NAMES[s] ?? binarySectionName(s);
}

/** C's `%#010x`: `0x` and eight digits — and a zero as ten zeros, since `#` adds no `0x` to it. */
function hex010(v: number): string {
  return v === 0 ? '0000000000' : `0x${v.toString(16).padStart(8, '0')}`;
}

/** Upstream's `GetSectionName` spelling, capitalized (`binarySectionName` is lower case). */
const UPSTREAM_SECTION_NAMES: Partial<Record<BinarySection, string>> = {
  [BinarySection.Custom]: 'Custom',
  [BinarySection.Type]: 'Type',
  [BinarySection.Import]: 'Import',
  [BinarySection.Function]: 'Function',
  [BinarySection.Table]: 'Table',
  [BinarySection.Memory]: 'Memory',
  [BinarySection.Global]: 'Global',
  [BinarySection.Export]: 'Export',
  [BinarySection.Start]: 'Start',
  [BinarySection.Elem]: 'Elem',
  [BinarySection.Code]: 'Code',
  [BinarySection.Data]: 'Data',
  [BinarySection.DataCount]: 'DataCount',
  [BinarySection.Tag]: 'Tag',
};

/** `[ undefined exported … binding=global vis=default ]`, upstream's `PrintSymbolFlags`. */
function symbolFlags(flags: number): string {
  const binding = ['global', 'weak', 'local'][flags & 0x3] ?? '(null)';
  const vis = (flags & 0x4) !== 0 ? 'hidden' : 'default';
  let rest = flags & ~0x7;
  let s = ' [';
  for (const [bit, word] of SYMBOL_FLAG_WORDS) {
    if ((rest & bit) !== 0) {
      s += ` ${word}`;
      rest &= ~bit;
    }
  }
  if (rest !== 0) s += ` unknown_flags=0x${rest.toString(16)}`;
  return `${s} binding=${binding} vis=${vis} ]`;
}
const SYMBOL_FLAG_WORDS: readonly [number, string][] = [
  [0x10, 'undefined'],
  [0x20, 'exported'],
  [0x40, 'explicit_name'],
  [0x80, 'no_strip'],
  [0x100, 'tls'],
  [0x200, 'abs'],
];

/**
 * A `linking` section, in its subsections' order: as the prepass, the names its function,
 * global, tag and table symbols give (and every symbol's, for the relocations); as the details,
 * upstream's lines. A malformed section stops where it stops making sense, with a warning.
 */
function linkingSection(
  c: Cur,
  m: Module,
  names: Names,
  into: Names | undefined,
  lines: string[] | undefined,
): void {
  const out = (s: string) => lines?.push(s);
  const n = (s: string | undefined) => s ?? '';
  c.guard(() => {
    c.u32('version');
    while (!c.done) linkingSubsection(c.u8('sub-section type'), c.subsection());
  });

  function linkingSubsection(id: number, c: Cur): void {
    if (id === 8) {
      const count = c.count('symbol', 3);
      if (into) into.symbols = [];
      out(`  - symbol table [count=${count}]`);
      for (let i = 0; i < count; i++) {
        const kind = c.u8('symbol type');
        const flags = c.u32('symbol flags');
        const undef = (flags & 0x10) !== 0;
        if (kind === 1) { // data
          const name = c.str('symbol name');
          let where = '';
          if (!undef) {
            const segment = c.u32('symbol segment');
            const offset = c.u32('symbol offset'), size = c.u32('symbol size');
            where = (flags & 0x200) !== 0
              ? ` address=${offset} size=${size}`
              : ` segment=${segment} offset=${offset} size=${size}`;
          }
          if (into) into.symbols![i] = { space: 'data', index: 0, name };
          out(`   - ${i}: D <${printable(name)}>${where}${symbolFlags(flags)}`);
        } else if (kind === 3) { // section
          const section = c.u32('symbol section');
          const name = sectionNameAt(m, c.bytes, section);
          if (into) into.symbols![i] = { space: 'section', index: section, name };
          out(`   - ${i}: S <${printable(name)}> section=${section}${symbolFlags(flags)}`);
        } else {
          const index = c.u32('symbol index');
          const name = !undef || (flags & 0x40) !== 0 ? c.str('symbol name') : '';
          const [letter, field, space] = kind === 0
            ? ['F', 'func', 'func'] as const
            : kind === 2
            ? ['G', 'global', 'global'] as const
            : kind === 4
            ? ['E', 'tag', 'tag'] as const
            : ['T', 'table', 'table'] as const;
          if (into) {
            into.symbols![i] = { space, index, name };
            if (name !== '') into[space][index] = name;
          }
          const known = name !== '' ? name : n(names[space][index]);
          out(
            `   - ${i}: ${letter} <${printable(known)}> ${field}=${index}${symbolFlags(flags)}`,
          );
        }
      }
    } else if (id === 5) {
      const count = c.count('segment info', 3);
      out(`  - segment info [count=${count}]`);
      for (let i = 0; i < count; i++) {
        const name = c.str('segment name'), align = c.u32('segment alignment');
        let flags = c.u32('segment flags');
        let s = ` [`;
        for (const [bit, word] of [[0x1, 'STRINGS'], [0x2, 'TLS'], [0x4, 'RETAIN']] as const) {
          if ((flags & bit) !== 0) {
            s += ` ${word}`;
            flags &= ~bit;
          }
        }
        if (flags !== 0) s += ` unknown_flags=0x${flags.toString(16)}`;
        out(`   - ${i}: ${printable(name)} p2align=${align}${s} ]`);
      }
    } else if (id === 6) {
      const count = c.count('init function', 2);
      out(`  - init functions [count=${count}]`);
      for (let i = 0; i < count; i++) {
        const priority = c.u32('init priority'), symbol = c.u32('init symbol');
        out(`   - ${symbol}: priority=${priority}${named(symbolName(names, symbol))}`);
      }
    } else if (id === 7) {
      const count = c.count('comdat', 3);
      out(`  - comdat groups [count=${count}]`);
      for (let i = 0; i < count; i++) {
        const name = c.str('comdat name');
        c.u32('comdat flags');
        const entries = c.count('comdat entry', 2);
        out(`   - ${printable(name)}: [count=${entries}]`);
        for (let j = 0; j < entries; j++) {
          const kind = c.u32('comdat entry kind'), index = c.u32('comdat entry index');
          if (kind === 0) out(`    - segment[${index}]${named(names.dataSeg[index])}`);
          else if (kind === 1) out(`    - func[${index}]${named(names.func[index])}`);
          else out('');
        }
      }
    }
  }
}

/** A `reloc.*` section's entries, as upstream's `OnRelocCount` / `OnReloc` print them. */
function relocSection(
  c: Cur,
  m: Module,
  binary: Uint8Array,
  self: SectionMeta,
  names: Names,
  lines: string[],
): void {
  // `%#08x`: `0x` and the digits, eight characters in all — and a bare zero, as C prints it.
  const hex = (v: number) => (v === 0 ? '00000000' : `0x${v.toString(16).padStart(6, '0')}`);
  c.guard(() => {
    const section = c.u32('relocated section');
    const count = c.count('relocation', 3);
    lines.push(
      `  - relocations for section: ${section} (${
        printable(sectionNameAt(m, binary, section))
      }) [${count}]`,
    );
    // Upstream's `GetSectionStart` is keyed by section KIND: a relocated custom section's start is
    // the latest custom section's — this `reloc.*` one's own.
    const target = m.sectionMeta[section];
    if (target === undefined) {
      throw new Malformed(c.p, `invalid relocation section index: ${section}`);
    }
    const start = target.section === BinarySection.Custom ? self.offset : target.offset;
    for (let i = 0; i < count; i++) {
      const type = c.u8('relocation type');
      const offset = c.u32('relocation offset'), index = c.u32('relocation index');
      const addend = relocHasAddend(type) ? c.s32('relocation addend') : 0;
      let s = `   - ${relocTypeName(type).padEnd(18)} offset=${hex(offset)}(file=${
        hex(start + offset)
      }) `;
      s += type === RelocType.TypeIndexLeb
        ? `type=${index}`
        : `symbol=${index} <${printable(symbolName(names, index))}>`;
      if (addend !== 0) s += `${addend < 0 ? '-' : '+'}0x${Math.abs(addend).toString(16)}`;
      lines.push(s);
    }
  });
}

/** A custom section's name and where its payload lies, or undefined when it cannot be read. */
function readCustom(
  binary: Uint8Array,
  meta: SectionMeta,
): { name: string; start: number; end: number } | undefined {
  const end = meta.offset + meta.size;
  try {
    const [len, n] = decodeU32Leb128(binary, meta.offset);
    const start = meta.offset + n + len;
    if (start > end) return undefined;
    return { name: NAME_DECODER.decode(binary.subarray(meta.offset + n, start)), start, end };
  } catch {
    return undefined;
  }
}

/** A name as upstream prints one: its bytes, here decoded leniently and made printable later. */
const NAME_DECODER = new TextDecoder('utf-8');

/** The `name` section's subsections upstream prints, by id; the others it skips. */
const NAME_SUBSECTIONS: Record<number, string> = {
  4: 'type',
  5: 'table',
  6: 'memory',
  7: 'global',
  8: 'elemseg',
  9: 'dataseg',
  11: 'tag',
};

/**
 * Walks a `name` section as upstream's reader does: into `names` for the prepass, or as its
 * details into `lines`. Labels (3) and fields (10) are skipped, as upstream skips them; a local
 * with an empty name is not printed. A malformed section stops where it stops making sense, with
 * a warning.
 */
function nameSection(
  section: Cur,
  names: Names | undefined,
  lines: string[] | undefined,
): void {
  section.guard(() => {
    while (!section.done) {
      const id = section.u32('sub-section type');
      const c = section.subsection();
      const str = () => c.str('name');
      if (!c.done) {
        if (id === 0) {
          const name = str();
          if (names) names.module = name;
          lines?.push(` - module <${printable(name)}>`);
        } else if (id === 1) {
          for (let n = c.count('name', 2); n > 0; n--) {
            const i = c.u32('index');
            const name = str();
            if (names) names.func[i] = name;
            lines?.push(` - func[${i}] <${printable(name)}>`);
          }
        } else if (id === 2) {
          for (let f = c.count('function', 2); f > 0; f--) {
            const fi = c.u32('index');
            for (let n = c.count('local name', 2); n > 0; n--) {
              const li = c.u32('index');
              const name = str();
              if (name !== '') lines?.push(` - func[${fi}] local[${li}] <${printable(name)}>`);
            }
          }
        } else if (NAME_SUBSECTIONS[id] !== undefined) {
          for (let n = c.count('name', 2); n > 0; n--) {
            const i = c.u32('index');
            const name = str();
            if (names) {
              if (id === 5) names.table[i] = name;
              else if (id === 7) names.global[i] = name;
              else if (id === 9) names.dataSeg[i] = name;
              else if (id === 11) names.tag[i] = name;
            }
            lines?.push(` - ${NAME_SUBSECTIONS[id]}[${i}] <${printable(name)}>`);
          }
        }
      }
    }
  });
}

/** A `target_features` section's entries: `  - [+] simd`, as upstream's `OnFeature`. */
function targetFeatures(c: Cur, lines: string[]): void {
  c.guard(() => {
    for (let n = c.count('feature', 2); n > 0; n--) {
      const prefix = String.fromCharCode(c.u8('feature prefix'));
      lines.push(`  - [${printable(prefix)}] ${printable(c.str('feature name'))}`);
    }
  });
}

/** An offset expression's value, when it is ONE `i32.const` or `i64.const` (`InitExprToConstOffset`). */
function constOffset(e: RegionExpr | undefined): bigint | undefined {
  const only = e?.children.length === 1 ? e.children[0] : undefined;
  if (only?.kind !== ExpressionKind.Const) return undefined;
  if (only.value.type === ValType.I32) return BigInt(only.value.value >>> 0);
  if (only.value.type === ValType.I64) return BigInt.asUintN(64, only.value.value);
  return undefined;
}

/**
 * A constant expression's instructions, in the order the binary has them: operands first. On a
 * worklist, not the host stack (open-work 60 B2): each node before its operands, last operand
 * first, then the whole list reversed.
 */
function instructions(e: Expression): Expression[] {
  const out: Expression[] = [];
  const work = [e];
  while (work.length > 0) {
    const n = work.pop()!;
    out.push(n);
    visitChildren(n, (c) => {
      work.push(c);
    });
  }
  return out.reverse();
}

/** An instruction's mnemonic, as upstream's `Opcode::GetName`. */
function mnemonic(e: Expression): string {
  switch (e.kind) {
    case ExpressionKind.Const:
      return `${valueTypeName(e.value.type)}.const`;
    case ExpressionKind.GlobalGet:
      return 'global.get';
    case ExpressionKind.RefNull:
      return 'ref.null';
    case ExpressionKind.RefFunc:
      return 'ref.func';
    case ExpressionKind.StructNew:
      return `struct.new${e.defaultInit ? '_default' : ''}${e.desc ? '_desc' : ''}`;
    case ExpressionKind.ArrayNew:
      return `array.new${e.init === undefined ? '_default' : ''}`;
    default: {
      const op = (e as { opcode?: number }).opcode;
      return (op === undefined ? undefined : opcodeName(op as Opcode)) ?? e.kind;
    }
  }
}

/** The instructions of an initial value as a list: `(i32.const 1, i32.const 2, i32.add)`. */
function initList(insts: readonly Expression[], names: Names): string {
  const parts = insts.map((i) => {
    let s = mnemonic(i);
    if (i.kind === ExpressionKind.Const) {
      const v = i.value;
      if (v.type === ValType.I32) s += ` ${v.value | 0}`;
      else if (v.type === ValType.I64) s += ` ${BigInt.asIntN(64, v.value)}`;
      // Upstream's format ends these two in a line break, inside the list.
      else if (v.type === ValType.F32) s += ` ${floatHex(BigInt(v.bits >>> 0), 23, 8)}\n`;
      else if (v.type === ValType.F64) s += ` ${floatHex(BigInt.asUintN(64, v.bits), 52, 11)}\n`;
    } else if (i.kind === ExpressionKind.GlobalGet) {
      const g = indexOf(i.var);
      s += ` ${g ?? '?'}${g === undefined ? '' : named(names.global[g])}`;
    }
    return s;
  });
  return `(${parts.join(', ')})`;
}

/**
 * The text after upstream's ` - init ` (`PrintInitExpr`): one instruction in its short form
 * (`i32=8`, `global=0 <g>`, `ref.func:1 <f>`), several as `(i32.const 1, i32.const 2, i32.add)`.
 * An offset prints its integer unsigned, a global's and an element's signed. One instruction with no
 * short form (`struct.new_default`) prints as a list of one, where upstream's has only
 * `<INVALID>`.
 */
function initExpr(e: RegionExpr | undefined, unsigned: boolean, names: Names): string {
  const insts = e === undefined ? [] : e.children.flatMap(instructions);
  if (insts.length === 0) return '<EMPTY>';
  if (insts.length > 1) return initList(insts, names);
  const i = insts[0]!;
  switch (i.kind) {
    case ExpressionKind.Const: {
      const v = i.value;
      switch (v.type) {
        case ValType.I32:
          return `i32=${unsigned ? v.value >>> 0 : v.value | 0}`;
        case ValType.I64:
          return `i64=${unsigned ? BigInt.asUintN(64, v.value) : BigInt.asIntN(64, v.value)}`;
        case ValType.F32:
          return `f32=${floatHex(BigInt(v.bits >>> 0), 23, 8)}`;
        case ValType.F64:
          return `f64=${floatHex(BigInt.asUintN(64, v.bits), 52, 11)}`;
        default: {
          const w = new DataView(v.bytes.buffer, v.bytes.byteOffset, 16);
          const lane = (k: number) => `0x${w.getUint32(k * 4, true).toString(16).padStart(8, '0')}`;
          return `v128=${[0, 1, 2, 3].map(lane).join(' ')} `;
        }
      }
    }
    case ExpressionKind.GlobalGet: {
      const g = indexOf(i.var);
      return `global=${g ?? '?'}${g === undefined ? '' : named(names.global[g])}`;
    }
    case ExpressionKind.RefFunc: {
      const f = indexOf(i.func);
      return `ref.func:${f ?? '?'}${f === undefined ? '' : named(names.func[f])}`;
    }
    case ExpressionKind.RefNull:
      return `ref.null ${valueTypeName(refNullType(i.refType))}`;
    default:
      return initList(insts, names);
  }
}

/**
 * A float's bits as upstream's `FloatWriter::WriteHex`: `0x1.8p+0`, `-0x1p-1`, a subnormal
 * NORMALIZED (`0x1.p-149`, where the text format's printer writes `0x0.000002p-126`), `inf`,
 * `nan` for the quiet NaN and `nan:0x…` for any other payload.
 */
function floatHex(bits: bigint, sigBits: number, expBits: number): string {
  const total = BigInt(sigBits + expBits + 1);
  const sigMask = (1n << BigInt(sigBits)) - 1n;
  const bias = (1 << (expBits - 1)) - 1;
  const neg = (bits >> (total - 1n)) & 1n;
  const rawExp = Number((bits >> BigInt(sigBits)) & ((1n << BigInt(expBits)) - 1n));
  let sig = bits & sigMask;
  const sign = neg ? '-' : '';
  if (rawExp === (1 << expBits) - 1) {
    if (sig === 0n) return `${sign}inf`;
    return sig === 1n << BigInt(sigBits - 1) ? `${sign}nan` : `${sign}nan:0x${sig.toString(16)}`;
  }
  if (rawExp === 0 && sig === 0n) return `${sign}0x0p+0`;
  let exp = rawExp - bias;
  // Upstream writes the point when the RAW fraction is non-zero — before a subnormal is
  // normalized — so a power of two below the normal range prints `0x1.p-149`.
  const point = sig !== 0n;
  if (rawExp === 0) {
    // Subnormal: shift the leading 1 out, as an implicit one.
    exp = 1 - bias;
    while ((sig & (1n << BigInt(sigBits))) === 0n) {
      sig <<= 1n;
      exp--;
    }
    sig &= sigMask;
  }
  // The fraction in whole nybbles, trailing zeros dropped.
  const nybbles = Math.ceil(sigBits / 4);
  const frac = (sig << BigInt(nybbles * 4 - sigBits)).toString(16).padStart(nybbles, '0')
    .replace(/0+$/, '');
  return `${sign}0x1${point ? `.${frac}` : ''}p${exp < 0 ? '-' : '+'}${Math.abs(exp)}`;
}

/** Upstream's `WriteMemoryDump`: 16 bytes a line in pairs, then the printable characters. */
function memoryDump(lines: string[], data: Uint8Array, offset: bigint, prefix: string): void {
  for (let at = 0; at < data.length; at += 16) {
    let hex = '';
    for (let k = 0; k < 16; k += 2) {
      for (let b = k; b < k + 2; b++) {
        hex += at + b < data.length ? data[at + b]!.toString(16).padStart(2, '0') : '  ';
      }
      hex += ' ';
    }
    let chars = '';
    for (let b = at; b < Math.min(at + 16, data.length); b++) {
      const c = data[b]!;
      chars += c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : '.';
    }
    lines.push(`${prefix}${(offset + BigInt(at)).toString(16).padStart(7, '0')}: ${hex} ${chars}`);
  }
}

/**
 * A name made printable, and cut once {@link nameBudget} is spent: a module's names are any UTF-8, and an ESC, a line break or
 * a bidi override printed raw acted on the terminal or forged a line (security review round 2,
 * 2026-11-13; `core/printable.ts`). A name without them prints as upstream's.
 */
function printable(name: string): string {
  if (name.length > SHORT_NAME && (nameBudget -= name.length) < 0) {
    return `${madePrintable(name.slice(0, SHORT_NAME))}…`;
  }
  return madePrintable(name);
}

/** A name printed whole wherever it stands. */
const SHORT_NAME = 64;
/** How many characters of longer names a dump prints, beside eight for each byte of its input. */
const NAME_BUDGET = 1 << 24;
/** What is left of them in this dump: 🔧 one name of 1 MB, asked for by each symbol, made 10 GB. */
let nameBudget = 0;

/** ` <name>`, {@link printable}. */
function named(name: string | undefined): string {
  return name === undefined || name === '' ? '' : ` <${printable(name)}>`;
}

function sigOf(typeVar: Var | undefined): string {
  const i = typeVar === undefined ? undefined : indexOf(typeVar);
  return i === undefined ? '?' : String(i);
}

function resultList(results: readonly ValueType[]): string {
  if (results.length === 0) return 'nil';
  if (results.length === 1) return valueTypeName(results[0]!);
  return `(${results.map(valueTypeName).join(', ')})`;
}

/** `initial[ max=N][ shared][ i64][ (pagesize N)]`, the text after upstream's `initial=`. */
function limitsText(l: Limits): string {
  let s = String(l.initial);
  if (l.max !== undefined) s += ` max=${l.max}`;
  if (l.isShared) s += ' shared';
  if (l.is64) s += ' i64';
  if (l.pageSizeLog2 !== undefined && l.pageSizeLog2 !== 16) {
    s += ` (pagesize ${2 ** l.pageSizeLog2})`;
  }
  return s;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sectionCount(meta: SectionMeta, m: Module): number {
  switch (meta.section) {
    case BinarySection.Type:
      // The section is a vector of REC GROUPS: `(rec (type) (type))` is one entry, an empty
      // `(rec)` is one too. 🔧 It was `m.types.length`, the TYPE count — 5 for a module whose
      // section says 4, as `wasm-tools objdump` reports (divergence CL8).
      return withEmptyRecGroups(recGroups(m.types), m.fidelity, m.types.length).length;
    case BinarySection.Import:
      return m.imports.length;
    case BinarySection.Function:
      return m.functions.length;
    case BinarySection.Table:
      return m.tables.length;
    case BinarySection.Memory:
      return m.memories.length;
    case BinarySection.Global:
      return m.globals.length;
    case BinarySection.Export:
      return m.exports.length;
    case BinarySection.Elem:
      return m.elements.length;
    case BinarySection.Code:
      return m.functions.length;
    case BinarySection.Data:
      return m.dataSegments.length;
    case BinarySection.Tag:
      return m.tags.length;
    default:
      return 0;
  }
}

function extKindName(kind: ExternalKind): string {
  switch (kind) {
    case ExternalKind.Func:
      return 'func';
    case ExternalKind.Table:
      return 'table';
    case ExternalKind.Memory:
      return 'memory';
    case ExternalKind.Global:
      return 'global';
    case ExternalKind.Tag:
      return 'tag';
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const HELP: ToolHelp = {
  usage: 'wasm-objdump [options] <input.wasm> [...]',
  description: 'Print information about the contents of WebAssembly binaries.',
  examples: [
    ['the section headers', 'wasm-objdump test.wasm'],
    ['the headers and every section in detail', 'wasm-objdump -h -x test.wasm'],
  ],
  options: [
    ['-h, --headers', 'Print the section headers (the default when no other option is given)'],
    ['-x, --details', 'Print the contents of every section'],
    [
      '-d, --disassemble',
      "Upstream's disassembly of the code section — NOT SUPPORTED YET: refused (exit 1). " +
      'In 2.2.x -d printed the details; use -x',
      // No version of this package in the text: the surface fingerprint replaces the tree's own
      // version, so a help line naming the NEXT release reads as changed at its bump (1.16.0's
      // trap, again on 2026-11-09).
    ],
  ],
};

/**
 * CLI entry point for `wasm-objdump`, registered in the top-level command dispatcher.
 *
 * Reads `process.argv` by default so it runs unchanged on Deno, Node and Bun;
 * pass `args` explicitly to drive it from a test or another tool.
 */
export async function main(args: string[] = cliProcess().argv.slice(2)): Promise<void> {
  if (wantsHelp(args)) {
    console.log(helpText(HELP));
    return;
  }
  args = args.slice();
  const inputs: string[] = [];
  let details = false;
  let headers: boolean | undefined;
  let bad = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '-x' || arg === '--details') {
      details = true;
    } else if (arg === '-d' || arg === '--disassemble') {
      // CL7 step 2 (owner, 2026-11-05: upstream's flags; landed in 3.0.0): `-d` is upstream's
      // `--disassemble`. binaryang has no disassembler yet, so it is REFUSED — never silently
      // another meaning. Before 3.0.0 `-d` printed the details, as `-x` does (2.2.x).
      cliError(
        `wasm-objdump: ${arg} (disassembly) is not supported yet; use -x for the section details`,
      );
      bad = true;
    } else if (arg === '-h' || arg === '--headers') {
      headers = true;
    } else if (!arg.startsWith('-')) {
      inputs.push(arg);
    } else {
      // An option this tool does not have is an ERROR, never skipped (workspace contract S2:
      // "an error in syntax of the CLI options or commands throws"; code lens pass 2,
      // 2026-10-28: `-x`, upstream's details flag and not yet ours, silently printed the headers).
      cliError(`wasm-objdump: unknown option ${arg}`);
      bad = true;
    }
  }
  if (bad) cliExit(1);
  // Show what was asked for, as upstream does: `-x` alone is the details
  // alone, `-h -x` both, and no flag the headers. (`headers` started `true`
  // here, so `-h` re-set a default and could never mean anything.)
  headers ??= !details;

  if (inputs.length === 0) {
    cliError('usage: wasm-objdump [-h] [-x] <input.wasm> [...]');
    cliExit(1);
  }

  let anyFailed = false;

  for (const input of inputs) {
    const binary = await cliRead('wasm-objdump', input);
    const { text, errors, result } = wasmObjdump(binary, {
      filename: input,
      headers,
      details,
    });

    if (errors.length > 0) {
      cliError(formatErrors(errors), true);
    }
    if (result !== Result.Ok) {
      anyFailed = true;
    } else {
      console.log(text);
    }
  }

  if (anyFailed) cliExit(1);
}
