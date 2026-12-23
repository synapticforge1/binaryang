// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/js/binaryen.js-post.js
// Copyright WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module compat/binaryen-compat
 *
 * Compatibility facade for code written against the upstream `npm:binaryen`
 * package. Provides the namespace API shape (`readBinary`, `Features`,
 * `setShrinkLevel`, etc.) that the upstream binaryen.js bindings expose,
 * mapped onto binaryen-ts's underlying TypeScript pipeline.
 *
 * Migration from `npm:binaryen`:
 *
 * ```ts
 * // before
 * import binaryen from "binaryen";
 *
 * // after
 * import * as binaryen from "@jrmarcum/binaryang/compat/binaryen";
 * ```
 *
 * The rest of the call sites stay the same:
 *
 * ```ts
 * const mod = binaryen.readBinary(bytes);
 * mod.setFeatures(binaryen.Features.All);
 * binaryen.setShrinkLevel(2);
 * binaryen.setOptimizeLevel(2);
 * mod.optimize();
 * const optimized = mod.emitBinary();
 * ```
 *
 * Programmatic construction also works:
 *
 * ```ts
 * const mod = new binaryen.Module();
 * mod.addFunction(
 *   "add",
 *   binaryen.createType([binaryen.i32, binaryen.i32]),
 *   binaryen.i32,
 *   [],
 *   mod.i32.add(mod.local.get(0, binaryen.i32), mod.local.get(1, binaryen.i32)),
 * );
 * mod.addFunctionExport("add", "add");
 * mod.runPasses(["DCE", "Vacuum"]);
 * const bytes = mod.emitBinary();
 * ```
 *
 * ## Coverage
 *
 * Implemented surface:
 *
 * - Parsing / serialization: `readBinary`, `Module.emitBinary`
 * - Optimization control: `setShrinkLevel`, `setOptimizeLevel`, `setDebugInfo`,
 *   `Module.optimize`, `Module.runPasses`, `Module.setFeatures`, `Features`
 * - Inspection: `Module.getNumExports`, `Module.getExportByIndex`,
 *   `Module.getFunction`, `getExportInfo`, `getFunctionInfo`, `expandType`,
 *   `createType`, `ExternalFunction`/`Table`/`Memory`/`Global`/`Tag` kind
 *   constants, primitive type ID constants (`i32`, `i64`, `f32`, `f64`, ...)
 * - Programmatic construction: `new Module()`, `addFunction`,
 *   `addFunctionImport`, `addGlobal`, `addGlobalImport`, `addMemoryImport`,
 *   `setMemory`, `addExport` (and per-kind variants)
 * - Instance expression factories: `mod.i32` / `mod.i64` / `mod.f32` /
 *   `mod.f64` / `mod.local` / `mod.global` / `mod.memory` namespaces, plus
 *   top-level control flow (`block`, `if`, `loop`, `br`, `br_if`, `call`,
 *   `call_indirect`, `return`, `nop`, `unreachable`, `drop`, `select`)
 *
 * Surface deliberately omitted (no current consumer needs them):
 * - SIMD / GC / EH expression factory methods (use the binaryen-ts `make*`
 *   factories from `/ir` directly for these)
 * - Relooper, source-map APIs
 *
 * @license Apache-2.0
 */

import { invalidity, readForPasses, readValidForPasses } from '../ir/prepare.ts';
import { writeWasm } from '../ir/write-wasm.ts';
import {
  asRegion,
  BinaryOp,
  type Expression,
  makeBinary,
  makeBlock,
  makeBreak,
  makeCall,
  makeCallIndirect,
  makeDrop,
  makeF32Const,
  makeF64Const,
  makeGlobalGet,
  makeGlobalSet,
  makeI32Const,
  makeI64Const,
  makeIf,
  makeLoad as irMakeLoad,
  makeLocalGet,
  makeLocalSet,
  makeLocalTee,
  makeLoop,
  makeMemoryGrow,
  makeMemorySize,
  makeNop,
  makeRegion,
  makeReturn,
  makeSelect,
  makeStore as irMakeStore,
  makeSwitch,
  makeUnary,
  makeUnreachable,
  UnaryOp,
} from '../ir/expressions.ts';
import {
  limitsOf,
  ModuleBuilder,
  type WasmExport,
  type WasmFunction,
  type WasmModule,
} from '../ir/module.ts';
import type { ExprType, TypeEntry } from '../ir/ir.ts';
import { None, Unreachable, ValType } from '../ir/types.ts';
import { AbstractHeapType, isRefType, type ValueType } from '../ir/gc-types.ts';
import {
  createPass,
  listPasses as _listPasses,
  optimizeRoundsInPlace,
  OZ_ROUNDS,
  PassRunner,
} from '../passes/index.ts';
import {
  type BlockResult,
  requireName,
  type Var,
  varFromToken,
  varIndex,
  varName,
} from '../ir/ir.ts';
import { naturalAlignForOpcode, Opcode } from '../core/opcode.ts';
import { ExternalKind } from '../core/binary.ts';

// binaryen.js's `align` of 0 means NATURAL alignment (its `load(offset, align, ptr)` docs, and what
// every caller that does not care passes). Our IR takes alignment in bytes and has no such
// sentinel, so 0 reached the writer as "alignment 0: not a power of two" and the module could not
// be written (code lens pass 3, 2026-10-28). Mapped here, at the facade, not in the IR.
const alignOrNatural = (op: Opcode, align: number): number =>
  align === 0 ? naturalAlignForOpcode(op) : align;
const makeLoad = (op: Opcode, offset: bigint, align: number, ptr: Expression) =>
  irMakeLoad(op, offset, alignOrNatural(op, align), ptr);
const makeStore = (op: Opcode, offset: bigint, align: number, ptr: Expression, value: Expression) =>
  irMakeStore(op, offset, alignOrNatural(op, align), ptr, value);
import { formatErrors, hasErrors, makeErrorList } from '../core/error.ts';
import { allFeatures } from '../core/feature.ts';
import { readBinaryIr } from '../reader/binary-reader.ts';
import { validateModule } from '../validator/validator.ts';

// ---------------------------------------------------------------------------
// Pass registry
// ---------------------------------------------------------------------------

/**
 * Every registered optimisation pass name, in this project's canonical
 * PascalCase form.
 *
 * Exposed on the compat surface because `runPasses` rejects unknown names, and
 * an error that names a function the caller cannot reach is a dead end — which
 * is exactly what wasmtk hit on 2026-08-27 while trying to bisect a miscompile.
 * `runPasses` also accepts upstream binaryen's kebab-case spellings.
 */
export function listPasses(): string[] {
  return _listPasses();
}

// ---------------------------------------------------------------------------
// Numeric type IDs — upstream binaryen.js 132's values, mirrored exactly (the facade's decision,
// binaryen-ts.md). 🔧 Until 2026-10-28 only `none` … `v128` matched: the reference types were
// numbered 7–14 and `auto` 15, so a number written down or shared with the real binaryen.js
// meant another type (open-work 52 (a), divergence CL17; measured against binaryen.js 132).
// ---------------------------------------------------------------------------

/** Type ID for the empty (void) result. */
export const none: number = 0;
/** Type ID for an unreachable expression. */
export const unreachable: number = 1;
/** Type ID for `i32`. */
export const i32: number = 2;
/** Type ID for `i64`. */
export const i64: number = 3;
/** Type ID for `f32`. */
export const f32: number = 4;
/** Type ID for `f64`. */
export const f64: number = 5;
/** Type ID for `v128`. */
export const v128: number = 6;
/** Type ID for `funcref`. */
export const funcref: number = 18;
/** Type ID for `externref`. */
export const externref: number = 10;
/** Type ID for `anyref` (GC proposal). */
export const anyref: number = 34;
/** Type ID for `eqref` (GC proposal). */
export const eqref: number = 42;
/** Type ID for `i31ref` (GC proposal). */
export const i31ref: number = 50;
/** Type ID for `structref` (GC proposal). */
export const structref: number = 58;
/** Type ID for `arrayref` (GC proposal). */
export const arrayref: number = 66;
/** Type ID for `stringref` (stringref proposal). */
export const stringref: number = 82;
/** Type ID for `nullref`, the bottom of the `any` hierarchy (GC proposal). */
export const nullref: number = 90;
/** Type ID for `nullexternref`, the bottom of the `extern` hierarchy. */
export const nullexternref: number = 98;
/** Type ID for `nullfuncref`, the bottom of the `func` hierarchy. */
export const nullfuncref: number = 106;
/** Sentinel used by upstream when the caller wants binaryen to infer the type. */
export const auto: number = -1;

