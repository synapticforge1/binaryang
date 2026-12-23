// Ported from WebAssembly/wabt (https://github.com/WebAssembly/wabt)
// Original source: include/wabt/wast-parser.h, src/wast-parser.cc
// Copyright 2016, 2017 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module
 * WAT/WAST parser.
 *
 * Converts a token stream from {@link WastLexer} into a {@link Module} IR
 * (for `.wat` files) or a {@link WastScript} (for `.wast` files).
 */

import type { Location, WabtError } from '../core/error.ts';
import {
  addError,
  ErrorLevel,
  isStackExhausted,
  NESTING_TOO_DEEP,
  unknownLocation,
} from '../core/error.ts';
import { Result } from '../core/result.ts';
import { ExprVisitor } from '../ir/expr-visitor.ts';
import {
  limitProblem,
  MAX_NESTING_DEPTH,
  moduleLimitProblem,
  NESTING_OVER_LIMIT,
  regionsOf,
} from '../ir/nesting.ts';
import {
  decimalToBits,
  decodeStringToken,
  hexFloatToBits,
  STRICT_NAME_DECODER,
} from '../core/literal.ts';
import { GcOpcode, naturalAlignForOpcode, Opcode, PREFIX_SIMD } from '../core/opcode.ts';
import {
  heapTypeNameToType,
  isValType,
  Type,
  typeName,
  typeToHeapTypeName,
} from '../core/types.ts';
import {
  type ArrayCopyExpr,
  type ArrayFillExpr,
  type ArrayGetExpr,
  type ArrayInitSegmentExpr,
  type ArrayLenExpr,
  type ArrayNewDataExpr,
  type ArrayNewElemExpr,
  type ArrayNewExpr,
  type ArrayNewFixedExpr,
  type ArraySetExpr,
  type AtomicFenceExpr,
  type AtomicLoadExpr,
  type AtomicNotifyExpr,
  type AtomicRmwCmpxchgExpr,
  type AtomicRmwExpr,
  type AtomicStoreExpr,
  type AtomicWaitExpr,
  type BinaryExpr,
  BLOCK_TYPE_VOID,
  type BlockExpr,
  type BlockParams,
  type BlockResult,
  blockResult,
  blockResults,
  type BlockType,
  blockTypeValue,
  type BrExpr,
  type BrOnExpr,
  type BrTableExpr,
  type CallExpr,
  type CallIndirectExpr,
  type CallRefExpr,
  type Catch,
  type Const,
  type ConstExpr,
  constF32,
  constF64,
  constI32,
  constI64,
  constV128,
  type DataDropExpr,
  type DropExpr,
  type ElemDropExpr,
  type Expr,
  ExternalKind,
  type ExternConvertExpr,
  type Field,
  type Func,
  type FuncSignature,
  type Global,
  type GlobalGetExpr,
  type GlobalSetExpr,
  heapAbstract,
  heapExact,
  type HeapTypeRef,
  type I31GetExpr,
  type IfExpr,
  type Import,
  isSimdLoadOpcode,
  type Limits,
  type LoadExpr,
  type LoadSplatExpr,
  type LocalGetExpr,
  type LocalSetExpr,
  type LocalTeeExpr,
  type LoopExpr,
  makeModule,
  type Memory,
  type MemoryCopyExpr,
  type MemoryFillExpr,
  type MemoryGrowExpr,
  type MemoryInitExpr,
  type MemorySizeExpr,
  type Module,
  type NopExpr,
  operandPlaceholder,
  type QuaternaryExpr,
  type RefAsNonNullExpr,
  type RefCastExpr,
  type RefEqExpr,
  type RefFuncExpr,
  type RefGetDescExpr,
  type RefI31Expr,
  type RefIsNullExpr,
  type RefNullExpr,
  type RefTestExpr,
  region,
  type RegionExpr,
  type RethrowExpr,
  type ReturnExpr,
  type SelectExpr,
  sigEquals,
  type SimdExtractExpr,
  type SimdLoadLaneExpr,
  type SimdReplaceExpr,
  type SimdShuffleOpExpr,
  type StorageType,
  type StoreExpr,
  type StructGetExpr,
  type StructNewExpr,
  type StructSetExpr,
  type Table,
  type TableCatch,
  type TableCopyExpr,
  type TableFillExpr,
  type TableGetExpr,
  type TableGrowExpr,
  type TableInitExpr,
  type TableSetExpr,
  type TableSizeExpr,
  type Tag,
  type TernaryExpr,
  type ThrowExpr,
  type ThrowRefExpr,
  type TryExpr,
  type TryTableExpr,
  type TypeEntry,
  type TypeUse,
  type UnaryExpr,
  UNASSIGNED_TYPE_INDEX,
  type UnreachableExpr,
  type ValueType,
  type Var,
  varIndex,
  varName,
} from '../ir/ir.ts';
import { makeTypeInterner } from '../ir/synthesize-types.ts';
import { BinarySection, CUSTOM_SECTION_NAME_CODE_METADATA } from '../core/binary.ts';
import { placementAnchor } from '../core/custom-placement.ts';
import { FidelityTable } from '../ir/fidelity.ts';
import type { FidelityEntry, NodeId } from '../ir/fidelity.ts';
import { BARE, type Form, formNodes, recordForms } from '../ir/text-form.ts';
import type { LexerSource } from './lexer-source.ts';
import { WastLexer } from './wast-lexer.ts';
import {
  type LiteralToken,
  LiteralType,
  type OpcodeToken,
  type StringToken,
  type Token,
  TokenType,
  tokenTypeName,
  type TypeToken,
} from './token.ts';
import { BrOnOp, locOf } from '../ir/ir.ts';
import type { CodeMetadataExpr, RelocMark } from '../ir/ir.ts';
import { noteCodeMetadata, tieCodeMetadata } from '../ir/code-metadata-ties.ts';
import { pushAll } from '../core/arrays.ts';
import { commitPending, notePlaceholders, PlaceholderBudget } from '../ir/placeholders.ts';
import {
  countProblem,
  MAX_FUNCTION_PARAMS,
  MAX_FUNCTION_RESULTS,
  MAX_STRUCT_FIELDS,
  maxModuleLocals,
  moduleResultsProblem,
} from '../ir/limits.ts';

// ---------------------------------------------------------------------------
// WAST Script types
// ---------------------------------------------------------------------------

/** A single invoke or get action in a WAST script. */
export type WastAction =
  | {
    readonly kind: 'invoke';
    readonly name: string | null;
    readonly field: string;
    readonly args: WastArg[];
    readonly loc: Location;
  }
  | {
    readonly kind: 'get';
    readonly name: string | null;
    readonly field: string;
    readonly loc: Location;
  };

/** An expected return value in assert_return — may include nan patterns. */
export type ExpectedConst =
  | { readonly kind: 'value'; readonly value: Const }
  | { readonly kind: 'nan:canonical'; readonly valType: Type }
  | { readonly kind: 'nan:arithmetic'; readonly valType: Type }
  | {
    readonly kind: 'ref.null';
    /**
     * The expected null's heap type, as the matching nullable reference
     * {@link Type} (`ref.null extern` → `Type.ExternRef`).
     *
     * **Omitted for the bare `(ref.null)` result form**, which the wast
     * grammar defines as "a null of ANY heap type" — a runner must accept
     * any null there rather than compare against a specific type. A
     * user-defined `$T` heap type has no flat `Type` entry and coarsens to
     * `Type.StructRef` (the loose typed-ref IR).
     */
    readonly refType?: Type;
  }
  | { readonly kind: 'ref.func' }
  | { readonly kind: 'ref.any' }
  | { readonly kind: 'ref.eq' }
  | { readonly kind: 'ref.i31' }
  | { readonly kind: 'ref.struct' }
  | { readonly kind: 'ref.array' }
  | {
    readonly kind: 'either';
    /**
     * Alternative expected results — the actual value matches when it matches
     * ANY alternative. Used by the relaxed-SIMD tests, whose operations are
     * permitted more than one correct answer.
     */
    readonly alternatives: ExpectedConst[];
  }
  | {
    readonly kind: 'ref.extern';
    /**
     * The host reference's numeric value, from `(ref.extern 1)`.
     *
     * **Omitted for the bare `(ref.extern)` form**, which matches ANY
     * external reference regardless of value — same convention as
     * {@link ExpectedConst}'s `ref.null` refType.
     */
    readonly value?: number;
  }
  | {
    readonly kind: 'ref.host';
    /**
     * The host reference's numeric value, from `(ref.host 1)` — the
     * internalized (any-side) counterpart of `(ref.extern N)`. Omitted for
     * the bare `(ref.host)` form.
     */
    readonly value?: number;
  };

/**
 * An argument to an `invoke` action.
 *
 * The same shapes as {@link ExpectedConst} minus the patterns that only make
 * sense as *results* — the nan patterns and the bare abstract-reference
 * matchers. Derived from `ExpectedConst` so the two can't drift.
 */
export type WastArg = Extract<
  ExpectedConst,
  { kind: 'value' | 'ref.null' | 'ref.extern' | 'ref.host' | 'ref.func' }
>;

/**
 * The heap type a bare reference-pattern result matches — `(ref.func)` →
 * `Type.FuncRef`, `(ref.array)` → `Type.ArrayRef`, and so on.
 *
 * These patterns all mean the same thing ("a reference whose heap type is a
 * subtype of H"), so a script runner can handle them uniformly instead of
 * switching on six near-identical `kind`s. Returns null for the non-reference
 * variants (`value` / the nan patterns) and for `ref.null`, whose match is on
 * nullness rather than on a heap type — read its `refType` instead.
 */
export function expectedRefHeapType(c: ExpectedConst): Type | null {
  switch (c.kind) {
    case 'ref.func':
      return Type.FuncRef;
    case 'ref.extern':
      return Type.ExternRef;
    case 'ref.host':
      // `ref.host` is the internalized side of an external reference, so it
      // lives in the `any` hierarchy rather than the `extern` one.
      return Type.AnyRef;
    case 'ref.any':
      return Type.AnyRef;
    case 'ref.eq':
      return Type.EqRef;
    case 'ref.i31':
      return Type.I31Ref;
    case 'ref.struct':
      return Type.StructRef;
    case 'ref.array':
      return Type.ArrayRef;
    default:
      return null;
  }
}

/** A module in a WAST script — text, binary, or quoted. */
export type WastScriptModule =
  | {
    readonly kind: 'text';
    readonly name: string | null;
    readonly module: Module;
    readonly loc: Location;
  }
  | {
    readonly kind: 'binary';
    readonly name: string | null;
    readonly data: Uint8Array;
    readonly loc: Location;
  }
  | {
    readonly kind: 'quote';
    readonly name: string | null;
    /**
     * The quoted text, decoded for display: a byte that is not UTF-8 shows as U+FFFD. Lex
     * {@link bytes} to judge the module — `(module quote "\ff")` is malformed text, which a
     * string cannot carry.
     */
    readonly source: string;
    /**
     * The quoted text's exact bytes, the strings concatenated. `new LexerSource(bytes)` refuses
     * a byte that is not UTF-8 ("malformed UTF-8 encoding"), as a script's `assert_malformed`
     * expects. 🔧 Only the decoded `source` was given, so the invalid byte became a valid U+FFFD
     * and the module read as valid (review RH-1, 2026-11-18).
     */
    readonly bytes: Uint8Array;
    readonly loc: Location;
  }
  | {
    /**
     * `(module definition $M …)` — a module DECLARED but not instantiated.
     * Structurally a text module; the distinction is that a script runner
     * must not instantiate it until a matching `(module instance …)` asks
     * for it. memory.wast uses it for `(memory 65536)`, which is well-formed
     * but would be absurd to instantiate.
     */
    readonly kind: 'definition';
    readonly name: string | null;
    readonly module: Module;
    readonly loc: Location;
  };

/** A command in a WAST script. */
export type WastCommand =
  | { readonly kind: 'module'; readonly scriptModule: WastScriptModule }
  | {
    /** `(module instance $I $M)` — instantiate the definition named `$M`. */
    readonly kind: 'module_instance';
    readonly name: string | null;
    readonly definition: Var;
    readonly loc: Location;
  }
  | { readonly kind: 'action'; readonly action: WastAction }
  | {
    readonly kind: 'assert_return';
    readonly action: WastAction;
    readonly expected: ExpectedConst[];
    readonly loc: Location;
  }
  | {
    readonly kind: 'assert_trap';
    readonly action: WastAction;
    readonly text: string;
    readonly loc: Location;
  }
  | {
    /**
     * `(assert_trap (module …) "msg")` — the module is well-formed and VALID;
     * INSTANTIATING it traps (an out-of-bounds data or elem segment, a start
     * function that traps).
     *
     * This used to be reported as `assert_invalid`, which says the opposite:
     * that the module should fail validation. 54 commands across data.wast,
     * elem.wast, linking*.wast and start.wast were mislabelled, and any runner
     * driving the script tested the wrong property for every one of them.
     */
    readonly kind: 'assert_trap_module';
    readonly scriptModule: WastScriptModule;
    readonly text: string;
    readonly loc: Location;
  }
  | { readonly kind: 'assert_exception'; readonly action: WastAction; readonly loc: Location }
  | {
    readonly kind: 'assert_exhaustion';
    readonly action: WastAction;
    readonly text: string;
    readonly loc: Location;
  }
  | {
    readonly kind: 'assert_invalid';
    readonly scriptModule: WastScriptModule;
    readonly text: string;
    readonly loc: Location;
  }
  | {
    readonly kind: 'assert_malformed';
    readonly scriptModule: WastScriptModule;
    readonly text: string;
    readonly loc: Location;
  }
  | {
    readonly kind: 'assert_unlinkable';
    readonly scriptModule: WastScriptModule;
    readonly text: string;
    readonly loc: Location;
  }
  | {
    readonly kind: 'register';
    readonly name: string;
    readonly as: string | null;
    readonly loc: Location;
  };

/** A parsed WAST script. */
export interface WastScript {
  readonly filename: string;
  readonly commands: WastCommand[];
}

// ---------------------------------------------------------------------------
// Helper classification functions
// ---------------------------------------------------------------------------

/**
 * Branches whose node OWNS the values it carries to its label (`values`,
 * decision 6): a folded form hands their builder every child, and none is a
 * surplus left on the stack (`parseFoldedInstr`).
 */
const KEEPS_CARRIED: ReadonlySet<TokenType> = new Set([
  TokenType.Br,
  TokenType.BrIf,
  TokenType.BrTable,
  TokenType.Return,
  TokenType.BrOnNull,
  TokenType.BrOnNonNull,
  TokenType.BrOnCast,
  TokenType.BrOnCastFail,
  TokenType.BrOnCastDescEq,
  TokenType.BrOnCastDescEqFail,
]);

function isPlainInstr(tt: TokenType): boolean {
  switch (tt) {
    case TokenType.Unreachable:
    case TokenType.Nop:
    case TokenType.Drop:
    case TokenType.Select:
    case TokenType.Br:
    case TokenType.BrIf:
    case TokenType.BrOnCast:
    case TokenType.BrOnCastFail:
    case TokenType.BrOnNonNull:
    case TokenType.BrOnNull:
    case TokenType.BrTable:
    case TokenType.Return:
    case TokenType.ReturnCall:
    case TokenType.ReturnCallIndirect:
    case TokenType.ReturnCallRef:
    case TokenType.Call:
    case TokenType.CallIndirect:
    case TokenType.CallRef:
    case TokenType.LocalGet:
    case TokenType.LocalSet:
    case TokenType.LocalTee:
    case TokenType.GlobalGet:
    case TokenType.GlobalSet:
    case TokenType.Load:
    case TokenType.Store:
    case TokenType.Const:
    case TokenType.Unary:
    case TokenType.Binary:
    case TokenType.Quaternary:
    case TokenType.Compare:
    case TokenType.Convert:
    case TokenType.MemoryCopy:
    case TokenType.DataDrop:
    case TokenType.MemoryFill:
    case TokenType.MemoryGrow:
    case TokenType.MemoryInit:
    case TokenType.MemorySize:
    case TokenType.TableCopy:
    case TokenType.ElemDrop:
    case TokenType.TableInit:
    case TokenType.TableGet:
    case TokenType.TableSet:
    case TokenType.TableGrow:
    case TokenType.TableSize:
    case TokenType.TableFill:
    case TokenType.Throw:
    case TokenType.ThrowRef:
    case TokenType.Rethrow:
    case TokenType.RefAsNonNull:
    case TokenType.RefFunc:
    case TokenType.RefNull:
    case TokenType.RefIsNull:
    case TokenType.RefEq:
    case TokenType.RefI31:
    case TokenType.AnyConvertExtern:
    case TokenType.ExternConvertAny:
    case TokenType.I31Get:
    case TokenType.StructNew:
    case TokenType.StructNewDefault:
    case TokenType.StructGet:
    case TokenType.StructSet:
    case TokenType.ArrayNew:
    case TokenType.ArrayNewDefault:
    case TokenType.ArrayNewFixed:
    case TokenType.ArrayNewData:
    case TokenType.ArrayNewElem:
    case TokenType.ArrayGet:
    case TokenType.ArraySet:
    case TokenType.ArrayLen:
    case TokenType.ArrayFill:
    case TokenType.ArrayCopy:
    case TokenType.ArrayInitData:
    case TokenType.ArrayInitElem:
    case TokenType.RefTest:
    case TokenType.RefCast:
    case TokenType.StructNewDesc:
    case TokenType.StructNewDefaultDesc:
    case TokenType.RefGetDesc:
    case TokenType.RefCastDescEq:
    case TokenType.BrOnCastDescEq:
    case TokenType.BrOnCastDescEqFail:
    case TokenType.AtomicLoad:
    case TokenType.AtomicStore:
    case TokenType.AtomicRmw:
    case TokenType.AtomicRmwCmpxchg:
    case TokenType.AtomicNotify:
    case TokenType.AtomicFence:
    case TokenType.AtomicWait:
    case TokenType.Ternary:
    case TokenType.SimdLaneOp:
    case TokenType.SimdLoadLane:
    case TokenType.SimdStoreLane:
    case TokenType.SimdShuffleOp:
      return true;
    default:
      return false;
  }
}

function isBlockInstr(tt: TokenType): boolean {
  switch (tt) {
    case TokenType.Block:
    case TokenType.Loop:
    case TokenType.If:
    case TokenType.Try:
    case TokenType.TryTable:
      return true;
    default:
      return false;
  }
}

function isInstr(tt: TokenType, next: TokenType): boolean {
  if (isPlainInstr(tt) || isBlockInstr(tt)) return true;
  if (tt === TokenType.Lpar && (isPlainInstr(next) || isBlockInstr(next))) return true;
  return false;
}

/** `ann` is the text of an `LparAnn` first token: the annotation's id. */
function isModuleField(tt0: TokenType, tt1: TokenType, ann?: string): boolean {
  // `(@custom …)` (C2). The lexer also emits `LparAnn` for
  // `(@metadata.code.…`, which is an instruction-list item, not a field.
  if (tt0 === TokenType.LparAnn) return ann === 'custom';
  if (tt0 !== TokenType.Lpar) return false;
  switch (tt1) {
    // `Function` is NOT here (W14): `function` is a section name, for a custom
    // section's placement — `(func …)` is the only spelling of a function.
    case TokenType.Func:
    case TokenType.Type:
    case TokenType.Rec:
    case TokenType.Import:
    case TokenType.Export:
    case TokenType.Global:
    case TokenType.Memory:
    case TokenType.Table:
    case TokenType.Start:
    case TokenType.Data:
    case TokenType.Elem:
    case TokenType.Tag:
      return true;
    default:
      return false;
  }
}

function isCommand(tt0: TokenType, tt1: TokenType): boolean {
  if (tt0 !== TokenType.Lpar) return false;
  switch (tt1) {
    case TokenType.Module:
    case TokenType.Register:
    case TokenType.Invoke:
    case TokenType.Get:
    case TokenType.AssertReturn:
    case TokenType.AssertTrap:
    case TokenType.AssertException:
    case TokenType.AssertExhaustion:
    case TokenType.AssertInvalid:
    case TokenType.AssertMalformed:
    case TokenType.AssertUnlinkable:
      return true;
    default:
      return isModuleField(tt0, tt1);
  }
}

// ---------------------------------------------------------------------------
// String / literal helpers
// ---------------------------------------------------------------------------

/** Decode WAT string token text (including surrounding quotes) into a byte array. */
/**
 * The element type of a FUNCIDX elemlist — `(elem … func $a $b)` and the bare
 * `(elem (offset …) $a $b)` abbreviation.
 *
 * It is the NON-NULLABLE `(ref func)`, not `funcref`: every entry is a
 * function index, so no entry can be null. Recording `funcref` here conflated
 * the funcidx form with an explicitly-written `funcref` elemlist, and the two
 * are not interchangeable — elem.wast has `(elem (i32.const 0) $g)` against a
 * `(ref func)` table as VALID and `(elem (i32.const 0) funcref (ref.func 0))`
 * against the same table as INVALID, and they differ only in this.
 */
const FUNCIDX_ELEM_TYPE: ValueType = {
  heapType: heapAbstract('func'),
  nullable: false,
};

/** Strip surrounding quotes and resolve escapes for a WAT string, returning text. */
function decodeStringText(raw: string): string {
  return TEXT_DECODER.decode(decodeStringToken(raw));
}

/**
 * Parse a NAT/INT token text to an integer (as bigint). Returns null on
 * failure.
 *
 * Handles the two things `BigInt()` alone does not:
 *
 * - **Digit-group separators** (`1_000_000`, `0xFF_FF`) are stripped. An
 *   earlier `replace('_', '')` removed only the FIRST underscore, so any
 *   literal with two or more separators threw → null → callers silently
 *   defaulted to index/value 0.
 * - **A sign combined with a radix prefix.** `BigInt('-0x10')` THROWS —
 *   JS accepts a sign only on decimal, and a radix prefix only unsigned.
 *   The old comment here claimed the opposite ("BigInt already understands
 *   the 0x/+/- prefixes"), so every negative hex/octal/binary literal became
 *   null: `(i32.const -0x7fffffff)` reported "expected i32 constant", which
 *   alone accounted for 16 spec-testsuite files.
 */
/**
 * Whether a float literal spells a FINITE value — a decimal, a hex float, or a
 * bare integer. `inf` / `-inf` / `nan` / `nan:0x…` name their values directly
 * and are always in range; only a finite form can OVERFLOW to infinity, which
 * the spec calls out of range rather than infinity.
 */
function isFiniteLiteralForm(lt: LiteralType): boolean {
  return lt !== LiteralType.Infinity && lt !== LiteralType.Nan;
}

/**
 * Whether a `v128.const` lane value fits a `bits`-wide integer lane.
 *
 * As for scalar constants, the legal span is the UNION of the signed and
 * unsigned ranges — `[-2^(b-1), 2^b)` — because the text format lets a lane be
 * written either way. Without the check `BigInt.asIntN` silently WRAPPED:
 * `(v128.const i8x16 -129 …)` became 127 and `256` became 0.
 */
function laneFits(n: bigint, bits: number): boolean {
  return n >= -(1n << BigInt(bits - 1)) && n < (1n << BigInt(bits));
}