// binaryen.js 132 reports these through `getFunctionInfo` and the like but exports no constant
// for them; they are kept internal, so the facade's exports stay binaryen.js's.
const exnref = 74;
const nullexnref = 122;

const _VAL_TO_ID: Record<string, number> = {
  [ValType.I32]: i32,
  [ValType.I64]: i64,
  [ValType.F32]: f32,
  [ValType.F64]: f64,
  [ValType.V128]: v128,
  [ValType.FuncRef]: funcref,
  [ValType.ExternRef]: externref,
  [ValType.AnyRef]: anyref,
  [ValType.EqRef]: eqref,
  [ValType.I31Ref]: i31ref,
  [ValType.StructRef]: structref,
  [ValType.ArrayRef]: arrayref,
  [ValType.StringRef]: stringref,
  // Each bottom type is its own ID, as upstream — not its hierarchy's top, as they were reported.
  [ValType.NullFuncRef]: nullfuncref,
  [ValType.NullExternRef]: nullexternref,
  [ValType.NullRef]: nullref,
  [ValType.ExnRef]: exnref,
  [ValType.NullExnRef]: nullexnref,
};

const _ID_TO_VAL: Record<number, ValType> = {
  [i32]: ValType.I32,
  [i64]: ValType.I64,
  [f32]: ValType.F32,
  [f64]: ValType.F64,
  [v128]: ValType.V128,
  [funcref]: ValType.FuncRef,
  [externref]: ValType.ExternRef,
  [anyref]: ValType.AnyRef,
  [eqref]: ValType.EqRef,
  [i31ref]: ValType.I31Ref,
  [structref]: ValType.StructRef,
  [arrayref]: ValType.ArrayRef,
  [stringref]: ValType.StringRef,
  [nullref]: ValType.NullRef,
  [nullexternref]: ValType.NullExternRef,
  [nullfuncref]: ValType.NullFuncRef,
  [exnref]: ValType.ExnRef,
  [nullexnref]: ValType.NullExnRef,
};

/**
 * Maps a binaryen-ts value type to the upstream numeric type ID.
 *
 * Upstream interns a concrete typed reference (`(ref null $T)`) as an opaque
 * type ID allocated by its own type table, which this facade does not model.
 * Such a type is therefore reported as its nearest abstract supertype
 * (`anyref` / `funcref` / `externref`). `exnref` and the bottom types are reported by their own
 * upstream IDs (2026-10-28: `exnref` was reported as `externref`, fooling a caller testing
 * `=== externref`; open-work 52 (a)).
 *
 * This is an APPROXIMATION, and it is only safe because it is confined to the
 * read-only introspection direction: nothing turns the result back into bytes.
 * The reverse direction ({@link _idToValTypeArray}) stays strict and throws on
 * an unrecognized ID, so an approximate ID can never re-enter the encoder and
 * become a wrong function signature.
 */
function _valTypeToId(t: ValueType | undefined, types: readonly TypeEntry[] = []): number {
  if (t === undefined) return none;
  if (isRefType(t)) {
    const h = t.heapType;
    if (
      h.kind === 'abstract' &&
      (h.name === AbstractHeapType.Func || h.name === AbstractHeapType.NoFunc)
    ) {
      return funcref;
    }
    // A DEFINED type: its kind decides the hierarchy — a function type is under `func`, not
    // `any`. 🔧 Every `(ref null $T)` was reported as `anyref`, a func ref too, fooling a caller
    // testing `=== funcref` (security review round 4, R1-3).
    if (h.kind === 'index' || h.kind === 'name') {
      const def = h.kind === 'index' ? types[h.value] : types.find((d) => d.name === h.name);
      if (def?.kind === 'func') return funcref;
    }
    if (
      h.kind === 'abstract' &&
      (h.name === AbstractHeapType.Ext || h.name === AbstractHeapType.NoExt)
    ) {
      return externref;
    }
    return anyref;
  }
  return _VAL_TO_ID[t] ?? none;
}

/**
 * A type fit to be a construct's DECLARATION: the type itself, or `None` for
 * `unreachable` / unknown. For the compat factories, whose upstream counterparts
 * infer a construct's type from its contents; the IR's constructs declare theirs
 * (S6 step 5 item 5 (3)), and one that never falls through declares nothing.
 */
function concreteOrNone(t: ExprType | undefined): BlockResult {
  return t === undefined || t === Unreachable ? None : t;
}

function _idToValType(id: number): ValType | null {
  return _ID_TO_VAL[id] ?? null;
}

/**
 * Like {@link _idToValType} but for positions that REQUIRE a concrete scalar
 * type (a local, global, or function-var type). Throws on an unrecognized ID
 * instead of silently defaulting to i32 — a bad/stale type constant there would
 * otherwise mistype the local/global (and, for a global, emit a wrong-typed
 * global into the binary) with no diagnostic. Matches the throw-on-invalid
 * contract {@link _idToValTypeArray} already enforces for params/results.
 */
function _idToValTypeStrict(id: number): ValType {
  const vt = _idToValType(id);
  if (vt === null) throw new TypeError(`unrecognized wasm type id ${id}`);
  return vt;
}

/**
 * The binaryen.js API's optional single branch / return value, as the IR's
 * `values` list (S6 decision 6A). The facade takes ONE value, as upstream's
 * does; it has never offered `tuple.make`, so it never carried more.
 */
function _oneValue(value: Expression | null | undefined): Expression[] {
  return value ? [value] : [];
}

/**
 * Flattens a tuple type ID to an array of primitive types for use in
 * `addFunction` etc. Accepts either a single packed ID (the common case) or
 * an already-array tuple (binaryen-ts native shape).
 *
 * Throws on an unrecognized type ID. Previously such an ID was silently dropped
 * (array case) or turned into an empty list (single case), so a bad value
 * passed to `addFunction`/`createType` would change a function's arity with no
 * error — a silent-corruption footgun. Every ID the facade itself produces maps
 * cleanly, so this only fires on genuinely-invalid input.
 */
function _idToValTypeArray(id: number | number[]): ValType[] {
  if (Array.isArray(id)) {
    return id.map((x) => {
      const vt = _idToValType(x);
      if (vt === null) {
        throw new TypeError(`unrecognized wasm type id ${x} in tuple type [${id.join(', ')}]`);
      }
      return vt;
    });
  }
  if (id === none) return [];
  const vt = _idToValType(id);
  if (vt === null) throw new TypeError(`unrecognized wasm type id ${id}`);
  return [vt];
}

/**
 * Packs a list of primitive type IDs into the shape upstream binaryen.js uses
 * for multi-value tuple types.
 *
 * - Empty list → `none` (0)
 * - Single type → that type's ID (the common scalar case)
 * - Multiple types → the array itself (binaryen-ts native shape;
 *   {@link expandType} accepts both forms transparently)
 */
export function createType(types: number[]): number | number[] {
  if (types.length === 0) return none;
  if (types.length === 1) return types[0]!;
  return types;
}

// ---------------------------------------------------------------------------
// Features bitflags — upstream binaryen.js 132's, every flag and `All`, mirrored exactly. 🔧 Until
// 2026-10-28 five sat at other bits (BulkMemory, MutableGlobals, NontrappingFPToInt, SignExt,
// SIMD128), `All` was 0x7fffffff and ten upstream flags were missing (open-work 52 (a), CL17).
// They are informational here (`Module.setFeatures`): the pipeline accepts every feature.
// ---------------------------------------------------------------------------

/**
 * WebAssembly feature flags. `Features.All` enables every proposal; the
 * individual flags exist for parity with upstream's API but binaryen-ts's
 * parser/encoder always accept the full feature set regardless of the
 * `Module.features` value.
 */
export const Features = {
  MVP: 0,
  Atomics: 1 << 0,
  MutableGlobals: 1 << 1,
  NontrappingFPToInt: 1 << 2,
  SIMD128: 1 << 3,
  BulkMemory: 1 << 4,
  SignExt: 1 << 5,
  ExceptionHandling: 1 << 6,
  TailCall: 1 << 7,
  ReferenceTypes: 1 << 8,
  Multivalue: 1 << 9,
  GC: 1 << 10,
  Memory64: 1 << 11,
  RelaxedSIMD: 1 << 12,
  ExtendedConst: 1 << 13,
  Strings: 1 << 14,
  MultiMemory: 1 << 15,
  StackSwitching: 1 << 16,
  SharedEverything: 1 << 17,
  FP16: 1 << 18,
  BulkMemoryOpt: 1 << 19,
  CallIndirectOverlong: 1 << 20,
  AcquireReleaseAtomics: 1 << 22,
  CustomPageSizes: 1 << 23,
  WideArithmetic: 1 << 25,
  CompactImports: 1 << 26,
  RelaxedAtomics: 1 << 27,
  All: 268435455,
} as const;

// ---------------------------------------------------------------------------
// External kinds — same values as upstream binaryen.js
// ---------------------------------------------------------------------------

/** Export kind for a function. */
export const ExternalFunction: number = 0;
/** Export kind for a table. */
export const ExternalTable: number = 1;
/** Export kind for a memory. */
export const ExternalMemory: number = 2;
/** Export kind for a global. */
export const ExternalGlobal: number = 3;
/** Export kind for a tag (EH proposal). */
export const ExternalTag: number = 4;

// ---------------------------------------------------------------------------
// ExpressionId constants (parity with upstream binaryen.js)
// ---------------------------------------------------------------------------

/** Expression ID for `invalid` (sentinel). */
export const InvalidId: number = 0;
/** Expression ID for `block`. */
export const BlockId: number = 1;
/** Expression ID for `if`. */
export const IfId: number = 2;
/** Expression ID for `loop`. */
export const LoopId: number = 3;
/** Expression ID for `br` / `br_if`. */
export const BreakId: number = 4;
/** Expression ID for `br_table`. */
export const SwitchId: number = 5;
/** Expression ID for `call`. */
export const CallId: number = 6;
/** Expression ID for `call_indirect`. */
export const CallIndirectId: number = 7;
/** Expression ID for `local.get`. */
export const LocalGetId: number = 8;
/** Expression ID for `local.set` / `local.tee`. */
export const LocalSetId: number = 9;
/** Expression ID for `global.get`. */
export const GlobalGetId: number = 10;
/** Expression ID for `global.set`. */
export const GlobalSetId: number = 11;
/** Expression ID for memory loads. */
export const LoadId: number = 12;
/** Expression ID for memory stores. */
export const StoreId: number = 13;
/** Expression ID for constants. */
export const ConstId: number = 14;
/** Expression ID for unary operations. */
export const UnaryId: number = 15;
/** Expression ID for binary operations. */
export const BinaryId: number = 16;
/** Expression ID for `select`. */
export const SelectId: number = 17;
/** Expression ID for `drop`. */
export const DropId: number = 18;
/** Expression ID for `return`. */
export const ReturnId: number = 19;
/** Expression ID for `memory.size`. */
export const MemorySizeId: number = 20;
/** Expression ID for `memory.grow`. */
export const MemoryGrowId: number = 21;
/** Expression ID for `nop`. */
export const NopId: number = 22;
/** Expression ID for `unreachable`. */
export const UnreachableId: number = 23;

// ---------------------------------------------------------------------------
// Module-level optimization state (mirrors npm:binaryen global setters)
// ---------------------------------------------------------------------------

// binaryen.js 132's defaults (measured 2026-10-28): optimize level 2, shrink level 1 — so
// `optimize()` with no setter runs upstream's pipeline. 🔧 The shrink level started at 0
// (open-work 52 (a), divergence CL18).
let _shrinkLevel = 1;
let _optimizeLevel = 2;
let _debugInfo = false;
let _lowMemoryUnused = false;

/** Sets the shrink level (0=`-O*`, 1=`-Os`, 2=`-Oz`) for subsequent `optimize()` calls. */
export function setShrinkLevel(level: number): void {
  _shrinkLevel = level;
}
/** Returns the current shrink level. */
export function getShrinkLevel(): number {
  return _shrinkLevel;
}
/** Sets the optimize level (0..4) for subsequent `optimize()` calls. */
export function setOptimizeLevel(level: number): void {
  _optimizeLevel = level;
}
/** Returns the current optimize level. */
export function getOptimizeLevel(): number {
  return _optimizeLevel;
}
/** Sets whether passes should preserve debug names. */
export function setDebugInfo(b: boolean): void {
  _debugInfo = b;
}
/** Returns whether passes preserve debug names. */
export function getDebugInfo(): boolean {
  return _debugInfo;
}
/**
 * Records whether the low memory region (below 1KB) may be treated as unused.
 *
 * **Informational only — nothing in this pipeline reads it.** Upstream uses the
 * flag to let a few optimizations assume low addresses are free; binaryen-ts
 * has no pass that consults it, so setting it changes no output. It exists so
 * a call site migrating from `npm:binaryen` keeps compiling, on the same
 * footing as {@link Module.setFeatures} — surfaced for API parity, not
 * enforcement. Do not read a behaviour change into a `true` here.
 */
export function setLowMemoryUnused(b: boolean): void {
  _lowMemoryUnused = b;
}
/**
 * Returns the flag last given to {@link setLowMemoryUnused}.
 *
 * Reports what was set, not anything the optimizer acted on — see that
 * function's note.
 */
export function getLowMemoryUnused(): boolean {
  return _lowMemoryUnused;
}

// ---------------------------------------------------------------------------
// Namespace classes for instance expression factories
// ---------------------------------------------------------------------------

/**
 * `mod.i32.*` namespace — factories for `i32`-typed expressions. Singleton:
 * factory methods do not capture any module state, so the same instance is
 * shared across all {@link Module} instances.
 */