function parseNatText(text: string): bigint | null {
  const t = text.replace(/_/g, '');
  // Split a leading sign off any radix-prefixed literal and re-apply it.
  const signed = /^([+-])(0[xXoObB][0-9a-fA-F]+)$/.exec(t);
  try {
    if (signed) {
      const magnitude = BigInt(signed[2]!);
      return signed[1] === '-' ? -magnitude : magnitude;
    }
    return BigInt(t);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Operand stack helpers for linear instruction parsing
// ---------------------------------------------------------------------------

/** How many operands a plain instruction pops from the stack (-1 = variable). */
/** Whether a token is one of the four `try_table` catch-clause keywords. */
function isCatchKeyword(tt: TokenType): boolean {
  return tt === TokenType.Catch || tt === TokenType.CatchRef ||
    tt === TokenType.CatchAll || tt === TokenType.CatchAllRef;
}

/**
 * Whether a token starts a sub-block of the legacy `(try ...)` syntax:
 * `do`, `catch`, `catch_all`, or `delegate`.
 */
function isTryLegacySubBlock(tt: TokenType): boolean {
  return tt === TokenType.Do || tt === TokenType.Catch ||
    tt === TokenType.CatchAll || tt === TokenType.Delegate;
}

function instrInputCount(tt: TokenType): number {
  // INTENT OF EACH GROUP BELOW: every label sharing a `return N` asserts that
  // THAT instruction pops exactly N operands off the surrounding operand stack
  // — nothing about what it means, what section it belongs to, or how the spec
  // groups it. Adding a label to a group is that assertion, so check the
  // arity, not the neighbours' names.
  //
  // Getting this wrong is silent and expensive in both directions: too HIGH
  // and the parser eats an instruction that was not this one's operand
  // (T13.16 — `data.drop` sat here at 1 and deleted the preceding call, so
  // the module ran and returned a different answer); too LOW and the operands
  // become placeholders and the IR TREE is wrong even though the bytes come
  // out right (the `Quaternary` bug — which is what the bridge and `wasm2ts`
  // read). `tests/wabt-ts/parser/instr_arity.test.ts` gates both: T13.8 differentials
  // folded against linear form, and T13.18 fails if any `isPlainInstr` token
  // has no entry here at all.
  switch (tt) {
    case TokenType.Unreachable:
    case TokenType.Nop:
    case TokenType.AtomicFence:
    case TokenType.Const:
    case TokenType.LocalGet:
    case TokenType.GlobalGet:
    case TokenType.RefNull:
    case TokenType.RefFunc:
    case TokenType.MemorySize:
    case TokenType.TableSize:
    case TokenType.Rethrow:
    case TokenType.StructNewDefault:
      // Genuinely zero-operand, and listed EXPLICITLY rather than left to fall
      // through: `default: return 0` is a silent landing pad, and it has
      // already cost one bug — `Quaternary` had no entry, so the linear form
      // popped nothing and all four operands became placeholders (right bytes,
      // wrong IR tree, which is what a bridge or `wasm2ts` reads). An
      // instruction that is absent from this table and one that is deliberately
      // zero must not look the same. `instr_arity.test.ts` now enumerates
      // `isPlainInstr` and fails if any member has no explicit entry here.
    case TokenType.DataDrop:
    case TokenType.ElemDrop:
      // `data.drop $x` / `elem.drop $x` are `[] -> []`: the segment is an
      // IMMEDIATE and nothing comes off the stack. They sat in the arity-1
      // group below, sharing a `case` label with genuine one-operand
      // instructions (`table.get`, `ref.test`, `memory.grow`), so
      // `parseFoldedInstr`'s deficit fill popped a value that belonged to the
      // surrounding scope — and `buildPlainExpr` has no slot to put it in, so
      // it was silently DISCARDED. `(call $f) (data.drop $d)` dropped the
      // call: valid wasm, no diagnostic, wrong program. Same shape as
      // T13.11's `table.get` inheriting `table.size`'s body, one table over.
      return 0;
    case TokenType.Drop:
    case TokenType.LocalSet:
    case TokenType.LocalTee:
    case TokenType.GlobalSet:
    case TokenType.Unary:
    case TokenType.Convert:
    case TokenType.RefIsNull:
    case TokenType.RefAsNonNull:
    case TokenType.RefI31:
    case TokenType.AnyConvertExtern:
    case TokenType.ExternConvertAny:
    case TokenType.I31Get:
    case TokenType.StructGet:
    case TokenType.ArrayNewDefault:
    case TokenType.ArrayLen:
    case TokenType.RefTest:
    case TokenType.RefCast:
    case TokenType.MemoryGrow:
    case TokenType.TableGet:
    case TokenType.ThrowRef:
    case TokenType.BrOnCast:
    case TokenType.BrOnCastFail:
      // br_on_cast's two reference types are IMMEDIATES, not operands — only
      // the ref being tested comes off the stack.
    case TokenType.StructNewDefaultDesc:
    case TokenType.RefGetDesc:
      // Custom descriptors: the descriptor alone; the ref alone.
      return 1;
    case TokenType.RefCastDescEq:
    case TokenType.BrOnCastDescEq:
    case TokenType.BrOnCastDescEqFail:
      // The ref, then the descriptor above it.
      return 2;
    case TokenType.Load:
    case TokenType.AtomicLoad:
      // load/atomic_load: single operand (the address). Earlier this group
      // was listed at arity 2 alongside binary/compare/store, which silently
      // dropped the address on the floor as a Nop when the load appeared
      // in linear (non-folded) WAT. Caught by the Phase 7 bridge tests
      // 2026-05-25.
      return 1;
    case TokenType.Binary:
    case TokenType.Compare:
    case TokenType.BrIf:
    case TokenType.BrOnNull:
    case TokenType.BrOnNonNull:
    case TokenType.TableSet:
    case TokenType.TableGrow:
    case TokenType.Store:
    case TokenType.AtomicStore:
    case TokenType.AtomicRmw:
    case TokenType.AtomicNotify:
    case TokenType.SimdLoadLane:
    case TokenType.SimdStoreLane:
    case TokenType.SimdShuffleOp:
    case TokenType.RefEq:
    case TokenType.StructSet:
    case TokenType.ArrayNew:
    case TokenType.ArrayNewData:
    case TokenType.ArrayNewElem:
    case TokenType.ArrayGet:
      // simd_shuffle: 2 v128 operands (left, right).
      // simd_load_lane / simd_store_lane: address + vec.
      // ref.eq: left + right (both eqref).
      // struct.set: ref + value.
      // array.new: init + length.
      // array.new_data / array.new_elem: offset + length.
      // array.get: ref + index.
      //
      // atomic_store / atomic_rmw: address + value, and atomic_rmw_cmpxchg
      // (below) is address + expected + replacement. All three were listed ONE
      // TOO HIGH, which is worse than it sounds: the linear-form parser pops
      // `nInputs` off the stack, so it took a placeholder into the ADDRESS slot
      // and left a real operand unconsumed — and a placeholder emits nothing
      // (T10.8), so the operand was simply GONE. `wasm2wat` emits linear form,
      // so a round trip through it silently rewrote every atomic store and RMW
      // into one with a missing operand.
      //
      // Invisible to all seven metrics: parse-clean sees only the parser,
      // round-trip over the spec testsuite never reaches these (its atomic
      // modules do not survive to that metric), and everything else starts
      // from bytes. Caught by a folded-vs-linear differential — write the
      // instruction folded, disassemble to linear, re-encode, compare
      // (`tests/wabt-ts/parser/instr_arity.test.ts`).
      return 2;
    case TokenType.Select:
    case TokenType.MemoryFill:
    case TokenType.TableFill:
    case TokenType.AtomicWait:
    case TokenType.ArraySet:
      // atomic_wait: address + expected + timeout.
      return 3;
    case TokenType.AtomicRmwCmpxchg:
      // address + expected + replacement. This was 4, and `buildPlainExpr`
      // reads op0/op1/op2 — see the note on AtomicStore/AtomicRmw above.
      return 3;
    case TokenType.ArrayFill:
    case TokenType.ArrayInitData:
    case TokenType.ArrayInitElem:
      return 4;
    case TokenType.ArrayCopy:
      return 5;
    case TokenType.MemoryCopy:
    case TokenType.TableCopy:
    case TokenType.MemoryInit:
    case TokenType.TableInit:
      return 3;
    case TokenType.Ternary:
      return 3;
    case TokenType.Quaternary:
      // `i64.add128` / `i64.sub128` (wide arithmetic) read op0..op3 in
      // `buildPlainExpr`. Without an entry here the token fell to the
      // `default: return 0`, so the LINEAR form popped nothing and all four
      // operands became placeholders — the folded form was fine because it
      // uses its inline children. The bytes came out right anyway (pushStmt
      // flushes the operands in order and a placeholder emits nothing), but
      // the IR TREE was wrong, which is what a bridge or `wasm2ts` reads.
      return 4;
    case TokenType.BrTable:
      // `br_table` consumes exactly ONE stack operand: the i32 index (top of
      // stack). Any branch value carried to the target sits BELOW the index
      // and is emitted as a preceding statement, not folded into the
      // br_table node (which has a single `value` slot = the index). The
      // earlier "variable arity" classification drained the WHOLE surrounding
      // stack and then kept only operands[0] (the bottom), so a br_table whose
      // target carries a value emitted the branch value in place of the index
      // and dropped the index — V8 rejected the result. Matches the binary
      // reader, which pops one operand (the index) for br_table.
      return 1;
    // variable arity
    case TokenType.Return:
    case TokenType.Br:
    case TokenType.Call:
    case TokenType.CallIndirect:
    case TokenType.CallRef:
    case TokenType.StructNew:
    case TokenType.StructNewDesc:
    case TokenType.ArrayNewFixed:
    case TokenType.ReturnCall:
    case TokenType.ReturnCallIndirect:
    case TokenType.ReturnCallRef:
    case TokenType.Throw:
      return -1;
    default:
      return 0;
  }
}

/**
 * Like {@link instrInputCount}, but for tokens whose stack arity depends on
 * the specific opcode (not just the token type). SIMD lane ops are the
 * only such case so far: `*.extract_lane` takes 1 operand (the vec),
 * `*.replace_lane` takes 2 (vec + scalar). Falls back to the token-type
 * lookup otherwise.
 */
function instrInputCountForTok(tok: Token): number {
  if (tok.tokenType === TokenType.SimdLaneOp) {
    const op = (tok as OpcodeToken).opcode;
    return isReplaceLaneOpcode(op) ? 2 : 1;
  }
  return instrInputCount(tok.tokenType);
}

/**
 * The six SIMD `*.replace_lane` opcodes (i8x16 / i16x8 / i32x4 / i64x2 /
 * f32x4 / f64x2). All others under TokenType.SimdLaneOp are extract_lane.
 */
function isReplaceLaneOpcode(op: number): boolean {
  // Compare on the SUB-opcode. These were written as packed literals
  // (`0xfd17`), which silently stopped matching when the packing widened from
  // `prefix << 8` to `prefix << 16` — the check just returned false and every
  // replace_lane lost its scalar operand. Deriving the sub-opcode keeps this
  // independent of the packing width.
  if ((op >>> 16) !== PREFIX_SIMD) return false;
  switch (op & 0xffff) {
    case 0x17: // i8x16.replace_lane
    case 0x1a: // i16x8.replace_lane
    case 0x1c: // i32x4.replace_lane
    case 0x1e: // i64x2.replace_lane
    case 0x20: // f32x4.replace_lane
    case 0x22: // f64x2.replace_lane
      return true;
    default:
      return false;
  }
}

/** Whether a plain instruction pushes a value onto the stack. */
function instrProducesValue(tt: TokenType): boolean {
  switch (tt) {
    case TokenType.Const:
    case TokenType.LocalGet:
    case TokenType.GlobalGet:
    case TokenType.RefNull:
    case TokenType.RefFunc:
    case TokenType.MemorySize:
    case TokenType.TableSize:
    case TokenType.Unary:
    case TokenType.Convert:
    case TokenType.Binary:
    case TokenType.Compare:
    case TokenType.Load:
    case TokenType.AtomicLoad:
    case TokenType.RefIsNull:
    case TokenType.RefAsNonNull:
    case TokenType.RefEq:
    case TokenType.RefI31:
    case TokenType.AnyConvertExtern:
    case TokenType.ExternConvertAny:
    case TokenType.I31Get:
    case TokenType.StructNew:
    case TokenType.StructNewDefault:
    case TokenType.StructGet:
    case TokenType.ArrayNew:
    case TokenType.ArrayNewDefault:
    case TokenType.ArrayNewFixed:
    case TokenType.ArrayNewData:
    case TokenType.ArrayNewElem:
    case TokenType.ArrayGet:
    case TokenType.ArrayLen:
    case TokenType.RefTest:
    case TokenType.RefCast:
    case TokenType.StructNewDesc:
    case TokenType.StructNewDefaultDesc:
    case TokenType.RefGetDesc:
    case TokenType.RefCastDescEq:
    case TokenType.LocalTee:
    case TokenType.MemoryGrow:
    case TokenType.TableGet:
    case TokenType.TableGrow:
    case TokenType.Select:
    case TokenType.AtomicNotify:
    case TokenType.AtomicWait:
    case TokenType.AtomicRmw:
    case TokenType.AtomicRmwCmpxchg:
    case TokenType.SimdLaneOp:
    case TokenType.SimdShuffleOp:
    case TokenType.Ternary:
    case TokenType.Quaternary:
    // Calls produce a value (1+ results in WASM 2.0; 0 results for void
    // funcs). The parser can't know the callee's signature at this point,
    // so the conservative "push to stack" path is correct in both cases:
    //   - If the call has a result and it's nested inside another expr,
    //     it's available as an operand.
    //   - If the call is at statement position (no consumer), flushStack
    //     at the containing scope moves it to stmts unchanged.
    //   - If the call is void, the stack just gets a non-pop, then
    //     flushStack moves it to stmts. The binary encodes it as a plain
    //     `call` opcode; runtime stack state is governed by the actual sig.
    // Previously these fell through to `default: return false`, which
    // pushed every nested call to stmts directly. flushStack then
    // appended whatever was on stack AFTER stmts, scrambling operand
    // order whenever a call appeared next to another sub-expr — e.g.
    // `(i32.store (i32.const 100) (call $f))` parsed with address +
    // value swapped, writing the store value to the wrong address.
    case TokenType.Call:
    case TokenType.CallIndirect:
    case TokenType.CallRef:
      return true;
    // br_on_cast falls through with the ref still on the stack (narrowed one
    // way or the other depending on which spelling). Treating it as
    // value-producing lets a following instruction consume it as an operand,
    // which is exactly how the testsuite writes it:
    //   (block $l (result (ref i31))
    //     (br_on_cast $l anyref (ref i31) (table.get …))
    //     (return (i32.const -1)))
    //   (i31.get_u)          ;; <- consumes the fallthrough ref
    case TokenType.BrOnCast:
    case TokenType.BrOnCastFail:
    case TokenType.BrOnCastDescEq:
    case TokenType.BrOnCastDescEqFail:
      return true;
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// ExprCtx — operand stack context for expression building
// ---------------------------------------------------------------------------

/** The five block-type carriers. */
type Carrier = BlockExpr | LoopExpr | IfExpr | TryExpr | TryTableExpr;

interface ExprCtx {
  stack: Expr[];
  stmts: Expr[];
}

function newCtx(): ExprCtx {
  return { stack: [], stmts: [] };
}

/**
 * A function's param/local scope (`$name` → slot) as the IR keeps it: slot →
 * `$name`, or `undefined` when nothing was named. The parser resolves every
 * local reference to a slot through the scope; this is what keeps the NAMES
 * once that is done (N1, cmem/names.md).
 */
/**
 * The param slots of a function, named where the text named them (M6c): the
 * names come from the scope map the parser already builds, keyed by slot.
 */
function slotsOf(
  params: readonly ValueType[],
  names: Map<number, string> | undefined,
): { type: ValueType; name?: string }[] {
  return params.map((type, i) => {
    const name = names?.get(i);
    return name === undefined ? { type } : { type, name };
  });
}

function namesByIndex(scope: Map<string, number>): Map<number, string> | undefined {
  if (scope.size === 0) return undefined;
  const names = new Map<number, string>();
  for (const [name, slot] of scope) names.set(slot, name);
  return names;
}

/** So many operand placeholders; none, and an error, past the module's budget of them. */
type Missing = (count: number, loc: Location) => Expr[];

/** Pop `n` operands from stack (right-to-left order: last-in first-out). */
function popN(ctx: ExprCtx, n: number, fallback: Location, missing: Missing): Expr[] {
  const has = Math.min(n, ctx.stack.length);
  const result = missing(n - has, fallback);
  pushAll(result, ctx.stack.splice(ctx.stack.length - has, has));
  return result;
}

/**
 * A branch's carried values, given its target's arity (post-M8 fix 5). Fewer
 * than the target carries — the folded form found no more, or they come from
 * outside the region — are padded BELOW with placeholders, as `popN` pads, so
 * the tree says a value arrives from elsewhere; a placeholder writes nothing.
 * 🔧 Past `pad`'s budget they are left out, as the binary reader leaves them: a
 * module it read was refused as text (the 4.3.0 review).
 * More are kept: that module is invalid, and dropping one would hide it.
 * Unknown arity keeps what was given.
 */
function carried(
  values: Expr[],
  arity: number | undefined,
  loc: Location,
  pad: Missing,
): Expr[] {
  if (arity === undefined || values.length >= arity) return values;
  return [...pad(arity - values.length, loc), ...values];
}

/**
 * Flush remaining stack items as sequential statements (for end-of-block).
 *
 * Preserves order: stack `[a, b, c]` (a pushed first, c on top) flushes to
 * `stmts` as `[a, b, c]`. An earlier version popped from the stack one at a
 * time, which reversed the order — invisible for the most common case
 * (single value on top of the stack at end-of-block) but produced wrong
 * operand bindings in folded expressions like
 * `(i32.sub (local.get $a) (local.get $b))`, where left/right got swapped.
 * Fixed 2026-05-25 — reported by wasmtk's wabt-ts 1.0.4 migration.
 */
function flushStack(ctx: ExprCtx): void {
  // A `pop` placeholder nobody consumed is not part of the program: it stands
  // for one value of a multi-result producer (`pushProduced`), and it writes
  // nothing. The binary reader's `Frame.flush` drops it the same way.
  for (const e of ctx.stack) if (e.kind !== 'pop') ctx.stmts.push(e);
  ctx.stack.length = 0;
}

/**
 * Commit `expr` as a statement, first draining any values still on the
 * operand stack into `stmts` so source order is preserved.
 *
 * A value-producing instruction at statement position (most importantly a
 * void `call`, which the parser can't distinguish from a value-returning
 * call without the callee's signature) gets pushed onto `ctx.stack` rather
 * than `ctx.stmts`. If it is never consumed as an operand, it lingers on the
 * stack until the enclosing block's end-of-body `flushStack` — which appends
 * it AFTER every genuine statement, scrambling order. Concretely,
 * `(call $f) (local.set $x …) (return …)` would emit the call last, turning
 * a side-effecting call into dead code after the `return`.
 *
 * The deficit-fill in `parseFoldedInstr` / `parseLinearPlainInstr` already
 * pops whatever operands the current instruction consumes BEFORE this point,
 * so any leftover stack values are genuinely in statement position and
 * sequenced before `expr`. Flushing them here keeps that order.
 *
 * Fixed 2026-05-30 — reported via wasmtk's shared-heap stdlib track: a folded
 * `sideEffectingCall(); … return X;` pattern silently sank the call past the
 * return. Regression tests in tests/wabt-ts/parser/stmt_order.test.ts.
 */
function pushStmt(ctx: ExprCtx, expr: Expr): void {
  // Pending VALUES are committed so their order survives; a `pop` placeholder
  // is not one — it stands for a value a later instruction will consume, and it
  // stays on the stack (as in the binary reader's `pushStmt`).
  commitPending(ctx.stack, ctx.stmts);
  ctx.stmts.push(expr);
}

// ---------------------------------------------------------------------------
// WastParser
// ---------------------------------------------------------------------------

/**
 * Recursive-descent parser for WebAssembly text format (WAT) and the spec
 * test format (WAST). Construct with a tokenized source; call
 * `parseModule()` for a single module or `parseScript()` for a WAST script
 * of `assert_*` directives. Errors accumulate in the public `errors` array.
 *
 * Prefer the {@link parseWatModule} / {@link parseWastScript} helpers in
 * most cases; instantiate `WastParser` directly only if you need to peek
 * at parser state mid-parse.
 */
/** A function body whose parse is deferred; see `parsePendingBodies`. */
interface PendingBody {
  /** The function to fill in — `body` is mutated in place. */
  func: Func;
  /** Its local-name -> slot map, built while the header was parsed. */
  scope: Map<string, number>;
  /** Token index of the first body token. */
  pos: number;
  /**
   * Token index of the function's closing `)`.
   *
   * Deferring the body parse cost us the error path: `parsePendingBodies`
   * restores the cursor unconditionally, so before this field a body that
   * failed to parse simply left `body` short and NOTHING reported it. A typo'd
   * instruction — `(i32.addd …)` — was silently DELETED and `wat2wasm`
   * returned Ok. Parsing must now end exactly here, or the leftovers are
   * reported.
   */
  endPos: number;
}

export class WastParser {
  private tokens: readonly Token[];
  private pos = 0;
  readonly errors: WabtError[] = [];

  /**
   * Lexically scoped local-name → slot-index map for the function currently
   * being parsed. Params occupy slots `0..numParams-1`, locals continue from
   * `numParams`. Populated by `parseFuncModuleField` before parsing the
   * function body, and read by `buildPlainExpr` when it sees a name-based
   * `local.get` / `local.set` / `local.tee` so it can produce an index-var
   * directly (instead of leaving a name-var that the bridge / writer can't
   * resolve without a separate pass).
   */
  private localScope: Map<string, number> | null = null;

  /**
   * The module currently being parsed, set for the duration of a function
   * body (same lifecycle as {@link localScope}). `parseBlockType` needs it to
   * register the synthesized function type that a multi-value block or a
   * block with params requires.
   */
  private currentModule: Module | null = null;

  /**
   * A table for nodes built with no module in scope — a fragment parsed on its
   * own. Their entries are simply unreachable, which is correct: nothing will
   * ask this parser about a node that belongs to no module.
   */
  private readonly orphanFidelity = new FidelityTable();

  /**
   * Record as-written data against the current module's fidelity table.
   *
   * Always returns an id rather than `undefined`, so call sites can write
   * `nodeId: this.fid(...)` directly — `exactOptionalPropertyTypes` forbids
   * assigning an explicit `undefined` to an optional field. See `ir/fidelity.ts`.
   */
  private fid(entry: FidelityEntry): NodeId {
    return (this.currentModule?.fidelity ?? this.orphanFidelity).record(entry);
  }

  /**
   * Function bodies whose parse has been DEFERRED to the end of the enclosing
   * module's field list. See {@link parsePendingBodies}.
   */
  private pendingBodies: PendingBody[] = [];

  /**
   * Type uses that carry an inline signature, checked once the whole field
   * list is known.
   *
   * `(type $t)` may refer FORWARD -- the type it names can be declared later
   * in the module -- so checking at the point of use saw an empty table and
   * skipped the comparison entirely. Deferring makes the restatement rule
   * (T12.7) apply to a forward reference too, and lets a use of a type index
   * that never exists be reported instead of ignored.
   */
  private pendingTypeUses: { typeVar: Var; sig: FuncSignature; loc: Location }[] = [];

  /**
   * Block types with an inline signature that needs a type-section entry
   * (params, several results, a typed-ref result), waiting for their index —
   * keyed by the `BlockType` object the block and its fidelity record share.
   * See {@link assignImplicitTypes}.
   */
  private pendingBlockSigs = new Map<BlockType, FuncSignature>();

  /**
   * Set when a function body or constant expression the parser BUILT nests deeper than
   * {@link MAX_NESTING_DEPTH}: a linear operand chain (`i32.const 1` … `i32.add` …) nests with no
   * parenthesis for the pre-scan to count. Every walk of the tree after that point (the implicit
   * types' `ExprVisitor`) is skipped, and the entry point reports the one refusal (C-H3, C-H4).
   */
  nestingRefused = false;

  /**
   * Param count of every function in the index space of the module whose
   * deferred bodies are being parsed, by index and by name. Empty outside
   * {@link parsePendingBodies}, in which case every variable-arity opcode
   * falls back to draining the operand stack as before.
   */
  /**
   * True only while parsing an `assert_return` EXPECTED result.
   *
   * `nan:canonical` / `nan:arithmetic` are result PATTERNS ("any canonical
   * NaN"), not literals. `parseExpectedConst` handles the scalar spelling
   * itself, but a v128 result may carry them per LANE —
   * `(v128.const f32x4 nan:canonical …)` is legal and common in simd_f32x4
   * .wast — and those lanes go through the same `parseF32Bits` an instruction
   * const uses. So the rule cannot be global: the pattern is legal HERE and
   * malformed in a real `f32.const` (T12.6).
   */
  private allowNanPatterns = false;

  private funcParamCounts: (number | undefined)[] = [];
  /** Each tag's param count, as {@link funcParamCounts}: a `throw`'s arity. */
  private tagParamCounts: (number | undefined)[] = [];
  private tagParamCountsByName = new Map<string, number | undefined>();
  private funcParamCountsByName = new Map<string, number | undefined>();
  /** Each function's result count, as {@link funcParamCounts}: see {@link producesValue}. */
  private funcResultCounts: (number | undefined)[] = [];
  private funcResultCountsByName = new Map<string, number | undefined>();
  /**
   * The labels in scope while a function body is parsed, outermost (the
   * function's own frame, unnamed) first, each with the number of values a
   * branch to it carries — `undefined` where that is not known. Empty outside
   * a body, so a branch there keeps the token-type arity. See
   * {@link branchInputCount}.
   */
  private labels: { name: string; arity: number | undefined }[] = [];

  constructor(tokens: readonly Token[]) {
    this.tokens = tokens;
    this.placeholders = new PlaceholderBudget(tokens.length);
    this.padding = new PlaceholderBudget(tokens.length);
  }

  /** The operand placeholders made so far. */
  private readonly placeholders: PlaceholderBudget;
  private readonly missing: Missing = (n, loc) =>
    this.placeholders.take(n, (why) => this.error(loc, why))
      ? Array.from({ length: n }, () => operandPlaceholder(loc))
      : [];
  /** Those that only say a branch's value comes from elsewhere: none past the budget, no error. */
  private readonly padding: PlaceholderBudget;
  private readonly pad: Missing = (n, loc) =>
    this.padding.take(n, () => {}) ? Array.from({ length: n }, () => operandPlaceholder(loc)) : [];
  /** The param slots made so far, every function's and import's: held to {@link maxModuleLocals}. */
  private paramSlots = 0;
  /** The function results and tag parameters used so far: {@link moduleResultsProblem}. */
  private moduleResults = 0;
  /**
   * The size those two are held to: the text's length, which is never less than its binary's, so
   * that what the binary reader takes is taken here. What is over the BINARY's own limit, the
   * writer refuses for `wat2wasm` ({@link writtenLocalsProblem}).
   */
  private get textSize(): number {
    const last = this.tokens[this.tokens.length - 1];
    return Math.max(this.tokens.length, last?.loc.offset ?? 0);
  }

  /**
   * Counts one more function's or import's params and results with the module's, before they are
   * copied (a type of 1,000 is named in a few characters); false, and an error, past the limit.
   */
  private takeSignature(params: number, results: number, loc: Location): boolean {
    this.paramSlots += params;
    this.moduleResults += results;
    const max = maxModuleLocals(this.textSize);
    const problem = this.paramSlots > max
      ? `too many locals: ${this.paramSlots} in the module so far exceeds the limit of ${max} ` +
        'for a module of its size'
      : moduleResultsProblem(this.moduleResults, this.textSize);
    this.limit(loc, problem);
    return problem === undefined;
  }

  /**
   * Gives `func`, which names a type its text declares later, that type's signature: every type is
   * known once the fields are read. Its param slots come first and move the declared locals, and
   * the names bound to them, up. 🔧 It was done after the bodies were parsed, and the slots never
   * made: `(func (type $t) (local $x i32) local.get $x)` before `$t` read the PARAMETER, and a
   * `local.get 1` was refused (the 4.3.0 review; in 4.2.0 too).
   */
  private settleForwardType(module: Module, func: Func, scope?: Map<string, number>): void {
    if (typeof func.typeUse !== 'object') return;
    const entry = this.lookupFuncTypeEntry(module, func.typeUse);
    if (entry === null) return; // names nothing, or no function type: reported later
    if (!this.takeSignature(entry.params.length, entry.results.length, locOf(func))) return;
    pushAll(func.sig.params, entry.params);
    pushAll(func.sig.results, entry.results);
    func.locals = [...slotsOf(entry.params, undefined), ...func.locals];
    func.typeUse = 'resolved';
    if (scope === undefined) return;
    for (const [name, slot] of scope) scope.set(name, slot + entry.params.length);
  }

  /** {@link settleForwardType} for a tag: the params of the type it names, once that is known. */
  private adoptTagType(module: Module, tag: Pick<Tag, 'typeVar' | 'sig'>, loc: Location): void {
    if (tag.typeVar === undefined || tag.sig.params.length + tag.sig.results.length > 0) return;
    const entry = this.lookupFuncTypeEntry(module, tag.typeVar);
    if (entry === null) return;
    if (!this.takeSignature(0, entry.params.length + entry.results.length, loc)) return;
    pushAll(tag.sig.params, entry.params);
    pushAll(tag.sig.results, entry.results);
  }

  /** How many of `module`'s imports are of `kind`, counted as they are added: only ever at the end. */
  private importsOf(module: Module, kind: ExternalKind): number {
    if (this.counted.module !== module) this.counted = { module, imports: 0, of: new Map() };
    const c = this.counted;
    for (; c.imports < module.imports.length; c.imports++) {
      const k = module.imports[c.imports]!.kind;
      c.of.set(k, (c.of.get(k) ?? 0) + 1);
    }
    return c.of.get(kind) ?? 0;
  }
  private counted: { module: Module | null; imports: number; of: Map<ExternalKind, number> } = {
    module: null,
    imports: 0,
    of: new Map(),
  };

  /** The index of the first of `types` with `name`, or -1: a map, as types only join at the end. */
  private typeNamed(types: readonly TypeEntry[], name: string): number {
    if (this.named.types !== types) this.named = { types, seen: 0, at: new Map() };
    const n = this.named;
    for (; n.seen < types.length; n.seen++) {
      const own = types[n.seen]!.name;
      if (!n.at.has(own)) n.at.set(own, n.seen);
    }
    return n.at.get(name) ?? -1;
  }
  private named: { types: readonly TypeEntry[] | null; seen: number; at: Map<string, number> } = {
    types: null,
    seen: 0,
    at: new Map(),
  };

  /** Reports `problem`, if there is one. */
  private limit(loc: Location, problem: string | undefined): void {
    if (problem !== undefined) this.error(loc, problem);
  }

  // -------------------------------------------------------------------------
  // Token stream
  // -------------------------------------------------------------------------

  private peek(n = 0): TokenType {
    return this.tokens[this.pos + n]?.tokenType ?? TokenType.Eof;
  }

  private peekToken(n = 0): Token {
    const t = this.tokens[this.pos + n];
    if (t !== undefined) return t;
    const last = this.tokens[this.tokens.length - 1];
    return last ??
      { tokenType: TokenType.Eof, loc: { filename: '', line: 1, column: 1, offset: 0 } };
  }

  private loc(): Location {
    return this.peekToken().loc;
  }

  private consume(): Token {
    const t = this.tokens[this.pos];
    if (t !== undefined) {
      this.pos++;
      return t;
    }
    return this.peekToken();
  }

  private drop(): void {
    if (this.pos < this.tokens.length) this.pos++;
  }

  private match(tt: TokenType): boolean {
    if (this.peek() === tt) {
      this.pos++;
      return true;
    }
    return false;
  }

  /**
   * Guard a parse loop against making no progress.
   *
   * Several loops here are shaped `while (peek() !== Rpar && peek() !== Eof)`
   * with a body that delegates to a sub-parser. When that sub-parser reports
   * an error and returns WITHOUT consuming the offending token — which
   * `parseValueType` does — the loop spins forever, appending an error (and
   * often a list entry) every iteration until the process runs out of memory.
   * Real inputs hit this: `(module (type $s (struct (field i1` hung and then
   * OOM'd, found by mutation-fuzzing the spec testsuite.
   *
   * Call with the `this.pos` captured at the top of the iteration. Returns
   * true when nothing was consumed, having reported the offending token; the
   * caller must then `break`.
   */
  private noProgress(before: number, what: string): boolean {
    if (this.pos > before) return false;
    this.reportUnexpected(`unexpected ${tokenName(this.peek())} in ${what}`);
    return true;
  }

  /**
   * INTENT: turn "the parser stopped here" into "you misspelled an
   * instruction", which is what actually happened most of the time.
   *
   * The lexer emits `TokenType.Reserved` for a word it does not recognise, and
   * for no other reason — so a Reserved token is by definition not a valid
   * anything, and naming it is correct wherever it turns up. That makes this
   * safe to consult from any error site: it returns null unless the offending
   * token really is an unrecognised word.
   *
   * Looks one token past a `(` as well, because the folded form puts the
   * operator there: in `(i32.load32 …)` the token the parser is sitting on is
   * the paren, and reporting the paren tells the author nothing.
   *
   * The spec calls this an "unknown operator" and the testsuite asserts that
   * wording, so the phrase is load-bearing — see
   * `tests/wabt-ts/parser/unknown_operator.test.ts`.
   */
  private unknownOperator(): StringToken | null {
    const i = this.peek() === TokenType.Lpar ? this.pos + 1 : this.pos;
    const t = this.tokens[i];
    if (t === undefined || t.tokenType !== TokenType.Reserved) return null;
    return t as StringToken;
  }

  /**
   * Report `fallback`, unless an unknown operator explains it better — AT the
   * operator. 🔧 DG6: it was reported at the token the parser sat on, the `(`
   * of a folded form, one column before the word it names; upstream points at
   * the word (`3:6`, not `3:5`).
   */
  private reportUnexpected(fallback: string): void {
    const op = this.unknownOperator();
    if (op === null) this.error(this.loc(), fallback);
    else this.error(op.loc, `unknown operator "${op.text}"`);
  }

  private matchLpar(tt: TokenType): boolean {
    if (this.peek() === TokenType.Lpar && this.peek(1) === tt) {
      this.pos += 2;
      return true;
    }
    return false;
  }

  private expect(tt: TokenType): Result {
    if (this.match(tt)) return Result.Ok;
    // An annotation the grammar does not take HERE says so by name — it was
    // "expected ), got Annotation" (wasmtk, 2026-09-28, item 4).
    const t = this.peekToken();
    if (t.tokenType === TokenType.LparAnn && 'text' in t) {
      this.reportUnexpected(
        t.text.startsWith(CUSTOM_SECTION_NAME_CODE_METADATA)
          ? `@${t.text} annotation: not in a function (it belongs before an instruction)`
          : `misplaced @${t.text} annotation`,
      );
      return Result.Error;
    }
    this.reportUnexpected(
      `expected ${tokenName(tt)}, got ${tokenName(this.peek())}`,
    );
    return Result.Error;
  }

  private peekMatchVar(): boolean {
    const tt = this.peek();
    return tt === TokenType.Var || tt === TokenType.Nat;
  }

  private peekIsInstr(): boolean {
    return isInstr(this.peek(), this.peek(1));
  }

  private peekIsModuleField(): boolean {
    const t = this.peekToken();
    return isModuleField(t.tokenType, this.peek(1), 'text' in t ? t.text : undefined);
  }

  // -------------------------------------------------------------------------
  // Error reporting
  // -------------------------------------------------------------------------

  private error(loc: Location, msg: string): void {
    this.errors.push({ loc, message: msg, level: ErrorLevel.Error });
  }

  // -------------------------------------------------------------------------
  // Synchronize (error recovery)
  // -------------------------------------------------------------------------

  private synchronizeToModuleField(): Result {
    while (this.peek() !== TokenType.Eof) {
      if (this.peekIsModuleField()) return Result.Ok;
      this.drop();
    }
    return Result.Error;
  }

  // -------------------------------------------------------------------------
  // Utility parsers
  // -------------------------------------------------------------------------

  /**
   * Convert a name-based local var into an index-based one using the
   * current function's local scope (params + named locals). If the name is
   * not in scope or the var is already an index, returns the input
   * unchanged — the validator will surface the unresolved reference.
   */
  private resolveLocal(v: Var): Var {
    if (v.kind === 'index') return v;
    const idx = this.localScope?.get(v.name);
    if (idx === undefined) return v;
    return varIndex(idx);
  }

  /**
   * The identifier text of a Var token, normalizing the QUOTED spelling.
   *
   * `id ::= '$' idchar+ | '$' '"' string '"'` — the quoted form is an
   * alternate spelling of the SAME identifier, with escapes resolved, so
   * `$"fh"` denotes exactly `$fh`. The lexer hands back the raw source slice
   * including the quotes, so the two compared unequal and every quoted
   * reference reported "undefined func".
   */
  private varTokenText(tok: StringToken): string {
    const t = tok.text;
    if (!t.startsWith('$"')) return t;
    return '$' + decodeStringText(t.slice(1));
  }

  parseVar(): Var | null {
    const tt = this.peek();
    if (tt === TokenType.Var) {
      const tok = this.consume() as StringToken;
      return varName(this.varTokenText(tok));
    }
    if (tt === TokenType.Nat) {
      const tok = this.consume() as LiteralToken;
      const n = parseNatText(tok.literal.text);
      if (n === null) {
        this.error(tok.loc, `invalid index: ${tok.literal.text}`);
        return null;
      }
      return varIndex(Number(n));
    }
    // An index has no sign. 🔧 One was read: `br -1` looked for the label past the last, and the
    // parser failed inside; `call +0` was taken.
    this.error(this.loc(), 'expected var (name or index)');
    return null;
  }

  /**
   * Read the var at the cursor WITHOUT consuming it or reporting an error.
   *
   * Used to learn a variable-arity opcode's arity from its immediate before
   * its operands are popped — in linear form the immediate follows the
   * opcode, so it is already in the token stream when the pop has to happen.
   */
  private peekVar(): Var | null {
    const savedPos = this.pos;
    const savedErrors = this.errors.length;
    const v = this.parseVar();
    this.pos = savedPos;
    this.errors.length = savedErrors;
    return v;
  }

  /** The LAST of a run of vars — `br_table`'s default target — without consuming any. */
  private peekLastVar(): Var | null {
    const savedPos = this.pos;
    const savedErrors = this.errors.length;
    let last: Var | null = null;
    while (this.peekMatchVar()) {
      const v = this.parseVar();
      if (v === null) break;
      last = v;
    }
    this.pos = savedPos;
    this.errors.length = savedErrors;
    return last;
  }

  /**
   * How many stack operands a branch takes, from its target's arity — or
   * `undefined` when the token is not a branch this resolves, or the target
   * is not known (no enclosing function, an unknown label), in which case the
   * token-type fallback keeps the old behaviour. `br_table` takes its DEFAULT
   * target's values (every target carries the same number) and the index —
   * as wabt-ts's binary reader does since post-M8 fix 9; until then both took
   * the index alone and left the values as siblings (divergence W9 (a)).
   */
  private branchInputCount(tt: TokenType): number | undefined {
    if (tt === TokenType.Return) return this.labels[0]?.arity;
    if (tt === TokenType.BrTable) {
      const arity = this.branchArity(this.peekLastVar());
      return arity === undefined ? undefined : arity + 1;
    }
    if (
      tt !== TokenType.Br && tt !== TokenType.BrIf &&
      tt !== TokenType.BrOnNull && tt !== TokenType.BrOnNonNull
    ) return undefined;
    const arity = this.branchArity(this.peekVar());
    if (arity === undefined) return undefined;
    // br: the carried values. br_if: those and the condition. br_on_null:
    // those and the ref. br_on_non_null: the ref is the target's LAST value.
    if (tt === TokenType.Br) return arity;
    if (tt === TokenType.BrOnNonNull) return Math.max(arity, 1);
    return arity + 1;
  }

  /**
   * The number of values a branch to `v` carries: the target block's results,
   * a loop's params, the function's results for its outermost label. By
   * depth or by name — the innermost label of that name, as `resolveNames`
   * binds it. `undefined` when it cannot be known.
   */
  private branchArity(v: Var | null): number | undefined {
    if (v === null) return undefined;
    const i = v.kind === 'index'
      ? this.labels.length - 1 - v.value
      : this.labels.findLastIndex((l) => l.name !== '' && l.name === v.name);
    return i >= 0 ? this.labels[i]!.arity : undefined;
  }

  /**
   * Whether `expr` leaves ONE value for a following instruction to take — an
   * operand, not a statement. Beyond the token's own rule: a `br_if` whose
   * target carries one value falls through with it, and a `br_on_null` falls
   * through with the ref. A `br_if` of two or more stays a statement, as
   * wabt-ts's binary reader has it (post-M8 fix 4) and upstream folds it.
   * Unknown arity keeps the token's rule.
   */
  private producesValue(tt: TokenType, expr: Expr): boolean {
    // An unconditional transfer leaves a polymorphic stack, and upstream's
    // folding lets the next instruction take it as an operand (divergence W10b,
    // owner 2026-09-19) — as wabt-ts's binary reader does (`pushTransfer`).
    const transfer = this.transferValues(expr);
    if (transfer !== undefined) return transfer === 1;
    // A call whose callee is KNOWN to return nothing is a statement. Pushed as
    // a value, a following branch took the void call as its carried value and
    // left the real one a sibling (post-M8 fix 5).
    if (this.resultCount(expr) === 0) return false;
    if (instrProducesValue(tt)) return true;
    if (expr.kind === 'br' && expr.condition !== undefined) {
      return this.branchArity(expr.target) === 1;
    }
    // A `br_on_null` falls through with the ref, whatever its target carries: one value, as the
    // binary reader has it. 🔧 To a target with values it was a statement here, so the instruction
    // after it held a placeholder where the reader's tree holds the branch (the 4.3.0 review).
    if (expr.kind === 'br_on' && expr.opcode === BrOnOp.Null) return true;
    return false;
  }

  /**
   * What an UNCONDITIONAL transfer counts as leaving, as upstream's folding
   * counts it (`GetExprArity`): one for `br`, `br_table`, `return`,
   * `unreachable` and `throw_ref`; a return call's results; nothing for
   * `throw` / `rethrow`. `undefined` for anything that is not a transfer, or a
   * return call whose callee is not known.
   */
  private transferValues(expr: Expr): number | undefined {
    switch (expr.kind) {
      case 'br':
        return expr.condition === undefined ? 1 : undefined;
      case 'br_table':
      case 'return':
      case 'unreachable':
      case 'throw_ref':
        return 1;
      case 'throw':
      case 'rethrow':
        return 0;
      case 'call':
      case 'call_indirect':
      case 'call_ref': {
        if (expr.isReturn !== true) return undefined;
        // The callee's results, read as for a plain call (`isReturn` is
        // `true` or absent since M8a2, so drop it rather than set it false).
        const { isReturn: _, ...call } = expr;
        return this.resultCount(call as Expr);
      }
      default:
        return undefined;
    }
  }

  /**
   * How many results a call leaves, where the callee's signature is known —
   * `undefined` for anything else, and for a callee not (yet) known.
   */
  private resultCount(expr: Expr): number | undefined {
    if (expr.kind === 'call' && expr.isReturn !== true) {
      const v = expr.func;
      return v.kind === 'index'
        ? this.funcResultCounts[v.value]
        : this.funcResultCountsByName.get(v.name);
    }
    if (expr.kind === 'call_indirect' && expr.isReturn !== true) {
      // An inline signature wins, as `varArityForTok` reads it.
      const { sig, typeVar } = expr;
      if (sig.params.length > 0 || sig.results.length > 0 || typeVar === undefined) {
        return sig.results.length;
      }
      const m = this.currentModule;
      return m === null ? undefined : this.lookupFuncTypeEntry(m, typeVar)?.results.length;
    }
    if (expr.kind === 'call_ref' && expr.isReturn !== true) {
      const m = this.currentModule;
      return m === null ? undefined : this.lookupFuncTypeEntry(m, expr.sigType)?.results.length;
    }
    return undefined;
  }

  /**
   * Push one stack entry per VALUE `expr` produces — the node on top, a `pop`
   * placeholder beneath it for each earlier value — exactly as the binary
   * reader's `pushValues` does.
   *
   * One tree per program: a two-result call filling two operand slots is what
   * every other front end builds, and S7's written forms are rendered against
   * the READER's tree, so an item structure that differs there cannot be
   * reproduced (One front end, stage 2, 2026-09-19).
   */
  private pushProduced(ctx: ExprCtx, expr: Expr, loc: Location, count?: number): void {
    const known = count ?? this.resultCount(expr);
    // A call of a type not known yet may leave nothing. 🔧 Taken for a value, each was the operand of
    // the next `i32.add`, and 256 pairs of the two were refused as too deep (the 4.3.0 review).
    const call = expr.kind === 'call' || expr.kind === 'call_indirect' || expr.kind === 'call_ref';
    if (this.learningTypes && known === undefined && call) {
      pushStmt(ctx, expr);
      return;
    }
    const n = known ?? 1;
    if (n > 1) pushAll(ctx.stack, this.missing(n - 1, loc));
    ctx.stack.push(expr);
  }

  /**
   * Push a finished block, loop, if or try: for each of its results, or as a statement when it has
   * none. 🔧 One with a written type counted as a value whatever the type said: `(block (type $v))`
   * of `$v` = `(func)` was the operand of the next `i32.add`, and 256 pairs of the two were refused
   * as too deep (the 4.3.0 review; in 4.2.0 too).
   */
  private pushCarrier(ctx: ExprCtx, node: Expr, loc: Location, bt: BlockType): void {
    this.lastInstr = node;
    const results = this.blockSig(bt).results.length;
    if (results > 0) this.pushProduced(ctx, node, loc, results);
    else pushStmt(ctx, node);
  }

  /** Bring a carrier's label into scope for its body; {@link leaveLabel} ends it. */
  private enterLabel(name: string, bt: BlockType, isLoop: boolean): void {
    const sig = this.blockSig(bt);
    this.labels.push({ name, arity: (isLoop ? sig.params : sig.results).length });
  }

  private leaveLabel(): void {
    this.labels.pop();
  }

  /**
   * Stack arity of a variable-arity opcode, resolved from its immediate.
   *
   * `instrInputCount` returns -1 for `call` because the arity is the CALLEE's
   * param count, which is not a property of the token. The parser used to
   * treat that as "consume the whole operand stack", which is wrong whenever
   * a value below the call's own arguments belongs to a later instruction:
   *
   *     i32.const 0        ;; the address for the i32.store below
   *     f64.const 5
   *     f64.const 3
   *     call $f            ;; takes TWO args, but swallowed all three
   *     i32.store          ;; ... so its address slot got a Nop placeholder
   *
   * The Nop is inert, so the module stays valid and the bug reads as
   * cosmetic — but the re-encode carries an extra `nop` byte, and every
   * further round trip adds another, so the encoding grows without bound
   * (T10.5). Our own `wasm2wat` output is linear form, which is why this
   * only ever showed up on a round trip.
   *
   * Returns -1 when the arity cannot be determined, which keeps the old
   * draining behaviour. That is why function bodies are parsed only after
   * the whole module field list is known — see {@link parsePendingBodies}.
   */
  private varArityForTok(tok: Token): number {
    const n = this.knownArityForTok(tok);
    // Draining the stack nests each call in the next: hundreds of calls in a row are too deep.
    return n === -1 && this.learningTypes ? 0 : n;
  }

  /** {@link varArityForTok}, or -1 where it is not known. */
  private knownArityForTok(tok: Token): number {
    // A branch's arity is its TARGET's (post-M8 fix 5, found by M8d): without
    // it `br` / `return` drained the whole stack — a void `call` and values
    // belonging to later instructions included — and `br_if` / `br_on_*`
    // popped a fixed two, taking a stray value for a void target and dropping
    // a real one that came from outside the region.
    const branch = this.branchInputCount(tok.tokenType);
    if (branch !== undefined) return branch;
    const n = instrInputCountForTok(tok);
    if (n !== -1) return n;
    switch (tok.tokenType) {
      case TokenType.Call:
      case TokenType.ReturnCall: {
        const v = this.peekVar();
        if (v === null) return -1;
        const count = v.kind === 'index'
          ? this.funcParamCounts[v.value]
          : this.funcParamCountsByName.get(v.name);
        return count ?? -1;
      }
      case TokenType.CallIndirect:
      case TokenType.ReturnCallIndirect: {
        // T10.5's fix for `call`, which these two never got (found by M8d,
        // 2026-09-18): their arity is the SIGNATURE's param count plus the
        // callee, and draining instead handed the call a value that belonged
        // to a later instruction — a `br_if`'s carried value, in the corpus.
        // Peek the immediates: the table, then a `(type …)` and / or an inline
        // signature, which wins when present (as the bridge read it).
        const savedPos = this.pos;
        const savedErrors = this.errors.length;
        this.parseVarOpt(varIndex(0));
        const typeVar = this.parseTypeUseOpt();
        const { sig } = this.parseFuncSignature();
        this.pos = savedPos;
        this.errors.length = savedErrors;
        if (sig.params.length > 0 || sig.results.length > 0 || typeVar === null) {
          return sig.params.length + 1;
        }
        const params = this.declaredParamCount(typeVar);
        return params === undefined ? -1 : params + 1;
      }
      case TokenType.Throw: {
        // 🔧 Its TAG's params. Draining handed a `throw $e` of a param-less tag
        // a value that was only left on the stack for it to discard —
        // `(i32.const 1) (throw $e)` hung the const on the throw (spec
        // `try_table.1`, open-work 10's probe: a tree the reader does not build).
        const v = this.peekVar();
        if (v === null) return -1;
        const count = v.kind === 'index'
          ? this.tagParamCounts[v.value]
          : this.tagParamCountsByName.get(v.name);
        return count ?? -1;
      }
      case TokenType.CallRef:
      case TokenType.ReturnCallRef: {
        // The same for `call_ref $t`: the type's params, plus the callee.
        const v = this.peekVar();
        const params = v === null ? undefined : this.declaredParamCount(v);
        return params === undefined ? -1 : params + 1;
      }
      case TokenType.ArrayNewFixed: {
        // `array.new_fixed $T N elem1 … elemN` carries its arity as the
        // second immediate, so no module context is needed. Draining instead
        // handed it whatever else was on the stack — V8 rejected the result
        // with `array.new_fixed[0] expected type f32, found local.get of type
        // i32` (T10.6).
        const savedPos = this.pos;
        const savedErrors = this.errors.length;
        this.parseVar();
        const n = this.parseElementCount();
        this.pos = savedPos;
        this.errors.length = savedErrors;
        return n;
      }
      case TokenType.StructNew:
      case TokenType.StructNewDesc: {
        // One operand per declared field — plus the descriptor for the `_desc`
        // form. `struct.new` drained the whole stack here, as `array.new_fixed`
        // did before T10.6: `(i32.const 7) (i32.const 1) (struct.new $one)`
        // handed the one-field struct both values.
        const v = this.peekVar();
        const fields = v === null ? undefined : this.declaredFieldCount(v);
        if (fields === undefined) return -1;
        return tok.tokenType === TokenType.StructNewDesc ? fields + 1 : fields;
      }
      default:
        return -1;
    }
  }

  /**
   * How many fields the declared struct type `v` has, or `undefined` when the
   * module is not yet known or `v` names no struct — the caller then keeps
   * the draining behaviour.
   */
  private declaredFieldCount(v: Var): number | undefined {
    const types = this.currentModule?.types;
    if (types === undefined) return undefined;
    const entry = types[v.kind === 'index' ? v.value : this.typeNamed(types, v.name)];
    return entry?.kind === 'struct' ? entry.fields.length : undefined;
  }

  /**
   * How many params the declared function type `v` takes, or `undefined`
   * when the module is not yet known or `v` names no function type — the
   * caller then keeps the draining behaviour.
   */
  private declaredParamCount(v: Var): number | undefined {
    const types = this.currentModule?.types;
    if (types === undefined) return undefined;
    const entry = types[v.kind === 'index' ? v.value : this.typeNamed(types, v.name)];
    return entry?.kind === 'func' ? entry.sig.params.length : undefined;
  }

  parseVarOpt(defaultVar: Var): Var {
    if (this.peekMatchVar()) {
      return this.parseVar() ?? defaultVar;
    }
    return defaultVar;
  }

  parseBindVarOpt(): string {
    const name = this.peek() === TokenType.Var
      ? this.varTokenText(this.consume() as StringToken)
      : '';
    this.parseNameAnnotationOpt();
    return name;
  }

  /** Is the next token `(@name`? */
  private peekIsNameAnnotation(): boolean {
    const t = this.peekToken();
    return t.tokenType === TokenType.LparAnn && 'text' in t && t.text === 'name';
  }

  private peekIsRelocAnnotation(): boolean {
    const t = this.peekToken();
    return t.tokenType === TokenType.LparAnn && 'text' in t && t.text === 'reloc';
  }

  /**
   * A `(@reloc …)` followed by an INSTRUCTION — as opposed to one followed
   * by a data string, which a data field's offset expression must leave for
   * {@link parseDataChunks}. A malformed mark counts: the instruction path
   * reports it.
   */
  private peekIsRelocInstr(): boolean {
    if (!this.peekIsRelocAnnotation()) return false;
    let k = 2; // `(@reloc` `data`
    if (this.peek(k) === TokenType.Var) k++;
    if (this.peek(k) !== TokenType.Rpar) return true;
    k++;
    return isInstr(this.peek(k), this.peek(k + 1));
  }

  /**
   * `(@reloc data)` or `(@reloc data $symbol)` — a relocation mark (open-work
   * 24, `wasm-bundle`; {@link RelocMark}). What it marks is decided by where
   * it stands: before an `i32.const` ({@link parseRelocInstr}) or before a
   * data string ({@link parseDataChunks}). `data` is the one kind so far:
   * the marked value is an address in this module's memory.
   */
  private parseRelocMark(): RelocMark | null {
    const tok = this.consume() as { loc: Location }; // `(@reloc`
    if (this.peek() !== TokenType.Data) {
      this.error(tok.loc, '@reloc annotation: expected `data`');
      return null;
    }
    this.drop();
    let symbol: string | undefined;
    if (this.peekMatchVar()) {
      const v = this.parseVar();
      if (v !== null && v.kind === 'name') symbol = v.name.replace(/^\$/, '');
      else {
        this.error(tok.loc, '@reloc annotation: the symbol must be a `$name`');
        return null;
      }
    }
    if (this.expect(TokenType.Rpar) !== Result.Ok) return null;
    return symbol === undefined ? { kind: 'data' } : { kind: 'data', symbol };
  }

  /**
   * A relocation mark on the NEXT instruction, which must be an `i32.const`
   * (linear or folded — `(@reloc data) i32.const 1024`, `(@reloc data)
   * (i32.const 1024)`): the constant is a memory address. Recorded on the
   * node ({@link ConstExpr.reloc}); the binary writer emits it as a `linking`
   * symbol and a `reloc.CODE` (or `reloc.GLOBAL`) entry. Any other
   * instruction after it is an error, not a silent drop: a mark that
   * vanished is an address that would not move.
   */
  private *parseRelocInstrSteps(ctx: ExprCtx): ParseSteps<Result> {
    const loc = this.loc();
    const mark = this.parseRelocMark();
    if (mark === null) return Result.Error;
    const misplaced = () => {
      this.error(loc, '@reloc annotation: it belongs before an i32.const');
      return Result.Error;
    };
    if (!this.peekIsInstr()) return misplaced();
    const before = ctx.stack.length;
    const r = (yield this.parseOneInstrSteps(ctx)) as Result;
    if (r !== Result.Ok) return r;
    const top = ctx.stack[ctx.stack.length - 1];
    if (
      ctx.stack.length !== before + 1 || top === undefined || top.kind !== 'const' ||
      top.value.type !== Type.I32
    ) {
      return misplaced();
    }
    (top as { reloc?: RelocMark }).reloc = mark;
    return Result.Ok;
  }

  /**
   * A data segment's strings, with `(@reloc data)` before any of them: every
   * 4-byte word of a marked string is an address ({@link DataSegment.relocs}).
   * A marked string that is not whole words is an error.
   */
  private parseDataChunks(): { data: Uint8Array; relocs: { offset: number; mark: RelocMark }[] } {
    const chunks: Uint8Array[] = [];
    const relocs: { offset: number; mark: RelocMark }[] = [];
    let total = 0;
    for (;;) {
      if (this.peekIsRelocAnnotation()) {
        const loc = this.loc();
        const mark = this.parseRelocMark();
        if (mark === null) break;
        if (this.peek() !== TokenType.Text) {
          this.error(loc, '@reloc annotation: in a data segment it belongs before a string');
          break;
        }
        const bytes = decodeStringToken((this.consume() as StringToken).text);
        if (bytes.length % 4 !== 0) {
          this.error(
            loc,
            `@reloc annotation: the string it marks must be whole i32 words (${bytes.length} bytes)`,
          );
          break;
        }
        for (let o = 0; o < bytes.length; o += 4) relocs.push({ offset: total + o, mark });
        chunks.push(bytes);
        total += bytes.length;
      } else if (this.peek() === TokenType.Text) {
        const bytes = decodeStringToken((this.consume() as StringToken).text);
        chunks.push(bytes);
        total += bytes.length;
      } else break;
    }
    const data = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) {
      data.set(c, at);
      at += c.length;
    }
    return { data, relocs };
  }

  /**
   * An optional `(@name "…")` — the name-section annotation, which belongs
   * right after a BINDING id (or where one would be): a module, a field, a
   * param, a local, a label. Anywhere else it is misplaced, and malformed
   * (`custom/name_annot.wast`; wasmtk, 2026-09-28, item 4). Its value is a
   * well-formed name and is NOT applied: annotations are optional to process,
   * and upstream wabt ignores `@name` entirely.
   */
  private parseNameAnnotationOpt(): void {
    if (!this.peekIsNameAnnotation()) return;
    this.drop(); // `(@name`
    if (this.parseQuotedText() === null) return;
    this.expect(TokenType.Rpar);
  }

  /** Parse an optional `(type $name)` type annotation. Returns the var or null. */
  /**
   * The signature of an already-declared function type, by name or index.
   * Returns null for a forward reference (not yet in `module.types`), which
   * `synthesizeTypes` reconciles later.
   */
  private lookupFuncTypeEntry(module: Module, v: Var): FuncSignature | null {
    const { types } = module;
    const entry = types[v.kind === 'index' ? v.value : this.typeNamed(types, v.name)];
    if (entry === undefined || entry.kind !== 'func') return null;
    return entry.sig;
  }

  /**
   * Fold a `(type …)` type-use into an otherwise-empty inline signature.
   *
   * `(func $f (type $t) …)` with NO inline params/results takes its whole
   * signature from `$t`. Without this the item carried an empty signature:
   * the emitted type was `() -> ()` while the body pushed a value, and V8
   * rejected the module with "expected 0 elements on the stack". It also
   * matters BEFORE the body is parsed, because local slot numbering starts at
   * `sig.params.length`.
   *
   * Returns the {@link TypeUse} to record: `'resolved'` once the index is
   * settled (which makes it AUTHORITATIVE — `synthesizeTypes` must not
   * re-derive it, because several distinct types can share one signature),
   * the var itself when the referenced type does not exist yet, or null when
   * no type-use was written at all.
   */
  private settleTypeUse(
    module: Module,
    typeVar: Var | null,
    sig: FuncSignature,
  ): TypeUse | null {
    if (sig.params.length > 0 || sig.results.length > 0) {
      this.takeSignature(sig.params.length, sig.results.length, this.loc());
    }
    if (typeVar === null) return null;
    // A type-use WITH an inline signature still takes its INDEX from the
    // type-use; the inline part only RESTATES the signature, so it has to say
    // the same thing. `(func (type $sig) (result i32))` against
    // `(type $sig (func))` is malformed — we used to take the index and
    // discard the inline part unread, emitting a function whose declared
    // signature was neither of the two the source wrote.
    if (sig.params.length > 0 || sig.results.length > 0) {
      this.pendingTypeUses.push({ typeVar, sig, loc: this.loc() });
      return 'resolved';
    }
    const entry = this.lookupFuncTypeEntry(module, typeVar);
    if (entry === null) return typeVar;
    if (!this.takeSignature(entry.params.length, entry.results.length, this.loc())) {
      return 'resolved';
    }
    pushAll(sig.params, entry.params);
    pushAll(sig.results, entry.results);
    return 'resolved';
  }

  private parseTypeUseOpt(): Var | null {
    if (this.matchLpar(TokenType.Type)) {
      const v = this.parseVar();
      this.expect(TokenType.Rpar);
      return v;
    }
    return null;
  }

  /** Parse zero or more `(param ...)` groups and return types + name bindings. */
  private parseParams(paramTypes: ValueType[], bindings: Map<string, number>): Result {
    while (this.matchLpar(TokenType.Param)) {
      if (this.peek() === TokenType.Var) {
        const name = this.varTokenText(this.consume() as StringToken);
        this.parseNameAnnotationOpt();
        const t = this.parseValueType();
        if (t === null) {
          this.expect(TokenType.Rpar);
          return Result.Error;
        }
        if (bindings.has(name)) this.error(this.loc(), `duplicate local ${name}`);
        bindings.set(name, paramTypes.length);
        paramTypes.push(t);
      } else {
        this.parseNameAnnotationOpt();
        while (this.peek() !== TokenType.Rpar && this.peek() !== TokenType.Eof) {
          const t = this.parseValueType();
          if (t === null) break;
          paramTypes.push(t);
        }
      }
      if (this.expect(TokenType.Rpar) !== Result.Ok) return Result.Error;
    }
    return Result.Ok;
  }

  /** Parse zero or more `(result ...)` groups. */
  private parseResults(resultTypes: ValueType[]): Result {
    while (this.matchLpar(TokenType.Result)) {
      while (this.peek() !== TokenType.Rpar && this.peek() !== TokenType.Eof) {
        const t = this.parseValueType();
        if (t === null) break;
        resultTypes.push(t);
      }
      if (this.expect(TokenType.Rpar) !== Result.Ok) return Result.Error;
    }
    return Result.Ok;
  }

  /** Refuses a signature past the limits of one type. */
  private limitSignature(
    loc: Location,
    params: readonly ValueType[],
    results: readonly ValueType[],
  ): void {
    this.limit(loc, countProblem('function type param', params.length, MAX_FUNCTION_PARAMS));
    this.limit(loc, countProblem('function type result', results.length, MAX_FUNCTION_RESULTS));
  }

  /** Parse a function signature: `(param ...)* (result ...)*` */
  parseFuncSignature(): { sig: FuncSignature; bindings: Map<string, number> } {
    const params: ValueType[] = [];
    const results: ValueType[] = [];
    const bindings = new Map<string, number>();
    const loc = this.loc();
    this.parseParams(params, bindings);
    this.parseResults(results);
    this.limitSignature(loc, params, results);
    return { sig: { params, results }, bindings };
  }

  /** Parse a value type token. Returns null on failure. */
  parseValueType(): ValueType | null {
    const tt = this.peek();
    if (tt === TokenType.ValueType) {
      const tok = this.consume() as TypeToken;
      // 🔧 `i8` / `i16` are TypeTokens too, and were returned as value types:
      // `(local i8)` and `(param i16)` parsed, and nothing downstream rejected
      // them (upstream: "unexpected token i8"). A field's packed type is
      // {@link parseStorageType}'s (S6 step 5, item 4 (b)).
      if (!isValType(tok.valueType)) {
        this.error(tok.loc, `expected value type, got ${typeName(tok.valueType)}`);
        return null;
      }
      return tok.valueType;
    }
    // 🔧 W7: a bare `func`, `extern` or `ref null? K` was taken for a value
    // type — `(local ref i32)` compiled to an i32 local. No text format spells
    // one that way (upstream: "unexpected token ref"; wasm-tools the same):
    // a reference type is a `…ref` keyword or `(ref null? H)`, below.
    // GC typed-reference parenthesized form: `(ref $T)` or `(ref null $T)`.
    // `(ref H)` / `(ref null H)`. An ABSTRACT heap type collapses to its
    // matching nullable reference Type (one wire byte); a CONCRETE `$T` or
    // numeric index becomes a RefValueType carrying the heap type, which the
    // writer encodes as the 0x64 / 0x63 marker plus the heap type. This used
    // to coarsen every concrete typed ref to Type.StructRef, so the writer
    // emitted a structref byte and V8 rejected the module.
    if (tt === TokenType.Lpar && this.peek(1) === TokenType.Ref) {
      this.drop(); // (
      this.drop(); // ref
      const nullable = this.match(TokenType.Null);
      const ht = this.parseHeapTypeVar();
      if (ht === null) return null;
      this.expect(TokenType.Rpar);
      if (ht.kind === 'abstract') {
        const abstract_ = heapTypeNameToType(ht.name);
        // `(ref null func)` is exactly `funcref`; `(ref func)` is the
        // non-nullable form and still needs the two-part encoding.
        if (abstract_ !== null && nullable) return abstract_;
      }
      return { heapType: ht, nullable };
    }
    this.error(this.loc(), `expected value type, got ${tokenName(tt)}`);
    return null;
  }

  /**
   * Parse the heap-type immediate that follows `ref.test` / `ref.cast`. The
   * syntax is `(ref [null] H)` where H is either an abstract-heap-type
   * keyword (`any` / `eq` / `i31` / `struct` / `array` / `func` / `extern`
   * / `none` / `nofunc` / `noextern`) or a user-defined type ref
   * (`$T` or a numeric index).
   *
   * Returns `{ heapType, nullable }` — the heap type is encoded as a
   * {@link Var} (name-form for keywords + user names; index-form for
   * numeric indices). Returns null on parse error.
   */
  private parseRefImmediate(): { heapType: HeapTypeRef; nullable: boolean } | null {
    const loc = this.loc();
    // Abbreviated spelling: `ref.cast i31ref …` instead of
    // `ref.cast (ref null i31) …`. A bare `…ref` value type IS the nullable
    // reference type, so it maps to the heap type with nullable = true.
    // Only the parenthesized form was accepted, so every abbreviated
    // ref.cast / ref.test failed with "expected (, got VALUETYPE".
    if (this.peek() === TokenType.ValueType) {
      const tok = this.peekToken() as TypeToken;
      const name = typeToHeapTypeName(tok.valueType);
      if (name !== null) {
        this.consume();
        return { heapType: heapAbstract(name), nullable: true };
      }
    }
    if (this.expect(TokenType.Lpar) !== Result.Ok) return null;
    if (this.peek() !== TokenType.Ref) {
      this.error(loc, 'expected (ref ...) for heap-type immediate');
      return null;
    }
    this.drop(); // 'ref'
    const nullable = this.match(TokenType.Null);

    const heapType = this.parseHeapTypeVar();
    if (heapType === null) return null;
    if (this.expect(TokenType.Rpar) !== Result.Ok) return null;
    return { heapType, nullable };
  }

  /**
   * Parse a bare heap type — the immediate of `ref.null H` and the body of the
   * `(ref [null] H)` form consumed by {@link parseRefImmediate}.
   *
   * Accepts every abstract-heap-type keyword (`func` / `extern` / `exn` /
   * `any` / `eq` / `i31` / `struct` / `array` / `none` / `nofunc` /
   * `noextern`), the legacy `…ref` spellings the lexer classifies as
   * ValueType (`funcref` normalizes to `func`), a `$T` reference to a
   * user-defined type, or a numeric type index. Abstract keywords come back
   * as name-vars and are passed through by `resolveNames`; `$T` name-vars are
   * resolved there against the type scope.
   *
   * `struct` / `array` / `exn` / `func` / `extern` each have their own token
   * type (they double as composite-type and refkind keywords), which is why
   * this can't go through `parseValueType`.
   */
  private parseHeapTypeVar(): HeapTypeRef | null {
    const loc = this.loc();
    const tt = this.peek();
    // `(exact $t)` / `(exact N)` — custom descriptors. Only a DEFINED type has
    // an exact form: `(exact any)` is malformed, as wasm-tools reads it.
    if (tt === TokenType.Lpar && this.peek(1) === TokenType.Exact) {
      this.drop();
      this.drop();
      if (this.peek() !== TokenType.Var && this.peek() !== TokenType.Nat) {
        this.error(this.loc(), `unexpected token ${tokenName(this.peek())}, expected a type index`);
        return null;
      }
      const inner = this.parseHeapTypeVar();
      if (inner === null || inner.kind === 'abstract' || inner.kind === 'exact') return null;
      if (this.expect(TokenType.Rpar) !== Result.Ok) return null;
      return heapExact(inner);
    }
    switch (tt) {
      case TokenType.Var: {
        // `$T` — user-defined heap type; resolveNames maps it to an index.
        const tok = this.consume() as StringToken;
        return varName(this.varTokenText(tok));
      }
      case TokenType.Nat: {
        const tok = this.consume() as LiteralToken;
        const n = parseNatText(tok.literal.text);
        if (n === null) {
          this.error(tok.loc, `invalid heap type index: ${tok.literal.text}`);
          return null;
        }
        return varIndex(Number(n));
      }
      // The bare abstract heap keywords, which have their own token type so
      // they cannot slip into a value-type slot.
      case TokenType.HeapType: {
        const tok = this.consume() as TypeToken;
        const name = typeToHeapTypeName(tok.valueType);
        if (name === null) {
          this.error(tok.loc, 'unknown heap type');
          return null;
        }
        return heapAbstract(name);
      }
      // Bare keywords with dedicated token types — they double as
      // composite-type / refkind keywords, so they never reach ValueType.
      case TokenType.Func:
        this.drop();
        return heapAbstract('func');
      case TokenType.Extern:
        this.drop();
        return heapAbstract('extern');
      case TokenType.Exn:
        this.drop();
        return heapAbstract('exn');
      case TokenType.Struct:
        this.drop();
        return heapAbstract('struct');
      case TokenType.Array:
        this.drop();
        return heapAbstract('array');
      case TokenType.ValueType: {
        // `funcref` / `anyref` / `i31ref` / … — strip to the bare heap-type
        // keyword. Rejects numeric value types (`ref.null i32`).
        const tok = this.consume() as TypeToken;
        const name = typeToHeapTypeName(tok.valueType);
        if (name === null) {
          this.error(loc, `not a heap type: ${typeName(tok.valueType)}`);
          return null;
        }
        return heapAbstract(name);
      }
      default:
        this.error(loc, `expected heap type, got ${tokenName(tt)}`);
        return null;
    }
  }

  /** Parse limits: optional `i32`/`i64` index type, then `N` or `N M`, optionally `shared`. */
  /**
   * A limit must fit a u64 — the widest a `memtype` / `tabletype` limit is
   * spelled, under memory64 / table64.
   *
   * 🔧 Limits took no range check at all, while an instruction operand does
   * (`i32.const 0x1_0000_0000` is rejected): `(memory i64 0x1_0000_0000_0000_0000)`
   * parsed and then failed in the WRITER with "u64 LEB128 out of range", so an
   * `assert_malformed` meaning "this text cannot be decoded" was satisfied by an
   * encoder error (reported by the wasmtk team, 2026-09-19; upstream wabt and
   * wasm-tools both reject it at parse).
   *
   * ⚠️ The check is u64 EVEN FOR A 32-BIT memory or table, deliberately.
   * `(memory 0x1_0000_0000)` is 2^32 — in range for the limit's u64 spelling, so
   * it is a WELL-FORMED module that the validator must reject, not bad text.
   * wasm-tools agrees; upstream wabt calls it malformed. Treating it as
   * malformed would re-break what the wasmrt team fixed in
   * `proposals/threads/memory.wast`, where "i32 constant out of range" was the
   * stale expectation. The two cases look alike and are not.
   */
  private checkLimitRange(n: bigint, loc: Location): void {
    if (n > 0xffff_ffff_ffff_ffffn) this.error(loc, `i64 constant out of range: ${n}`);
  }

  parseLimits(): Limits | null {
    // Optional index type for the memory64 proposal: `(memory i64 N M)`.
    // Default i32. The earlier code matched TokenType.I64X2 — a SIMD shape
    // token that can never appear here — and always returned is64: false, so
    // `(memory i64 …)` silently lost its 64-bit flag.
    let is64 = false;
    if (this.peek() === TokenType.ValueType) {
      const vt = (this.peekToken() as TypeToken).valueType;
      if (vt === Type.I64) {
        this.consume();
        is64 = true;
      } else if (vt === Type.I32) {
        this.consume();
      }
    }
    const initTok = this.peekToken();
    if (this.peek() !== TokenType.Nat && this.peek() !== TokenType.Int) {
      this.error(this.loc(), 'expected limit initial value');
      return null;
    }
    const initN = this.parseNatural();
    if (initN === null) return null;
    this.checkLimitRange(initN, initTok.loc);
    // Kept as the EXACT bigint the source wrote. `Number(initN)` used to round
    // anything past 2^53, so a 64-bit limit at the top of its range arrived as
    // a different value than the one written (T13.2).
    const initial = initN;
    let max: bigint | undefined;
    if (this.peek() === TokenType.Nat || this.peek() === TokenType.Int) {
      const maxTok = this.peekToken();
      const maxN = this.parseNatural();
      if (maxN !== null) {
        this.checkLimitRange(maxN, maxTok.loc);
        max = maxN;
      }
    }
    const shared = this.match(TokenType.Shared);
    // `(pagesize N)` trails the limits, AFTER `shared`. The keyword had a lexer
    // entry and `Limits` had a field, but nothing parsed it — so
    // `(memory 1 (pagesize 1))` failed with "expected ), got (".
    //
    // N is the size in BYTES and the IR holds its LOG2, so a value with no log2
    // — anything that is not a power of two — cannot be encoded at all and is
    // MALFORMED here. Whether an encodable size is a LEGAL one (only 1 and
    // 65536 are) is the validator's call: `(pagesize 3)` is bad text, while
    // `(pagesize 2)` is a well-formed module that is invalid. Answering both
    // here would answer one of them for the wrong reason.
    const pageSizeLog2 = this.parsePageSizeOpt();
    if (pageSizeLog2 !== undefined) {
      return max !== undefined
        ? { initial, max, isShared: shared, is64, pageSizeLog2 }
        : { initial, isShared: shared, is64, pageSizeLog2 };
    }
    return max !== undefined
      ? { initial, max, isShared: shared, is64 }
      : { initial, isShared: shared, is64 };
  }

  /** `i64? (pagesize N)? (data` — a memory with its data written inline. */
  private peekIsInlineMemoryData(): boolean {
    let k = this.peek() === TokenType.ValueType ? 1 : 0;
    if (this.peek(k) === TokenType.Lpar && this.peek(k + 1) === TokenType.PageSize) {
      k += 4; // `(`, `pagesize`, N, `)`
    }
    return this.peek(k) === TokenType.Lpar && this.peek(k + 1) === TokenType.Data;
  }

  /**
   * An optional `(pagesize N)`, as its log2 — `undefined` when absent or not
   * a power of two (then reported: malformed, see the note above its caller).
   */
  private parsePageSizeOpt(): number | undefined {
    if (this.peek() !== TokenType.Lpar || this.peek(1) !== TokenType.PageSize) return undefined;
    const psLoc = this.loc();
    this.drop();
    this.drop();
    const n = this.parseNatural();
    let log2: number | undefined;
    if (n === null) {
      // Reported.
    } else if (n <= 0n || (n & (n - 1n)) !== 0n) {
      this.error(psLoc, `page size must be a power of two: ${n}`);
    } else {
      log2 = n.toString(2).length - 1;
    }
    this.expect(TokenType.Rpar);
    return log2;
  }

  /**
   * Parse a quoted string token and return its text content (without quotes).
   *
   * This is the NAME path — import module/field names, export names, custom
   * section ids. A wasm name must be valid UTF-8, so `"\80"` is a malformed
   * module rather than a character to repair. The lenient decoder silently
   * substituted U+FFFD, which produced a DIFFERENT, valid-looking name.
   *
   * Raw byte strings (data segments) go through `parseTextList` instead and
   * are deliberately NOT checked — `(data "\ff")` is perfectly legal.
   */
  parseQuotedText(): string | null {
    if (this.peek() !== TokenType.Text) {
      this.error(this.loc(), 'expected string');
      return null;
    }
    const tok = this.consume() as StringToken;
    const bytes = decodeStringToken(tok.text);
    try {
      return STRICT_NAME_DECODER.decode(bytes);
    } catch {
      this.error(tok.loc, 'malformed UTF-8 encoding');
      return decodeStringText(tok.text);
    }
  }

  /** Parse raw quoted string bytes (for data segments). */
  private parseTextList(): Uint8Array {
    const chunks: Uint8Array[] = [];
    while (this.peek() === TokenType.Text) {
      const tok = this.consume() as StringToken;
      chunks.push(decodeStringToken(tok.text));
    }
    const total = chunks.reduce((s, c) => s + c.length, 0);
    const result = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.length;
    }
    return result;
  }

  /** Parse `offset=N` if present. Returns 0n if not. */
  private parseOffsetOpt(): bigint {
    if (this.peek() === TokenType.OffsetEqNat) {
      const tok = this.consume() as StringToken;
      const n = parseNatText(tok.text);
      return n !== null ? n : 0n;
    }
    return 0n;
  }

  /**
   * Parse `align=N` if present; without it, the NATURAL alignment of `opcode`
   * — the text format's meaning of an absent `align=`.
   *
   * 🔧 This returned 0 for "absent", a sentinel only the binary writer
   * resolved. Every other consumer of the parser's tree read it as an
   * alignment: the WAT writer printed `align=0`, so `parseWat(…).toText()`
   * wrote text that does not assemble for any module with a plain load or
   * store (0 of 421 corpus modules re-assembled), and the validator reported
   * `alignment (0) must be a power of 2` on a valid module. Now the tree holds
   * a real alignment from every producer.
   *
   * `N` must be a POWER OF TWO — the text grammar says so, which makes anything
   * else MALFORMED rather than invalid. Without the check the value flowed into
   * a `log2` that FLOORS, so `align=3` silently became `align=2` and `align=7`
   * silently became the natural alignment. That is a changed module, not a
   * cosmetic difference: binaryen's optimizer reads the alignment as a hard
   * constraint (see the `naturalAlignForOpcode` note in design-decisions.md).
   *
   * Zero is rejected too: it is not a power of two. (While absence was the
   * sentinel 0, an explicit `align=0` had also silently meant "natural".)
   *
   * The SIZE of the alignment is a separate, VALIDATION-time rule (`align`
   * must not exceed the operand's natural alignment); `align=8` on an
   * `i32.load` is well-formed and invalid, and is already rejected there.
   */
  private parseAlignOpt(opcode: number): number {
    const natural = naturalAlignForOpcode(opcode);
    if (this.peek() === TokenType.AlignEqNat) {
      const loc = this.loc();
      const tok = this.consume() as StringToken;
      const n = parseNatText(tok.text);
      if (n === null) {
        this.error(loc, `malformed alignment: ${tok.text}`);
        return natural;
      }
      // Power-of-two test on the BigInt: a 2^32 alignment would overflow a
      // 32-bit bitwise check.
      if (n <= 0n || (n & (n - 1n)) !== 0n) {
        this.error(loc, `alignment must be a power of two: ${n}`);
        return natural;
      }
      return Number(n);
    }
    return natural;
  }

  /** Parse inline imports `(import "mod" "field")` if present. Returns null if not found. */
  /**
   * `(exact` opening an exact function import's type use (custom descriptors):
   * `(func $f (exact (type $t) (param …) (result …)))`. Consumed when present;
   * the caller closes it after the signature.
   */
  private parseExactOpen(): boolean {
    if (this.peek() !== TokenType.Lpar || this.peek(1) !== TokenType.Exact) return false;
    this.drop();
    this.drop();
    return true;
  }

  private parseInlineImport(): { moduleName: string; fieldName: string } | null {
    if (!this.matchLpar(TokenType.Import)) return null;
    const moduleName = this.parseQuotedText() ?? '';
    const fieldName = this.parseQuotedText() ?? '';
    this.expect(TokenType.Rpar);
    return { moduleName, fieldName };
  }

  /** Parse an `(offset expr)` expression or bare expr for offset field of data/elem. */
  private parseOffsetExpr(ctx: ExprCtx): Result {
    if (this.matchLpar(TokenType.Offset)) {
      const r = this.parseInstrList(ctx);
      this.expect(TokenType.Rpar);
      return r;
    }
    // An active segment's offset is REQUIRED: `(offset …)` or one folded instruction. 🔧 Nothing
    // read here was accepted, and the VALIDATOR then refused the empty offset in other words —
    // "type mismatch in initializer expression" for `(data (memory 0) "x")` (open-work 52 (d),
    // 2026-10-28). Upstream wabt's words, and its refusal; wasm-tools refuses too ("expected `(`").
    if (this.peek() !== TokenType.Lpar) {
      this.error(
        this.loc(),
        `unexpected token ${
          tokenName(this.peek())
        }, expected an offset expr (e.g. (i32.const 123)).`,
      );
      return Result.Error;
    }
    return this.parseInstrList(ctx);
  }

  // -------------------------------------------------------------------------
  // Module field parsers
  // -------------------------------------------------------------------------

  parseModule(): Module {
    const module = makeModule();
    if (this.matchLpar(TokenType.Module)) {
      module.name = this.parseBindVarOpt();
      if (this.peekIsNameAnnotation()) {
        this.error(this.loc(), '@name annotation: multiple module');
      }
      this.parseModuleFieldList(module);
      this.expect(TokenType.Rpar);
    } else if (this.peekIsModuleField()) {
      this.parseModuleFieldList(module);
    }
    this.expect(TokenType.Eof);
    notePlaceholders(module, this.placeholders.made + this.padding.made);
    if (this.annotated) noteCodeMetadata(module);
    return module;
  }

  /** {@link settleForwardType} for everything in `module` that names a type. */
  private settleForwardTypes(module: Module, pending: readonly PendingBody[]): void {
    for (const imp of module.imports) {
      if (imp.kind === ExternalKind.Func) this.settleForwardType(module, imp.func);
      else if (imp.kind === ExternalKind.Tag) this.adoptTagType(module, imp.tag, locOf(imp.tag));
    }
    for (const t of module.tags) this.adoptTagType(module, t, locOf(t));
    for (const { func, scope } of pending) this.settleForwardType(module, func, scope);
  }

  /**
   * Whether the text from token `from` to here has a type use, or a `call_ref`, of a type by an
   * index of `count` or more: past the module's explicit types, so one only inline signatures make.
   */
  private namesTypeFrom(count: number, from: number): boolean {
    for (let i = from + 1; i < this.pos; i++) {
      const token = this.tokens[i]!;
      if (token.tokenType !== TokenType.Nat) continue;
      const before = this.tokens[i - 1]!.tokenType;
      const names = before === TokenType.CallRef || before === TokenType.ReturnCallRef ||
        (before === TokenType.Type && this.tokens[i - 2]?.tokenType === TokenType.Lpar);
      if (names && Number(parseNatText((token as LiteralToken).literal.text) ?? -1) >= count) {
        return true;
      }
    }
    return false;
  }

  /**
   * Adds the implicit types to `module.types` before the bodies are parsed for good, by parsing them
   * once for their types alone: `(func (type 1) (local $x i32) …)` may name the type another
   * function's inline signature makes, and where `$x` stands, or what a call of it takes, is known
   * only with that type. The order of the types is that of the instructions in the binary, which a
   * parsed body has. 🔧 `$x` was the parameter: a wrong value, or an invalid module (the 4.3.0
   * review; in 4.2.0 too).
   */
  private learnImplicitTypes(module: Module, pending: PendingBody[]): void {
    const errors = this.errors.length;
    const typeUses = this.pendingTypeUses.length;
    const placeholders = this.placeholders.made;
    const padding = this.padding.made;
    this.learningTypes = true;
    this.parsePendingBodies(pending, module);
    this.learningTypes = false;
    // A body refused as too deep is not walked, and stays refused.
    if (!this.nestingRefused) this.assignImplicitTypes(module, this.pendingBlockSigs);
    for (const { func } of pending) func.body.children.length = 0;
    this.pendingBlockSigs.clear();
    // What there is to report, the second parse reports.
    this.errors.length = errors;
    this.pendingTypeUses.length = typeUses;
    this.placeholders.made = placeholders;
    this.padding.made = padding;
  }
  /** While {@link learnImplicitTypes} parses: what an unknown type takes is left where it stands. */
  private learningTypes = false;

  private parseModuleFieldList(module: Module): void {
    const fieldsPos = this.pos;
    // Nested `(module …)` fields recurse through here, so each field list
    // owns its own deferral queue.
    const savedPending = this.pendingBodies;
    this.pendingBodies = [];
    const savedTypeUses = this.pendingTypeUses;
    this.pendingTypeUses = [];
    const savedBlockSigs = this.pendingBlockSigs;
    this.pendingBlockSigs = new Map();

    // An import may not follow a DEFINITION of a function, table, memory,
    // global or tag. Imports occupy the low indices of each index space, so
    // accepting a late one and emitting it first silently RENUMBERS everything
    // the module already referred to: `(func $d) (import … (func $i)) (call 0)`
    // called `$d` in source order and `$i` after the reorder — valid wasm, V8
    // runs it, different answer (T12.2).
    let firstDefKind: string | null = null;
    const defCount = (): number =>
      module.functions.length + module.tables.length + module.memories.length +
      module.globals.length + module.tags.length;

    while (this.peekIsModuleField()) {
      const loc = this.loc();
      const importsBefore = module.imports.length;
      const defsBefore = defCount();

      if (this.parseModuleField(module) !== Result.Ok) {
        this.synchronizeToModuleField();
        continue;
      }

      if (module.imports.length > importsBefore && firstDefKind !== null) {
        this.error(loc, `import after ${firstDefKind}`);
      }
      if (firstDefKind === null && defCount() > defsBefore) {
        firstDefKind = module.functions.length > 0
          ? 'function'
          : module.tables.length > 0
          ? 'table'
          : module.memories.length > 0
          ? 'memory'
          : module.globals.length > 0
          ? 'global'
          : 'tag';
      }
    }

    const pending = this.pendingBodies;
    this.pendingBodies = savedPending;
    this.settleForwardTypes(module, pending);
    if (this.namesTypeFrom(module.types.length, fieldsPos)) {
      this.learnImplicitTypes(module, pending);
      this.settleForwardTypes(module, pending);
    }
    this.parsePendingBodies(pending, module);
    // Every body is parsed, so every implicit type is known: index them all, in
    // text order, after the explicit ones (W5).
    const blockSigs = this.pendingBlockSigs;
    this.pendingBlockSigs = savedBlockSigs;
    // The built trees, judged BEFORE anything recurses over them (iteratively: ir/nesting.ts).
    for (const r of regionsOf(module)) {
      if (limitProblem(r) !== undefined) this.nestingRefused = true;
    }
    if (!this.nestingRefused) this.assignImplicitTypes(module, blockSigs);
    const typeUses = this.pendingTypeUses;
    this.pendingTypeUses = savedTypeUses;
    this.checkPendingTypeUses(typeUses, module);
    this.checkDuplicateIds(module);
  }

  /**
   * An inline signature beside a `(type …)` names a type that must EXIST and
   * must say the same thing.
   *
   * Deferred to here because a type use may refer forward; see
   * {@link pendingTypeUses}. A type use with no inline signature is NOT
   * checked -- `(func (type 4))` against a module with fewer types is
   * `assert_invalid`, not `assert_malformed`, and belongs to the validator.
   */
  private checkPendingTypeUses(
    uses: { typeVar: Var; sig: FuncSignature; loc: Location }[],
    module: Module,
  ): void {
    for (const u of uses) {
      const declared = this.lookupFuncTypeEntry(module, u.typeVar);
      if (declared === null) {
        this.error(u.loc, 'unknown type');
      } else if (!sigEquals(declared, u.sig)) {
        this.error(u.loc, 'inline function type does not match explicit type');
      }
    }
  }

  /**
   * An identifier may be bound ONCE per index space.
   *
   * Every lookup here resolves a name by SCANNING for the first match
   * (`module.types.find(t => t.name === …)`, and the same shape for funcs,
   * globals, tables, memories and tags), so a second binding of the same name
   * did not collide -- it was simply unreachable. The module still referred to
   * something, just never to the item the author wrote last, and nothing said
   * so.
   *
   * The index space spans IMPORTS AND DEFINITIONS together, which is why this
   * walks `module.imports` first: `(import "" "" (func $foo)) (func $foo)` is
   * as much a duplicate as two definitions.
   */
  private checkDuplicateIds(module: Module): void {
    const spaces = new Map<string, Set<string>>();
    const bind = (space: string, name: string, loc: Location): void => {
      if (name === '') return;
      let seen = spaces.get(space);
      if (seen === undefined) spaces.set(space, seen = new Set());
      if (seen.has(name)) this.error(loc, `duplicate ${space} ${name}`);
      else seen.add(name);
    };

    for (const imp of module.imports) {
      switch (imp.kind) {
        case ExternalKind.Func:
          bind('func', imp.func.name, locOf(imp.func));
          break;
        case ExternalKind.Table:
          bind('table', imp.table.name, locOf(imp.table));
          break;
        case ExternalKind.Memory:
          bind('memory', imp.memory.name, locOf(imp.memory));
          break;
        case ExternalKind.Global:
          bind('global', imp.global.name, locOf(imp.global));
          break;
        case ExternalKind.Tag:
          bind('tag', imp.tag.name, locOf(imp.tag));
          break;
      }
    }
    for (const f of module.functions) bind('func', f.name, locOf(f));
    for (const t of module.tables) bind('table', t.name, locOf(t));
    for (const mem of module.memories) bind('memory', mem.name, locOf(mem));
    for (const g of module.globals) bind('global', g.name, locOf(g));
    for (const tag of module.tags) bind('tag', tag.name, locOf(tag));
    for (const t of module.types) bind('type', t.name, locOf(t));
    for (const e of module.elements) bind('elem', e.name, locOf(e));
    for (const d of module.dataSegments) bind('data', d.name, locOf(d));

    // Struct field names are scoped to their own type, not to the module.
    for (const t of module.types) {
      if (t.kind !== 'struct') continue;
      const seen = new Set<string>();
      for (const f of t.fields) {
        if (f.name === '') continue;
        if (seen.has(f.name)) this.error(locOf(t), `duplicate field ${f.name}`);
        else seen.add(f.name);
      }
    }
  }

  /**
   * Parse the function bodies held back by {@link parseFuncModuleField}.
   *
   * Bodies are deferred so that a body sees every function's signature,
   * including functions declared LATER in the module. `varArityForTok` needs
   * the callee's param count to give `call` its real arity, and a forward
   * reference is not rare: 199 of the 270 modules in the wasmtk WASI corpus
   * contain at least one (487 calls against 5470 backward ones), so resolving
   * only what happened to be parsed already would have left most files still
   * differing on a round trip.
   *
   * The token stream is a random-access array, so deferring costs one
   * balanced-paren skip per function and a cursor assignment per body.
   *
   * Diagnostics from bodies are therefore appended AFTER those from later
   * module fields. Errors carry their own locations, so the ordering of the
   * list is presentation, not information.
   */
  private parsePendingBodies(pending: PendingBody[], module: Module): void {
    if (pending.length === 0) return;

    const savedPos = this.pos;
    const savedScope = this.localScope;
    const savedModule = this.currentModule;
    const savedCounts = this.funcParamCounts;
    const savedByName = this.funcParamCountsByName;
    const savedResults = this.funcResultCounts;
    const savedResultsByName = this.funcResultCountsByName;

    // Function index space: imports first, then definitions — the same order
    // resolveNames binds it in.
    //
    // A `(type $t)` declared LATER left a function's `sig` empty
    // (`settleTypeUse`); every type is known by now, so read it from there —
    // or not at all when it names nothing, which keeps the draining fallback.
    const sigOf = (f: Func): FuncSignature | undefined =>
      typeof f.typeUse === 'object'
        ? this.lookupFuncTypeEntry(module, f.typeUse) ?? undefined
        : f.sig;
    const counts: (number | undefined)[] = [];
    const byName = new Map<string, number | undefined>();
    const results: (number | undefined)[] = [];
    const resultsByName = new Map<string, number | undefined>();
    const record = (f: Func): void => {
      const sig = sigOf(f);
      if (f.name) byName.set(f.name, sig?.params.length);
      if (f.name) resultsByName.set(f.name, sig?.results.length);
      counts.push(sig?.params.length);
      results.push(sig?.results.length);
    };
    for (const imp of module.imports) {
      if (imp.kind === ExternalKind.Func) record(imp.func);
    }
    for (const f of module.functions) record(f);
    this.funcParamCounts = counts;
    this.funcParamCountsByName = byName;
    this.funcResultCounts = results;
    this.funcResultCountsByName = resultsByName;

    // Tags likewise — imports first: a `throw`'s arity is its tag's params.
    const savedTags = this.tagParamCounts;
    const savedTagsByName = this.tagParamCountsByName;
    const tagCounts: (number | undefined)[] = [];
    const tagsByName = new Map<string, number | undefined>();
    this.currentModule = module; // `declaredParamCount` reads the type section through it
    const recordTag = (t: Tag): void => {
      const n = t.typeVar !== undefined ? this.declaredParamCount(t.typeVar) : t.sig.params.length;
      if (t.name) tagsByName.set(t.name, n);
      tagCounts.push(n);
    };
    for (const imp of module.imports) {
      if (imp.kind === ExternalKind.Tag) recordTag(imp.tag);
    }
    for (const t of module.tags) recordTag(t);
    this.tagParamCounts = tagCounts;
    this.tagParamCountsByName = tagsByName;

    const savedLabels = this.labels;
    for (const pb of pending) {
      this.pos = pb.pos;
      this.localScope = pb.scope;
      this.currentModule = module;
      // The function's own frame: a `return`, or a branch to the outermost
      // depth, carries its results.
      this.labels = [{ name: '', arity: sigOf(pb.func)?.results.length }];
      this.writtenForm = new WeakMap();
      this.parseInstrListInto(pb.func.body.children);
      // A linear operand chain nests with no parenthesis for the pre-scan to count: judge the
      // BUILT body (iteratively) before `formNodes` and `checkLabelScopes` recurse over it.
      if (limitProblem(pb.func.body) !== undefined) {
        this.nestingRefused = true;
        continue;
      }
      // S7: how each instruction was written, in binary order, for every
      // function (`text-form.ts`) — the encoder writes only what a reader would
      // not predict. A node the parser did not build as an instruction keeps
      // its canonical form.
      const { nodes } = formNodes(pb.func.body.children, false);
      let unmarked: Form[] | undefined;
      const forms = nodes.map((e, i) =>
        this.writtenForm.get(e) ??
          (unmarked ??= formNodes(pb.func.body.children).canonical)[i]!
      );
      recordForms(module, pb.func, forms, true);
      if (this.pos !== pb.endPos) {
        // Unconsumed input between here and the function's `)`. The instr
        // loop stops at the first thing it cannot parse and `parseInstrList`
        // swallows the failure, so without this the leftovers vanish without
        // a word — an unknown or misspelled instruction compiled to an EMPTY
        // body and `wat2wasm` reported success.
        this.reportUnexpected(
          `unexpected ${tokenName(this.peek())} in function body`,
        );
      }
      checkLabelScopes(pb.func.body.children, (loc, msg) => this.error(loc, msg));
    }
    this.labels = savedLabels;

    this.funcParamCounts = savedCounts;
    this.funcParamCountsByName = savedByName;
    this.funcResultCounts = savedResults;
    this.funcResultCountsByName = savedResultsByName;
    this.tagParamCounts = savedTags;
    this.tagParamCountsByName = savedTagsByName;
    this.currentModule = savedModule;
    this.localScope = savedScope;
    this.pos = savedPos;
  }

  /**
   * Advance past the remainder of the current parenthesised group, leaving
   * the cursor ON its closing `)`. Used to step over a deferred function
   * body; the body is linear or folded WAT, so only paren depth matters.
   */
  private skipToGroupClose(): void {
    let depth = 0;
    for (;;) {
      const tt = this.peek();
      if (tt === TokenType.Eof) return;
      if (tt === TokenType.Rpar) {
        if (depth === 0) return;
        depth--;
      } else if (tt === TokenType.Lpar || tt === TokenType.LparAnn) {
        // `(@metadata.code.…` opens a group its `)` closes (W8).
        depth++;
      }
      this.drop();
    }
  }

  private parseModuleField(module: Module): Result {
    if (this.peek() === TokenType.LparAnn) return this.parseCustomAnnotation(module);
    const tt1 = this.peek(1);
    switch (tt1) {
      case TokenType.Type:
        return this.parseTypeModuleField(module);
      case TokenType.Rec:
        return this.parseRecModuleField(module);
      case TokenType.Import:
        return this.parseImportModuleField(module);
      case TokenType.Export:
        return this.parseExportModuleField(module);
      case TokenType.Func:
        return this.parseFuncModuleField(module);
      case TokenType.Global:
        return this.parseGlobalModuleField(module);
      case TokenType.Memory:
        return this.parseMemoryModuleField(module);
      case TokenType.Table:
        return this.parseTableModuleField(module);
      case TokenType.Start:
        return this.parseStartModuleField(module);
      case TokenType.Data:
        return this.parseDataModuleField(module);
      case TokenType.Elem:
        return this.parseElemModuleField(module);
      case TokenType.Tag:
        return this.parseTagModuleField(module);
      default:
        this.error(this.loc(), 'unknown module field');
        return Result.Error;
    }
  }

  /**
   * `(@custom "name" place? datastring*)` — a custom section written in text.
   *
   * 🔧 C2: the lexer skipped EVERY annotation, this one included, while the
   * WAT writer printed each custom section as `(@custom …)` — so `wasm2wat` →
   * `wat2wasm` dropped them all, silently: `producers`, `target_features`,
   * `dylink.0`, anything a toolchain put there.
   *
   * `place` is `(before first)`, `(after last)`, or `(before|after <section>)`
   * (see `custom-placement.ts`); absent, the section goes at the END, as both
   * upstream wat2wasm and wasm-tools place it. The data strings concatenate,
   * like a data segment's. The name must be valid UTF-8, like every name.
   */
  private parseCustomAnnotation(module: Module): Result {
    const loc = this.loc();
    this.drop(); // `(@custom`
    const name = this.parseQuotedText();
    if (name === null) return Result.Error;

    // Absent means `(after last)` — the SAME anchor, not "unknown": an
    // unanchored custom is appended after every anchored one, so `(@custom "a")
    // (@custom "b" (after last))` would come out b, a.
    let precedingSection: BinarySection | null = BinarySection.Data;
    if (
      this.peek() === TokenType.Lpar &&
      (this.peek(1) === TokenType.Before || this.peek(1) === TokenType.After)
    ) {
      this.drop();
      const where = this.consume().tokenType === TokenType.Before ? 'before' : 'after';
      const tok = this.consume();
      const word = 'text' in tok ? tok.text : tokenTypeName(tok.tokenType);
      const anchor = placementAnchor(where, word);
      if (anchor === undefined) {
        this.error(tok.loc, `unknown section in custom section placement: ${where} ${word}`);
        return Result.Error;
      }
      precedingSection = anchor;
      if (this.expect(TokenType.Rpar) !== Result.Ok) return Result.Error;
    }

    const data = this.parseTextList();
    if (this.expect(TokenType.Rpar) !== Result.Ok) return Result.Error;
    module.customSections.push({ name, data, loc, precedingSection });
    return Result.Ok;
  }

  /**
   * Parse a `(rec (type …)*)` group.
   *
   * Every member lands in `module.types` as an ordinary entry — the type INDEX
   * space counts members, not groups — and the group is recorded as a
   * `recGroupSize` on its FIRST member so the binary writer can re-emit the
   * `0x4e` wrapper. An empty `(rec)` is legal and occupies a section slot
   * while consuming no indices, so size 0 is recorded rather than skipped.
   */
  private parseRecModuleField(module: Module): Result {
    if (this.expect(TokenType.Lpar) !== Result.Ok) return Result.Error;
    if (this.expect(TokenType.Rec) !== Result.Ok) return Result.Error;
    const first = module.types.length;
    let count = 0;
    while (this.peek() === TokenType.Lpar && this.peek(1) === TokenType.Type) {
      if (this.parseTypeModuleField(module) !== Result.Ok) return Result.Error;
      count++;
    }
    this.expect(TokenType.Rpar);
    const head = module.types[first];
    // An empty `(rec)` has no member to hang the marker on: it is recorded in the
    // fidelity table, before the type that follows it (it was dropped until code
    // lens pass 3, divergence CL23).
    if (head !== undefined) head.recGroupSize = count;
    else module.fidelity.addEmptyRecGroup(first);
    return Result.Ok;
  }

  private parseTypeModuleField(module: Module): Result {
    const loc = this.loc();
    if (this.expect(TokenType.Lpar) !== Result.Ok) return Result.Error;
    if (this.expect(TokenType.Type) !== Result.Ok) return Result.Error;
    const name = this.parseBindVarOpt();
    if (this.expect(TokenType.Lpar) !== Result.Ok) return Result.Error;

    // Optional `(sub final? $super*)` wrapper around the comptype. A BARE
    // comptype is the spec's shorthand for `sub final` with no supertypes, so
    // `sub` stays undefined in that case — the two encode differently.
    let sub: { final: boolean; supertypes: Var[] } | undefined;
    if (this.peek() === TokenType.Sub) {
      this.drop();
      const final = this.match(TokenType.Final);
      const supertypes: Var[] = [];
      while (this.peekMatchVar()) {
        const v = this.parseVar();
        if (v !== null) supertypes.push(v);
      }
      sub = { final, supertypes };
      if (this.expect(TokenType.Lpar) !== Result.Ok) return Result.Error;
    }

    // Custom descriptors: `(describes $x)? (descriptor $y)?`, in that order,
    // between the `sub` header and the comptype. Each is a sibling of the
    // comptype, not a wrapper, so the closing-paren count is unchanged.
    const clause = (tok: TokenType): Var | undefined | null => {
      if (this.peek() !== tok) return undefined;
      this.drop();
      const v = this.parseVar();
      if (v === null) return null;
      if (this.expect(TokenType.Rpar) !== Result.Ok) return null;
      if (this.expect(TokenType.Lpar) !== Result.Ok) return null;
      return v;
    };
    const describes = clause(TokenType.Describes);
    if (describes === null) return Result.Error;
    const descriptor = clause(TokenType.Descriptor);
    if (descriptor === null) return Result.Error;

    const kindTok = this.peek();
    let entry: TypeEntry;
    if (kindTok === TokenType.Func) {
      this.drop();
      const { sig } = this.parseFuncSignature();
      entry = { kind: 'func', name, sig, loc };
    } else if (kindTok === TokenType.Struct) {
      this.drop();
      const fields = this.parseStructFields();
      entry = { kind: 'struct', name, fields, loc };
    } else if (kindTok === TokenType.Array) {
      this.drop();
      const field = this.parseArrayField();
      entry = { kind: 'array', name, field, loc };
    } else {
      this.error(this.loc(), 'expected func, struct, or array in type');
      return Result.Error;
    }
    if (describes !== undefined) entry.describes = describes;
    if (descriptor !== undefined) entry.descriptor = descriptor;
    if (sub !== undefined) {
      entry.sub = sub;
      this.expect(TokenType.Rpar); // closes the comptype
    }
    this.expect(TokenType.Rpar);
    this.expect(TokenType.Rpar);
    module.types.push(entry);
    return Result.Ok;
  }

  /**
   * Parse the body of a struct type:
   *   (field $name mut? value-type)        — named single field
   *   (field        mut? value-type)       — anonymous single field
   *   (field        type1 type2 type3)     — multi-field shorthand (all anonymous, immutable)
   *
   * Multiple `(field ...)` groups concatenate into one field list, in source
   * order. Field indices count fields, not field groups.
   */
  private parseStructFields(): Field[] {
    const loc = this.loc();
    const fields: Field[] = [];
    while (this.peek() === TokenType.Lpar && this.peek(1) === TokenType.Field) {
      this.drop(); // (
      this.drop(); // field
      // Optional bind-var only applies when followed by a SINGLE field; if
      // multiple types follow with no name, they're anonymous.
      const name = this.parseBindVarOpt();
      if (name !== '') {
        const { mutable, type } = this.parseFieldType();
        fields.push({ name, type, mutable });
      } else {
        // Either anonymous single field with optional `(mut ...)` wrapper,
        // OR multi-field shorthand (all immutable, no name).
        while (this.peek() !== TokenType.Rpar && this.peek() !== TokenType.Eof) {
          const before = this.pos;
          const { mutable, type } = this.parseFieldType();
          // parseFieldType defaults to i32 rather than returning null, so a
          // bad token yields a field WITHOUT advancing — check position.
          if (this.noProgress(before, 'struct field list')) break;
          fields.push({ name: '', type, mutable });
        }
      }
      this.expect(TokenType.Rpar);
    }
    this.limit(loc, countProblem('struct type field', fields.length, MAX_STRUCT_FIELDS));
    return fields;
  }

  /**
   * Parse the body of an array type:
   *   (field mut? value-type)
   *   (mut? value-type)
   */
  /**
   * An array's element: `fieldtype`, or wabt's `(field id? fieldtype)` — A1.
   *
   * The spec grammar is `'(' 'array' fieldtype ')'`; `(field id? fieldtype)`
   * belongs to STRUCTS. Both upstreams take it for arrays anyway — wabt through
   * the very same `ParseField` it uses for struct fields, binaryen with an
   * "expected exactly one field in array definition" check — and only
   * `wasm-tools` refuses it.
   *
   * 🔧 We took the form but NOT its `id`, which is the half that carries a
   * name: an array field named in the binary's name section (subsection 10,
   * FEATURE N2) had nowhere to go in text, so `wasm2wat` dropped it. Reading
   * the id is what lets the WAT writer print it back.
   */
  private parseArrayField(): Field {
    if (this.peek() === TokenType.Lpar && this.peek(1) === TokenType.Field) {
      this.drop(); // (
      this.drop(); // field
      const name = this.parseBindVarOpt();
      const { mutable, type } = this.parseFieldType();
      this.expect(TokenType.Rpar);
      return { name, type, mutable };
    }
    const { mutable, type } = this.parseFieldType();
    return { name: '', type, mutable };
  }

  /**
   * Parse `mut? value-type`. The `mut` form is `(mut value-type)`; the bare
   * form is just a value-type.
   */
  private parseFieldType(): { mutable: boolean; type: StorageType } {
    if (this.peek() === TokenType.Lpar && this.peek(1) === TokenType.Mut) {
      this.drop(); // (
      this.drop(); // mut
      const t = this.parseStorageType() ?? Type.I32;
      this.expect(TokenType.Rpar);
      return { mutable: true, type: t };
    }
    return { mutable: false, type: this.parseStorageType() ?? Type.I32 };
  }

  /** A struct / array field's STORAGE type: a value type, or packed `i8` / `i16`. */
  private parseStorageType(): StorageType | null {
    if (this.peek() === TokenType.ValueType) {
      const at = this.pos;
      const tok = this.consume() as TypeToken;
      if (tok.valueType === Type.I8 || tok.valueType === Type.I16) return tok.valueType;
      this.pos = at;
    }
    return this.parseValueType();
  }

  private parseImportModuleField(module: Module): Result {
    const loc = this.loc();
    if (this.expect(TokenType.Lpar) !== Result.Ok) return Result.Error;
    if (this.expect(TokenType.Import) !== Result.Ok) return Result.Error;
    const moduleName = this.parseQuotedText() ?? '';
    const fieldName = this.parseQuotedText() ?? '';
    if (this.expect(TokenType.Lpar) !== Result.Ok) return Result.Error;

    const tt = this.peek();
    let imp: Import;

    if (tt === TokenType.Func) {
      this.drop();
      const name = this.parseBindVarOpt();
      const exact = this.parseExactOpen();
      const typeVar = this.parseTypeUseOpt();
      const { sig, bindings } = this.parseFuncSignature();
      if (exact && this.expect(TokenType.Rpar) !== Result.Ok) return Result.Error;
      const typeUse = this.settleTypeUse(module, typeVar, sig);
      const localNames = namesByIndex(bindings);
      const func: Func = {
        name,
        loc,
        typeVar: typeVar ?? varIndex(0),
        ...(typeUse !== null ? { typeUse } : {}),
        sig,
        nodeId: this.fid({ ...(typeUse !== null ? { typeUse } : {}), sig }),
        locals: slotsOf(sig.params, localNames),
        body: region([], loc),
      };
      imp = {
        kind: ExternalKind.Func,
        module: moduleName,
        field: fieldName,
        func,
        ...(exact ? { exact: true as const } : {}),
      };
      module.imports.push(imp);
    } else if (tt === TokenType.Table) {
      this.drop();
      const name = this.parseBindVarOpt();
      const limits = this.parseLimits() ?? { initial: 0n, isShared: false, is64: false };
      const elemType = this.parseValueType() ?? Type.FuncRef;
      const table: Table = { name, loc, elemType, limits };
      imp = { kind: ExternalKind.Table, module: moduleName, field: fieldName, table };
      module.imports.push(imp);
    } else if (tt === TokenType.Memory) {
      this.drop();
      const name = this.parseBindVarOpt();
      const limits = this.parseLimits() ?? { initial: 0n, isShared: false, is64: false };
      const memory: Memory = { name, loc, limits };
      imp = { kind: ExternalKind.Memory, module: moduleName, field: fieldName, memory };
      module.imports.push(imp);
    } else if (tt === TokenType.Global) {
      this.drop();
      const name = this.parseBindVarOpt();
      const { type, isMut } = this.parseGlobalType();
      const global: Global = { name, loc, type, mutable: isMut };
      imp = { kind: ExternalKind.Global, module: moduleName, field: fieldName, global };
      module.imports.push(imp);
    } else if (tt === TokenType.Tag) {
      this.drop();
      const name = this.parseBindVarOpt();
      // 🔧 W12: `(type $t)` was not read here, only inline params — so
      // `(import "M" "t" (tag (type $t)))`, which upstream wasm2wat itself
      // prints, was refused.
      const tag: Tag = { name, loc, ...this.parseTagTypeUse(module) };
      imp = { kind: ExternalKind.Tag, module: moduleName, field: fieldName, tag };
      module.imports.push(imp);
    } else {
      this.error(this.loc(), 'expected import kind (func/table/memory/global/tag)');
      return Result.Error;
    }

    this.expect(TokenType.Rpar); // inner
    this.expect(TokenType.Rpar); // outer
    return Result.Ok;
  }

  private parseExportModuleField(module: Module): Result {
    const at = this.loc();
    if (this.expect(TokenType.Lpar) !== Result.Ok) return Result.Error;
    if (this.expect(TokenType.Export) !== Result.Ok) return Result.Error;
    const name = this.parseQuotedText() ?? '';
    if (this.expect(TokenType.Lpar) !== Result.Ok) return Result.Error;
    const tt = this.peek();
    let kind: ExternalKind;
    switch (tt) {
      case TokenType.Func:
        kind = ExternalKind.Func;
        break;
      case TokenType.Table:
        kind = ExternalKind.Table;
        break;
      case TokenType.Memory:
        kind = ExternalKind.Memory;
        break;
      case TokenType.Global:
        kind = ExternalKind.Global;
        break;
      case TokenType.Tag:
        kind = ExternalKind.Tag;
        break;
      default:
        this.error(this.loc(), 'expected export kind');
        return Result.Error;
    }
    this.drop();
    const v = this.parseVar();
    this.expect(TokenType.Rpar);
    this.expect(TokenType.Rpar);
    if (v !== null) module.exports.push({ name, kind, var: v, loc: at });
    return Result.Ok;
  }

  private parseFuncModuleField(module: Module): Result {
    const loc = this.loc();
    if (this.expect(TokenType.Lpar) !== Result.Ok) return Result.Error;
    if (this.peek() !== TokenType.Func) {
      this.error(this.loc(), 'expected func');
      return Result.Error;
    }
    this.drop();
    const name = this.parseBindVarOpt();
    const funcIdx = this.importsOf(module, ExternalKind.Func) + module.functions.length;

    // Inline exports
    for (let at = this.loc(); this.matchLpar(TokenType.Export); at = this.loc()) {
      const expName = this.parseQuotedText() ?? '';
      this.expect(TokenType.Rpar);
      module.exports.push({
        name: expName,
        kind: ExternalKind.Func,
        var: varIndex(funcIdx),
        loc: at,
      });
    }

    // Inline import?
    const inlineImp = this.parseInlineImport();
    // `(exact …)` around the type use: an exact function IMPORT only.
    const exactLoc = this.loc();
    const exact = this.parseExactOpen();
    if (exact && inlineImp === null) {
      this.error(exactLoc, 'unexpected token exact: only a function import is exact');
      return Result.Error;
    }
    const typeVar = this.parseTypeUseOpt();
    const { sig, bindings } = this.parseFuncSignature();
    if (exact && this.expect(TokenType.Rpar) !== Result.Ok) return Result.Error;
    // `(func $f (type $t) …)` with NO inline params/results takes its whole
    // signature from $t. Without this the func carried an empty signature: the
    // emitted type was `() -> ()` while the body pushed a value, and V8
    // rejected the module with "expected 0 elements on the stack". It also
    // matters BEFORE the body is parsed, because local slot numbering starts
    // at sig.params.length. Only the already-declared case can be resolved
    // here; a forward reference still falls back to synthesizeTypes.
    const typeUse = this.settleTypeUse(module, typeVar, sig);

    if (inlineImp !== null) {
      // This is an imported function declared as (func (import ...) ...)
      const localNames = namesByIndex(bindings);
      const func: Func = {
        name,
        loc,
        typeVar: typeVar ?? varIndex(0),
        ...(typeUse !== null ? { typeUse } : {}),
        sig,
        nodeId: this.fid({ ...(typeUse !== null ? { typeUse } : {}), sig }),
        locals: slotsOf(sig.params, localNames),
        body: region([], loc),
      };
      const imp: Import = {
        kind: ExternalKind.Func,
        module: inlineImp.moduleName,
        field: inlineImp.fieldName,
        func,
        ...(exact ? { exact: true as const } : {}),
      };
      module.imports.push(imp);
    } else {
      const declared: { type: ValueType; name?: string }[] = [];

      // Build the function-local scope (params first, then locals) so that
      // `local.get $name` / `local.set $name` / `local.tee $name` inside the
      // body resolve to slot indices at parse time. Without this the IR
      // carries unresolved name-vars that downstream consumers (bridge,
      // binary writer) can't disambiguate from globally-scoped names.
      const scope = new Map<string, number>(bindings);
      let slot = sig.params.length;

      // Parse locals
      while (this.matchLpar(TokenType.Local)) {
        if (this.peek() === TokenType.Var) {
          const nameTok = this.consume() as StringToken;
          const localName = this.varTokenText(nameTok);
          this.parseNameAnnotationOpt();
          const t = this.parseValueType();
          if (t !== null) {
            // `nameTok.text` includes the leading `$` to match the param
            // binding convention from `parseParams`. Params and locals share
            // ONE index space, so a local may not reuse a param's name either.
            if (scope.has(localName)) this.error(nameTok.loc, `duplicate local ${localName}`);
            scope.set(localName, slot);
            slot++;
            declared.push({ type: t, name: localName });
          }
        } else {
          this.parseNameAnnotationOpt();
          while (this.peek() !== TokenType.Rpar && this.peek() !== TokenType.Eof) {
            const t = this.parseValueType();
            if (t !== null) {
              slot++;
              declared.push({ type: t });
            } else break;
          }
        }
        this.expect(TokenType.Rpar);
      }

      // The body is parsed once the whole module field list is known, so
      // that `call` can be given the callee's real arity even when the
      // callee is declared later. See parsePendingBodies.
      const bodyPos = this.pos;
      this.skipToGroupClose();
      const bodyEnd = this.pos;

      const localNames = namesByIndex(scope);
      const func: Func = {
        name,
        loc,
        typeVar: typeVar ?? varIndex(0),
        ...(typeUse !== null ? { typeUse } : {}),
        sig,
        nodeId: this.fid({ ...(typeUse !== null ? { typeUse } : {}), sig }),
        locals: [...slotsOf(sig.params, localNames), ...declared],
        // Empty until `parsePendingBodies` fills `body.children` in place: a
        // body is parsed once every function's arity is known (M6b).
        body: region([], loc),
      };
      module.functions.push(func);
      this.pendingBodies.push({ func, scope, pos: bodyPos, endPos: bodyEnd });
    }

    this.expect(TokenType.Rpar);
    return Result.Ok;
  }

  private parseGlobalType(): { type: ValueType; isMut: boolean } {
    if (this.matchLpar(TokenType.Mut)) {
      const t = this.parseValueType() ?? Type.I32;
      this.expect(TokenType.Rpar);
      return { type: t, isMut: true };
    }
    const t = this.parseValueType() ?? Type.I32;
    return { type: t, isMut: false };
  }

  private parseGlobalModuleField(module: Module): Result {
    const loc = this.loc();
    if (this.expect(TokenType.Lpar) !== Result.Ok) return Result.Error;
    if (this.expect(TokenType.Global) !== Result.Ok) return Result.Error;
    const name = this.parseBindVarOpt();
    const globalIdx = this.importsOf(module, ExternalKind.Global) + module.globals.length;

    for (let at = this.loc(); this.matchLpar(TokenType.Export); at = this.loc()) {
      const expName = this.parseQuotedText() ?? '';
      this.expect(TokenType.Rpar);
      module.exports.push({
        name: expName,
        kind: ExternalKind.Global,
        var: varIndex(globalIdx),
        loc: at,
      });
    }

    const inlineImp = this.parseInlineImport();
    const { type, isMut } = this.parseGlobalType();

    if (inlineImp !== null) {
      const global: Global = { name, loc, type, mutable: isMut };
      const imp: Import = {
        kind: ExternalKind.Global,
        module: inlineImp.moduleName,
        field: inlineImp.fieldName,
        global,
      };
      module.imports.push(imp);
    } else {
      const init: Expr[] = [];
      this.parseInstrListInto(init);
      const global: Global = { name, loc, type, mutable: isMut, init: region(init, loc) };
      module.globals.push(global);
    }

    this.expect(TokenType.Rpar);
    return Result.Ok;
  }

  private parseMemoryModuleField(module: Module): Result {
    const loc = this.loc();
    if (this.expect(TokenType.Lpar) !== Result.Ok) return Result.Error;
    if (this.expect(TokenType.Memory) !== Result.Ok) return Result.Error;
    const name = this.parseBindVarOpt();
    const memIdx = this.importsOf(module, ExternalKind.Memory) + module.memories.length;

    for (let at = this.loc(); this.matchLpar(TokenType.Export); at = this.loc()) {
      const expName = this.parseQuotedText() ?? '';
      this.expect(TokenType.Rpar);
      module.exports.push({
        name: expName,
        kind: ExternalKind.Memory,
        var: varIndex(memIdx),
        loc: at,
      });
    }

    const inlineImp = this.parseInlineImport();

    if (inlineImp !== null) {
      const limits = this.parseLimits() ?? { initial: 0n, isShared: false, is64: false };
      const memory: Memory = { name, loc, limits };
      const imp: Import = {
        kind: ExternalKind.Memory,
        module: inlineImp.moduleName,
        field: inlineImp.fieldName,
        memory,
      };
      module.imports.push(imp);
    } else if (this.peekIsInlineMemoryData()) {
      // Inline data segment, optionally preceded by an index type and a page
      // size:
      //   (memory (data "…"))
      //   (memory i64 (data "…"))
      //   (memory (pagesize 1) (data "…"))
      // The index-type spelling used to fall through to parseLimits, which
      // demanded a numeric initial size and reported "expected limit initial
      // value" — and so did the page-size one until 2026-09-28 (wasmtk's
      // letter, item 5: `custom-page-sizes.wast`, 2 modules).
      let is64 = false;
      if (this.peek() === TokenType.ValueType) {
        is64 = (this.peekToken() as TypeToken).valueType === Type.I64;
        this.consume();
      }
      const pageSizeLog2 = this.parsePageSizeOpt();
      this.drop();
      this.drop();
      const data = this.parseTextList();
      this.expect(TokenType.Rpar);
      const pages = BigInt(Math.ceil(data.length / 2 ** (pageSizeLog2 ?? 16)));
      // The abbreviation IS `(memory m m)`: the maximum equals the minimum.
      // 🔧 No maximum was written (`01 00 01` where wabt and wasm-tools both
      // write `01 01 01 01`), so the memory could grow where the spec's
      // cannot (found 2026-09-28 beside item 5).
      const limits: Limits = {
        initial: pages,
        max: pages,
        isShared: false,
        is64,
        ...(pageSizeLog2 !== undefined ? { pageSizeLog2 } : {}),
      };
      const memory: Memory = { name, loc, limits };
      module.memories.push(memory);
      // Add data segment at offset 0
      // A 64-bit memory needs an i64 offset — V8 rejects an i32.const offset
      // on a memory64 data segment.
      const offsetExpr: Expr = {
        kind: 'const',
        value: is64 ? constI64(0n) : constI32(0),
        loc,
      } as ConstExpr;
      module.dataSegments.push({
        name: '',
        kind: 'active',
        memoryVar: varIndex(memIdx),
        offset: region([offsetExpr], loc),
        data,
        loc,
      });
    } else {
      const limits = this.parseLimits() ?? { initial: 0n, isShared: false, is64: false };
      const memory: Memory = { name, loc, limits };
      module.memories.push(memory);
    }

    this.expect(TokenType.Rpar);
    return Result.Ok;
  }

  private parseTableModuleField(module: Module): Result {
    const loc = this.loc();
    if (this.expect(TokenType.Lpar) !== Result.Ok) return Result.Error;
    if (this.expect(TokenType.Table) !== Result.Ok) return Result.Error;
    const name = this.parseBindVarOpt();
    const tableIdx = this.importsOf(module, ExternalKind.Table) + module.tables.length;

    for (let at = this.loc(); this.matchLpar(TokenType.Export); at = this.loc()) {
      const expName = this.parseQuotedText() ?? '';
      this.expect(TokenType.Rpar);
      module.exports.push({
        name: expName,
        kind: ExternalKind.Table,
        var: varIndex(tableIdx),
        loc: at,
      });
    }

    const inlineImp = this.parseInlineImport();

    if (inlineImp !== null) {
      const limits = this.parseLimits() ?? { initial: 0n, isShared: false, is64: false };
      const elemType = this.parseValueType() ?? Type.FuncRef;
      const table: Table = { name, loc, elemType, limits };
      const imp: Import = {
        kind: ExternalKind.Table,
        module: inlineImp.moduleName,
        field: inlineImp.fieldName,
        table,
      };
      module.imports.push(imp);
    } else {
      // A table definition has two shapes:
      //
      //   (table id? indextype? limits reftype elemexpr?)   -- limits form
      //   (table id? indextype? reftype (elem ...))         -- abbreviated
      //
      // `indextype` is `i32` / `i64` (the table64 proposal). It is NOT an
      // element type — those are always reference types — so a ValueType here
      // must be classified before anything else; `(table $t i64 30 30
      // funcref)` used to consume `i64` as the element type and then hit the
      // real one with "expected ), got ValueType". `parseLimits` consumes the
      // index type itself, so only the abbreviated form strips it here.
      const idxTok = this.peek() === TokenType.ValueType
        ? (this.peekToken() as TypeToken).valueType
        : null;
      const hasIndexType = idxTok === Type.I32 || idxTok === Type.I64;
      const afterIndex = hasIndexType ? this.peek(1) : this.peek();
      const isLimitsForm = afterIndex === TokenType.Nat || afterIndex === TokenType.Int;

      if (isLimitsForm) {
        const limits = this.parseLimits() ?? { initial: 0n, isShared: false, is64: false };
        const elemType = this.parseValueType() ?? Type.FuncRef;
        // Optional initializer expression: `(table $t 10 funcref (ref.null func))`
        // fills every slot with the given value. It is an `expr` like a global's,
        // so folded or LINEAR — `(table 1 funcref ref.null func)`, as `wasm-tools
        // print` writes it. 🔧 Only ONE parenthesised instruction was read, so
        // the linear form was refused ("expected ), got ref.null") (code lens
        // pass 3, 2026-10-28; divergence CL22).
        let init: RegionExpr | undefined;
        if (this.peek() !== TokenType.Rpar) {
          const instrs: Expr[] = [];
          this.parseInstrListInto(instrs);
          if (instrs.length > 0) init = region(instrs, loc);
        }
        module.tables.push({
          name,
          loc,
          elemType,
          limits,
          ...(init === undefined ? {} : { init }),
        });
      } else {
        // Abbreviated form: reftype followed by an inline `(elem ...)`.
        let is64 = false;
        if (hasIndexType) {
          is64 = idxTok === Type.I64;
          this.consume();
        }
        const elemType = this.parseValueType() ?? Type.FuncRef;
        const inits: Expr[][] = [];
        if (this.matchLpar(TokenType.Elem)) {
          // Two elemlist spellings again: a bare funcidx list (`$f $g`) and
          // element EXPRESSIONS (`(ref.func $f) (ref.null func)`). Only the
          // funcidx list was accepted, so the expression form failed with
          // "expected ), got (".
          while (this.peekMatchVar() || this.peek() === TokenType.Lpar) {
            if (this.peekMatchVar()) {
              const v = this.parseVar();
              if (v !== null) inits.push([{ kind: 'ref.func', func: v, loc } as RefFuncExpr]);
              continue;
            }
            const ctx = newCtx();
            if (this.parseOneInstr(ctx) !== Result.Ok) break;
            flushStack(ctx);
            inits.push(ctx.stmts);
          }
          this.expect(TokenType.Rpar);
        }
        const limits: Limits = {
          initial: BigInt(inits.length),
          max: BigInt(inits.length),
          isShared: false,
          is64,
        };
        module.tables.push({ name, loc, elemType, limits });
        const offsetExpr: Expr = {
          kind: 'const',
          value: is64 ? constI64(0n) : constI32(0),
          loc,
        } as ConstExpr;
        module.elements.push({
          name: '',
          kind: 'active',
          tableVar: varIndex(tableIdx),
          offset: region([offsetExpr], loc),
          elemType,
          elemExprs: inits.map((e) => region(e, loc)),
          loc,
        });
      }
    }

    this.expect(TokenType.Rpar);
    return Result.Ok;
  }

  private parseStartModuleField(module: Module): Result {
    if (this.expect(TokenType.Lpar) !== Result.Ok) return Result.Error;
    if (this.expect(TokenType.Start) !== Result.Ok) return Result.Error;
    const v = this.parseVar();
    this.expect(TokenType.Rpar);
    // A module has AT MOST ONE start function. A second `(start …)` used to
    // overwrite the first, so the module ran a different function than the one
    // it names first and nothing said so.
    if (module.start !== undefined) this.error(this.loc(), 'multiple start sections');
    if (v !== null) module.start = v;
    return Result.Ok;
  }

  private parseDataModuleField(module: Module): Result {
    const loc = this.loc();
    if (this.expect(TokenType.Lpar) !== Result.Ok) return Result.Error;
    if (this.expect(TokenType.Data) !== Result.Ok) return Result.Error;
    const name = this.parseBindVarOpt();

    let memVar: Var = varIndex(0);
    let offset: Expr[] = [];
    let kind: 'active' | 'passive' = 'passive';

    if (this.matchLpar(TokenType.Memory)) {
      // (memory $id) (offset expr)
      const v = this.parseVar();
      if (v !== null) memVar = v;
      this.expect(TokenType.Rpar);
      const ctx = newCtx();
      this.parseOffsetExpr(ctx);
      flushStack(ctx);
      offset = ctx.stmts;
      kind = 'active';
    } else if (this.peekMatchVar()) {
      const v = this.parseVar();
      if (v !== null) memVar = v;
      const ctx = newCtx();
      this.parseOffsetExpr(ctx);
      flushStack(ctx);
      offset = ctx.stmts;
      kind = 'active';
    } else if (this.matchLpar(TokenType.Offset)) {
      this.parseInstrListInto(offset);
      this.expect(TokenType.Rpar);
      kind = 'active';
    } else if (this.peek() === TokenType.Lpar) {
      // Bare inline offset expression. Any `(` still here is the offset —
      // `(memory …)` and `(offset …)` were handled above, and everything
      // after the offset is a Text chunk. The condition used to require
      // `(X.const …)` specifically, so `(data (global.get 0) "a")` — an
      // imported-global base, which the linking tests use throughout — fell
      // through and then failed on the data string. Same shape as the elem
      // bare-offset branch.
      this.parseInstrListInto(offset);
      if (offset.length > 0) kind = 'active';
    }

    const { data, relocs } = this.parseDataChunks();
    this.expect(TokenType.Rpar);
    const marked = relocs.length > 0 ? { relocs } : {};

    if (kind === 'active') {
      module.dataSegments.push({
        name,
        kind,
        memoryVar: memVar,
        offset: region(offset, loc),
        data,
        loc,
        ...marked,
      });
    } else {
      module.dataSegments.push({
        name,
        kind: 'passive',
        memoryVar: varIndex(0),
        data,
        loc,
        ...marked,
      });
    }
    return Result.Ok;
  }

  private parseElemModuleField(module: Module): Result {
    const loc = this.loc();
    if (this.expect(TokenType.Lpar) !== Result.Ok) return Result.Error;
    if (this.expect(TokenType.Elem) !== Result.Ok) return Result.Error;
    const name = this.parseBindVarOpt();

    let tableVar: Var = varIndex(0);
    let offset: Expr[] = [];
    let elemType: ValueType = FUNCIDX_ELEM_TYPE;
    const inits: Expr[][] = [];
    let kind: 'active' | 'passive' | 'declared' = 'passive';

    if (this.matchLpar(TokenType.Table)) {
      const v = this.parseVar();
      if (v !== null) tableVar = v;
      this.expect(TokenType.Rpar);
      const ctx = newCtx();
      this.parseOffsetExpr(ctx);
      flushStack(ctx);
      offset = ctx.stmts;
      kind = 'active';
    } else if (this.peekMatchVar()) {
      const v = this.parseVar();
      if (v !== null) tableVar = v;
      // Now expect offset expression
      if (this.matchLpar(TokenType.Offset)) {
        this.parseInstrListInto(offset);
        this.expect(TokenType.Rpar);
      } else {
        this.parseInstrListInto(offset);
      }
      kind = 'active';
    } else if (this.match(TokenType.Declare)) {
      kind = 'declared';
    } else if (
      this.peek() === TokenType.Lpar &&
      this.peek(1) !== TokenType.Item &&
      this.peek(1) !== TokenType.Ref
    ) {
      // Bare offset expression: `(elem (i32.const 0) $f1 $f2)`.
      // The `(...)` after elem (when it's not `(table ...)`, `(offset ...)`,
      // or `(item ...)`) is a const expression giving the offset for an
      // active segment on table 0. wasmtk's wasic emits this shape
      // pervasively; previously the parser fell through all branches and
      // failed at "expected ), got (" inside the elem.
      //
      // `(ref …)` is excluded because it is a TYPE, not an instruction: it
      // opens the `elemlist ::= reftype elemexpr*` of a PASSIVE segment, as
      // in `(elem (ref func) (ref.func 0))`. Swallowing it as an offset made
      // the segment active with an EMPTY offset expression, which V8 rejected
      // with "expected 1 elements on the stack for constant expression".
      // Nothing is lost by the exclusion — an offset must be a constant
      // expression producing i32, and no instruction is spelled `(ref …)`.
      const ctx = newCtx();
      this.parseOffsetExpr(ctx);
      flushStack(ctx);
      offset = ctx.stmts;
      kind = 'active';
    }

    // Parse optional elem type or funcref
    if (
      this.match(TokenType.Func) ||
      (this.peek() === TokenType.Func && this.peek() === TokenType.Function)
    ) {
      elemType = FUNCIDX_ELEM_TYPE;
      while (this.peekMatchVar()) {
        const v = this.parseVar();
        if (v !== null) inits.push([{ kind: 'ref.func', func: v, loc } as RefFuncExpr]);
      }
    } else if (
      this.peek() === TokenType.ValueType || this.peek() === TokenType.Ref ||
      (this.peek() === TokenType.Lpar && this.peek(1) === TokenType.Ref)
    ) {
      // The element type may be the parenthesized typed-ref form
      // `(ref $t)` / `(ref null $t)`, which starts with `(` — the check used
      // to look only for a bare ValueType or the `ref` keyword, so
      // `(elem (table $t) (i32.const 1) (ref func) (ref.func $d))` failed.
      elemType = this.parseValueType() ?? Type.FuncRef;
      // `elemlist ::= reftype elemexpr*`, and `elemexpr` has two spellings:
      // the explicit `(item instr*)` form, and the abbreviation where a
      // single folded instruction IS the element expression —
      // `(elem (i32.const 0) funcref (ref.null func) (ref.func $f))`.
      // Only the `(item …)` form used to be accepted, so the abbreviation
      // failed with "expected ), got (" for every instruction (not just
      // `ref.null` — `ref.func` failed identically).
      while (this.peek() === TokenType.Lpar) {
        const itemExprs: Expr[] = [];
        if (this.matchLpar(TokenType.Item)) {
          this.parseInstrListInto(itemExprs);
          this.expect(TokenType.Rpar);
        } else {
          const ctx = newCtx();
          // parseOneInstr consumes nothing when the `(` doesn't open an
          // instruction, so bail out rather than spin — the trailing
          // expect(Rpar) below reports the real error.
          if (this.parseOneInstr(ctx) !== Result.Ok) break;
          flushStack(ctx);
          pushAll(itemExprs, ctx.stmts);
        }
        inits.push(itemExprs);
      }
    } else {
      // Legacy: just var list
      while (this.peekMatchVar()) {
        const v = this.parseVar();
        if (v !== null) inits.push([{ kind: 'ref.func', func: v, loc } as RefFuncExpr]);
      }
    }

    this.expect(TokenType.Rpar);

    if (kind === 'active') {
      module.elements.push({
        name,
        kind,
        tableVar,
        offset: region(offset, loc),
        elemType,
        elemExprs: inits.map((e) => region(e, loc)),
        loc,
      });
    } else if (kind === 'declared') {
      module.elements.push({
        name,
        kind,
        tableVar: varIndex(0),
        elemType,
        elemExprs: inits.map((e) => region(e, loc)),
        loc,
      });
    } else {
      module.elements.push({
        name,
        kind: 'passive',
        tableVar: varIndex(0),
        elemType,
        elemExprs: inits.map((e) => region(e, loc)),
        loc,
      });
    }
    return Result.Ok;
  }

  /**
   * A tag's type-use: `(type $t)?` then inline `(param …)*`, in a tag field and
   * in an import descriptor alike. A tag may name its signature instead of
   * spelling it: adopt the referenced type's, as a function's type-use does; a
   * forward reference, once every field is read. The var is KEPT (Q9) —
   * which of several identical types was named — for resolveNames to resolve
   * and synthesizeTypes to keep while its signature matches.
   */
  private parseTagTypeUse(module: Module): { typeVar?: Var; sig: FuncSignature } {
    const typeVar = this.parseTypeUseOpt();
    const { sig } = this.parseFuncSignature();
    if (typeVar === null) return { sig };
    // As a function's: the inline part restates the type's. 🔧 It was not compared, and a tag of a
    // type `(param i32)` with `(param i64)` beside it was taken (the 4.3.0 review; in 4.2.0 too).
    if (sig.params.length + sig.results.length > 0) {
      this.pendingTypeUses.push({ typeVar, sig, loc: this.loc() });
    }
    this.adoptTagType(module, { typeVar, sig }, this.loc());
    return { typeVar, sig };
  }

  private parseTagModuleField(module: Module): Result {
    const loc = this.loc();
    if (this.expect(TokenType.Lpar) !== Result.Ok) return Result.Error;
    if (this.expect(TokenType.Tag) !== Result.Ok) return Result.Error;
    const name = this.parseBindVarOpt();
    const tagIdx = this.importsOf(module, ExternalKind.Tag) + module.tags.length;

    for (let at = this.loc(); this.matchLpar(TokenType.Export); at = this.loc()) {
      const expName = this.parseQuotedText() ?? '';
      this.expect(TokenType.Rpar);
      module.exports.push({
        name: expName,
        kind: ExternalKind.Tag,
        var: varIndex(tagIdx),
        loc: at,
      });
    }

    const inlineImp = this.parseInlineImport();
    const tag: Tag = { name, loc, ...this.parseTagTypeUse(module) };

    if (inlineImp !== null) {
      const imp: Import = {
        kind: ExternalKind.Tag,
        module: inlineImp.moduleName,
        field: inlineImp.fieldName,
        tag,
      };
      module.imports.push(imp);
    } else {
      module.tags.push(tag);
    }

    this.expect(TokenType.Rpar);
    return Result.Ok;
  }

  // -------------------------------------------------------------------------
  // Expression / instruction parsing
  // -------------------------------------------------------------------------

  /** Parse a list of instructions into `outExprs`, handling both forms. */
  private parseInstrList(ctx: ExprCtx): Result {
    return runParseSteps(this.parseInstrListSteps(ctx));
  }

  private *parseInstrListSteps(ctx: ExprCtx): ParseSteps<Result> {
    while (true) {
      if (this.peekIsInstr()) {
        if (((yield this.parseOneInstrSteps(ctx)) as Result) !== Result.Ok) break;
      } else if (this.peekIsCodeMetadata()) {
        if (this.parseCodeMetadataAnnotation(ctx) !== Result.Ok) break;
      } else if (this.peekIsRelocInstr()) {
        if (((yield this.parseRelocInstrSteps(ctx)) as Result) !== Result.Ok) break;
      } else {
        break;
      }
    }
    this.untied = []; // an annotation at the end stands on nothing
    return Result.Ok;
  }

  private peekIsCodeMetadata(): boolean {
    const t = this.peekToken();
    return t.tokenType === TokenType.LparAnn && 'text' in t &&
      t.text.startsWith(CUSTOM_SECTION_NAME_CODE_METADATA);
  }

  /**
   * `(@metadata.code.NAME datastring)` — a hint on the NEXT instruction (W8,
   * upstream's `ParseCodeMetadataAnnotation`), written by the binary writer as
   * a `metadata.code.NAME` section. 🔧 The lexer skipped it like any unknown
   * annotation, so the hint vanished without a word.
   *
   * It is committed as a STATEMENT: values already on the operand stack are
   * committed before it, and the instruction after it takes them as `pop`s
   * ("already on the stack"). So the node stands immediately before the first
   * byte of the instruction it annotates — `local.get 0 (@…) if` keeps its
   * offset on the `if`, not on the `local.get` a folded tree would write first.
   */
  private parseCodeMetadataAnnotation(ctx: ExprCtx, onOpcode = false): Result {
    const tok = this.consume() as { text: string; loc: Location };
    const name = tok.text.slice(CUSTOM_SECTION_NAME_CODE_METADATA.length);
    // Exactly ONE string, as upstream reads it (a second is "expected )").
    if (this.peek() !== TokenType.Text) return this.expect(TokenType.Text);
    const data = decodeStringToken((this.consume() as StringToken).text);
    if (this.expect(TokenType.Rpar) !== Result.Ok) return Result.Error;
    // Two of one kind on one instruction: malformed (`custom/branch_hint.wast`;
    // wasmtk, 2026-09-28, item 4). The first still waits for its instruction.
    if (this.untied.some((a) => a.name === name)) {
      this.error(
        tok.loc,
        `@${CUSTOM_SECTION_NAME_CODE_METADATA}${name} annotation: duplicate annotation`,
      );
      return Result.Error;
    }
    const annotation: CodeMetadataExpr = {
      kind: 'code_metadata',
      name,
      data,
      loc: tok.loc,
      ...(onOpcode || this.nextInstrIsFolded() ? { onHead: true as const } : {}),
    };
    pushStmt(ctx, annotation);
    this.untied.push(annotation);
    this.annotated = true;
    return Result.Ok;
  }

  /** Annotations read whose instruction is not built yet: {@link tieCodeMetadata}. */
  private untied: CodeMetadataExpr[] = [];
  /** The instruction built last. */
  private lastInstr: Expr | undefined;
  /** Did the text hold a code-metadata annotation? */
  private annotated = false;

  /**
   * Is the instruction an annotation stands before FOLDED — `(if …)`, not
   * `if`? Further code-metadata annotations on the same instruction are
   * stepped over (three tokens each: `(@…`, the string, `)`).
   */
  private nextInstrIsFolded(): boolean {
    let k = 0;
    for (;;) {
      const t = this.peekToken(k);
      if (
        t.tokenType !== TokenType.LparAnn || !('text' in t) ||
        !t.text.startsWith(CUSTOM_SECTION_NAME_CODE_METADATA)
      ) {
        break;
      }
      k += 3;
    }
    return this.peek(k) === TokenType.Lpar && isInstr(this.peek(k), this.peek(k + 1));
  }

  /** Convenience: parse instructions into a flat expr array (flushes stack). */
  parseInstrListInto(outExprs: Expr[]): void {
    return runParseSteps(this.parseInstrListIntoSteps(outExprs));
  }

  private *parseInstrListIntoSteps(outExprs: Expr[]): ParseSteps<void> {
    const ctx = newCtx();
    (yield this.parseInstrListSteps(ctx)) as Result;
    flushStack(ctx);
    pushAll(outExprs, ctx.stmts);
  }

  private parseOneInstr(ctx: ExprCtx): Result {
    return runParseSteps(this.parseOneInstrSteps(ctx));
  }

  private *parseOneInstrSteps(ctx: ExprCtx): ParseSteps<Result> {
    if (this.peekIsRelocAnnotation()) return ((yield this.parseRelocInstrSteps(ctx)) as Result);
    // The annotations before this instruction are its own, wherever its node ends up: taken
    // first, since its folded children are instructions too.
    const mine = this.untied;
    if (mine.length === 0) return ((yield this.parseBareInstrSteps(ctx)) as Result);
    this.untied = [];
    this.lastInstr = undefined;
    const r = (yield this.parseBareInstrSteps(ctx)) as Result;
    const target = this.lastInstr as Expr | undefined;
    if (target !== undefined) { for (const a of mine) tieCodeMetadata(a, target); }
    return r;
  }

  private *parseBareInstrSteps(ctx: ExprCtx): ParseSteps<Result> {
    if (this.peek() === TokenType.Lpar) {
      // folded expression
      const next = this.peek(1);
      if (isPlainInstr(next) || isBlockInstr(next)) {
        return ((yield this.parseFoldedInstrSteps(ctx)) as Result);
      }
      return Result.Error;
    }
    if (isBlockInstr(this.peek())) {
      return ((yield this.parseLinearBlockInstrSteps(ctx)) as Result);
    }
    if (isPlainInstr(this.peek())) {
      return this.parseLinearPlainInstr(ctx);
    }
    return Result.Error;
  }

  /**
   * How each instruction of the body being parsed was written (S7,
   * `text-form.ts`): {@link BARE}, or folded around `k` items as `k + 1`. Set
   * where each node is built; read, in binary order, once the body is done.
   */
  private writtenForm = new WeakMap<Expr, Form>();

  /** Record `node`'s written form and hand it back. */
  private written<T extends Expr>(node: T, form: Form): T {
    this.writtenForm.set(node, form);
    return node;
  }

  // -------------------------------------------------------------------------
  // Folded instruction parsing
  // -------------------------------------------------------------------------

  private *parseFoldedInstrSteps(ctx: ExprCtx): ParseSteps<Result> {
    this.drop(); // consume '('
    const loc = this.loc();
    const tt = this.peek();

    if (isBlockInstr(tt)) {
      return ((yield this.parseFoldedBlockInstrSteps(ctx)) as Result);
    }

    // Folded plain instruction.
    //
    // WAT fold form is `( opcode immediate-args folded-sub-expr* )`. The
    // immediates (Var refs, align/offset, type uses) come BEFORE any
    // operand sub-expressions in the token stream — but the
    // `buildPlainExpr` helper consumes them inline while constructing the
    // expression. To respect the input order:
    //
    //   1. Consume the opcode token.
    //   2. Dry-run `buildPlainExpr` with empty operands so it advances the
    //      lexer past the immediates. Errors emitted during this throwaway
    //      pass are suppressed; the real pass re-emits them.
    //   3. Parse sub-expressions (each starts with `(`) into innerCtx.
    //   4. Rewind to the immediate position, re-invoke `buildPlainExpr`
    //      with the real operands, then forward past the sub-expressions
    //      we already consumed.
    //
    // Previously the parser ran the sub-expression loop FIRST, gated on
    // `peekIsInstr`. That returned false for immediate tokens (Var, Nat,
    // etc.), so the loop exited before any operands were collected, and
    // a folded operand sub-expr like `(global.get $g)` showed up as an
    // unexpected `(` after the buildPlainExpr call.
    const tok = this.consume();
    const tt2 = tok.tokenType;
    const immStartPos = this.pos;

    // Resolve the arity while the cursor is still ON the immediate — by the
    // time the operand count is needed below, the sub-expression loop has
    // moved past it.
    const varArity = this.varArityForTok(tok);

    // 2. Dry-run to skip over immediates. Suppress errors so a malformed
    //    immediate is only reported once (during the real pass below).
    const savedErrorCount = this.errors.length;
    const placeholders = this.placeholders.made;
    const padding = this.padding.made;
    this.buildPlainExpr(tok, loc, []);
    this.errors.length = savedErrorCount;
    this.placeholders.made = placeholders;
    this.padding.made = padding;

    // 3. Sub-expression loop. Only `(`-prefixed folded sub-expressions are
    //    valid here per WAT grammar; immediates have already been consumed.
    //
    // 🔧 The children are instructions in order, then this one: `(i32.eqz (i32.const 1) (call
    // $void))` is `i32.const 1  call $void  i32.eqz`. So they are parsed where the linear form
    // parses them, into the enclosing context, and this instruction takes its operands as the
    // linear form does: the tree is then the binary reader's, and the written form recorded
    // against it is kept on a round trip. They were parsed apart and the LAST ones handed over as
    // operands whatever they were — a child without a value, or one that takes a value from
    // outside the parens (`(i32.const 1) (drop (drop))`): the bytes right, the tree another (the
    // 4.3.0 review; in 4.2.0 too). A branch is the exception: it holds every child as what it
    // carries, so its children stay apart.
    const direct = !KEEPS_CARRIED.has(tt2);
    const innerCtx = direct ? ctx : newCtx();
    const outer = ctx.stack.length; // values standing before the children
    let inner = 0; // folded items written inside the parens (S7)
    while (
      (this.peek() === TokenType.Lpar &&
        (isPlainInstr(this.peek(1)) || isBlockInstr(this.peek(1)))) ||
      this.peekIsRelocInstr() || this.peekIsCodeMetadata()
    ) {
      // A `(@reloc data)` among the children marks the child after it, and a code-metadata
      // annotation stands on it. 🔧 An annotation here was refused as "not in a function" (the
      // 4.3.0 review; in 4.2.0 too). It is a statement of the enclosing list, also for a branch,
      // whose children are all values: tied to its instruction, and written at that one's opcode.
      if (this.peekIsCodeMetadata()) {
        if (this.parseCodeMetadataAnnotation(ctx, !direct) !== Result.Ok) return Result.Error;
        continue;
      }
      if (this.peekIsRelocInstr()) (yield this.parseRelocInstrSteps(innerCtx)) as Result;
      else (yield this.parseOneInstrSteps(innerCtx)) as Result;
      inner++;
    }
    // An annotation after the last child stands on this instruction, the next in order.
    const own = this.untied.splice(0);
    // 🔧 Collected WITH their `pop`s: among an instruction's folded children a
    // `pop` is a VALUE in its place — the earlier results of a multi-result
    // child. `flushStack` drops them (right at a block's end, where nothing
    // consumes them), and the operands then shifted: `(call $g (local.get x)
    // (call $two))`, $g taking three, built `$g(pop, x, $two)` where the
    // reader builds `$g(x, pop, $two)` — x in the wrong slot (open-work 10's
    // probe, 2026-10-06; corpus `27_string-functions.wat`).
    if (!direct) {
      for (const e of innerCtx.stack) innerCtx.stmts.push(e);
      innerCtx.stack.length = 0;
    }
    const subExprEndPos = this.pos;

    // Bug D fix: when the folded form supplies fewer children than the
    // opcode needs, fill the deficit from the surrounding stack — but
    // ONLY as many as are actually available. This makes
    // `(i32.const 5) (local.set $x)` work the same way as the linear
    // form `i32.const 5 / local.set $x` (the local.set pops from
    // stack instead of getting a Nop placeholder), while leaving ops
    // with optional operands alone when the user uses the single-child
    // form (Bug F).
    //
    // Without the `available` clamp, an op like `br_if` with `nInputs=2`
    // (cond + optional value) and one inline child would silently
    // route the supplied operand into `value` and pad `cond` with Nop —
    // and since `resolveNames` doesn't recurse into `BrIf.value`, any
    // name-vars inside (e.g. `global.get $i`) would never be resolved
    // and the binary writer would emit `global.get 0`.
    //
    // Stack-supplied operands come first (oldest, lower in stack);
    // child operands come last (innermost, closer to the instr).
    // For variable-arity opcodes (call, return, etc.): if children are
    // supplied, use them; otherwise drain the surrounding stack.
    const nInputs = varArity;
    let operands: Expr[];
    if (direct) {
      if (nInputs !== -1) operands = popN(ctx, nInputs, loc, this.missing);
      else {
        // Arity unknown: what the children left, or with no child everything, as the linear form.
        const from = inner > 0 ? Math.min(outer, ctx.stack.length) : 0;
        operands = ctx.stack.splice(from);
      }
    } else if (nInputs === -1) {
      if (innerCtx.stmts.length > 0) {
        operands = innerCtx.stmts;
      } else {
        operands = [...ctx.stack];
        ctx.stack.length = 0;
      }
    } else if (innerCtx.stmts.length > nInputs && !KEEPS_CARRIED.has(tt2)) {
      // MORE children than the instruction takes: the grammar's folded form
      // is its children in order, then the instruction, so only the LAST
      // `nInputs` are operands. The leading ones are earlier instructions whose
      // values sit below — on the stack, as the linear form leaves them.
      // Handing them all to the builder DROPPED the surplus: `(struct.new_default
      // $s (struct.new $b))` lost its child and validated, where wasm-tools and
      // V8 report the extra value. A branch is the exception: it OWNS what it
      // carries (`values`), and its builder takes every child.
      const surplus = innerCtx.stmts.length - nInputs;
      for (const s of innerCtx.stmts.slice(0, surplus)) ctx.stack.push(s);
      operands = innerCtx.stmts.slice(surplus);
    } else if (innerCtx.stmts.length >= nInputs) {
      operands = innerCtx.stmts;
    } else {
      const deficit = nInputs - innerCtx.stmts.length;
      const available = Math.min(deficit, ctx.stack.length);
      operands = available > 0
        ? [...popN(ctx, available, loc, this.missing), ...innerCtx.stmts]
        : innerCtx.stmts;
      // 🔧 What is STILL missing comes from below — values an earlier
      // instruction left that a statement (`nop`, a `local.set`) moved off this
      // stack. Those are the LEADING operands, so the placeholders go in FRONT,
      // as `popN` puts them. Left short, `buildPlainExpr` padded the END:
      // `(i32.const 10) (nop) (select (i32.const 20) (local.get 0))` built
      // `select(20, cond, pop)` — the bytes right, the TREE swapping value and
      // condition — and the direct path (text tree → passes) returned 20
      // where wat2wasm's module returns 10, at -O2 (open-work 10's probe,
      // 2026-10-06). Not for a branch: its carried values are optional (Bug F).
      if (operands.length < nInputs && !KEEPS_CARRIED.has(tt2)) {
        operands = [...this.missing(nInputs - operands.length, loc), ...operands];
      }
    }

    // 4. Rewind and re-invoke buildPlainExpr with the real operands.
    this.pos = immStartPos;
    const expr = this.buildPlainExpr(tok, loc, operands);
    this.pos = subExprEndPos;

    if (this.expect(TokenType.Rpar) !== Result.Ok) return Result.Error;

    if (expr !== null) {
      this.written(expr, 1 + inner);
      this.lastInstr = expr;
      for (const a of own) tieCodeMetadata(a, expr);
      if (this.producesValue(tt2, expr)) {
        this.pushProduced(ctx, expr, loc);
      } else {
        pushStmt(ctx, expr);
      }
    }
    return Result.Ok;
  }

  private *parseFoldedBlockInstrSteps(ctx: ExprCtx): ParseSteps<Result> {
    const loc = this.loc();
    const tt = this.peek();
    this.drop();

    if (tt === TokenType.Block || tt === TokenType.Loop) {
      const label = this.parseBindVarOpt();
      const blockType = this.parseBlockType();
      const params = this.takeEntryParams(ctx, blockType, loc);

      const bodyCtx = newCtx();
      this.enterLabel(label, blockType, tt === TokenType.Loop);
      (yield this.parseInstrListSteps(bodyCtx)) as Result;
      this.leaveLabel();
      flushStack(bodyCtx);

      this.expect(TokenType.Rpar);

      const node: BlockExpr | LoopExpr = tt === TokenType.Block
        ? {
          kind: 'block',
          label,
          ...this.headerOf(blockType),
          ...(params ? { params } : {}),
          children: bodyCtx.stmts,
          loc,
        }
        : {
          kind: 'loop',
          label,
          ...this.headerOf(blockType),
          ...(params ? { params } : {}),
          body: region(bodyCtx.stmts, loc),
          loc,
        };
      this.written(node, 1);
      this.pushCarrier(ctx, node, loc, blockType);
      return Result.Ok;
    }

    if (tt === TokenType.If) {
      const label = this.parseBindVarOpt();
      const blockType = this.parseBlockType();

      // Optional condition in folded form: if it's a paren-expr, it's the cond
      // The condition can span SEVERAL folded instructions, each consuming the
      // previous one's result: `(if (i32.const 1) (i32.eqz) (then …))`. Only
      // one was parsed, so the rest hit "expected ), got (". Keep folding
      // until `(then` / `(else`; the last value left is the condition.
      //
      // 🔧 They are instructions in order before the `if`, so they are parsed where the linear
      // form parses them and the `if` takes the value on top: `(if (i32.const 1) (nop) (then))`
      // took the `nop` for its condition, a tree the binary reader does not build (the 4.3.0
      // review; in 4.2.0 too).
      let cond: Expr | undefined;
      let inner = 0; // folded items written before `(then` (S7)
      for (;;) {
        if (this.peekIsCodeMetadata()) {
          if (this.parseCodeMetadataAnnotation(ctx) !== Result.Ok) return Result.Error;
          continue;
        }
        const reloc = this.peekIsRelocInstr();
        if (
          !reloc && !(this.peek() === TokenType.Lpar && this.peek(1) !== TokenType.Then &&
            this.peek(1) !== TokenType.Else &&
            (isPlainInstr(this.peek(1)) || isBlockInstr(this.peek(1))))
        ) break;
        const before = this.pos;
        if (reloc) (yield this.parseRelocInstrSteps(ctx)) as Result;
        else (yield this.parseOneInstrSteps(ctx)) as Result;
        if (this.pos === before) break; // nothing consumed — do not spin
        inner++;
      }
      // An annotation after the last of them stands on the `if`, the next in order.
      const own = this.untied.splice(0);
      // The value on top is the condition; what stands beneath is the `if`'s input, as the
      // linear form leaves it (`(if (param i32) (result i32) (i32.const 7) (local.get 0) (then …))`).
      if (cond === undefined && ctx.stack.length > 0) {
        cond = ctx.stack.pop();
      }
      // The entry values sit BENEATH the condition.
      const params = this.takeEntryParams(ctx, blockType, loc);

      // then branch
      this.enterLabel(label, blockType, false);
      const ifTrue: Expr[] = [];
      if (this.matchLpar(TokenType.Then)) {
        yield this.parseInstrListIntoSteps(ifTrue);
        this.expect(TokenType.Rpar);
      } else {
        yield this.parseInstrListIntoSteps(ifTrue);
      }

      // else branch
      const ifFalse: Expr[] = [];
      if (this.matchLpar(TokenType.Else)) {
        yield this.parseInstrListIntoSteps(ifFalse);
        this.expect(TokenType.Rpar);
      }
      this.leaveLabel();

      this.expect(TokenType.Rpar);

      const condExpr: Expr = cond ?? operandPlaceholder(loc);
      const node: IfExpr = this.written({
        kind: 'if',
        label,
        ...this.headerOf(blockType),
        ...(params ? { params } : {}),
        condition: condExpr,
        ifTrue: region(ifTrue, loc),
        // Text cannot tell an empty `else` from none, and upstream wat2wasm writes
        // neither (W1) — so an empty one is NO else. Only a binary spells it.
        ifFalse: ifFalse.length === 0 ? null : region(ifFalse, loc),
        loc,
      }, 1 + inner);
      for (const a of own) tieCodeMetadata(a, node);
      this.pushCarrier(ctx, node, loc, blockType);
      return Result.Ok;
    }

    // TryTable — full support including (catch / catch_ref / catch_all /
    // catch_all_ref) clauses. Folded form:
    //   (try_table $lbl (result T)
    //     (catch $tag $target)
    //     (catch_ref $tag $target)
    //     (catch_all $target)
    //     (catch_all_ref $target)
    //     body-instrs...)
    // The catch clauses are syntactic immediates that appear before the
    // body; they get parsed into TableCatch[] and stashed on the
    // TryTableExpr. Body-instrs run inside the protected region.
    if (tt === TokenType.TryTable) {
      const label = this.parseBindVarOpt();
      const blockType = this.parseBlockType();
      const params = this.takeEntryParams(ctx, blockType, loc);
      const catches: TableCatch[] = [];
      while (this.peek() === TokenType.Lpar && isCatchKeyword(this.peek(1))) {
        const c = this.parseTryTableCatch();
        if (c !== null) catches.push(c);
      }
      const bodyCtx = newCtx();
      this.enterLabel(label, blockType, false);
      (yield this.parseInstrListSteps(bodyCtx)) as Result;
      this.leaveLabel();
      flushStack(bodyCtx);
      this.expect(TokenType.Rpar);
      const node: TryTableExpr = this.written({
        kind: 'try_table',
        label,
        ...this.headerOf(blockType),
        ...(params ? { params } : {}),
        body: region(bodyCtx.stmts, loc),
        catches,
        loc,
      }, 1);
      this.pushCarrier(ctx, node, loc, blockType);
      return Result.Ok;
    }

    // Try (legacy EH proposal). Folded syntax:
    //   (try $label (result T)?
    //     (do body...)
    //     (catch $tag handler...)*
    //     (catch_all handler...)?
    //     (delegate $target)?)
    // The legacy proposal is superseded by `try_table`, but wasic still
    // emits this shape for every TypeScript try/catch/throw. We build a
    // real TryExpr (body + catch handlers + optional delegate) so the
    // binary writer emits the try/catch/catch_all/delegate/end opcode
    // edges. The handler dispatch is what the WASM runtime needs: each
    // `(catch $tag ...)` edge pushes the tag's params onto the operand
    // stack at entry, so the handler's leading `local.set`s consume them.
    // Earlier code coerced this to a plain block, dropping the dispatch
    // edges and producing binaries V8 rejected ("not enough arguments on
    // the stack for local.set").
    if (tt === TokenType.Try) {
      const label = this.parseBindVarOpt();
      const blockType = this.parseBlockType();
      const params = this.takeEntryParams(ctx, blockType, loc);
      const bodyCtx = newCtx();
      const catches: Catch[] = [];
      let delegate: Var | undefined;
      // The try's label covers its body and handlers; `delegate`'s target is
      // read with `parseVar`, which never consults the label stack.
      this.enterLabel(label, blockType, false);
      // The clause STRUCTURE is checked here, as upstream wabt's parser checks
      // it: one `(do …)` first, then any number of `(catch …)`, at most one
      // `(catch_all …)`, or a `(delegate …)` instead of the handlers. Nothing
      // checked it before, so `(try (do) (do) (catch_all))` and
      // `(try (catch_all))` — no `do` at all — assembled into modules that RUN
      // (reported by the wasmtk team, 2026-09-19).
      //
      // ⚠️ A `catch` AFTER `catch_all` is deliberately NOT a parse error: wabt
      // accepts that text and the engine rejects the module, so it is invalid,
      // not malformed. The validator is the place for it (recorded as open).
      let sawDo = false;
      let sawCatchAll = false;
      let sawDelegate = false;
      while (this.peek() === TokenType.Lpar && isTryLegacySubBlock(this.peek(1))) {
        const subLoc = this.loc();
        this.drop(); // consume '('
        const sub = this.consume(); // do / catch / catch_all / delegate
        if (sub.tokenType !== TokenType.Do && !sawDo) {
          this.error(subLoc, 'expected (do ...) as the first clause of try');
          sawDo = true; // report once, then read the rest
        }
        if (sub.tokenType !== TokenType.Do && sawDelegate) {
          this.error(subLoc, 'delegate must be the last clause of try');
        }
        if (sub.tokenType === TokenType.Do) {
          if (sawDo) this.error(subLoc, 'multiple do clauses not allowed');
          sawDo = true;
          (yield this.parseInstrListSteps(bodyCtx)) as Result;
        } else if (sub.tokenType === TokenType.Catch) {
          // `(catch $tag handler...)` — tag-typed handler.
          const tag = this.parseVar() ?? varIndex(0);
          const handler: Expr[] = [];
          yield this.parseInstrListIntoSteps(handler);
          catches.push({ loc: subLoc, tag, isRef: false, body: region(handler, subLoc) });
        } else if (sub.tokenType === TokenType.CatchAll) {
          // `(catch_all handler...)` — matches any tag, no params.
          if (sawCatchAll) this.error(subLoc, 'multiple catch_all clauses not allowed');
          sawCatchAll = true;
          const handler: Expr[] = [];
          yield this.parseInstrListIntoSteps(handler);
          catches.push({ loc: subLoc, isRef: false, body: region(handler, subLoc) });
        } else {
          // `(delegate $target)` — re-raise to an outer try; no body.
          if (catches.length > 0) this.error(subLoc, 'delegate cannot follow a catch clause');
          if (sawDelegate) this.error(subLoc, 'multiple delegate clauses not allowed');
          sawDelegate = true;
          delegate = this.parseVar() ?? varIndex(0);
          this.expect(TokenType.Rpar);
          continue;
        }
        this.expect(TokenType.Rpar);
      }
      // 🔧 A body with NO `(do …)` wrapper used to be accepted here, on the
      // reading that the remaining instructions are the protected body. Upstream
      // rejects that text ("unexpected token nop, expected ("), and accepting it
      // let `(try (catch_all))` assemble into a module engines then ACCEPT —
      // malformed text that runs. `do` is mandatory.
      if (!sawDo) this.error(loc, 'expected (do ...) as the first clause of try');
      this.leaveLabel();
      flushStack(bodyCtx);
      this.expect(TokenType.Rpar);
      const node: TryExpr = delegate === undefined
        ? {
          kind: 'try',
          label,
          ...this.headerOf(blockType),
          ...(params ? { params } : {}),
          body: region(bodyCtx.stmts, loc),
          catches,
          loc,
        }
        : {
          kind: 'try',
          label,
          ...this.headerOf(blockType),
          ...(params ? { params } : {}),
          body: region(bodyCtx.stmts, loc),
          catches,
          delegate,
          loc,
        };
      this.written(node, 1);
      this.pushCarrier(ctx, node, loc, blockType);
      return Result.Ok;
    }

    this.error(loc, 'unexpected block instr');
    return Result.Error;
  }

  /**
   * Parse one `(catch ...)` / `(catch_ref ...)` / `(catch_all ...)` /
   * `(catch_all_ref ...)` clause inside a `try_table`. Caller must have
   * already verified that the lookahead is `( catch_kw ...`.
   *
   *   catch / catch_ref : (catch $tag $target)
   *   catch_all / catch_all_ref : (catch_all $target)
   *
   * Per the EH proposal, `_ref` variants pass an exnref to the target
   * label; non-ref variants pass only the tag's parameter values.
   */
  private parseTryTableCatch(): TableCatch | null {
    const catchLoc = this.loc();
    if (this.expect(TokenType.Lpar) !== Result.Ok) return null;
    const kindTok = this.peek();
    if (
      kindTok !== TokenType.Catch && kindTok !== TokenType.CatchRef &&
      kindTok !== TokenType.CatchAll && kindTok !== TokenType.CatchAllRef
    ) {
      this.error(catchLoc, 'expected catch / catch_ref / catch_all / catch_all_ref');
      return null;
    }
    this.drop(); // consume the catch keyword
    const isRef = kindTok === TokenType.CatchRef || kindTok === TokenType.CatchAllRef;
    let tag: Var | undefined;
    if (kindTok === TokenType.Catch || kindTok === TokenType.CatchRef) {
      const tv = this.parseVar();
      if (tv === null) {
        this.error(catchLoc, 'expected tag reference after catch / catch_ref');
        return null;
      }
      tag = tv;
    }
    const target = this.parseVar();
    if (target === null) {
      this.error(catchLoc, 'expected target label reference in catch clause');
      return null;
    }
    this.expect(TokenType.Rpar);
    // `exactOptionalPropertyTypes`: a catch_all clause OMITS the tag key.
    return tag !== undefined
      ? { tag, target, isRef, loc: catchLoc }
      : { target, isRef, loc: catchLoc };
  }

  // -------------------------------------------------------------------------
  // Linear instruction parsing
  // -------------------------------------------------------------------------

  /**
   * Consume the OPTIONAL label a linear `end` or `else` may repeat, and check
   * that it MATCHES the one the block opened with.
   *
   * `block $a … end $l` is malformed, and so is `block … end $l` on an
   * unlabelled block. Both were `if (peek() === Var) this.drop()` — the
   * closing label was thrown away unread, so a typo'd or copy-pasted label
   * silently named a different block and the module still compiled.
   */
  private matchClosingLabel(label: string): void {
    if (this.peek() !== TokenType.Var) return;
    const tok = this.consume() as StringToken;
    const written = this.varTokenText(tok);
    if (written !== label) {
      this.error(
        tok.loc,
        `mismatching label: ${
          label === '' ? 'the block is unlabelled' : `expected ${label}`
        }, got ${written}`,
      );
    }
  }

  private *parseLinearBlockInstrSteps(ctx: ExprCtx): ParseSteps<Result> {
    const loc = this.loc();
    const tt = this.peek();
    this.drop();

    if (tt === TokenType.Block || tt === TokenType.Loop) {
      const label = this.parseBindVarOpt();
      const blockType = this.parseBlockType();
      const params = this.takeEntryParams(ctx, blockType, loc);
      const bodyCtx = newCtx();
      this.enterLabel(label, blockType, tt === TokenType.Loop);
      (yield this.parseInstrListSteps(bodyCtx)) as Result;
      this.leaveLabel();
      this.expect(TokenType.End);
      this.matchClosingLabel(label);
      flushStack(bodyCtx);
      const node: BlockExpr | LoopExpr = tt === TokenType.Block
        ? {
          kind: 'block',
          label,
          ...this.headerOf(blockType),
          ...(params ? { params } : {}),
          children: bodyCtx.stmts,
          loc,
        }
        : {
          kind: 'loop',
          label,
          ...this.headerOf(blockType),
          ...(params ? { params } : {}),
          body: region(bodyCtx.stmts, loc),
          loc,
        };
      this.written(node, BARE);
      this.pushCarrier(ctx, node, loc, blockType);
      return Result.Ok;
    }

    if (tt === TokenType.If) {
      const label = this.parseBindVarOpt();
      const blockType = this.parseBlockType();
      const cond = ctx.stack.pop();
      // The entry values sit BENEATH the condition.
      const params = this.takeEntryParams(ctx, blockType, loc);

      const ifTrue: Expr[] = [];
      const then_Ctx = newCtx();
      this.enterLabel(label, blockType, false);
      (yield this.parseInstrListSteps(then_Ctx)) as Result;

      const ifFalse: Expr[] = [];
      if (this.match(TokenType.Else)) {
        this.matchClosingLabel(label);
        flushStack(then_Ctx);
        pushAll(ifTrue, then_Ctx.stmts);
        const else_Ctx = newCtx();
        (yield this.parseInstrListSteps(else_Ctx)) as Result;
        flushStack(else_Ctx);
        pushAll(ifFalse, else_Ctx.stmts);
      } else {
        flushStack(then_Ctx);
        pushAll(ifTrue, then_Ctx.stmts);
      }
      this.leaveLabel();

      this.expect(TokenType.End);
      this.matchClosingLabel(label);

      const condExpr2: Expr = cond ?? operandPlaceholder(loc);
      const node: IfExpr = {
        kind: 'if',
        label,
        ...this.headerOf(blockType),
        ...(params ? { params } : {}),
        condition: condExpr2,
        ifTrue: region(ifTrue, loc),
        // Text cannot tell an empty `else` from none, and upstream wat2wasm writes
        // neither (W1) — so an empty one is NO else. Only a binary spells it.
        ifFalse: ifFalse.length === 0 ? null : region(ifFalse, loc),
        loc,
      };
      this.written(node, BARE);
      this.pushCarrier(ctx, node, loc, blockType);
      return Result.Ok;
    }

    // Try (legacy EH proposal), linear form:
    //   try $label (result T)?
    //     body...
    //   catch $tag handler... | catch_all handler... | delegate $target
    //   end
    // Builds a real TryExpr so the binary writer emits the catch/catch_all/
    // delegate/end opcode edges. See the folded-form branch above for why
    // the dispatch edges matter (the catch edge pushes the tag's params
    // onto the stack for the handler's leading local.sets to consume).
    if (tt === TokenType.Try) {
      const label = this.parseBindVarOpt();
      const blockType = this.parseBlockType();
      const params = this.takeEntryParams(ctx, blockType, loc);
      const bodyCtx = newCtx();
      this.enterLabel(label, blockType, false);
      (yield this.parseInstrListSteps(bodyCtx)) as Result;
      flushStack(bodyCtx);
      const catches: Catch[] = [];
      let delegate: Var | undefined;
      // The same clause rules as the folded form: at most one `catch_all`, and a
      // `delegate` in place of the handlers rather than after them (upstream:
      // "multiple catch_all clauses not allowed"; "unexpected token delegate,
      // expected end"). A `catch` after `catch_all` is invalid, not malformed.
      let sawCatchAll = false;
      while (this.peek() === TokenType.Catch || this.peek() === TokenType.CatchAll) {
        const cLoc = this.loc();
        const isCatch = this.peek() === TokenType.Catch;
        this.drop(); // consume catch / catch_all keyword
        const handler: Expr[] = [];
        if (isCatch) {
          const tag = this.parseVar() ?? varIndex(0);
          yield this.parseInstrListIntoSteps(handler);
          catches.push({ loc: cLoc, tag, isRef: false, body: region(handler, cLoc) });
        } else {
          if (sawCatchAll) this.error(cLoc, 'multiple catch_all clauses not allowed');
          sawCatchAll = true;
          yield this.parseInstrListIntoSteps(handler);
          catches.push({ loc: cLoc, isRef: false, body: region(handler, cLoc) });
        }
      }
      this.leaveLabel();
      if (this.peek() === TokenType.Delegate) {
        if (catches.length > 0) this.error(this.loc(), 'delegate cannot follow a catch clause');
        this.drop();
        delegate = this.parseVar() ?? varIndex(0);
      } else {
        this.expect(TokenType.End);
        this.matchClosingLabel(label);
      }
      const node: TryExpr = delegate === undefined
        ? {
          kind: 'try',
          label,
          ...this.headerOf(blockType),
          ...(params ? { params } : {}),
          body: region(bodyCtx.stmts, loc),
          catches,
          loc,
        }
        : {
          kind: 'try',
          label,
          ...this.headerOf(blockType),
          ...(params ? { params } : {}),
          body: region(bodyCtx.stmts, loc),
          catches,
          delegate,
          loc,
        };
      this.written(node, BARE);
      this.pushCarrier(ctx, node, loc, blockType);
      return Result.Ok;
    }

    // TryTable, linear form:
    //   try_table $lbl (result T)? (catch $tag $target)* … body… end $lbl?
    //
    // The catch clauses are parenthesised IMMEDIATES and come before the
    // body, exactly as in the folded form — so this reads them with the same
    // `parseTryTableCatch`, and the two forms cannot drift apart.
    //
    // This used to skip the clauses AND the body to the matching `end`, and
    // build a plain `BlockExpr`. `parseInstrList` stops at the first
    // `(catch …)` because a catch clause is not an instruction, so the body
    // came out EMPTY and every catch edge was lost. Since our own `wasm2wat`
    // emits linear form, that made a round trip silently gut any module using
    // `try_table`: V8 rejected the result with "expected 1 elements on the
    // stack for fallthru, found 0" — the block's declared result had nothing
    // left to produce it (T10.6).
    if (tt === TokenType.TryTable) {
      const label = this.parseBindVarOpt();
      const blockType = this.parseBlockType();
      const params = this.takeEntryParams(ctx, blockType, loc);
      const catches: TableCatch[] = [];
      while (this.peek() === TokenType.Lpar && isCatchKeyword(this.peek(1))) {
        const c = this.parseTryTableCatch();
        if (c !== null) catches.push(c);
      }
      const bodyCtx = newCtx();
      this.enterLabel(label, blockType, false);
      (yield this.parseInstrListSteps(bodyCtx)) as Result;
      this.leaveLabel();
      flushStack(bodyCtx);
      this.expect(TokenType.End);
      this.matchClosingLabel(label);
      const node: TryTableExpr = {
        kind: 'try_table',
        label,
        ...this.headerOf(blockType),
        ...(params ? { params } : {}),
        body: region(bodyCtx.stmts, loc),
        catches,
        loc,
      };
      this.written(node, BARE);
      this.pushCarrier(ctx, node, loc, blockType);
      return Result.Ok;
    }

    this.error(loc, 'unexpected block instr');
    return Result.Error;
  }

  private parseLinearPlainInstr(ctx: ExprCtx): Result {
    const loc = this.loc();
    const tok = this.consume();
    const tt = tok.tokenType;
    // `varArityForTok` resolves `call` against the callee's signature; the
    // -1 fallback (arity genuinely unknown) keeps the old drain.
    const nInputs = this.varArityForTok(tok);

    let operands: Expr[];
    if (nInputs === -1) {
      // variable arity — consume all stack items
      operands = [...ctx.stack];
      ctx.stack.length = 0;
    } else {
      operands = popN(ctx, nInputs, loc, KEEPS_CARRIED.has(tt) ? this.pad : this.missing);
    }

    const expr = this.buildPlainExpr(tok, loc, operands);
    if (expr === null) return Result.Error;
    this.written(expr, BARE);
    this.lastInstr = expr;

    if (this.producesValue(tt, expr)) {
      this.pushProduced(ctx, expr, loc);
    } else {
      pushStmt(ctx, expr);
    }
    return Result.Ok;
  }

  // -------------------------------------------------------------------------
  // Build plain expression from token + operands
  // -------------------------------------------------------------------------

  private buildPlainExpr(tok: Token, loc: Location, operands: Expr[]): Expr | null {
    const tt = tok.tokenType;
    const op0 = (): Expr => operands[0] ?? operandPlaceholder(loc);
    const op1 = (): Expr => operands[1] ?? operandPlaceholder(loc);
    const op2 = (): Expr => operands[2] ?? operandPlaceholder(loc);
    const op3 = (): Expr => operands[3] ?? operandPlaceholder(loc);
    const op4 = (): Expr => operands[4] ?? operandPlaceholder(loc);

    switch (tt) {
      case TokenType.Unreachable:
        return { kind: 'unreachable', loc } as UnreachableExpr;
      case TokenType.Nop:
        return { kind: 'nop', loc } as NopExpr;
      case TokenType.Drop:
        return { kind: 'drop', value: op0(), loc } as DropExpr;
      case TokenType.Select: {
        // `select (result i32) (result)` — several result GROUPS, any of them
        // empty. Matching only one group left the rest unconsumed.
        const resultType: ValueType[] = [];
        while (this.matchLpar(TokenType.Result)) {
          while (this.peek() !== TokenType.Rpar && this.peek() !== TokenType.Eof) {
            const before = this.pos;
            const t = this.parseValueType();
            if (t !== null) resultType.push(t);
            if (this.noProgress(before, 'select result list')) break;
          }
          this.expect(TokenType.Rpar);
        }
        return {
          kind: 'select',
          val1: op0(),
          val2: op1(),
          condition: op2(),
          resultType,
          nodeId: this.fid({ selectResultType: resultType }),
          loc,
        } as SelectExpr;
      }
      case TokenType.Return:
        // `return` is variable-arity (instrInputCount = -1), so `operands`
        // is the entire stack at this point. For a multi-value function
        // (`(func (result i32 i32) ...)`) all stack values become return
        // values; capturing only operands[0] silently dropped the rest and
        // produced binaries that V8 rejected as missing operands.
        return {
          kind: 'return',
          values: carried(operands, this.labels[0]?.arity, loc, this.pad),
          loc,
        } as ReturnExpr;
      case TokenType.Br: {
        const v = this.parseVar();
        if (v === null) return null;
        // `br` is variable-arity: every operand is a carried value, in stack
        // order. Keeping only operands[0] dropped the rest for a multi-value
        // target — the same defect ReturnExpr.values fixed.
        return {
          kind: 'br',
          target: v,
          values: carried(operands, this.branchArity(v), loc, this.pad),
          loc,
        } as BrExpr;
      }
      case TokenType.BrIf: {
        const v = this.parseVar();
        if (v === null) return null;
        // Stack order for `br_if` is `[value?] [cond]` — the i32 condition is
        // the TOP operand and the optional branch value (present only when the
        // target label carries a result) sits below it. The earlier code read
        // `cond` from the bottom (operands[0]) and `value` from the top
        // (operands[1]), swapping them: the encoder emitted `value; cond`
        // built from the wrong exprs, so `(br_if $l (local.get 0) (i32.const 1))`
        // branched with the condition instead of the value (and, with code
        // after the branch, produced a stack V8 rejected). `cond` is always
        // the last operand; `value` the one before it, when there is one.
        // In the linear form `operands` is padded to nInputs=2 with a leading
        // PLACEHOLDER (`pop`) when no value is on the stack, so a placeholder in
        // the value slot means "no carried value".
        const cond = operands[operands.length - 1] ??
          operandPlaceholder(loc);
        // Everything below cond is a carried value, in stack order — a
        // multi-value target takes several. The padding placeholder drops out.
        //
        // 🔧 This filtered `'nop'`: the padding WAS a nop until S5
        // (`66e3f0047`) made the placeholder a `pop`, and from then on every
        // value-less `br_if` in linear text carried a phantom value. Its bytes
        // were right (a `pop` is written as nothing), so no gate saw it; the
        // bridge typed each such `br_if` by that value instead of `none`.
        // Where the target's arity is known (post-M8 fix 5) there is no
        // padding to drop: every slot below the condition is a carried value,
        // and one from outside the region (a block parameter) stays, as a
        // `pop`. The filter is only the unknown-arity fallback's.
        const arity = this.branchArity(v);
        const values = arity === undefined
          ? operands.slice(0, -1).filter((e) => e.kind !== 'pop')
          : carried(operands.slice(0, -1), arity, loc, this.pad);
        return { kind: 'br', target: v, condition: cond, values, loc } as BrExpr;
      }
      case TokenType.BrOnNull:
      case TokenType.BrOnNonNull: {
        const v = this.parseVar();
        if (v === null) return null;
        // Stack order is `[t*] [ref]` — the tested ref is the TOP operand and
        // any values the target carries sit BELOW it, exactly as for `br_if`.
        // Taking op0() read the bottom operand as the ref, so
        // `(br_on_null $l (local.get $n) (local.get $r))` tested $n and
        // dropped $r entirely. Where the target's arity is unknown the padding
        // placeholder is not a carried value, so it drops out (the filter read
        // `'nop'` after S5 — see `br_if`).
        const ref = operands[operands.length - 1] ?? operandPlaceholder(loc);
        // With the target's arity known, the carried values are exactly the
        // slots below the ref: all of the target's for br_on_null, all but
        // its last (the ref itself) for br_on_non_null — see `br_if`.
        const arity = this.branchArity(v);
        const values = arity === undefined
          ? operands.slice(0, -1).filter((x) => x.kind !== 'pop')
          : carried(
            operands.slice(0, -1),
            tt === TokenType.BrOnNonNull ? Math.max(arity - 1, 0) : arity,
            loc,
            this.pad,
          );
        return {
          kind: 'br_on',
          opcode: tt === TokenType.BrOnNull ? BrOnOp.Null : BrOnOp.NonNull,
          target: v,
          ref,
          values,
          loc,
        } as BrOnExpr;
      }
      case TokenType.BrOnCast:
      case TokenType.BrOnCastFail: {
        // `br_on_cast $l rt1 rt2` — a label followed by TWO reference types,
        // parsed with the same helper ref.cast / ref.test use, so both the
        // parenthesized `(ref null $T)` and the abbreviated `anyref` spelling
        // work here too.
        const v = this.parseVar();
        if (v === null) return null;
        const from = this.parseRefImmediate();
        if (from === null) return null;
        const to = this.parseRefImmediate();
        if (to === null) return null;
        // The ref is the LAST operand; a folded form may hand over values
        // carried to the label ahead of it. Taking op0() made the first of
        // those the ref and DROPPED the real one: `(br_on_cast_fail 1 … (i32.const
        // 42) (local.get 0))` wrote no `local.get` at all.
        const n = operands.length;
        return {
          kind: 'br_on',
          opcode: tt === TokenType.BrOnCastFail ? BrOnOp.CastFail : BrOnOp.Cast,
          target: v,
          from,
          to,
          ref: n >= 1 ? operands[n - 1]! : op0(),
          values: n > 1 ? operands.slice(0, n - 1) : [],
          loc,
        } as BrOnExpr;
      }
      case TokenType.BrOnCastDescEq:
      case TokenType.BrOnCastDescEqFail: {
        // As br_on_cast, with the descriptor above the ref.
        const v = this.parseVar();
        if (v === null) return null;
        const from = this.parseRefImmediate();
        if (from === null) return null;
        const to = this.parseRefImmediate();
        if (to === null) return null;
        // The ref and the descriptor are the LAST two operands; a folded form
        // may hand over values carried to the label ahead of them.
        const n = operands.length;
        return {
          kind: 'br_on',
          opcode: tt === TokenType.BrOnCastDescEqFail ? BrOnOp.CastDescEqFail : BrOnOp.CastDescEq,
          target: v,
          from,
          to,
          ref: n >= 2 ? operands[n - 2]! : op0(),
          desc: n >= 2 ? operands[n - 1]! : op1(),
          values: n > 2 ? operands.slice(0, n - 2) : [],
          loc,
        } as BrOnExpr;
      }
      case TokenType.BrTable: {
        const targets: Var[] = [];
        while (this.peekMatchVar()) {
          const v = this.parseVar();
          if (v !== null) targets.push(v);
        }
        const defaultTarget = targets.pop() ?? varIndex(0);
        // The INDEX is the top operand; anything below it is carried to the
        // target. Taking op0() as the index put a carried value there and
        // dropped the real index whenever the folded form supplied both.
        const idx = operands.length > 0 ? operands[operands.length - 1]! : op0();
        // Every operand below the index is kept (post-M8 fix 6): a `'nop'`
        // filter here once dropped a real `(nop)` child from the module. Since
        // fix 9 linear text pops the default target's values too (see
        // `branchInputCount`), and one the region does not hold is a `pop`,
        // as for `br`.
        const values = carried(
          operands.slice(0, -1),
          this.branchArity(defaultTarget),
          loc,
          this.pad,
        );
        return {
          kind: 'br_table',
          targets,
          defaultTarget,
          condition: idx,
          values,
          loc,
        } as BrTableExpr;
      }
      case TokenType.Call: {
        const v = this.parseVar();
        if (v === null) return null;
        return { kind: 'call', func: v, operands, loc } as CallExpr;
      }
      case TokenType.CallIndirect: {
        const tableVar = this.parseVarOpt(varIndex(0));
        const typeVar = this.parseTypeUseOpt();
        const { sig, bindings } = this.parseFuncSignature();
        // A param in a `call_indirect` type use may not be NAMED: there is no
        // body for the name to scope over. `parseFuncSignature` allows names
        // because a real `(func (param $x i32) …)` needs them.
        if (bindings.size > 0) {
          this.error(loc, 'unexpected token: a param in a type use may not be named');
        }
        if (typeVar !== null && (sig.params.length > 0 || sig.results.length > 0)) {
          this.pendingTypeUses.push({ typeVar, sig, loc });
        }
        const callee = operands[operands.length - 1] ?? operandPlaceholder(loc);
        const args = operands.slice(0, -1);
        // `call_indirect (param i32)` names its signature inline instead of
        // with a `(type …)`. That inline signature DEFINES a type entry, but
        // it cannot be interned here without pushing explicit `(type …)`
        // fields off the low indices — so it is deferred to synthesizeTypes.
        // Before this, `typeVar` silently stayed at index 0 and the call was
        // encoded against whatever type happened to be first.
        return {
          kind: 'call_indirect',
          // How the type was named is TEXT form, and lives in the table. An
          // inline signature has no `typeVar` until its type is interned.
          nodeId: this.fid({ typeUse: (typeVar === null ? 'inline' : 'resolved') as TypeUse, sig }),
          table: tableVar,
          sig,
          ...(typeVar !== null ? { typeVar } : {}),
          operands: args,
          callee,
          loc,
        } as CallIndirectExpr;
      }
      case TokenType.CallRef: {
        const v = this.parseVar();
        if (v === null) return null;
        const callee = operands[operands.length - 1] ?? operandPlaceholder(loc);
        const args = operands.slice(0, -1);
        return { kind: 'call_ref', sigType: v, operands: args, callee, loc } as CallRefExpr;
      }
      case TokenType.ReturnCall: {
        const v = this.parseVar();
        if (v === null) return null;
        return { kind: 'call', isReturn: true, func: v, operands, loc } as CallExpr;
      }
      case TokenType.ReturnCallIndirect: {
        const tableVar = this.parseVarOpt(varIndex(0));
        const typeVar = this.parseTypeUseOpt();
        const { sig, bindings } = this.parseFuncSignature();
        // A param in a `call_indirect` type use may not be NAMED: there is no
        // body for the name to scope over. `parseFuncSignature` allows names
        // because a real `(func (param $x i32) …)` needs them.
        if (bindings.size > 0) {
          this.error(loc, 'unexpected token: a param in a type use may not be named');
        }
        if (typeVar !== null && (sig.params.length > 0 || sig.results.length > 0)) {
          this.pendingTypeUses.push({ typeVar, sig, loc });
        }
        const callee = operands[operands.length - 1] ?? operandPlaceholder(loc);
        const args = operands.slice(0, -1);
        // `call_indirect (param i32)` names its signature inline instead of
        // with a `(type …)`. That inline signature DEFINES a type entry, but
        // it cannot be interned here without pushing explicit `(type …)`
        // fields off the low indices — so it is deferred to synthesizeTypes.
        // Before this, `typeVar` silently stayed at index 0 and the call was
        // encoded against whatever type happened to be first.
        return {
          kind: 'call_indirect',
          isReturn: true,
          nodeId: this.fid({ typeUse: (typeVar === null ? 'inline' : 'resolved') as TypeUse, sig }),
          sig,
          ...(typeVar !== null ? { typeVar } : {}),
          table: tableVar,
          operands: args,
          callee,
          loc,
        } as CallIndirectExpr;
      }
      case TokenType.ReturnCallRef: {
        const v = this.parseVar();
        if (v === null) return null;
        const callee = operands[operands.length - 1] ?? operandPlaceholder(loc);
        const args = operands.slice(0, -1);
        return {
          kind: 'call_ref',
          isReturn: true,
          sigType: v,
          operands: args,
          callee,
          loc,
        } as CallRefExpr;
      }
      case TokenType.LocalGet: {
        const v = this.parseVar();
        if (v === null) return null;
        return { kind: 'local.get', var: this.resolveLocal(v), loc } as LocalGetExpr;
      }
      case TokenType.LocalSet: {
        const v = this.parseVar();
        if (v === null) return null;
        return { kind: 'local.set', var: this.resolveLocal(v), value: op0(), loc } as LocalSetExpr;
      }
      case TokenType.LocalTee: {
        const v = this.parseVar();
        if (v === null) return null;
        return { kind: 'local.tee', var: this.resolveLocal(v), value: op0(), loc } as LocalTeeExpr;
      }
      case TokenType.GlobalGet: {
        const v = this.parseVar();
        if (v === null) return null;
        return { kind: 'global.get', var: v, loc } as GlobalGetExpr;
      }
      case TokenType.GlobalSet: {
        const v = this.parseVar();
        if (v === null) return null;
        return { kind: 'global.set', var: v, value: op0(), loc } as GlobalSetExpr;
      }

      case TokenType.Const: {
        const c = this.parseConst((tok as OpcodeToken).opcode);
        if (c === null) return null;
        return { kind: 'const', value: c, loc } as ConstExpr;
      }

      case TokenType.Load: {
        const op = (tok as OpcodeToken).opcode;
        const memidx = this.parseMemidxOpt(loc);
        const offset = this.parseOffsetOpt();
        const align = this.parseAlignOpt(op);
        // The extending, splat and zero SIMD loads are `simd.load` — the one
        // rule every front end asks (`SIMD_LOAD_OPCODES`).
        if (isSimdLoadOpcode(op)) {
          return {
            kind: 'simd.load',
            opcode: op,
            memidx,
            offset,
            align,
            address: op0(),
            loc,
          } as LoadSplatExpr;
        }
        return {
          kind: 'load',
          opcode: op,
          memidx,
          offset,
          align,
          address: op0(),
          loc,
        } as LoadExpr;
      }
      case TokenType.Store: {
        const op = (tok as OpcodeToken).opcode;
        const memidx = this.parseMemidxOpt(loc);
        const offset = this.parseOffsetOpt();
        const align = this.parseAlignOpt(op);
        return {
          kind: 'store',
          opcode: op,
          memidx,
          offset,
          align,
          address: op0(),
          value: op1(),
          loc,
        } as StoreExpr;
      }

      case TokenType.MemorySize: {
        const memidx = this.parseMemidxOpt(loc);
        return { kind: 'memory.size', memidx, loc } as MemorySizeExpr;
      }
      case TokenType.MemoryGrow: {
        const memidx = this.parseMemidxOpt(loc);
        return { kind: 'memory.grow', memidx, delta: op0(), loc } as MemoryGrowExpr;
      }
      case TokenType.MemoryCopy: {
        const destMemidx = this.parseMemidxOpt(loc);
        const srcMemidx = this.parseMemidxOpt(loc);
        return {
          kind: 'memory.copy',
          destMemidx,
          srcMemidx,
          dest: op0(),
          source: op1(),
          size: op2(),
          loc,
        } as MemoryCopyExpr;
      }
      case TokenType.MemoryFill: {
        const memidx = this.parseMemidxOpt(loc);
        return {
          kind: 'memory.fill',
          memidx,
          dest: op0(),
          value: op1(),
          size: op2(),
          loc,
        } as MemoryFillExpr;
      }
      case TokenType.MemoryInit: {
        // Two spellings, and the one-var form names the DATA segment:
        //   memory.init $dataidx
        //   memory.init $memidx $dataidx
        // Parse segment-first and SWAP when a second var appears — the same
        // shape as table.init. The parenthesized `(memory $m) $data` form
        // puts the memory first and needs no swap.
        let segment: Var;
        let memidx: Var;
        if (this.peek() === TokenType.Lpar && this.peek(1) === TokenType.Memory) {
          memidx = this.parseMemidxOpt(loc);
          segment = this.parseVar() ?? varIndex(0);
        } else {
          segment = this.parseVarOpt(varIndex(0));
          memidx = varIndex(0);
          if (this.peekMatchVar()) {
            memidx = this.parseVarOpt(varIndex(0));
            [segment, memidx] = [memidx, segment];
          }
        }
        return {
          kind: 'memory.init',
          segment,
          memidx,
          dest: op0(),
          source: op1(),
          size: op2(),
          loc,
        } as MemoryInitExpr;
      }
      case TokenType.DataDrop: {
        const v = this.parseVar() ?? varIndex(0);
        return { kind: 'data.drop', segment: v, loc } as DataDropExpr;
      }

      // Every `table.*` table index is OPTIONAL and defaults to table 0.
      // These used to call parseVar() unconditionally, which REPORTS an error
      // when the next token isn't a var — so the bare spellings the testsuite
      // uses throughout (`table.size`, `(table.fill (i32.const 0) …)`) all
      // failed even though the `?? varIndex(0)` fallback produced the right
      // index.
      case TokenType.TableGet: {
        const v = this.parseVarOpt(varIndex(0));
        return { kind: 'table.get', table: v, index: op0(), loc } as TableGetExpr;
      }
      case TokenType.TableSet: {
        const v = this.parseVarOpt(varIndex(0));
        return { kind: 'table.set', table: v, index: op0(), value: op1(), loc } as TableSetExpr;
      }
      case TokenType.TableGrow: {
        const v = this.parseVarOpt(varIndex(0));
        return {
          kind: 'table.grow',
          table: v,
          value: op0(),
          delta: op1(),
          loc,
        } as TableGrowExpr;
      }
      case TokenType.TableSize: {
        const v = this.parseVarOpt(varIndex(0));
        return { kind: 'table.size', table: v, loc } as TableSizeExpr;
      }
      case TokenType.TableFill: {
        const v = this.parseVarOpt(varIndex(0));
        return {
          kind: 'table.fill',
          table: v,
          dest: op0(),
          value: op1(),
          size: op2(),
          loc,
        } as TableFillExpr;
      }
      case TokenType.TableCopy: {
        const dst = this.parseVarOpt(varIndex(0));
        const src = this.parseVarOpt(varIndex(0));
        return {
          kind: 'table.copy',
          destTable: dst,
          sourceTable: src,
          dest: op0(),
          source: op1(),
          size: op2(),
          loc,
        } as TableCopyExpr;
      }
      case TokenType.TableInit: {
        // Two spellings, and the one-var form names the ELEM segment:
        //   table.init $elemidx
        //   table.init $tableidx $elemidx
        // So parse segment-first and SWAP when a second var appears. The
        // earlier code read segment then table with no swap, silently
        // transposing the two indices for every two-var `table.init`.
        let segment = this.parseVarOpt(varIndex(0));
        let table = varIndex(0);
        if (this.peekMatchVar()) {
          table = this.parseVarOpt(varIndex(0));
          [segment, table] = [table, segment];
        }
        return {
          kind: 'table.init',
          segment,
          table,
          dest: op0(),
          source: op1(),
          size: op2(),
          loc,
        } as TableInitExpr;
      }
      case TokenType.ElemDrop: {
        const v = this.parseVar() ?? varIndex(0);
        return { kind: 'elem.drop', segment: v, loc } as ElemDropExpr;
      }

      case TokenType.RefNull: {
        // `refType` is a HEAP type, not a value type: abstract keywords stay
        // as name-vars (the binary writer encodes them as the single negative
        // byte), `$T` resolves to a type index in resolveNames. The earlier
        // code funnelled it through parseValueType + a typeToName() that
        // collapsed everything except funcref/externref/exnref to "funcref",
        // and nothing ever resolved the resulting name-var — so every
        // `ref.null` failed to encode.
        const ht = this.parseHeapTypeVar();
        return { kind: 'ref.null', refType: ht ?? heapAbstract('func'), loc } as RefNullExpr;
      }
      case TokenType.RefIsNull:
        return { kind: 'ref.is_null', value: op0(), loc } as RefIsNullExpr;
      case TokenType.RefFunc: {
        const v = this.parseVar() ?? varIndex(0);
        return { kind: 'ref.func', func: v, loc } as RefFuncExpr;
      }
      case TokenType.RefAsNonNull:
        return { kind: 'ref.as', value: op0(), loc } as RefAsNonNullExpr;
      case TokenType.RefEq:
        return { kind: 'ref.eq', left: op0(), right: op1(), loc } as RefEqExpr;
      case TokenType.RefI31:
        return { kind: 'ref.i31', value: op0(), loc } as RefI31Expr;
      case TokenType.AnyConvertExtern:
        return { kind: 'any.convert_extern', value: op0(), loc } as ExternConvertExpr;
      case TokenType.ExternConvertAny:
        return { kind: 'extern.convert_any', value: op0(), loc } as ExternConvertExpr;
      case TokenType.I31Get: {
        // The lexer routes both `i31.get_s` (opcode 0x1d) and `i31.get_u`
        // (0x1e) to TokenType.I31Get, so the opcode immediate determines
        // the signedness.
        const op = (tok as OpcodeToken).opcode;
        const signed = (op & 0xffff) === GcOpcode.I31GetS;
        return { kind: 'i31.get', i31: op0(), signed, loc } as I31GetExpr;
      }
      case TokenType.StructNew: {
        const typeVar = this.parseVar() ?? varIndex(0);
        return { kind: 'struct.new', typeVar, operands, loc } as StructNewExpr;
      }
      case TokenType.StructNewDefault: {
        const typeVar = this.parseVar() ?? varIndex(0);
        return {
          kind: 'struct.new',
          defaultInit: true,
          operands: [],
          typeVar,
          loc,
        } as StructNewExpr;
      }
      case TokenType.StructNewDesc: {
        // The fields, then the descriptor — the LAST operand.
        const typeVar = this.parseVar() ?? varIndex(0);
        const desc = operands.length > 0 ? operands[operands.length - 1]! : op0();
        return {
          kind: 'struct.new',
          typeVar,
          operands: operands.slice(0, -1),
          desc,
          loc,
        } as StructNewExpr;
      }
      case TokenType.StructNewDefaultDesc: {
        const typeVar = this.parseVar() ?? varIndex(0);
        return {
          kind: 'struct.new',
          defaultInit: true,
          operands: [],
          desc: op0(),
          typeVar,
          loc,
        } as StructNewExpr;
      }
      case TokenType.RefGetDesc: {
        const typeVar = this.parseVar() ?? varIndex(0);
        return { kind: 'ref.get_desc', typeVar, ref: op0(), loc } as RefGetDescExpr;
      }
      case TokenType.StructGet: {
        // Three lexer entries (struct.get / get_s / get_u) all route here;
        // the opcode immediate distinguishes signedness for packed-field reads.
        const op = (tok as OpcodeToken).opcode;
        const byte = op & 0xff;
        const signed = byte === GcOpcode.StructGetS
          ? true
          : byte === GcOpcode.StructGetU
          ? false
          : undefined;
        const typeVar = this.parseVar() ?? varIndex(0);
        const fieldVar = this.parseVar() ?? varIndex(0);
        const node: StructGetExpr = { kind: 'struct.get', typeVar, fieldVar, ref: op0(), loc };
        if (signed !== undefined) (node as { signed?: boolean }).signed = signed;
        return node;
      }
      case TokenType.StructSet: {
        const typeVar = this.parseVar() ?? varIndex(0);
        const fieldVar = this.parseVar() ?? varIndex(0);
        return {
          kind: 'struct.set',
          typeVar,
          fieldVar,
          ref: op0(),
          value: op1(),
          loc,
        } as StructSetExpr;
      }
      case TokenType.ArrayNew: {
        const typeVar = this.parseVar() ?? varIndex(0);
        // Spec stack order: init pushed first, then length; popN returns
        // [oldest, newest] = [init, length]. So op0() is init, op1() is length.
        return {
          kind: 'array.new',
          typeVar,
          init: op0(),
          length: op1(),
          loc,
        } as ArrayNewExpr;
      }
      case TokenType.ArrayNewDefault: {
        const typeVar = this.parseVar() ?? varIndex(0);
        return {
          kind: 'array.new',
          typeVar,
          length: op0(),
          loc,
        } as ArrayNewExpr;
      }
      case TokenType.ArrayNewFixed: {
        // `array.new_fixed $T N elem1 ... elemN` — N is an explicit immediate
        // count, then N inline element expressions. The wabt-ts parser stores
        // the elements in `operands`; the count is recoverable from the array
        // length, so we don't keep N as a separate field.
        const typeVar = this.parseVar() ?? varIndex(0);
        this.parseElementCount();
        return {
          kind: 'array.new_fixed',
          typeVar,
          operands,
          loc,
        } as ArrayNewFixedExpr;
      }
      case TokenType.ArrayNewData: {
        const typeVar = this.parseVar() ?? varIndex(0);
        const dataVar = this.parseVar() ?? varIndex(0);
        return {
          kind: 'array.new_data',
          typeVar,
          dataVar,
          offset: op0(),
          length: op1(),
          loc,
        } as ArrayNewDataExpr;
      }
      case TokenType.ArrayNewElem: {
        const typeVar = this.parseVar() ?? varIndex(0);
        const elemVar = this.parseVar() ?? varIndex(0);
        return {
          kind: 'array.new_elem',
          typeVar,
          elemVar,
          offset: op0(),
          length: op1(),
          loc,
        } as ArrayNewElemExpr;
      }
      case TokenType.ArrayGet: {
        // Three lexer entries (array.get / get_s / get_u) all route here;
        // opcode immediate distinguishes signedness for packed elements.
        const op = (tok as OpcodeToken).opcode;
        const byte = op & 0xff;
        const signed = byte === GcOpcode.ArrayGetS
          ? true
          : byte === GcOpcode.ArrayGetU
          ? false
          : undefined;
        const typeVar = this.parseVar() ?? varIndex(0);
        const node: ArrayGetExpr = {
          kind: 'array.get',
          typeVar,
          ref: op0(),
          index: op1(),
          loc,
        };
        if (signed !== undefined) (node as { signed?: boolean }).signed = signed;
        return node;
      }
      case TokenType.ArraySet: {
        const typeVar = this.parseVar() ?? varIndex(0);
        return {
          kind: 'array.set',
          typeVar,
          ref: op0(),
          index: op1(),
          value: op2(),
          loc,
        } as ArraySetExpr;
      }
      case TokenType.ArrayLen:
        return { kind: 'array.len', ref: op0(), loc } as ArrayLenExpr;
      case TokenType.ArrayFill: {
        const typeVar = this.parseVar() ?? varIndex(0);
        return {
          kind: 'array.fill',
          typeVar,
          ref: op0(),
          offset: op1(),
          value: op2(),
          size: op3(),
          loc,
        } as ArrayFillExpr;
      }
      case TokenType.ArrayCopy: {
        // Two type immediates, DESTINATION first: `array.copy $dst $src`.
        const destTypeVar = this.parseVar() ?? varIndex(0);
        const srcTypeVar = this.parseVar() ?? varIndex(0);
        return {
          kind: 'array.copy',
          destTypeVar,
          srcTypeVar,
          destRef: op0(),
          destOffset: op1(),
          srcRef: op2(),
          srcOffset: op3(),
          size: op4(),
          loc,
        } as ArrayCopyExpr;
      }
      case TokenType.ArrayInitData:
      case TokenType.ArrayInitElem: {
        const typeVar = this.parseVar() ?? varIndex(0);
        const segment = this.parseVar() ?? varIndex(0);
        return {
          kind: tt === TokenType.ArrayInitData ? 'array.init_data' : 'array.init_elem',
          typeVar,
          segment,
          ref: op0(),
          destOffset: op1(),
          srcOffset: op2(),
          size: op3(),
          loc,
        } as ArrayInitSegmentExpr;
      }

      case TokenType.RefTest: {
        const imm = this.parseRefImmediate();
        if (imm === null) return null;
        return {
          kind: 'ref.test',
          heapType: imm.heapType,
          nullable: imm.nullable,
          ref: op0(),
          loc,
        } as RefTestExpr;
      }
      case TokenType.RefCast: {
        const imm = this.parseRefImmediate();
        if (imm === null) return null;
        return {
          kind: 'ref.cast',
          heapType: imm.heapType,
          nullable: imm.nullable,
          ref: op0(),
          loc,
        } as RefCastExpr;
      }
      case TokenType.RefCastDescEq: {
        // `ref.cast_desc_eq rt` — the ref, then the descriptor above it.
        const imm = this.parseRefImmediate();
        if (imm === null) return null;
        return {
          kind: 'ref.cast',
          heapType: imm.heapType,
          nullable: imm.nullable,
          ref: op0(),
          desc: op1(),
          loc,
        } as RefCastExpr;
      }

      case TokenType.Throw: {
        const v = this.parseVar() ?? varIndex(0);
        return { kind: 'throw', tag: v, operands, loc } as ThrowExpr;
      }
      case TokenType.ThrowRef:
        return { kind: 'throw_ref', exnref: op0(), loc } as ThrowRefExpr;
      case TokenType.Rethrow: {
        const v = this.parseVar() ?? varIndex(0);
        return { kind: 'rethrow', target: v, loc } as RethrowExpr;
      }

      case TokenType.Unary: {
        const op = (tok as OpcodeToken).opcode;
        return { kind: 'unary', opcode: op, value: op0(), loc } as UnaryExpr;
      }
      case TokenType.Binary: {
        const op = (tok as OpcodeToken).opcode;
        return { kind: 'binary', opcode: op, left: op0(), right: op1(), loc } as BinaryExpr;
      }
      case TokenType.Compare: {
        const op = (tok as OpcodeToken).opcode;
        return { kind: 'binary', opcode: op, left: op0(), right: op1(), loc } as BinaryExpr;
      }
      case TokenType.Convert: {
        const op = (tok as OpcodeToken).opcode;
        return { kind: 'unary', opcode: op, value: op0(), loc } as UnaryExpr;
      }
      case TokenType.Ternary: {
        const op = (tok as OpcodeToken).opcode;
        return {
          kind: 'simd.ternary',
          opcode: op,
          a: op0(),
          b: op1(),
          c: op2(),
          loc,
        } as TernaryExpr;
      }
      case TokenType.Quaternary: {
        const op = (tok as OpcodeToken).opcode;
        return {
          kind: 'quaternary',
          opcode: op,
          a: op0(),
          b: op1(),
          c: op2(),
          d: op3(),
          loc,
        } as QuaternaryExpr;
      }

      case TokenType.AtomicFence:
        return { kind: 'atomic.fence', consistencyModel: 0, loc } as AtomicFenceExpr;
      case TokenType.AtomicLoad: {
        const op = (tok as OpcodeToken).opcode;
        const memidx = this.parseMemidxOpt(loc);
        const offset = this.parseOffsetOpt();
        const align = this.parseAlignOpt(op);
        return {
          kind: 'atomic.load',
          opcode: op,
          memidx,
          offset,
          align,
          address: op0(),
          loc,
        } as AtomicLoadExpr;
      }
      case TokenType.AtomicStore: {
        const op = (tok as OpcodeToken).opcode;
        const memidx = this.parseMemidxOpt(loc);
        const offset = this.parseOffsetOpt();
        const align = this.parseAlignOpt(op);
        return {
          kind: 'atomic.store',
          opcode: op,
          memidx,
          offset,
          align,
          address: op0(),
          value: op1(),
          loc,
        } as AtomicStoreExpr;
      }
      case TokenType.AtomicRmw: {
        const op = (tok as OpcodeToken).opcode;
        const memidx = this.parseMemidxOpt(loc);
        const offset = this.parseOffsetOpt();
        const align = this.parseAlignOpt(op);
        return {
          kind: 'atomic.rmw',
          opcode: op,
          memidx,
          offset,
          align,
          address: op0(),
          value: op1(),
          loc,
        } as AtomicRmwExpr;
      }
      case TokenType.AtomicRmwCmpxchg: {
        const op = (tok as OpcodeToken).opcode;
        const memidx = this.parseMemidxOpt(loc);
        const offset = this.parseOffsetOpt();
        const align = this.parseAlignOpt(op);
        return {
          kind: 'atomic.cmpxchg',
          opcode: op,
          memidx,
          offset,
          align,
          address: op0(),
          expected: op1(),
          replacement: op2(),
          loc,
        } as AtomicRmwCmpxchgExpr;
      }
      case TokenType.AtomicNotify: {
        const op = (tok as OpcodeToken).opcode;
        const memidx = this.parseMemidxOpt(loc);
        const offset = this.parseOffsetOpt();
        const align = this.parseAlignOpt(op);
        return {
          kind: 'atomic.notify',
          opcode: op,
          memidx,
          offset,
          align,
          address: op0(),
          count: op1(),
          loc,
        } as AtomicNotifyExpr;
      }
      case TokenType.AtomicWait: {
        const op = (tok as OpcodeToken).opcode;
        const memidx = this.parseMemidxOpt(loc);
        const offset = this.parseOffsetOpt();
        const align = this.parseAlignOpt(op);
        return {
          kind: 'atomic.wait',
          opcode: op,
          memidx,
          offset,
          align,
          address: op0(),
          expected: op1(),
          timeout: op2(),
          loc,
        } as AtomicWaitExpr;
      }

      case TokenType.SimdLaneOp: {
        const op = (tok as OpcodeToken).opcode;
        const lane = this.parseSimdLane();
        const isReplace = isReplaceLaneOpcode(op);
        const node: SimdExtractExpr | SimdReplaceExpr = isReplace
          ? {
            kind: 'simd.replace',
            opcode: op,
            lane,
            vec: op0(),
            value: op1(),
            loc,
          }
          : {
            kind: 'simd.extract',
            opcode: op,
            lane,
            vec: op0(),
            loc,
          };
        return node;
      }
      case TokenType.SimdShuffleOp: {
        // `i8x16.shuffle` takes EXACTLY 16 lane indices, each an unsigned
        // byte. The loop used to skip any position whose token was not a
        // number, so a shuffle written with 15 lanes -- or with none at all --
        // silently got zeros for the rest; and `laneArr[i] = Number(n)` let a
        // Uint8Array store wrap -1 to 255 and 256 to 0.
        const laneArr = new Uint8Array(16);
        for (let i = 0; i < 16; i++) {
          if (this.peek() !== TokenType.Nat && this.peek() !== TokenType.Int) {
            this.error(this.loc(), `invalid lane length: expected 16 lane indices, got ${i}`);
            break;
          }
          const laneTok = this.consume() as LiteralToken;
          const n = this.peekWasSigned(laneTok) ? null : parseNatText(laneTok.literal.text);
          if (n === null || n < 0n || n > 0xffn) {
            this.error(laneTok.loc, `i8 constant out of range: ${laneTok.literal.text}`);
          } else {
            laneArr[i] = Number(n);
          }
        }
        return {
          kind: 'simd.shuffle',
          lanes: laneArr,
          left: op0(),
          right: op1(),
          loc,
        } as SimdShuffleOpExpr;
      }
      case TokenType.SimdLoadLane: {
        const op = (tok as OpcodeToken).opcode;
        const memidx = this.parseSimdLaneMemidxOpt(loc);
        const offset = this.parseOffsetOpt();
        const align = this.parseAlignOpt(op);
        const lane = this.parseSimdLane();
        return {
          kind: 'simd.load_store_lane',
          opcode: op,
          memidx,
          offset,
          align,
          lane,
          address: op0(),
          vec: op1(),
          loc,
        } as SimdLoadLaneExpr;
      }
      case TokenType.SimdStoreLane: {
        const op = (tok as OpcodeToken).opcode;
        const memidx = this.parseSimdLaneMemidxOpt(loc);
        const offset = this.parseOffsetOpt();
        const align = this.parseAlignOpt(op);
        const lane = this.parseSimdLane();
        return {
          kind: 'simd.load_store_lane',
          opcode: op,
          memidx,
          offset,
          align,
          lane,
          address: op0(),
          vec: op1(),
          loc,
        } as SimdLoadLaneExpr;
      }

      default:
        this.error(loc, `unhandled instruction: ${tokenName(tt)}`);
        return null;
    }
  }

  // -------------------------------------------------------------------------
  // Const parsing (for i32.const, i64.const, f32.const, f64.const)
  // -------------------------------------------------------------------------

  private parseConst(opcode: number): Const | null {
    const loc = this.loc();
    // Map from opcode to type
    const type = constOpcodeType(opcode);

    if (type === Type.I32) {
      const n = this.parseNatOrInt();
      if (n === null) {
        this.error(loc, 'expected i32 constant');
        return null;
      }
      // The spec accepts a 32-bit constant written as either signed or
      // unsigned, so the legal span is [-2^31, 2^32); anything else is
      // MALFORMED. `BigInt.asIntN` alone silently TRUNCATES —
      // `(i32.const 0x100000000)` became `i32.const 0`, which V8 accepts and
      // runs, so the program computed a different number with no diagnostic
      // anywhere (T12.1).
      if (n < -0x8000_0000n || n >= 0x1_0000_0000n) {
        this.error(loc, `i32 constant out of range: ${n}`);
        return null;
      }
      return constI32(Number(BigInt.asIntN(32, n)));
    }
    if (type === Type.I64) {
      const n = this.parseNatOrInt();
      if (n === null) {
        this.error(loc, 'expected i64 constant');
        return null;
      }
      if (n < -0x8000_0000_0000_0000n || n >= 0x1_0000_0000_0000_0000n) {
        this.error(loc, `i64 constant out of range: ${n}`);
        return null;
      }
      return constI64(BigInt.asIntN(64, n));
    }
    if (type === Type.F32) {
      const bits = this.parseF32Bits();
      if (bits === null) {
        this.error(loc, 'expected f32 constant');
        return null;
      }
      return constF32(bits);
    }
    if (type === Type.F64) {
      const bits = this.parseF64Bits();
      if (bits === null) {
        this.error(loc, 'expected f64 constant');
        return null;
      }
      return constF64(bits);
    }
    if (type === Type.V128) {
      const bytes = this.parseV128Literal();
      if (bytes === null) return null;
      return constV128(bytes);
    }
    this.error(loc, 'unknown const type');
    return null;
  }

  /**
   * Parse the lane-typed literal that follows a `v128.const` opcode.
   *
   * WAT grammar:
   *   v128.const i8x16  N N N N N N N N N N N N N N N N
   *   v128.const i16x8  N N N N N N N N
   *   v128.const i32x4  N N N N
   *   v128.const i64x2  N N
   *   v128.const f32x4  F F F F
   *   v128.const f64x2  F F
   *
   * Each lane is written in source order; the 16 result bytes are
   * laid out little-endian per the wasm spec (lane 0 = bytes[0..]).
   * Returns null on any malformed lane.
   */
  private parseV128Literal(): Uint8Array | null {
    const loc = this.loc();
    const bytes = new Uint8Array(16);
    const dv = new DataView(bytes.buffer);
    const tt = this.peek();

    switch (tt) {
      case TokenType.I8X16: {
        this.drop();
        for (let i = 0; i < 16; i++) {
          const n = this.parseNatOrInt();
          if (n === null) {
            this.error(loc, `expected i8 lane ${i} for v128.const`);
            return null;
          }
          if (!laneFits(n, 8)) {
            this.error(loc, `i8 constant out of range: ${n}`);
            return null;
          }
          bytes[i] = Number(BigInt.asIntN(8, n)) & 0xff;
        }
        return bytes;
      }
      case TokenType.I16X8: {
        this.drop();
        for (let i = 0; i < 8; i++) {
          const n = this.parseNatOrInt();
          if (n === null) {
            this.error(loc, `expected i16 lane ${i} for v128.const`);
            return null;
          }
          if (!laneFits(n, 16)) {
            this.error(loc, `i16 constant out of range: ${n}`);
            return null;
          }
          dv.setInt16(i * 2, Number(BigInt.asIntN(16, n)), true);
        }
        return bytes;
      }
      case TokenType.I32X4: {
        this.drop();
        for (let i = 0; i < 4; i++) {
          const n = this.parseNatOrInt();
          if (n === null) {
            this.error(loc, `expected i32 lane ${i} for v128.const`);
            return null;
          }
          if (!laneFits(n, 32)) {
            this.error(loc, `i32 constant out of range: ${n}`);
            return null;
          }
          dv.setInt32(i * 4, Number(BigInt.asIntN(32, n)), true);
        }
        return bytes;
      }
      case TokenType.I64X2: {
        this.drop();
        for (let i = 0; i < 2; i++) {
          const n = this.parseNatOrInt();
          if (n === null) {
            this.error(loc, `expected i64 lane ${i} for v128.const`);
            return null;
          }
          dv.setBigInt64(i * 8, BigInt.asIntN(64, n), true);
        }
        return bytes;
      }
      case TokenType.F32X4: {
        this.drop();
        for (let i = 0; i < 4; i++) {
          const bits = this.parseF32Bits();
          if (bits === null) {
            this.error(loc, `expected f32 lane ${i} for v128.const`);
            return null;
          }
          dv.setUint32(i * 4, bits, true);
        }
        return bytes;
      }
      case TokenType.F64X2: {
        this.drop();
        for (let i = 0; i < 2; i++) {
          const bits = this.parseF64Bits();
          if (bits === null) {
            this.error(loc, `expected f64 lane ${i} for v128.const`);
            return null;
          }
          dv.setBigUint64(i * 8, bits, true);
        }
        return bytes;
      }
      default:
        this.error(
          loc,
          'expected v128 lane interpretation (i8x16 / i16x8 / i32x4 / i64x2 / f32x4 / f64x2)',
        );
        return null;
    }
  }

  /** `array.new_fixed`'s count, a `u32`: 0, and an error, for anything else. */
  private parseElementCount(): number {
    // 🔧 A count that was missing, signed or past a u32 was ignored, and the
    // instruction took whatever the stack held (the 4.3.0 review).
    const loc = this.loc();
    const n = this.parseNatural();
    if (n === null) return 0;
    if (n > 0xffff_ffffn) {
      this.error(loc, `i32 constant out of range: ${n}`);
      return 0;
    }
    return Number(n);
  }

  /**
   * A natural number, or `null` and an error. The grammar's `u32` and `u64` carry no sign:
   * `+1` is another token, not a small number. A signed one is consumed, as the number it was
   * meant to be.
   */
  private parseNatural(): bigint | null {
    const tok = this.peekToken();
    const n = this.parseNatOrInt();
    if (n !== null && tok.tokenType === TokenType.Nat) return n;
    this.error(
      tok.loc,
      tok.tokenType === TokenType.Int
        ? `expected a natural number, got ${(tok as LiteralToken).literal.text}`
        : 'expected a natural number',
    );
    return null;
  }

  private parseNatOrInt(): bigint | null {
    const tt = this.peek();
    if (tt !== TokenType.Nat && tt !== TokenType.Int) return null;
    const tok = this.consume() as LiteralToken;
    return parseNatText(tok.literal.text);
  }

  /**
   * An integer-spelled float literal's value, with the sign of a ZERO kept.
   *
   * 🔧 `parseNatText` returns a bigint and `BigInt('-0')` is `0n`, so `f32.const -0`
   * assembled to +0 where upstream `wat2wasm` writes the sign bit. Every other
   * spelling (`-0.0`, `-0x0p0`, `-nan`, `-inf`) goes through the float path and was
   * always right. The sign of a zero is observable — `copysign`, `1/x`, the bits —
   * so this was a value change. `tests/wabt-ts/parser/negative_zero.test.ts`.
   */
  private signedZero(n: bigint, text: string): number {
    return n === 0n && text.trimStart().startsWith('-') ? -0 : Number(n);
  }

  private parseF32Bits(): number | null {
    const tt = this.peek();
    if (tt === TokenType.Float) {
      const tok = this.consume() as LiteralToken;
      const bits = parseF32LiteralBits(tok.literal);
      // A FINITE literal that rounds to infinity is out of range, not
      // infinity: `inf` has to be written as `inf`. Silently overflowing gave
      // `(f32.const 1e39)` the value `inf`, which V8 accepts and runs — a
      // different number with no diagnostic (T12.1).
      if (
        bits !== null && isFiniteLiteralForm(tok.literal.literalType) &&
        (bits & 0x7fffffff) === 0x7f800000
      ) {
        this.error(tok.loc, `f32 constant out of range: ${tok.literal.text}`);
        return null;
      }
      return bits;
    }
    if (tt === TokenType.Nat || tt === TokenType.Int) {
      // `f32.const 1` means float 1.0, not bit pattern 0x00000001 (which
      // would be the smallest positive subnormal). Convert the integer
      // value through IEEE 754 rounding to get the right bits.
      const tok = this.consume() as LiteralToken;
      const n = parseNatText(tok.literal.text);
      if (n === null) return null;
      const bits = n === 0n
        ? f32ValueToBits(this.signedZero(n, tok.literal.text))
        : integerToF32Bits(n);
      if ((bits & 0x7fffffff) === 0x7f800000) {
        this.error(tok.loc, `f32 constant out of range: ${tok.literal.text}`);
        return null;
      }
      return bits;
    }
    if (tt === TokenType.NanArithmetic || tt === TokenType.NanCanonical) {
      this.drop();
      if (this.allowNanPatterns) return 0x7fc00000;
      // Not in a result position: a pattern is not a literal. This used to
      // return the canonical NaN bits silently (T12.6).
      this.error(this.loc(), 'unexpected token, expected an f32 literal');
      return null;
    }
    return null;
  }

  private parseF64Bits(): bigint | null {
    const tt = this.peek();
    if (tt === TokenType.Float) {
      const tok = this.consume() as LiteralToken;
      const bits = parseF64LiteralBits(tok.literal);
      // See parseF32Bits: a finite literal must not round to infinity.
      if (
        bits !== null && isFiniteLiteralForm(tok.literal.literalType) &&
        (bits & 0x7fffffffffffffffn) === 0x7ff0000000000000n
      ) {
        this.error(tok.loc, `f64 constant out of range: ${tok.literal.text}`);
        return null;
      }
      return bits;
    }
    if (tt === TokenType.Nat || tt === TokenType.Int) {
      // See parseF32Bits — integer literals are decimal float values, not
      // raw bit patterns. Without this conversion `f64.const 1` encoded as
      // bit pattern 0x0000000000000001 = 5e-324 (smallest subnormal).
      const tok = this.consume() as LiteralToken;
      const n = parseNatText(tok.literal.text);
      if (n === null) return null;
      const bits = f64ValueToBits(this.signedZero(n, tok.literal.text));
      if ((bits & 0x7fffffffffffffffn) === 0x7ff0000000000000n) {
        this.error(tok.loc, `f64 constant out of range: ${tok.literal.text}`);
        return null;
      }
      return bits;
    }
    if (tt === TokenType.NanArithmetic || tt === TokenType.NanCanonical) {
      this.drop();
      if (this.allowNanPatterns) return 0x7ff8000000000000n;
      // Not in a result position: a pattern is not a literal. This used to
      // return the canonical NaN bits silently (T12.6).
      this.error(this.loc(), 'unexpected token, expected an f64 literal');
      return null;
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Block type parsing
  // -------------------------------------------------------------------------

  /**
   * Parse a block signature: `(type $t)? (param …)* (result …)*`.
   *
   * The single-result shorthand encodes as one value-type byte; ANY other
   * shape — multiple results, or any params — needs a function type index in
   * the blocktype slot. The old code had neither: params were not parsed at
   * all, and multiple results were silently truncated to the first
   * ("simplified: use first type"), so `(block (result i32 i32) …)` emitted a
   * single-result block and V8 rejected the function with "expected 1
   * elements on the stack for fallthru, found 2".
   */
  /**
   * Consume an inline `(param …)* (result …)*` that follows an explicit
   * `(type $t)` in a block signature. The type index is authoritative, so the
   * inline restatement carries no extra information — but it must still be
   * consumed or the caller trips over it.
   */
  /**
   * Parse the inline `(param …)* (result …)*` that may FOLLOW a `(type $t)`
   * in a block type use. Returns null when nothing was written.
   *
   * This used to SKIP the group without reading it, which lost three rules at
   * once: the order is fixed (`(result …)` then `(param …)` is malformed), a
   * param in a block type use may not be NAMED, and — at the call site — an
   * inline signature only RESTATES the referenced type, so it has to say the
   * same thing.
   */
  private parseInlineBlockSig(): FuncSignature | null {
    let written = false;
    const params: ValueType[] = [];
    const results: ValueType[] = [];
    while (this.peek() === TokenType.Lpar) {
      const next = this.peek(1);
      if (next !== TokenType.Param && next !== TokenType.Result) break;
      const loc = this.loc();
      this.drop();
      this.drop();
      const into = next === TokenType.Param ? params : results;
      if (next === TokenType.Param) {
        if (results.length > 0) this.error(loc, 'unexpected token: param after result');
        if (this.peek() === TokenType.Var) {
          this.error(this.loc(), 'unexpected token: a param in a block type may not be named');
          this.drop();
        }
      }
      written = true;
      while (this.peek() !== TokenType.Rpar && this.peek() !== TokenType.Eof) {
        const before = this.pos;
        const t = this.parseValueType();
        if (t !== null) into.push(t);
        if (this.noProgress(before, 'inline block signature')) break;
      }
      this.expect(TokenType.Rpar);
    }
    return written ? { params, results } : null;
  }

  /**
   * A carrier's entry parameters, popped from the enclosing `ctx` (S6 step 5,
   * stage (c1)) — the values move INTO the node rather than staying behind as
   * preceding siblings. An inline signature is known here (its index is not,
   * yet); a `(type $t)` is resolved, because bodies are parsed after every
   * module field. Where the stack runs out the value is a `pop`, which writes
   * nothing.
   */
  /**
   * The DECLARED results and written index of the carrier whose header was just
   * parsed (stage (c2)). An inline signature that needs an index gets
   * `UNASSIGNED_TYPE_INDEX` here and its real one in {@link assignImplicitTypes}.
   */
  /** A block type's params and results: an inline signature, or the type it names. */
  private blockSig(bt: BlockType): { params: readonly ValueType[]; results: readonly ValueType[] } {
    if (bt.kind === 'void') return { params: [], results: [] };
    if (bt.kind === 'value') return { params: [], results: [bt.type] };
    const pending = this.pendingBlockSigs.get(bt);
    if (pending !== undefined) return pending;
    const entry = this.currentModule?.types[bt.typeIdx];
    return entry?.kind === 'func' ? entry.sig : { params: [], results: [] };
  }

  private headerOf(bt: BlockType): { type: BlockResult; typeIndex?: number } {
    if (bt.kind === 'void') return { type: 'none' };
    if (bt.kind === 'value') return { type: bt.type };
    return { type: blockResult(this.blockSig(bt).results), typeIndex: bt.typeIdx };
  }

  private takeEntryParams(ctx: ExprCtx, bt: BlockType, loc: Location): BlockParams | undefined {
    if (bt.kind !== 'func_type') return undefined;
    const types = this.blockSig(bt).params;
    if (types.length === 0) return undefined;
    return { types: [...types], values: popN(ctx, types.length, loc, this.missing) };
  }

  private parseBlockType(): BlockType {
    // Explicit `(type $t)`. The grammar is `(type $t)? (param …)* (result …)*`
    // and BOTH may appear — `(block (type $sig) (result i32) …)` is legal, the
    // inline signature restating what `$sig` already says. Returning here
    // left the `(result …)` unconsumed and the block failed with
    // "expected ), got (". The type index wins; the inline part is consumed
    // and discarded.
    if (this.matchLpar(TokenType.Type)) {
      const v = this.parseVar();
      this.expect(TokenType.Rpar);
      const inline = this.parseInlineBlockSig();
      let typeIdx = -1;
      if (v !== null && v.kind === 'index') typeIdx = v.value;
      else if (v !== null && this.currentModule !== null) {
        typeIdx = this.typeNamed(this.currentModule.types, v.name);
      }
      if (inline !== null && v !== null) {
        this.pendingTypeUses.push({ typeVar: v, sig: inline, loc: this.loc() });
      } else if (v?.kind === 'name' && typeIdx < 0) {
        // 🔧 It was read as a block with no type (the 4.3.0 review; in 4.2.0 too).
        this.error(this.loc(), `unknown type ${v.name}`);
      }
      if (typeIdx >= 0) return { kind: 'func_type', typeIdx };
      return BLOCK_TYPE_VOID;
    }

    const params: ValueType[] = [];
    while (this.matchLpar(TokenType.Param)) {
      while (this.peek() !== TokenType.Rpar && this.peek() !== TokenType.Eof) {
        const before = this.pos;
        const t = this.parseValueType();
        if (t !== null) params.push(t);
        if (this.noProgress(before, 'block param list')) break;
      }
      this.expect(TokenType.Rpar);
    }

    const results: ValueType[] = [];
    while (this.matchLpar(TokenType.Result)) {
      while (this.peek() !== TokenType.Rpar && this.peek() !== TokenType.Eof) {
        const before = this.pos;
        const t = this.parseValueType();
        if (t !== null) results.push(t);
        if (this.noProgress(before, 'block result list')) break;
      }
      this.expect(TokenType.Rpar);
    }
    this.limitSignature(this.loc(), params, results);

    if (params.length === 0) {
      if (results.length === 0) return BLOCK_TYPE_VOID;
      // A SINGLE result of any value type is written inline — a concrete typed
      // ref too: `blocktype ::= 0x40 | valtype | s33`, and `(ref $t)` is a
      // valtype (`64 <heaptype>`), which is how wasm-tools encodes it.
      //
      // 🔧 A typed-ref result used to intern a function type instead, on the
      // belief it could not be spelled inline. That added a type the source
      // never implied — so `(block (result (ref 1)))` in a one-type module
      // (ref.wast, "unknown type") found a type 1 to point at; only the old
      // eager ordering of implicit types kept that invalid module rejected.
      if (results.length === 1) return blockTypeValue(results[0]!);
    }
    // The INDEX is assigned at the end of the module, in text order, with every
    // other implicit type (`assignImplicitTypes`). The object is what the block
    // and its fidelity record share, so assigning it reaches both.
    const bt = { kind: 'func_type' as const, typeIdx: UNASSIGNED_TYPE_INDEX };
    this.pendingBlockSigs.set(bt, { params, results });
    return bt;
  }

  /**
   * Give every IMPLICIT type its index — the types the source never declared,
   * written only as inline signatures — in the order upstream `wat2wasm` does,
   * after every explicit `(type …)` (W5, cmem/divergences.md):
   *
   *   1. each import, in order (imports precede every definition);
   *   2. each function and tag in TEXT order — a function's own signature
   *      first, then its body's block types and inline `call_indirect`
   *      signatures in BINARY order (the `ExprVisitor` walk the writer uses: a
   *      folded `if`'s condition block comes before the `if`).
   *
   * 🔧 A block's type was appended the moment the block was PARSED, so it
   * landed before its own function's signature, and before any explicit type
   * declared later in the text; `call_indirect`'s and every tag's came after
   * all the functions' (in `synthesizeTypes`). Besides the bytes, that changed
   * MEANING: `(func (type 1))` naming an implicit type named a different
   * signature than upstream's, and produced a valid module where upstream
   * reports a type mismatch.
   *
   * Uses the interner `synthesizeTypes` uses, which then finds exactly these
   * types and changes nothing.
   */
  private assignImplicitTypes(module: Module, blockSigs: Map<BlockType, FuncSignature>): void {
    const intern = makeTypeInterner(module);
    // An inline signature with no inline spelling left its carrier holding
    // `UNASSIGNED_TYPE_INDEX`. The node holds the signature itself (stage (c2)),
    // so the implicit type is interned from the node.
    const block = (e: Carrier): Result => {
      if (e.typeIndex !== UNASSIGNED_TYPE_INDEX) return Result.Ok;
      const sig = { params: e.params?.types ?? [], results: blockResults(e.type) };
      (e as { typeIndex: number }).typeIndex = intern(sig);
      return Result.Ok;
    };
    blockSigs.clear();
    // Only a tag that named NO type has an implicit one (Q9). 🔧 Every tag's
    // signature was interned, so `(rec (type $t1 (func)) (type $t2 (func)))
    // (tag (type 0))` gained a spare singleton `(func)` — the interner reuses
    // only a type that is its own rec group.
    const implicitTag = (tag: Tag): void => {
      if (tag.typeVar === undefined) tag.typeVar = varIndex(intern(tag.sig));
    };
    const walker = new ExprVisitor({
      beginBlockExpr: block,
      beginLoopExpr: block,
      beginIfExpr: block,
      beginTryExpr: block,
      beginTryTableExpr: block,
      onCallIndirectExpr: (e) => {
        // No `typeVar` IS the inline case: the parser sets one for every `(type …)`.
        if (e.typeVar === undefined) (e as { typeVar?: Var }).typeVar = varIndex(intern(e.sig));
        return Result.Ok;
      },
    });

    for (const imp of module.imports) {
      if (imp.kind === ExternalKind.Func && imp.func.typeUse === undefined) {
        imp.func.typeVar = varIndex(intern(imp.func.sig));
      } else if (imp.kind === ExternalKind.Tag) {
        implicitTag(imp.tag);
      }
    }
    // Functions and tags interleave in the text; their source offsets say how.
    // (`sort` is stable, so items without a location keep their array order.)
    const defs: ({ offset: number; func: Func } | { offset: number; tag: Tag })[] = [
      ...module.functions.map((func) => ({ offset: locOf(func).offset, func })),
      ...module.tags.map((tag) => ({ offset: locOf(tag).offset, tag })),
    ].sort((a, b) => a.offset - b.offset);
    for (const d of defs) {
      if ('func' in d) {
        if (d.func.typeUse === undefined) d.func.typeVar = varIndex(intern(d.func.sig));
        walker.visitExprList(d.func.body.children);
      } else {
        implicitTag(d.tag);
      }
    }
    // A carrier no function body holds — none should exist — keeps
    // `UNASSIGNED_TYPE_INDEX`, which every writer refuses rather than encode.
  }

  // -------------------------------------------------------------------------
  // Memory index parsing
  // -------------------------------------------------------------------------

  /**
   * Parse an optional memory index immediate, defaulting to memory 0.
   *
   * Two spellings: the parenthesized `(memory $m)` form, and the BARE var the
   * spec grammar actually uses on instructions — `i32.load $mem offset=0`,
   * `memory.size $mem`. Only the parenthesized form was accepted, so every
   * bare memory index failed with "expected ), got Var"; that alone accounted
   * for 33 spec-testsuite files.
   */
  private parseMemidxOpt(_loc: Location): Var {
    if (this.matchLpar(TokenType.Memory)) {
      const v = this.parseVar() ?? varIndex(0);
      this.expect(TokenType.Rpar);
      return v;
    }
    return this.parseVarOpt(varIndex(0));
  }

  /**
   * Parse the optional memory index of a SIMD lane load/store.
   *
   * `v128.load8_lane memarg laneidx` — the lane index is MANDATORY and comes
   * last, so a single bare integer is the LANE, not a memory index. Upstream
   * wabt disambiguates by lookahead and so do we: a bare Nat is only a memory
   * index when followed by `offset=`, `align=`, or a second Nat. Without this
   * the plain `(v128.load8_lane 3 …)` form silently reads lane 3 as memory 3.
   */
  private parseSimdLaneMemidxOpt(loc: Location): Var {
    if (this.peek() === TokenType.Nat) {
      const next = this.peek(1);
      if (
        next !== TokenType.OffsetEqNat && next !== TokenType.AlignEqNat &&
        next !== TokenType.Nat
      ) {
        return varIndex(0); // the lone integer is the lane index
      }
    }
    // `(memory $m)` and a bare `$name` are unambiguous — lane indices are
    // always numeric.
    return this.parseMemidxOpt(loc);
  }

  /**
   * Parse a SIMD lane-index immediate.
   *
   * The immediate is a single BYTE on the wire, so a value that does not fit
   * `u8` is MALFORMED — simd_lane.wast asserts exactly that, with the message
   * "i8 constant out of range", and separately asserts that 16..255 is
   * INVALID ("invalid lane index"). The two rules live in different layers:
   * fitting the byte is the parser's, being below the lane COUNT is the
   * validator's (T9.6), and 255 must reach the validator to be told apart
   * from 256.
   *
   * Unchecked, `Number(n)` handed the writer 256, which the byte encoding
   * truncated to lane 0 — a silently different program.
   */
  /** Did this numeric token carry an explicit sign? Lane indices may not. */
  private peekWasSigned(tok: LiteralToken): boolean {
    return tok.tokenType === TokenType.Int;
  }

  private parseSimdLane(): number {
    // A lane index is a `u32` in the text grammar, so it is a NAT: a SIGNED
    // spelling is not a small number, it is a different token. `+0x0f` and
    // `+3` were accepted and their sign dropped -- `TokenType.Int` is exactly
    // "this literal carried a sign".
    if (this.peek() === TokenType.Int) {
      this.error(this.loc(), 'unexpected token, a lane index may not be signed');
      this.drop();
      return 0;
    }
    if (this.peek() === TokenType.Nat) {
      const tok = this.consume() as LiteralToken;
      const n = parseNatText(tok.literal.text);
      if (n === null) {
        this.error(tok.loc, 'invalid SIMD lane index');
        return 0;
      }
      if (n < 0n || n > 0xffn) {
        this.error(tok.loc, `i8 constant out of range: ${n}`);
        return 0;
      }
      return Number(n);
    }
    // Every lane op REQUIRES its immediate. Returning 0 silently here made
    // `(i8x16.extract_lane_s (local.get 0) (v128.const …))` — which omits the
    // lane entirely — compile as lane 0 (T12.6).
    this.error(this.loc(), 'unexpected token, expected a lane index');
    return 0;
  }

  // -------------------------------------------------------------------------
  // WAST script parsing
  // -------------------------------------------------------------------------

  parseScript(): WastScript {
    const commands: WastCommand[] = [];
    const filename = this.peekToken().loc.filename;

    // Handle inline module (no script commands)
    if (this.peekIsModuleField()) {
      const module = makeModule();
      this.parseModuleFieldList(module);
      commands.push({
        kind: 'module',
        scriptModule: { kind: 'text', name: null, module, loc: this.peekToken().loc },
      });
    } else {
      while (isCommand(this.peek(), this.peek(1))) {
        const cmd = this.parseCommand();
        if (cmd !== null) commands.push(cmd);
      }
    }

    this.expect(TokenType.Eof);
    return { filename, commands };
  }

  private parseCommand(): WastCommand | null {
    const loc = this.loc();
    const tt1 = this.peek(1);

    switch (tt1) {
      case TokenType.Module: {
        // `(module instance $I $M)` instantiates an earlier
        // `(module definition $M …)`. It is a COMMAND, not a module, so it is
        // split off before parseScriptModule.
        if (this.peek(2) === TokenType.Instance) {
          const loc2 = this.loc();
          this.drop(); // (
          this.drop(); // module
          this.drop(); // instance
          const name = this.peek() === TokenType.Var
            ? this.varTokenText(this.consume() as StringToken)
            : null;
          const definition = this.parseVarOpt(varIndex(0));
          this.expect(TokenType.Rpar);
          return { kind: 'module_instance', name, definition, loc: loc2 };
        }
        const sm = this.parseScriptModule();
        if (sm === null) return null;
        return { kind: 'module', scriptModule: sm };
      }
      case TokenType.Register: {
        this.drop();
        this.drop(); // '(' 'register'
        const name = this.parseQuotedText() ?? '';
        const as_ = this.peek() === TokenType.Var ? (this.consume() as StringToken).text : null;
        this.expect(TokenType.Rpar);
        return { kind: 'register', name, as: as_, loc };
      }
      case TokenType.Invoke:
      case TokenType.Get: {
        const action = this.parseAction();
        if (action === null) return null;
        return { kind: 'action', action };
      }
      case TokenType.AssertReturn: {
        this.drop();
        this.drop();
        const action = this.parseAction();
        if (action === null) {
          this.expect(TokenType.Rpar);
          return null;
        }
        const expected: ExpectedConst[] = [];
        while (this.peek() === TokenType.Lpar) {
          const e = this.parseExpectedConst();
          if (e !== null) expected.push(e);
          else break;
        }
        this.expect(TokenType.Rpar);
        return { kind: 'assert_return', action, expected, loc };
      }
      case TokenType.AssertTrap: {
        this.drop();
        this.drop();
        // could be action or module
        if (
          this.peek() === TokenType.Lpar &&
          (this.peek(1) === TokenType.Invoke || this.peek(1) === TokenType.Get)
        ) {
          const action = this.parseAction();
          if (action === null) {
            this.expect(TokenType.Rpar);
            return null;
          }
          const text = this.parseQuotedText() ?? '';
          this.expect(TokenType.Rpar);
          return { kind: 'assert_trap', action, text, loc };
        }
        // `(assert_trap (module …) "msg")`: the module is VALID and traps on
        // INSTANTIATION. Reporting it as `assert_invalid` asserted the
        // opposite — that it should fail validation.
        const sm = this.parseScriptModule();
        const text = this.parseQuotedText() ?? '';
        this.expect(TokenType.Rpar);
        if (sm === null) return null;
        return { kind: 'assert_trap_module', scriptModule: sm, text, loc };
      }
      case TokenType.AssertException: {
        this.drop();
        this.drop();
        const action = this.parseAction();
        this.expect(TokenType.Rpar);
        if (action === null) return null;
        return { kind: 'assert_exception', action, loc };
      }
      case TokenType.AssertExhaustion: {
        this.drop();
        this.drop();
        const action = this.parseAction();
        if (action === null) {
          this.expect(TokenType.Rpar);
          return null;
        }
        const text = this.parseQuotedText() ?? '';
        this.expect(TokenType.Rpar);
        return { kind: 'assert_exhaustion', action, text, loc };
      }
      case TokenType.AssertInvalid: {
        this.drop();
        this.drop();
        const sm = this.parseScriptModule();
        const text = this.parseQuotedText() ?? '';
        this.expect(TokenType.Rpar);
        if (sm === null) return null;
        return { kind: 'assert_invalid', scriptModule: sm, text, loc };
      }
      case TokenType.AssertMalformed: {
        this.drop();
        this.drop();
        const sm = this.parseScriptModule();
        const text = this.parseQuotedText() ?? '';
        this.expect(TokenType.Rpar);
        if (sm === null) return null;
        return { kind: 'assert_malformed', scriptModule: sm, text, loc };
      }
      case TokenType.AssertUnlinkable: {
        this.drop();
        this.drop();
        const sm = this.parseScriptModule();
        const text = this.parseQuotedText() ?? '';
        this.expect(TokenType.Rpar);
        if (sm === null) return null;
        return { kind: 'assert_unlinkable', scriptModule: sm, text, loc };
      }
      default:
        // Could be an inline module field
        if (this.peekIsModuleField()) {
          const module = makeModule();
          this.parseModuleFieldList(module);
          return { kind: 'module', scriptModule: { kind: 'text', name: null, module, loc } };
        }
        this.error(loc, `unexpected command: ${tokenName(tt1)}`);
        this.drop();
        this.drop();
        return null;
    }
  }

  private parseScriptModule(): WastScriptModule | null {
    const loc = this.loc();
    if (this.expect(TokenType.Lpar) !== Result.Ok) return null;
    if (this.expect(TokenType.Module) !== Result.Ok) return null;
    // `(module definition $M …)` puts the keyword BEFORE the bind var.
    const isDefinition = this.match(TokenType.Definition);
    const name = this.parseBindVarOpt() || null;

    if (this.match(TokenType.Bin)) {
      const data = this.parseTextList();
      this.expect(TokenType.Rpar);
      return { kind: 'binary', name, data, loc };
    }
    if (this.match(TokenType.Quote)) {
      // `(module quote "a" "b")` — the text pieces CONCATENATE, exactly as
      // they do for `(module binary …)` right above. This used to read a
      // single string and then choke on the second with "expected ), got
      // Text"; the testsuite splits quoted modules across one string per
      // line throughout.
      const bytes = this.parseTextList();
      const source = TEXT_DECODER.decode(bytes);
      this.expect(TokenType.Rpar);
      return { kind: 'quote', name, source, bytes, loc };
    }

    const module = makeModule();
    module.name = name ?? '';
    this.parseModuleFieldList(module);
    this.expect(TokenType.Rpar);
    return { kind: isDefinition ? 'definition' : 'text', name, module, loc };
  }

  private parseAction(): WastAction | null {
    const loc = this.loc();
    if (this.expect(TokenType.Lpar) !== Result.Ok) return null;
    const tt = this.peek();

    if (tt === TokenType.Invoke) {
      this.drop();
      const name = this.peek() === TokenType.Var ? (this.consume() as StringToken).text : null;
      const field = this.parseQuotedText() ?? '';
      const args: WastArg[] = [];
      while (this.peek() === TokenType.Lpar) {
        const c = this.parseConstExprArg();
        if (c !== null) args.push(c);
        else break;
      }
      this.expect(TokenType.Rpar);
      return { kind: 'invoke', name, field, args, loc };
    }

    if (tt === TokenType.Get) {
      this.drop();
      const name = this.peek() === TokenType.Var ? (this.consume() as StringToken).text : null;
      const field = this.parseQuotedText() ?? '';
      this.expect(TokenType.Rpar);
      return { kind: 'get', name, field, loc };
    }

    this.error(loc, 'expected invoke or get action');
    return null;
  }

  /**
   * Parse one `invoke` action argument: `(i32.const 42)`, `(ref.null extern)`,
   * `(ref.extern 0)`, `(ref.host 2)`, or `(ref.func)`.
   *
   * Only the `(X.const N)` form used to be accepted — every reference-valued
   * argument was rejected with "expected const instr", which skipped whole
   * testsuite files (`(invoke "init" (ref.extern 0))` and friends).
   */
  private parseConstExprArg(): WastArg | null {
    if (this.expect(TokenType.Lpar) !== Result.Ok) return null;

    if (this.peek() === TokenType.Const) {
      const tok = this.consume() as OpcodeToken;
      const c = this.parseConst(tok.opcode as unknown as number);
      this.expect(TokenType.Rpar);
      return c === null ? null : { kind: 'value', value: c };
    }

    const ref = this.parseRefValue();
    if (ref !== null) return ref;

    this.error(this.loc(), 'expected a const or reference value');
    // Skip to the closing rpar so the enclosing action can keep parsing.
    while (this.peek() !== TokenType.Rpar && this.peek() !== TokenType.Eof) this.drop();
    this.expect(TokenType.Rpar);
    return null;
  }

  /**
   * Parse the reference forms shared by `invoke` arguments and
   * `assert_return` results: `(ref.null [H])`, `(ref.extern [N])`,
   * `(ref.host [N])`, `(ref.func)`.
   *
   * Assumes the opening `(` is already consumed, and consumes the closing
   * `)`. Returns null WITHOUT consuming anything when the current token
   * isn't one of these, so callers can fall through to other forms.
   */
  private parseRefValue(): WastArg | null {
    const tt = this.peek();

    if (tt === TokenType.RefNull) {
      this.drop();
      // `(ref.null)` — bare form, "a null of any heap type". Valid wast
      // grammar (the sibling `(ref.func)` bare form was already accepted);
      // it used to hard-error with "expected heap type, got )". Reported by
      // OMITTING refType, so a runner can't silently compare against a type
      // the script never specified.
      if (this.peek() === TokenType.Rpar) {
        this.drop();
        return { kind: 'ref.null' };
      }
      // `(ref.null H)` — same heap-type grammar as the instruction form. This
      // shape stores a plain Type, so map the keyword back through the
      // canonical table (a user-defined `$T` has no Type entry — coarsen to
      // structref, matching the loose typed-ref IR).
      const ht = this.parseHeapTypeVar();
      // Only an ABSTRACT heap type has a `Type` byte; a `$T` or an index is a
      // defined type and coarsens to structref here. That used to read "a name
      // whose keyword lookup succeeds", which is the same test spelled as a
      // table probe.
      const t = ht !== null && ht.kind === 'abstract'
        ? heapTypeNameToType(ht.name) ?? Type.StructRef
        : Type.StructRef;
      this.expect(TokenType.Rpar);
      return { kind: 'ref.null', refType: t };
    }

    if (tt === TokenType.RefFunc) {
      this.drop();
      this.expect(TokenType.Rpar);
      return { kind: 'ref.func' };
    }

    // `(ref.extern N)` / `(ref.host N)` name a specific host reference; the
    // bare forms match any. `'ref.extern'` was declared in the ExpectedConst
    // union all along but never parsed, and `ref.host` had no token at all.
    if (tt === TokenType.RefExtern || tt === TokenType.RefHost) {
      const kind = tt === TokenType.RefExtern ? 'ref.extern' as const : 'ref.host' as const;
      this.drop();
      if (this.peek() === TokenType.Rpar) {
        this.drop();
        return { kind };
      }
      const n = this.parseNatural();
      if (n === null) return null;
      this.expect(TokenType.Rpar);
      return { kind, value: Number(n) };
    }

    return null;
  }

  /** Parse an expected-return value like `(i32.const 42)` or `(f32.const nan:canonical)`. */
  private parseExpectedConst(): ExpectedConst | null {
    if (this.peek() !== TokenType.Lpar) return null;
    const savedPos = this.pos;
    this.drop(); // consume '('

    // Everything parsed from here is an EXPECTED RESULT, where the NaN
    // patterns are legal — including per-lane inside a v128 literal.
    const savedAllowNan = this.allowNanPatterns;
    this.allowNanPatterns = true;
    try {
      return this.parseExpectedConstInner(savedPos);
    } finally {
      this.allowNanPatterns = savedAllowNan;
    }
  }

  private parseExpectedConstInner(savedPos: number): ExpectedConst | null {
    if (this.peek() === TokenType.Const) {
      const tok = this.consume() as OpcodeToken;
      const opcode = tok.opcode as unknown as number;
      const type = constOpcodeType(opcode);

      // Check for nan:canonical / nan:arithmetic
      if (type === Type.F32 || type === Type.F64) {
        if (this.peek() === TokenType.NanCanonical) {
          this.drop();
          this.expect(TokenType.Rpar);
          return { kind: 'nan:canonical', valType: type };
        }
        if (this.peek() === TokenType.NanArithmetic) {
          this.drop();
          this.expect(TokenType.Rpar);
          return { kind: 'nan:arithmetic', valType: type };
        }
      }

      const c = this.parseConst(opcode);
      this.expect(TokenType.Rpar);
      if (c === null) return null;
      return { kind: 'value', value: c };
    }

    if (this.peek() === TokenType.Either) {
      // `(either r1 r2 …)` — the result matches if ANY alternative matches.
      // The `either` token existed and upstream has ParseEither, but nothing
      // here ever consumed it, so every relaxed-SIMD file failed outright.
      this.drop();
      const alternatives: ExpectedConst[] = [];
      while (this.peek() === TokenType.Lpar) {
        const alt = this.parseExpectedConst();
        if (alt === null) break;
        alternatives.push(alt);
      }
      this.expect(TokenType.Rpar);
      return { kind: 'either', alternatives };
    }

    // Bare abstract-reference patterns — `(ref.any)`, `(ref.eq)`,
    // `(ref.i31)`, `(ref.struct)`, `(ref.array)`: "a reference whose heap
    // type is a subtype of H". Result-position only; each used to hard-error,
    // which skipped whole GC testsuite files.
    const bareRefKind = BARE_REF_RESULT_KINDS.get(this.peek());
    if (bareRefKind !== undefined) {
      this.drop();
      this.expect(TokenType.Rpar);
      return { kind: bareRefKind } as ExpectedConst;
    }

    // Forms an invoke argument can take too.
    const ref = this.parseRefValue();
    if (ref !== null) return ref;

    // Not an expected value — restore position
    this.pos = savedPos;
    return null;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tokenName(tt: TokenType): string {
  switch (tt) {
    case TokenType.Lpar:
      return '(';
    case TokenType.Rpar:
      return ')';
    case TokenType.Eof:
      return 'EOF';
    case TokenType.Module:
      return 'module';
    case TokenType.Function:
      return 'function'; // the section name (W14), never `func`
    case TokenType.Type:
      return 'type';
    case TokenType.Import:
      return 'import';
    case TokenType.Export:
      return 'export';
    case TokenType.Global:
      return 'global';
    case TokenType.Memory:
      return 'memory';
    case TokenType.Table:
      return 'table';
    case TokenType.Start:
      return 'start';
    case TokenType.Data:
      return 'data';
    case TokenType.Elem:
      return 'elem';
    case TokenType.Const:
      return 'CONST';
    case TokenType.Param:
      return 'param';
    case TokenType.Result:
      return 'result';
    case TokenType.Local:
      return 'local';
    case TokenType.End:
      return 'end';
    case TokenType.Else:
      return 'else';
    case TokenType.Then:
      return 'then';
    case TokenType.Invoke:
      return 'invoke';
    case TokenType.Register:
      return 'register';
    case TokenType.AssertReturn:
      return 'assert_return';
    default:
      // Everything not spelled out above goes through the shared name map,
      // which now falls back to the enum member name.
      return tokenTypeName(tt);
  }
}

/** Map a const opcode to its value type. */
function constOpcodeType(opcode: number): Type {
  switch (opcode) {
    case Opcode.I32Const:
      return Type.I32;
    case Opcode.I64Const:
      return Type.I64;
    case Opcode.F32Const:
      return Type.F32;
    case Opcode.F64Const:
      return Type.F64;
    default:
      // V128 const uses SIMD prefix
      return Type.V128;
  }
}

/**
 * Bare abstract-reference result patterns → their {@link ExpectedConst} kind.
 *
 * Result-position only. `ref.eq` / `ref.i31` reuse their instruction token
 * types (those keywords double as instructions); `ref.any` / `ref.struct` /
 * `ref.array` have result-only tokens since no instruction shares the name.
 * `ref.func` / `ref.null` / `ref.extern` / `ref.host` are legal as invoke
 * arguments too, so they live in `parseRefValue` instead.
 */
const BARE_REF_RESULT_KINDS: ReadonlyMap<TokenType, ExpectedConst['kind']> = new Map([
  [TokenType.RefAny, 'ref.any' as const],
  [TokenType.RefEq, 'ref.eq' as const],
  [TokenType.RefI31, 'ref.i31' as const],
  [TokenType.RefStructKw, 'ref.struct' as const],
  [TokenType.RefArrayKw, 'ref.array' as const],
]);

/** Parse a float literal (LiteralToken) to its bit pattern. */
// ---------------------------------------------------------------------------
// IEEE 754 helpers
// ---------------------------------------------------------------------------
//
// `parseFloatBits` and friends used to share a single `number | null` return
// type. That was wrong for f64 in two ways:
//   - Bit-pattern values above 2^53 (any negative or large-mantissa f64 like
//     -3.14) couldn't round-trip through a JS Number, so they came back with
//     ~3e-12 drift from the lo/hi reassembly.
//   - Integer-literal NaN payload constants like `0x7ff0000000000000` are
//     already imprecise as JS Number literals.
// f32 stays on `number` (32 bits fit safely), f64 returns `bigint`.

// Module-level codec singleton, matching the convention in stream.ts /
// wat-writer.ts / binary-reader.ts / lexer-source.ts: TextDecoder is stateless
// under .decode(), so one shared instance avoids reallocating per call.
//
// `ignoreBOM: true` reads confusingly — it means "do NOT give U+FEFF its
// byte-order-mark meaning", i.e. keep it as an ordinary character. A wasm name
// is a byte string, and names.wast exports one that is exactly the UTF-8 BOM
// (EF BB BF) to check that. Stripping it produced a SECOND empty export name
// and V8 rejected the module for a duplicate export. Only the whole-file
// decode in lexer-source.ts should strip a leading BOM.
const TEXT_DECODER = new TextDecoder('utf-8', { ignoreBOM: true });

const F32_BUF = new ArrayBuffer(4);
const F32_VIEW = new DataView(F32_BUF);
const F64_BUF = new ArrayBuffer(8);
const F64_VIEW = new DataView(F64_BUF);

function f32ValueToBits(v: number): number {
  F32_VIEW.setFloat32(0, v, true);
  return F32_VIEW.getUint32(0, true);
}

/**
 * The f32 bits of the integer `n`, rounded ONCE, to nearest with ties to even (`-0` for a negative
 * zero is the caller's). An integer-spelled `f32.const` went through `Number(n)` first, rounding
 * to f64, and then to f32 — twice: `18014399583223809` (2^54 + 2^30 + 1) lands on an f32 midpoint
 * after the first and came out 0x1p+54 instead of 0x1.000002p+54, with no diagnostic (code lens
 * pass 3, 2026-10-28; upstream wabt and wasm-tools round once). An integer is never subnormal.
 */
function integerToF32Bits(n: bigint): number {
  const sign = n < 0n ? 0x80000000 : 0;
  let mag = n < 0n ? -n : n;
  if (mag === 0n) return sign;
  let shift = mag.toString(2).length - 24;
  if (shift > 0) {
    const rem = mag & ((1n << BigInt(shift)) - 1n);
    const half = 1n << BigInt(shift - 1);
    mag >>= BigInt(shift);
    if (rem > half || (rem === half && (mag & 1n) === 1n)) mag += 1n;
    if (mag === 1n << 24n) {
      mag >>= 1n;
      shift += 1;
    }
  } else {
    mag <<= BigInt(-shift);
  }
  // `mag` is now 24 bits, 1.f × 2^23; the value is mag × 2^shift.
  const biased = 23 + shift + 127;
  if (biased >= 0xff) return (sign | 0x7f800000) >>> 0;
  return (sign | (biased << 23) | Number(mag & 0x7fffffn)) >>> 0;
}

function f64ValueToBits(v: number): bigint {
  F64_VIEW.setFloat64(0, v, true);
  return F64_VIEW.getBigUint64(0, true);
}

/**
 * Report every branch target in `body` that names a label not in scope.
 *
 * Labels are LEXICAL and fully known at parse time, so `(block $l (br $l0))` is
 * malformed, not merely invalid. `resolveNames` already reports it — but
 * `resolveNames` is a separate pass that `parseWatModule` does not run, so the
 * parser accepted it and only `wat2wasm` (which runs both) caught it. Checking
 * here puts the diagnostic where the spec puts it, and at the branch's own
 * location rather than the enclosing function's.
 *
 * This CHECKS ONLY: it resolves nothing and rewrites no `Var`, so the worst it
 * can do is report an error that is not there — which the parse-clean and
 * V8-valid metrics see immediately. Resolution stays in `resolveNames`, which
 * still owns it for IR that never came from text.
 *
 * Two scoping details, both of them past bugs (T7.6, T9.8, and the legacy-EH
 * work):
 *
 *   - a `try_table`'s CATCH targets resolve in the ENCLOSING scope, so they
 *     are checked before the `try_table`'s own label is pushed;
 *   - a legacy `try`'s `delegate` likewise targets the OUTER scope, so it is
 *     checked after the try's label is popped.
 *
 * `ExprVisitor` walks neither a catch clause's target nor a delegate, so both
 * are read here explicitly.
 */
function checkLabelScopes(
  body: Expr[],
  report: (loc: Location, msg: string) => void,
): void {
  const stack: string[] = [];
  const check = (v: Var, loc: Location): void => {
    // A numeric depth is a validator matter, not a naming one.
    if (v.kind !== 'name') return;
    if (!stack.includes(v.name)) report(loc, `undefined label ${v.name}`);
  };
  const push = (label: string): Result => {
    stack.push(label);
    return Result.Ok;
  };
  const pop = (): Result => {
    stack.pop();
    return Result.Ok;
  };
  const visitor = new ExprVisitor({
    beginBlockExpr: (e) => push(e.label),
    endBlockExpr: () => pop(),
    beginLoopExpr: (e) => push(e.label),
    endLoopExpr: () => pop(),
    beginIfExpr: (e) => push(e.label),
    endIfExpr: () => pop(),
    beginTryExpr: (e) => push(e.label),
    // `delegate` REPLACES `end` as the block terminator — it is a different
    // opcode, not an extra one — so `ExprVisitor` fires `onDelegateExpr`
    // INSTEAD of `endTryExpr`, exactly as the binary writer, the WAT writer
    // and the validator all rely on. This is therefore where the try's own
    // label leaves scope; popping in `endTryExpr` alone would leak it into
    // every branch that followed, and would never check the delegate at all.
    onDelegateExpr: (e) => {
      pop();
      // AFTER the pop: `try … delegate $l` names a target OUTSIDE the try.
      if (e.delegate !== undefined) check(e.delegate, locOf(e));
      return Result.Ok;
    },
    endTryExpr: () => pop(),
    beginTryTableExpr: (e) => {
      // BEFORE the push, for the same reason in the other direction.
      for (const c of e.catches) check(c.target, locOf(c));
      return push(e.label);
    },
    endTryTableExpr: () => pop(),
    onBrExpr: (e) => {
      check(e.target, locOf(e));
      return Result.Ok;
    },
    onBrOnExpr: (e) => {
      check(e.target, locOf(e));
      return Result.Ok;
    },
    onBrTableExpr: (e) => {
      for (const t of e.targets) check(t, locOf(e));
      check(e.defaultTarget, locOf(e));
      return Result.Ok;
    },
    onRethrowExpr: (e) => {
      check(e.target, locOf(e));
      return Result.Ok;
    },
  });
  visitor.visitExprList(body);
}

/**
 * Read the payload of an explicit NaN literal (`nan:0x7f_ffff`).
 *
 * Returns null when the payload is absent or malformed. The earlier code
 * called `BigInt(text.split(':')[1])` bare: it neither stripped the `_` digit
 * separators the surrounding hexfloat / float branches already strip, nor
 * guarded the call — so `nan:0x7f_ffff` escaped the parser as a raw
 * `SyntaxError` instead of being reported as a parse error (const.wast,
 * simd_splat.wast). A parser must never throw on malformed input.
 */
function parseNanPayload(text: string): bigint | null {
  const payloadStr = (text.split(':')[1] ?? '').replace(/_/g, '');
  // Only the `0x…` spelling is legal here, and BigInt would happily accept
  // other forms (decimal, `0b…`) that the grammar does not.
  if (!/^0[xX][0-9a-fA-F]+$/.test(payloadStr)) return null;
  try {
    return BigInt(payloadStr);
  } catch {
    return null;
  }
}

function parseF32LiteralBits(lit: { literalType: LiteralType; text: string }): number | null {
  const { literalType, text } = lit;
  if (literalType === LiteralType.Infinity) {
    return text.startsWith('-') ? 0xff800000 : 0x7f800000;
  }
  if (literalType === LiteralType.Nan) {
    if (text.includes(':')) {
      const payload = parseNanPayload(text);
      if (payload === null) return null;
      const sign = text.startsWith('-') ? 0x80000000 : 0;
      // f32 is 1 sign + 8 exponent + 23 mantissa, so the NaN payload field is
      // 23 bits, and a payload names a NaN only when it is in [1, 2^23-1].
      // Masking instead of checking made both ends silently WRONG: `nan:0x0`
      // has no bits set, so it emitted 0x7f800000 -- INFINITY, not a NaN at
      // all -- and an oversized payload was truncated into a different NaN.
      // (The mask was 0x3fffff for four releases, which lost `nan:0x400000`
      // the same way; `literal.ts`'s F32_MANTISSA_MASK already had it right.)
      if (payload <= 0n || payload > 0x7fffffn) return null;
      return sign | 0x7f800000 | Number(payload);
    }
    return text.startsWith('-') ? 0xffc00000 : 0x7fc00000;
  }
  if (literalType === LiteralType.Hexfloat) {
    const bits = hexFloatToBits(text.replace(/_/g, ''), 23, 8);
    return bits === null ? null : Number(bits);
  }
  if (literalType === LiteralType.Float) {
    // Exact single-rounding decimal→f32 (see decimalToBits). Fall back to the
    // double-rounding path only if the literal doesn't match the decimal
    // grammar, which shouldn't happen for a lexer-classified Float.
    const clean = text.replace(/_/g, '');
    const bits = decimalToBits(clean, 23, 8);
    return bits === null ? f32ValueToBits(parseFloat(clean)) : Number(bits);
  }
  // Integer literal used in float position (e.g., `f32.const 1`) — decimal
  // float value, NOT raw bit pattern. The "raw bits" interpretation came
  // from a misread of the wabt-ts intermediate type; the spec says these
  // are floating-point literals.
  const n = parseNatText(text);
  if (n === null) return null;
  // Rounded once (see `integerToF32Bits`); `-0` keeps its sign as before.
  return n === 0n ? f32ValueToBits(text.trimStart().startsWith('-') ? -0 : 0) : integerToF32Bits(n);
}

function parseF64LiteralBits(lit: { literalType: LiteralType; text: string }): bigint | null {
  const { literalType, text } = lit;
  if (literalType === LiteralType.Infinity) {
    return text.startsWith('-') ? 0xfff0000000000000n : 0x7ff0000000000000n;
  }
  if (literalType === LiteralType.Nan) {
    if (text.includes(':')) {
      const raw = parseNanPayload(text);
      if (raw === null) return null;
      const sign = text.startsWith('-') ? 0x8000000000000000n : 0n;
      // As for f32: the payload field is 52 bits and 0 is not a NaN.
      if (raw <= 0n || raw > 0x000fffffffffffffn) return null;
      return sign | 0x7ff0000000000000n | raw;
    }
    return text.startsWith('-') ? 0xfff8000000000000n : 0x7ff8000000000000n;
  }
  if (literalType === LiteralType.Hexfloat) {
    return hexFloatToBits(text.replace(/_/g, ''), 52, 11);
  }
  if (literalType === LiteralType.Float) {
    return f64ValueToBits(parseFloat(text.replace(/_/g, '')));
  }
  const n = parseNatText(text);
  if (n === null) return null;
  return f64ValueToBits(Number(n));
}

// ---------------------------------------------------------------------------
// Top-level exported parse functions
// ---------------------------------------------------------------------------

/** Return value from {@link parseWatModule}. */
export interface ParseWatResult {
  /** The parsed module IR. May be a partial IR if `errors` is non-empty. */
  readonly module: Module;
  /** Parse errors. Empty array on success. */
  readonly errors: WabtError[];
}

/** Return value from {@link parseWastScript}. */
export interface ParseWastResult {
  /** The parsed script (module + spec-test commands). */
  readonly script: WastScript;
  /** Parse errors. Empty array on success. */
  readonly errors: WabtError[];
}

/**
 * Run a lex+parse pass, converting any escaping exception into a parse error.
 *
 * Malformed input must always come back as an `errors` entry, never as a
 * thrown exception — a caller feeding the parser untrusted text should not
 * have to wrap it in try/catch. `nan:0x7f_ffff` used to escape as a raw
 * `SyntaxError` from `BigInt()`; that specific hole is fixed at the source
 * (see {@link parseNanPayload}), and this is the backstop for the next one.
 *
 * The backstop reports rather than swallows: an exception here is a wabt-ts
 * bug, so it surfaces as a loud "internal parser error" carrying the original
 * message, and the partial result built so far is returned alongside it.
 */
/**
 * How deep the parser will RECURSE on `tokens`, found without recursing: open parentheses plus
 * the linear `block` … `end` nesting (a `try` … `delegate` closes too). An upper bound on the
 * expression tree's depth — it counts the `(module (func …` framing and every `(param …)` — so
 * the parser refuses only what is clearly past the limit, and {@link moduleTooDeep} judges the
 * built tree exactly.
 */
function parseDepth(tokens: readonly Token[]): number {
  let parens = 0, linear = 0, max = 0;
  // Whether each OPEN parenthesis counted as a level: `(then`, `(else`, `(do`, `(catch …` and
  // `(catch_all` open a list of instructions, which is not a level (the unit: ir/nesting.ts).
  // 🔧 They were counted, so a folded text nest of `if`s or `try`s was refused at ~136 levels
  // though the binary route takes 256 (C-H5).
  const counted: boolean[] = [];
  // Whether each open parenthesis is a region opener at all (counted or not).
  const regions: boolean[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!.tokenType;
    // `(@metadata.code.…` is a token too (LparAnn), and its `)` is counted below: left out, each
    // one hid a level (C-H3). The other annotations are skipped by the lexer, no token at all.
    if (t === TokenType.Lpar || t === TokenType.LparAnn) {
      const next = tokens[i + 1]?.tokenType;
      const region = t === TokenType.Lpar &&
        (next === TokenType.Then || next === TokenType.Else || next === TokenType.Do ||
          next === TokenType.Catch || next === TokenType.CatchAll);
      // 🔧 A region opener directly inside ANOTHER region opener (`(do (catch_all (catch_all …`)
      // is no list of a construct's: it is malformed, and counted. Left uncounted, 2,000 of them
      // reached the parser, one "expected )" per token, each quoting its line (hardening F2).
      const counts = !region || regions[regions.length - 1] === true;
      counted.push(counts);
      regions.push(region);
      if (counts) parens++;
    } else if (t === TokenType.Rpar) {
      regions.pop();
      if (counted.pop() === true) parens--;
    } else if (isBlockInstr(t) && tokens[i - 1]?.tokenType !== TokenType.Lpar) linear++;
    else if (t === TokenType.End) linear = Math.max(0, linear - 1);
    // `try` … `delegate` closes a LINEAR `try`; the folded `(delegate $l)` closes only its own
    // parenthesis (counted above). 🔧 It closed a linear level too, so `block (try (delegate 0))`
    // repeated hid every `block` from the count: 100,000 deep reached the recursion (C-H3).
    else if (t === TokenType.Delegate && tokens[i - 1]?.tokenType !== TokenType.Lpar) {
      linear = Math.max(0, linear - 1);
    }
    if (parens + linear > max) max = parens + linear;
  }
  return max;
}

/**
 * Levels of framing the token count includes and a tree does not: `(module`, `(func`, a WAST
 * command such as `(assert_return (invoke …` — and room for them. The parser's own capacity (425
 * levels at the lowest, measured 2026-11-13) is far above {@link MAX_NESTING_DEPTH} plus this.
 */
const PARSE_FRAMING = 16;

function runParse<T>(
  src: LexerSource | string,
  build: (parser: WastParser) => T,
  empty: () => T,
): { value: T; errors: WabtError[] } {
  const lexer = new WastLexer(src);
  let parser: WastParser | null = null;
  try {
    const tokens = lexer.tokenize();
    // The one nesting limit (ir/nesting.ts), before the recursive parser can run out of stack —
    // so the refusal is the same words on every runtime, never the host's stack overflowing.
    if (parseDepth(tokens) > MAX_NESTING_DEPTH + PARSE_FRAMING) {
      const errors: WabtError[] = [...lexer.errors];
      addError(errors, unknownLocation(), NESTING_OVER_LIMIT);
      return { value: empty(), errors };
    }
    parser = new WastParser(tokens);
    const value = build(parser);
    if (parser.nestingRefused) {
      const errors: WabtError[] = [...lexer.errors];
      addError(errors, unknownLocation(), NESTING_OVER_LIMIT);
      return { value: empty(), errors };
    }
    return { value, errors: [...lexer.errors, ...parser.errors] };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const errors: WabtError[] = [...lexer.errors, ...(parser?.errors ?? [])];
    addError(
      errors,
      unknownLocation(),
      isStackExhausted(e) ? NESTING_TOO_DEEP : `internal parser error: ${message}`,
    );
    return { value: empty(), errors };
  }
}

/** Parse a WAT text file into a Module IR. */
export function parseWatModule(src: LexerSource | string): ParseWatResult {
  const { value: module, errors } = runParse(src, (p) => p.parseModule(), makeModule);
  // The built tree, judged exactly: a linear operand chain nests without a parenthesis.
  const over = moduleLimitProblem(module);
  if (over !== undefined) {
    addError(errors, unknownLocation(), over);
    return { module: makeModule(), errors };
  }
  return { module, errors };
}

/** Parse a WAST script file into a WastScript. */
export function parseWastScript(src: LexerSource | string): ParseWastResult {
  const { value: script, errors } = runParse(
    src,
    (p) => p.parseScript(),
    () => ({ filename: '', commands: [] }),
  );
  return { script, errors };
}

// ---------------------------------------------------------------------------
// The instruction-parsing cycle, run without recursion (nesting option 2, 2026-11-30)
// ---------------------------------------------------------------------------

/**
 * A parse step: a method of the instruction cycle as a generator. It yields the (unstarted)
 * steps of a method it calls and is resumed with that method's result.
 */
type ParseSteps<R> = Generator<ParseSteps<unknown>, R, unknown>;

/**
 * Runs `steps` and every method it calls on an explicit stack, not the host's: the folded and
 * linear block parsers called each other through the instruction list, one host frame each,
 * and `wat2wasm` gave up at ~850 nested folded blocks on V8 — the lowest ceiling once the reader,
 * visitor and interpreter were iterative.
 */
function runParseSteps<R>(steps: ParseSteps<R>): R {
  const open: ParseSteps<unknown>[] = [steps];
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