export class I32Ops {
  /** `i32.const value`. */
  const(value: number): Expression {
    return makeI32Const(value);
  }
  /** `i32.add`. */
  add(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.AddI32, l, r);
  }
  /** `i32.sub`. */
  sub(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.SubI32, l, r);
  }
  /** `i32.mul`. */
  mul(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.MulI32, l, r);
  }
  /** `i32.div_s`. */
  div_s(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.DivSI32, l, r);
  }
  /** `i32.div_u`. */
  div_u(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.DivUI32, l, r);
  }
  /** `i32.rem_s`. */
  rem_s(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.RemSI32, l, r);
  }
  /** `i32.rem_u`. */
  rem_u(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.RemUI32, l, r);
  }
  /** `i32.and`. */
  and(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.AndI32, l, r);
  }
  /** `i32.or`. */
  or(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.OrI32, l, r);
  }
  /** `i32.xor`. */
  xor(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.XorI32, l, r);
  }
  /** `i32.shl`. */
  shl(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.ShlI32, l, r);
  }
  /** `i32.shr_s`. */
  shr_s(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.ShrSI32, l, r);
  }
  /** `i32.shr_u`. */
  shr_u(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.ShrUI32, l, r);
  }
  /** `i32.rotl`. */
  rotl(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.RotlI32, l, r);
  }
  /** `i32.rotr`. */
  rotr(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.RotrI32, l, r);
  }
  /** `i32.eq`. */
  eq(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.EqI32, l, r);
  }
  /** `i32.ne`. */
  ne(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.NeI32, l, r);
  }
  /** `i32.lt_s`. */
  lt_s(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.LtSI32, l, r);
  }
  /** `i32.lt_u`. */
  lt_u(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.LtUI32, l, r);
  }
  /** `i32.gt_s`. */
  gt_s(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.GtSI32, l, r);
  }
  /** `i32.gt_u`. */
  gt_u(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.GtUI32, l, r);
  }
  /** `i32.le_s`. */
  le_s(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.LeSI32, l, r);
  }
  /** `i32.le_u`. */
  le_u(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.LeUI32, l, r);
  }
  /** `i32.ge_s`. */
  ge_s(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.GeSI32, l, r);
  }
  /** `i32.ge_u`. */
  ge_u(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.GeUI32, l, r);
  }
  /** `i32.clz`. */
  clz(v: Expression): Expression {
    return makeUnary(UnaryOp.ClzI32, v);
  }
  /** `i32.ctz`. */
  ctz(v: Expression): Expression {
    return makeUnary(UnaryOp.CtzI32, v);
  }
  /** `i32.popcnt`. */
  popcnt(v: Expression): Expression {
    return makeUnary(UnaryOp.PopcntI32, v);
  }
  /** `i32.eqz`. */
  eqz(v: Expression): Expression {
    return makeUnary(UnaryOp.EqzI32, v);
  }
  /** `i32.load offset align ptr`. */
  load(offset: number, align: number, ptr: Expression): Expression {
    return makeLoad(Opcode.I32Load, BigInt(offset), align, ptr);
  }
  /** `i32.load8_s offset align ptr`. */
  load8_s(offset: number, align: number, ptr: Expression): Expression {
    return makeLoad(Opcode.I32Load8S, BigInt(offset), align, ptr);
  }
  /** `i32.load8_u offset align ptr`. */
  load8_u(offset: number, align: number, ptr: Expression): Expression {
    return makeLoad(Opcode.I32Load8U, BigInt(offset), align, ptr);
  }
  /** `i32.load16_s offset align ptr`. */
  load16_s(offset: number, align: number, ptr: Expression): Expression {
    return makeLoad(Opcode.I32Load16S, BigInt(offset), align, ptr);
  }
  /** `i32.load16_u offset align ptr`. */
  load16_u(offset: number, align: number, ptr: Expression): Expression {
    return makeLoad(Opcode.I32Load16U, BigInt(offset), align, ptr);
  }
  /** `i32.store offset align ptr value`. */
  store(offset: number, align: number, ptr: Expression, value: Expression): Expression {
    return makeStore(Opcode.I32Store, BigInt(offset), align, ptr, value);
  }
  /** `i32.store8 offset align ptr value`. */
  store8(offset: number, align: number, ptr: Expression, value: Expression): Expression {
    return makeStore(Opcode.I32Store8, BigInt(offset), align, ptr, value);
  }
  /** `i32.store16 offset align ptr value`. */
  store16(offset: number, align: number, ptr: Expression, value: Expression): Expression {
    return makeStore(Opcode.I32Store16, BigInt(offset), align, ptr, value);
  }
}

/**
 * `mod.i64.*` namespace — factories for `i64`-typed expressions. Singleton.
 */
export class I64Ops {
  /**
   * `i64.const value` (bigint). The old two-argument form `i64.const(low, high)` (binaryen.js
   * before 132) THROWS, as binaryen.js does, with its message — a JavaScript caller passing two
   * numbers would otherwise build the wrong constant silently (divergence CL19; owner,
   * 2026-11-05: "the clean way"; since 3.0.0 — before, `high` was dropped). `never` makes a
   * second argument a TypeScript error too.
   */
  const(value: bigint | number, high?: never): Expression {
    if (high !== undefined) {
      throw new Error('i64.const now takes a single argument (which can be a bigint)');
    }
    return makeI64Const(typeof value === 'number' ? BigInt(value) : value);
  }
  /** `i64.add`. */
  add(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.AddI64, l, r);
  }
  /** `i64.sub`. */
  sub(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.SubI64, l, r);
  }
  /** `i64.mul`. */
  mul(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.MulI64, l, r);
  }
  /** `i64.div_s`. */
  div_s(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.DivSI64, l, r);
  }
  /** `i64.div_u`. */
  div_u(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.DivUI64, l, r);
  }
  /** `i64.rem_s`. */
  rem_s(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.RemSI64, l, r);
  }
  /** `i64.rem_u`. */
  rem_u(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.RemUI64, l, r);
  }
  /** `i64.and`. */
  and(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.AndI64, l, r);
  }
  /** `i64.or`. */
  or(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.OrI64, l, r);
  }
  /** `i64.xor`. */
  xor(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.XorI64, l, r);
  }
  /** `i64.shl`. */
  shl(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.ShlI64, l, r);
  }
  /** `i64.shr_s`. */
  shr_s(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.ShrSI64, l, r);
  }
  /** `i64.shr_u`. */
  shr_u(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.ShrUI64, l, r);
  }
  /** `i64.rotl`. */
  rotl(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.RotlI64, l, r);
  }
  /** `i64.rotr`. */
  rotr(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.RotrI64, l, r);
  }
  /** `i64.eq`. */
  eq(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.EqI64, l, r);
  }
  /** `i64.ne`. */
  ne(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.NeI64, l, r);
  }
  /** `i64.lt_s`. */
  lt_s(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.LtSI64, l, r);
  }
  /** `i64.lt_u`. */
  lt_u(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.LtUI64, l, r);
  }
  /** `i64.gt_s`. */
  gt_s(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.GtSI64, l, r);
  }
  /** `i64.gt_u`. */
  gt_u(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.GtUI64, l, r);
  }
  /** `i64.le_s`. */
  le_s(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.LeSI64, l, r);
  }
  /** `i64.le_u`. */
  le_u(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.LeUI64, l, r);
  }
  /** `i64.ge_s`. */
  ge_s(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.GeSI64, l, r);
  }
  /** `i64.ge_u`. */
  ge_u(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.GeUI64, l, r);
  }
  /** `i64.clz`. */
  clz(v: Expression): Expression {
    return makeUnary(UnaryOp.ClzI64, v);
  }
  /** `i64.ctz`. */
  ctz(v: Expression): Expression {
    return makeUnary(UnaryOp.CtzI64, v);
  }
  /** `i64.popcnt`. */
  popcnt(v: Expression): Expression {
    return makeUnary(UnaryOp.PopcntI64, v);
  }
  /** `i64.eqz`. */
  eqz(v: Expression): Expression {
    return makeUnary(UnaryOp.EqzI64, v);
  }
  /** `i64.load offset align ptr`. */
  load(offset: number, align: number, ptr: Expression): Expression {
    return makeLoad(Opcode.I64Load, BigInt(offset), align, ptr);
  }
  /** `i64.store offset align ptr value`. */
  store(offset: number, align: number, ptr: Expression, value: Expression): Expression {
    return makeStore(Opcode.I64Store, BigInt(offset), align, ptr, value);
  }
}

/**
 * `mod.f32.*` namespace — factories for `f32`-typed expressions. Singleton.
 */
export class F32Ops {
  /** `f32.const value`. */
  const(value: number): Expression {
    return makeF32Const(value);
  }
  /** `f32.add`. */
  add(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.AddF32, l, r);
  }
  /** `f32.sub`. */
  sub(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.SubF32, l, r);
  }
  /** `f32.mul`. */
  mul(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.MulF32, l, r);
  }
  /** `f32.div`. */
  div(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.DivF32, l, r);
  }
  /** `f32.min`. */
  min(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.MinF32, l, r);
  }
  /** `f32.max`. */
  max(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.MaxF32, l, r);
  }
  /** `f32.copysign`. */
  copysign(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.CopySignF32, l, r);
  }
  /** `f32.eq`. */
  eq(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.EqF32, l, r);
  }
  /** `f32.ne`. */
  ne(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.NeF32, l, r);
  }
  /** `f32.lt`. */
  lt(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.LtF32, l, r);
  }
  /** `f32.gt`. */
  gt(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.GtF32, l, r);
  }
  /** `f32.le`. */
  le(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.LeF32, l, r);
  }
  /** `f32.ge`. */
  ge(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.GeF32, l, r);
  }
  /** `f32.abs`. */
  abs(v: Expression): Expression {
    return makeUnary(UnaryOp.AbsF32, v);
  }
  /** `f32.neg`. */
  neg(v: Expression): Expression {
    return makeUnary(UnaryOp.NegF32, v);
  }
  /** `f32.ceil`. */
  ceil(v: Expression): Expression {
    return makeUnary(UnaryOp.CeilF32, v);
  }
  /** `f32.floor`. */
  floor(v: Expression): Expression {
    return makeUnary(UnaryOp.FloorF32, v);
  }
  /** `f32.trunc`. */
  trunc(v: Expression): Expression {
    return makeUnary(UnaryOp.TruncF32, v);
  }
  /** `f32.nearest`. */
  nearest(v: Expression): Expression {
    return makeUnary(UnaryOp.NearestF32, v);
  }
  /** `f32.sqrt`. */
  sqrt(v: Expression): Expression {
    return makeUnary(UnaryOp.SqrtF32, v);
  }
  /** `f32.load offset align ptr`. */
  load(offset: number, align: number, ptr: Expression): Expression {
    return makeLoad(Opcode.F32Load, BigInt(offset), align, ptr);
  }
  /** `f32.store offset align ptr value`. */
  store(offset: number, align: number, ptr: Expression, value: Expression): Expression {
    return makeStore(Opcode.F32Store, BigInt(offset), align, ptr, value);
  }
}

/**
 * `mod.f64.*` namespace — factories for `f64`-typed expressions. Singleton.
 */
export class F64Ops {
  /** `f64.const value`. */
  const(value: number): Expression {
    return makeF64Const(value);
  }
  /** `f64.add`. */
  add(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.AddF64, l, r);
  }
  /** `f64.sub`. */
  sub(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.SubF64, l, r);
  }
  /** `f64.mul`. */
  mul(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.MulF64, l, r);
  }
  /** `f64.div`. */
  div(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.DivF64, l, r);
  }
  /** `f64.min`. */
  min(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.MinF64, l, r);
  }
  /** `f64.max`. */
  max(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.MaxF64, l, r);
  }
  /** `f64.copysign`. */
  copysign(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.CopySignF64, l, r);
  }
  /** `f64.eq`. */
  eq(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.EqF64, l, r);
  }
  /** `f64.ne`. */
  ne(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.NeF64, l, r);
  }
  /** `f64.lt`. */
  lt(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.LtF64, l, r);
  }
  /** `f64.gt`. */
  gt(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.GtF64, l, r);
  }
  /** `f64.le`. */
  le(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.LeF64, l, r);
  }
  /** `f64.ge`. */
  ge(l: Expression, r: Expression): Expression {
    return makeBinary(BinaryOp.GeF64, l, r);
  }
  /** `f64.abs`. */
  abs(v: Expression): Expression {
    return makeUnary(UnaryOp.AbsF64, v);
  }
  /** `f64.neg`. */
  neg(v: Expression): Expression {
    return makeUnary(UnaryOp.NegF64, v);
  }
  /** `f64.ceil`. */
  ceil(v: Expression): Expression {
    return makeUnary(UnaryOp.CeilF64, v);
  }
  /** `f64.floor`. */
  floor(v: Expression): Expression {
    return makeUnary(UnaryOp.FloorF64, v);
  }
  /** `f64.trunc`. */
  trunc(v: Expression): Expression {
    return makeUnary(UnaryOp.TruncF64, v);
  }
  /** `f64.nearest`. */
  nearest(v: Expression): Expression {
    return makeUnary(UnaryOp.NearestF64, v);
  }
  /** `f64.sqrt`. */
  sqrt(v: Expression): Expression {
    return makeUnary(UnaryOp.SqrtF64, v);
  }
  /** `f64.load offset align ptr`. */
  load(offset: number, align: number, ptr: Expression): Expression {
    return makeLoad(Opcode.F64Load, BigInt(offset), align, ptr);
  }
  /** `f64.store offset align ptr value`. */
  store(offset: number, align: number, ptr: Expression, value: Expression): Expression {
    return makeStore(Opcode.F64Store, BigInt(offset), align, ptr, value);
  }
}

/** `mod.local.*` namespace — local-variable factories. Singleton. */
export class LocalOps {
  /** `local.get index` — returns the value of local `index`, typed as `type`. */
  get(index: number, type: number): Expression {
    const vt = _idToValTypeStrict(type);
    return makeLocalGet(varIndex(index), vt);
  }
  /** `local.set index value`. */
  set(index: number, value: Expression): Expression {
    return makeLocalSet(varIndex(index), value);
  }
  /** `local.tee index value` — stores `value` to local `index` and forwards it. */
  tee(index: number, value: Expression, type: number): Expression {
    const vt = _idToValTypeStrict(type);
    return makeLocalTee(varIndex(index), value, vt);
  }
}

/** `mod.global.*` namespace — global-variable factories. Singleton. */
export class GlobalOps {
  /** `global.get $name` — returns the value of global `$name`, typed as `type`. */
  get(name: string, type: number): Expression {
    const vt = _idToValTypeStrict(type);
    return makeGlobalGet(varName(name), vt);
  }
  /** `global.set $name value`. */
  set(name: string, value: Expression): Expression {
    return makeGlobalSet(varName(name), value);
  }
}

/** `mod.memory.*` namespace — memory query/grow factories. Singleton. */
/** A memory named by the caller, or memory 0 when none is. */
function memoryRef(name: string | undefined): Var {
  return name === undefined ? varIndex(0) : varName(name);
}

export class MemoryOps {
  /**
   * `memory.size` — the current memory size in pages. Upstream's signature:
   * `name` picks the memory (default: the first), and `memory64` says it is a
   * 64-bit memory, whose size is an `i64` (it was always typed `i32`).
   */
  size(name?: string, memory64 = false): Expression {
    return makeMemorySize(memoryRef(name), memory64 ? ValType.I64 : ValType.I32);
  }
  /** `memory.grow delta` — grows linear memory by `delta` pages (`name` / `memory64` as for {@link size}). */
  grow(delta: Expression, name?: string, memory64 = false): Expression {
    return makeMemoryGrow(delta, memoryRef(name), memory64 ? ValType.I64 : ValType.I32);
  }
}

const _I32 = new I32Ops();
const _I64 = new I64Ops();
const _F32 = new F32Ops();
const _F64 = new F64Ops();
const _LOCAL = new LocalOps();
const _GLOBAL = new GlobalOps();
const _MEMORY = new MemoryOps();

// ---------------------------------------------------------------------------
// Module wrapper
// ---------------------------------------------------------------------------

/**
 * A data segment accepted by {@link Module.setMemory}, mirroring the upstream
 * `npm:binaryen` segment shape.
 */
export interface MemoryDataSegment {
  /** `true` for a passive segment (applied via `memory.init`, not at instantiation). */
  passive?: boolean;
  /** Active-segment offset expression. Defaults to `i32.const 0`. Ignored when passive. */
  offset?: Expression | null;
  /** Segment bytes. */
  data: Uint8Array | number[];
}

/**
 * Wrapper around a binaryen-ts {@link WasmModule} that exposes the
 * `npm:binaryen` instance API (`optimize`, `emitBinary`, `getNumExports`,
 * builder methods, namespaced expression factories, etc).
 */
export class Module {
  /** Underlying binaryen-ts IR module. Use this to drop down to the native API. */
  readonly _inner: WasmModule;
  /**
   * Feature bitflags currently associated with the module. Informational only —
   * binaryen-ts always accepts the full feature set; this field exists for
   * parity with upstream's `setFeatures` / `getFeatures` API. It starts at `Features.MVP` (0),
   * what binaryen.js 132's `getFeatures()` returns for a new module (it started at `All` here
   * until 2026-10-28; open-work 52 (a)).
   */
  features: number = Features.MVP;

  /** `i32`-typed expression factory namespace (e.g. `mod.i32.add(l, r)`). */
  readonly i32: I32Ops = _I32;
  /** `i64`-typed expression factory namespace. */
  readonly i64: I64Ops = _I64;
  /** `f32`-typed expression factory namespace. */
  readonly f32: F32Ops = _F32;
  /** `f64`-typed expression factory namespace. */
  readonly f64: F64Ops = _F64;
  /** Local-variable factory namespace (`mod.local.get` / `set` / `tee`). */
  readonly local: LocalOps = _LOCAL;
  /** Global-variable factory namespace (`mod.global.get` / `set`). */
  readonly global: GlobalOps = _GLOBAL;
  /** Memory query/grow namespace (`mod.memory.size` / `grow`). */
  readonly memory: MemoryOps = _MEMORY;

  /**
   * Creates a new module. With no argument, returns an empty module ready
   * for programmatic construction via {@link addFunction} etc. Pass an
   * existing {@link WasmModule} (e.g. from {@link readBinary}) to wrap it.
   */
  constructor(inner?: WasmModule) {
    this._inner = inner ?? ModuleBuilder.empty();
  }

  // -------------------------------------------------------------------------
  // Inspection
  // -------------------------------------------------------------------------

  /** Number of exports in the module. */
  getNumExports(): number {
    return this._inner.exports.length;
  }

  /** Returns an opaque handle to the export at `index`. Throws if out of range. */
  getExportByIndex(index: number): WasmExport {
    const exp = this._inner.exports[index];
    if (!exp) throw new RangeError(`export index ${index} out of range`);
    return exp;
  }

  /**
   * Returns an opaque handle to the function named `name` — defined OR imported, as binaryen.js
   * — or `null` if absent. 🔧 An imported function returned `null`; binaryen.js returns a handle
   * whose {@link getFunctionInfo} has its `module` / `base` (open-work 52 (a), divergence CL19).
   */
  getFunction(name: string): WasmFunction | null {
    const defined = this._inner.functions.find((f) => f.name === name);
    if (defined !== undefined) {
      _functionModule.set(defined, this._inner);
      return defined;
    }
    for (const imp of this._inner.imports) {
      if (imp.kind === ExternalKind.Func && imp.func.name === name) {
        _importedFunctions.set(imp.func, { module: imp.module, base: imp.field });
        _functionModule.set(imp.func, this._inner);
        return imp.func;
      }
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Feature flags
  // -------------------------------------------------------------------------

  /** Sets the feature bitflags (informational — see class docs). */
  setFeatures(flags: number): void {
    this.features = flags;
  }

  /**
   * The feature bitflags {@link setFeatures} last set; `Features.MVP` for a new module, as
   * binaryen.js. It was missing — ported code calling it got a TypeError (open-work 52 (a)).
   */
  getFeatures(): number {
    return this.features;
  }

  // -------------------------------------------------------------------------
  // Construction
  // -------------------------------------------------------------------------

  /**
   * Adds a function definition. `params` and `results` accept either a single
   * type ID (the common scalar case) or an array of type IDs (multi-value).
   *
   * @param name - Internal function name.
   * @param params - Packed type ID (from {@link createType}) or single type.
   * @param results - Packed result type.
   * @param vars - Type IDs for extra locals beyond the parameters.
   * @param body - The function body expression.
   */
  addFunction(
    name: string,
    params: number | number[],
    results: number | number[],
    vars: number[],
    body: Expression,
  ): WasmFunction {
    const paramVts = _idToValTypeArray(params);
    const resultVts = _idToValTypeArray(results);
    const varVts = vars.map((v) => _idToValTypeStrict(v));
    const locals = [
      ...paramVts.map((type) => ({ type })),
      ...varVts.map((type) => ({ type })),
    ];
    const fn: WasmFunction = {
      name,
      sig: { params: paramVts, results: resultVts },
      locals,
      // binaryen.js callers pass one expression, usually an unnamed block;
      // `asRegion` takes that block's contents, as binaryen's writer does.
      body: asRegion(body),
    };
    this._inner.functions.push(fn);
    return fn;
  }

  /**
   * Adds a function import.
   *
   * @param internalName - The name the rest of the module uses to call this function.
   * @param externalModule - External module name (e.g. `"env"`).
   * @param externalBase - External function name.
   * @param params - Packed type ID (from {@link createType}) or single type.
   * @param results - Packed result type.
   */
  addFunctionImport(
    internalName: string,
    externalModule: string,
    externalBase: string,
    params: number | number[],
    results: number | number[],
  ): void {
    this._inner.imports.push({
      kind: ExternalKind.Func,
      module: externalModule,
      field: externalBase,
      func: {
        name: internalName,
        sig: { params: _idToValTypeArray(params), results: _idToValTypeArray(results) },
        locals: [],
        body: makeRegion([]),
      },
    });
  }

  /**
   * Adds a global variable.
   *
   * @param name - Internal global name.
   * @param type - Value type ID.
   * @param mutable - Whether the global can be reassigned via `global.set`.
   * @param init - Constant initializer expression.
   */
  addGlobal(name: string, type: number, mutable: boolean, init: Expression): void {
    const vt = _idToValTypeStrict(type);
    this._inner.globals.push({ name, type: vt, mutable, init: asRegion(init) });
  }

  /**
   * Adds a global import.
   *
   * @param internalName - The name the rest of the module uses for this global.
   * @param externalModule - External module name.
   * @param externalBase - External global name.
   * @param type - Value type ID.
   * @param mutable - Whether the global is mutable.
   */
  addGlobalImport(
    internalName: string,
    externalModule: string,
    externalBase: string,
    type: number,
    mutable = false,
  ): void {
    const vt = _idToValTypeStrict(type);
    this._inner.imports.push({
      kind: ExternalKind.Global,
      module: externalModule,
      field: externalBase,
      global: { name: internalName, type: vt, mutable },
    });
  }

  /**
   * Adds a memory import.
   *
   * @param internalName - The name the rest of the module uses for this memory.
   * @param externalModule - External module name.
   * @param externalBase - External memory name.
   * @param shared - Whether the memory is shared (threads proposal).
   */
  addMemoryImport(
    internalName: string,
    externalModule: string,
    externalBase: string,
    shared = false,
  ): void {
    this._inner.imports.push({
      kind: ExternalKind.Memory,
      module: externalModule,
      field: externalBase,
      memory: { name: internalName, limits: limitsOf(0, null, { isShared: shared }) },
    });
  }

  /**
   * Configures linear memory for the module.
   *
   * @param initial - Initial size in 64 KiB pages.
   * @param maximum - Maximum pages, or `-1` / `null` for unbounded
   *   (upstream binaryen.js uses `-1` to mean unbounded).
   * @param exportName - When non-null, also exports the memory under this name.
   * @param segments - Active/passive data segments to install. Each is
   *   `{ passive?, offset?, data }` — `offset` is the active-segment offset
   *   expression (defaults to `i32.const 0`); ignored for passive segments.
   * @param shared - Whether the memory is shared (threads proposal).
   * @param is64 - Whether the memory uses 64-bit addressing (memory64 proposal).
   * @param internalName - Internal memory name (default `"0"`).
   *
   * The `segments` parameter sits at position 4 to match upstream
   * `npm:binaryen` (`setMemory(initial, maximum, exportName, segments, shared,
   * memory64, internalName)`). Omitting it (the previous signature) shifted
   * `shared`/`is64`/`internalName` for any positional caller and silently
   * dropped the data segments.
   */
  setMemory(
    initial: number,
    maximum: number | null = null,
    exportName: string | null = null,
    segments: MemoryDataSegment[] = [],
    shared = false,
    is64 = false,
    internalName = '0',
  ): void {
    const max = maximum === -1 || maximum === null ? null : maximum;
    const limits = limitsOf(initial, max, { isShared: shared, is64 });
    const existing = this._inner.memories[0];
    if (existing) {
      existing.name = internalName;
      existing.limits = limits;
    } else {
      this._inner.memories.push({ name: internalName, limits });
    }
    if (exportName !== null) {
      this.addMemoryExport(internalName, exportName);
    }
    // Install data segments (upstream applies these as part of setMemory).
    for (const seg of segments) {
      const data = seg.data instanceof Uint8Array ? seg.data : new Uint8Array(seg.data);
      this._inner.dataSegments.push({
        name: `$data${this._inner.dataSegments.length}`,
        kind: seg.passive === true ? 'passive' : 'active',
        memoryVar: varIndex(0),
        ...(seg.passive ? {} : { offset: asRegion(seg.offset ?? makeI32Const(0)) }),
        data,
      });
    }
  }

  /**
   * Adds an export of any kind. Defaults to a function export — match upstream
   * behavior. Prefer the per-kind helpers ({@link addFunctionExport}, etc.)
   * for clarity at the call site.
   */
  addExport(
    externalName: string,
    internalName: string,
    kind: WasmExport['kind'] = ExternalKind.Func,
  ): WasmExport {
    const exp: WasmExport = { name: externalName, var: varFromToken(internalName), kind };
    this._inner.exports.push(exp);
    return exp;
  }

  /** Adds a function export. */
  addFunctionExport(internalName: string, externalName: string): WasmExport {
    return this.addExport(externalName, internalName, ExternalKind.Func);
  }

  /** Adds a memory export. */
  addMemoryExport(internalName: string, externalName: string): WasmExport {
    return this.addExport(externalName, internalName, ExternalKind.Memory);
  }

  /** Adds a global export. */
  addGlobalExport(internalName: string, externalName: string): WasmExport {
    return this.addExport(externalName, internalName, ExternalKind.Global);
  }

  /** Adds a table export. */
  addTableExport(internalName: string, externalName: string): WasmExport {
    return this.addExport(externalName, internalName, ExternalKind.Table);
  }

  // -------------------------------------------------------------------------
  // Top-level expression factories
  // -------------------------------------------------------------------------

  /**
   * `block` expression. `label` may be `null` for an unnamed block (in which
   * case no `br` can target it). `type` is the result type ID; pass
   * {@link none} (the default) for void blocks.
   */
  block(label: string | null, children: Expression[], type: number = none): Expression {
    const vt = type === none ? null : _idToValType(type);
    return makeBlock(children, label, vt ?? concreteOrNone(children[children.length - 1]?.type));
  }

  /** `if` expression. `else_` may be omitted for a one-armed if (result type `none`). */
  if(cond: Expression, then: Expression, else_?: Expression | null): Expression {
    // Upstream's C API types an `if` from its arms. The IR's `if` DECLARES its
    // type, so the declaration is taken from them here: a value only when there
    // is an `else` and an arm yields one.
    const arms = else_ ? [then.type, else_.type] : [];
    const declared = arms.map(concreteOrNone).find((t) => t !== None) ?? None;
    return makeIf(cond, then, else_ ?? null, '', declared);
  }

  /** `loop` expression. */
  loop(label: string, body: Expression): Expression {
    return makeLoop(label, body, concreteOrNone(body.type));
  }

  /**
   * `br` (unconditional) or `br_if` (when `cond` is provided) expression.
   * Pass a `value` to forward to the branch target.
   */
  br(label: string, cond?: Expression | null, value?: Expression | null): Expression {
    return makeBreak(label, cond ?? null, _oneValue(value));
  }

  /** `br_if label cond` — convenience for a conditional break. */
  br_if(label: string, cond: Expression, value?: Expression | null): Expression {
    return makeBreak(label, cond, _oneValue(value));
  }

  /** `br_table` expression. */
  switch(
    targets: string[],
    defaultTarget: string,
    cond: Expression,
    value?: Expression | null,
  ): Expression {
    return makeSwitch(targets, defaultTarget, cond, _oneValue(value));
  }

  /** `call $target operands` — direct call. */
  call(target: string, operands: Expression[], returnType: number | number[]): Expression {
    const resultVts = _idToValTypeArray(returnType);
    const resultType: ExprType = resultVts[0] ?? None;
    return makeCall(varName(target), operands, resultType);
  }

  /** `return_call $target operands` — tail call (returns directly from caller). */
  return_call(target: string, operands: Expression[], returnType: number | number[]): Expression {
    const resultVts = _idToValTypeArray(returnType);
    const resultType: ExprType = resultVts[0] ?? None;
    return makeCall(varName(target), operands, resultType, true);
  }

  /**
   * `call_indirect` through `table`.
   *
   * The parameter order matches upstream `npm:binaryen`
   * (`call_indirect(table, target, operands, params, results)`) — `table` is
   * FIRST. A previous signature put `table` last with a `"0"` default, which
   * silently shifted every argument for any caller written against upstream
   * (binding the table string into the `target` slot, etc.).
   */
  call_indirect(
    table: string,
    target: Expression,
    operands: Expression[],
    params: number | number[],
    results: number | number[],
  ): Expression {
    return makeCallIndirect(varName(table), target, operands, {
      params: _idToValTypeArray(params),
      results: _idToValTypeArray(results),
    });
  }

  /** `return value?` — return from the current function. */
  return(value?: Expression | null): Expression {
    return makeReturn(_oneValue(value));
  }

  /** `nop` — no-operation. */
  nop(): Expression {
    return makeNop();
  }

  /** `unreachable` — marks a point as never reached. */
  unreachable(): Expression {
    return makeUnreachable();
  }

  /** `drop value` — discards the value. */
  drop(value: Expression): Expression {
    return makeDrop(value);
  }

  /** `select cond ifTrue ifFalse` — typed select. */
  select(cond: Expression, ifTrue: Expression, ifFalse: Expression): Expression {
    return makeSelect(ifTrue, ifFalse, cond);
  }

  // -------------------------------------------------------------------------
  // Optimization
  // -------------------------------------------------------------------------

  /**
   * Runs the standard optimization pipeline using the current module-level
   * `shrinkLevel` / `optimizeLevel` / `debugInfo` settings. Mutates the module
   * in place.
   */
  optimize(): void {
    // At shrink level 2 (-Oz), OZ_ROUNDS rounds, as `wasm-opt -Oz` (owner, 2026-12-11); in
    // place, since the caller's expression and function handles point into this module.
    runTyped(this, 'optimize()', () =>
      optimizeRoundsInPlace(
        this._inner,
        {
          optimizeLevel: _optimizeLevel as 0 | 1 | 2 | 3 | 4,
          shrinkLevel: _shrinkLevel as 0 | 1 | 2,
          debugInfo: _debugInfo,
        },
        (runner) => runner.addDefaultOptimizationPasses(),
        _shrinkLevel >= 2 ? OZ_ROUNDS : 1,
      ));
  }

  /**
   * Runs an explicit list of named passes (e.g. `["DCE", "Vacuum"]`) using the
   * current module-level optimization settings.
   *
   * Names may be given in this project's PascalCase form (`"CoalesceLocals"`) or
   * in upstream binaryen's kebab-case form (`"coalesce-locals"`); both resolve.
   * Throws if a pass name is not registered, and the error lists the registered
   * names. See also {@link listPasses}.
   */
  runPasses(passes: string[]): void {
    const runner = new PassRunner(this._inner, {
      optimizeLevel: _optimizeLevel as 0 | 1 | 2 | 3 | 4,
      shrinkLevel: _shrinkLevel as 0 | 1 | 2,
      debugInfo: _debugInfo,
    });
    for (const name of passes) {
      runner.addPass(createPass(name));
    }
    runTyped(this, 'runPasses()', () => runner.run());
  }

  /**
   * Validates the module: `1` when valid, `0` when not, as upstream's
   * `BinaryenModuleValidate`, printing the reasons to stderr as upstream does.
   * The module is written by the one writer and read back by the one reader
   * into the wabt-ts validator, with every feature on (this class accepts the
   * full feature set; see {@link features}). A module the writer cannot
   * represent is invalid too.
   *
   * 🔧 This was a stub that returned `1` for ANY module: code ported from
   * binaryen.js that rejects on `validate() === 0` got a silent pass (wasmtk,
   * 2026-09-28, item 3).
   */
  validate(): number {
    let bytes: Uint8Array;
    try {
      bytes = writeWasm(this._inner);
    } catch (e) {
      console.error(`[wasm-validator error] the module cannot be written: ${(e as Error).message}`);
      return 0;
    }
    const errors = makeErrorList();
    const read = readBinaryIr(bytes, errors, {});
    if (!hasErrors(errors)) validateModule(read, errors, { features: allFeatures() });
    if (hasErrors(errors)) {
      console.error(`[wasm-validator error] ${formatErrors(errors)}`);
      return 0;
    }
    return 1;
  }

  /**
   * No-opcode disposal. Upstream binaryen.js holds a wasm-side `Module*` pointer
   * that requires explicit free; binaryen-ts owns its IR in JS-heap memory,
   * so there is nothing to release. Exposed for API parity.
   */
  dispose(): void {
    // intentionally empty
  }

  /** Serializes the module to a `.wasm` byte stream. */
  emitBinary(): Uint8Array {
    return writeWasm(this._inner);
  }
}

/**
 * The passes stopped because the module {@link readBinary} read is not valid — from
 * {@link Module.optimize} or {@link Module.runPasses}. The message is the validator's
 * diagnostics, at offsets into the bytes `readBinary` was given; the pass's own error is the
 * `cause`. The module is left part-optimized.
 *
 * `readBinary` decodes structure and does not validate, so an invalid module reached the passes,
 * and one met an index past its space and threw a bare `Error` (a fuzz of `readBinary` then
 * `optimize()`, 22 of ~31,000 runs: "RemoveUnusedTypes: a reference to type N, which was not
 * kept"; security review round 1, 2026-11-13). As `readForPasses` does, the validator is asked
 * on the failure path only, so a valid module pays nothing; and when it finds the bytes valid, the
 * failure is ours and is rethrown as it was, never disguised as the caller's.
 */
export class OptimizeError extends Error {
  constructor(message: string, options: { cause: unknown }) {
    super(message, options);
    this.name = 'OptimizeError';
  }
}

/** The bytes each module {@link readBinary} made was read from: what a failure is judged by. */
const SOURCES = new WeakMap<Module, Uint8Array>();

/** Runs the passes; a failure an invalid input explains becomes an {@link OptimizeError}. */
function runTyped(module: Module, what: string, run: () => void): void {
  try {
    run();
  } catch (e) {
    const source = SOURCES.get(module);
    const diagnostics = source === undefined ? null : invalidity(source, '<readBinary>');
    if (diagnostics === null) throw e;
    throw new OptimizeError(
      `${what}: the module readBinary read is not valid, and a pass stopped on it:\n${diagnostics}`,
      { cause: e },
    );
  }
}

// ---------------------------------------------------------------------------
// Namespace-level functions matching upstream binaryen.js
// ---------------------------------------------------------------------------

/** Options to {@link readBinary} beyond upstream's. */
export interface ReadBinaryOptions {
  /**
   * Validate the bytes first, refusing an invalid module in the validator's words
   * (`WasmBinaryError`) before anything acts on it. OFF by default, as upstream's `readBinary`,
   * which decodes structure only: a type-invalid module is then read, optimized and written out
   * without an error, and is diagnosed only if a pass stops on it ({@link OptimizeError}).
   * Added on the owner's word (security review round 4, R1-4: "stay upstream compatible and add
   * the validate option").
   */
  validate?: boolean;
}

/** Parses `.wasm` bytes into a {@link Module}; `{ validate: true }` refuses an invalid one. */
export function readBinary(bytes: Uint8Array, options: ReadBinaryOptions = {}): Module {
  const m = new Module(
    options.validate === true ? readValidForPasses(bytes) : readForPasses(bytes),
  );
  SOURCES.set(m, bytes.slice());
  return m;
}

/** Per-export descriptor returned by {@link getExportInfo}. */
export interface ExportInfo {
  /** One of `ExternalFunction` / `ExternalTable` / `ExternalMemory` / `ExternalGlobal` / `ExternalTag`. */
  kind: number;
  /** Public name the host sees. */
  name: string;
  /** Internal name of the exported entity. */
  value: string;
}

/** Returns the kind/name/value triple for an export handle. */
export function getExportInfo(exp: WasmExport): ExportInfo {
  return {
    kind: exp.kind,
    name: exp.name,
    value: requireName(exp.var, 'export'),
  };
}

/** Per-function descriptor returned by {@link getFunctionInfo}. */
export interface FunctionInfo {
  /** Internal function name. */
  name: string;
  /**
   * Import module name. Empty string `""` for locally-defined functions
   * (matches upstream, which returns `UTF8ToString` of an empty C string — not
   * `null`).
   */
  module: string;
  /** Import base name. Empty string `""` for locally-defined functions. */
  base: string;
  /**
   * Function "type". Upstream returns the signature heap-type ID from a native
   * type interner; the facade has no such interner, so this is the packed
   * RESULT type ({@link createType} of the results) as the closest
   * facade-representable value. wasmtk uses {@link expandType} on `params` /
   * `results` rather than this field. Do not rely on its exact numeric value
   * matching upstream's.
   */
  type: number | number[];
  /**
   * The parameters as ONE packed type, as upstream: `none` for none, the type
   * itself for one, and — having no type interner — an array for several.
   * {@link expandType} flattens any of them.
   */
  params: number | number[];
  /**
   * The results as ONE packed type, as upstream: `none` for none (so
   * `results === binaryen.none` holds for a void function), the type itself
   * for one, an array for several. {@link expandType} flattens any of them.
   */
  results: number | number[];
  /** Extra local (non-parameter) type IDs. */
  vars: number[];
  /** Function body expression (binaryen-ts native node). */
  body: Expression;
}

/** The `module` / `base` of each imported function a handle was given out for. */
const _importedFunctions = new WeakMap<WasmFunction, { module: string; base: string }>();

/**
 * The module each function handle came from: its `types`, read at call time, say what a `$T`
 * means. 🔧 The types ARRAY was kept, and a pass (remove-unused-types) replaces and renumbers it,
 * so a handle taken before the pass reported its params swapped (the review of round 4's batch 1).
 */
const _functionModule = new WeakMap<WasmFunction, WasmModule>();

/**
 * Returns inspection info for a function handle, defined or imported, shaped as
 * binaryen.js's: `params` and `results` each ONE packed type ({@link createType}
 * — `none`, a single type, or an array standing in for a tuple ID).
 *
 * 🔧 C7 (wasmtk § 20): they were arrays even for none and one (`[]`, `[2]`),
 * so code written for binaryen.js — `results === binaryen.none` — took the
 * wrong branch. `expandType` accepted both shapes, which is why no test here
 * saw it; binaryen.js@132 was measured: `results` 0 for a void function, 2
 * for an i32 one, `vars` an array.
 *
 * An IMPORTED function's handle (from {@link Module.getFunction}) reports its `module` and
 * `base`, as binaryen.js; a defined function's are `""`. (Until 2026-10-28 an import had no
 * handle at all, so these were always `""` — open-work 52 (a).)
 */
export function getFunctionInfo(func: WasmFunction): FunctionInfo {
  const types = _functionModule.get(func)?.types ?? [];
  const id = (t: ValueType) => _valTypeToId(t, types);
  const results = func.sig.results.map(id);
  const imported = _importedFunctions.get(func);
  return {
    name: func.name,
    module: imported?.module ?? '',
    base: imported?.base ?? '',
    type: createType(results),
    params: createType(func.sig.params.map(id)),
    results: createType(results),
    vars: func.locals.slice(func.sig.params.length).map((l) => id(l.type)),
    body: func.body,
  };
}

/**
 * Flattens a tuple type ID to an array of primitive type IDs. Upstream packs
 * multi-value tuples into a single ID; binaryen-ts stores them as arrays, so
 * this accepts either shape and always returns an array — letting code
 * written against `npm:binaryen` work unchanged.
 */
export function expandType(typeId: number | number[]): number[] {
  if (Array.isArray(typeId)) return typeId;
  // Upstream `expandType` is arity-driven: `none` has arity 0, so it expands to
  // an EMPTY list (not `[none]`). This matters for `expandType(info.results)` on
  // a void function — it must yield no result entries, not one bogus `none`.
  if (typeId === none) return [];
  return [typeId];
}
