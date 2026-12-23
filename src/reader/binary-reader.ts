// Ported from WebAssembly/wabt (https://github.com/WebAssembly/wabt)
// Original source: include/wabt/binary-reader.h, src/binary-reader.cc,
//                  include/wabt/binary-reader-ir.h, src/binary-reader-ir.cc
// Copyright 2016 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

import type { Location } from '../core/error.ts';
import { unknownLocation } from '../core/error.ts';
import { addError, type ErrorList, isStackExhausted, NESTING_TOO_DEEP } from '../core/error.ts';
import {
  type AbstractHeap,
  isReferenceType,
  isValType,
  Type,
  typeToHeapTypeName,
} from '../core/types.ts';
import {
  BinarySection,
  ExternalKind,
  IMPORT_KIND_EXACT_FUNC,
  NameSectionSubsection,
  sectionOrderRank,
  WASM_MAGIC,
  WASM_VERSION,
} from '../core/binary.ts';
import {
  GcOpcode,
  MiscOpcode,
  Opcode,
  PREFIX_GC,
  PREFIX_MISC,
  PREFIX_SIMD,
  PREFIX_THREADS,
} from '../core/opcode.ts';
import { isInstrCode } from '../definitions/instr-code.ts';
import {
  decodeS32Leb128,
  decodeS64Leb128,
  decodeU32Leb128,
  decodeU64Leb128,
} from '../core/leb128.ts';
import {
  countProblem,
  MAX_FUNCTION_PARAMS,
  MAX_FUNCTION_RESULTS,
  MAX_MATERIALIZED_LOCALS,
  MAX_STRUCT_FIELDS,
  maxModuleLocals,
  moduleResultsProblem,
} from '../ir/limits.ts';
export { MAX_MATERIALIZED_LOCALS, maxModuleLocals };
import { applyNameSection, parseNameSection } from './name-section.ts';

// UTF-8 decoder reused across every name read. TextDecoder is stateless when
// called via .decode(); a single module-level instance avoids reallocating
// per call in the hot path.
// `ignoreBOM: true` keeps U+FEFF as an ordinary character instead of treating
// a leading EF BB BF as a byte-order mark. Names in the binary are byte
// strings and one of them may legitimately BE the BOM (names.wast exports it);
// stripping it silently renames the export to "".
const TEXT_DECODER = new TextDecoder('utf-8', { ignoreBOM: true });

/**
 * Strict decoder for NAMES. A wasm name must be valid UTF-8, so an invalid
 * sequence is a malformed MODULE, not a character to be repaired.
 *
 * The lenient decoder above silently substitutes U+FFFD, which turned an
 * invalid import/export name into a DIFFERENT, valid-looking name — and a
 * name is the module's public contract. `fatal: true` makes `decode` throw
 * instead (T12.5).
 */
const STRICT_NAME_DECODER = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
import {
  type ArrayGetExpr,
  type ArrayLenExpr,
  type ArrayNewDataExpr,
  type ArrayNewElemExpr,
  type ArrayNewExpr,
  type ArrayNewFixedExpr,
  type ArraySetExpr,
  type AtomicFenceExpr,
  type BinaryExpr,
  BLOCK_TYPE_VOID,
  type BlockParams,
  type BlockResult,
  blockResult,
  type BlockType,
  blockTypeFuncType,
  blockTypeValue,
  type BrOnExpr,
  type Catch,
  type ConstExpr,
  constF32,
  constF64,
  constI32,
  constI64,
  constV128,
  type Custom,
  type DataDropExpr,
  type ElemDropExpr,
  type Expr,
  type Field,
  type Func,
  type FuncSignature,
  type Global,
  type GlobalGetExpr,
  heapAbstract,
  heapExact,
  type HeapTypeRef,
  type I31GetExpr,
  type Import,
  isSimdLoadOpcode,
  type Limits,
  type LocalGetExpr,
  makeModule,
  type Memory,
  type MemorySizeExpr,
  type Module,
  type NopExpr,
  operandPlaceholder,
  type PopExpr,
  type QuaternaryExpr,
  type RefCastExpr,
  type RefEqExpr,
  type RefFuncExpr,
  type RefGetDescExpr,
  type RefI31Expr,
  type RefNullExpr,
  type RefTestExpr,
  region,
  type RegionExpr,
  type RethrowExpr,
  type SectionMeta,
  type StorageType,
  type StructGetExpr,
  type StructNewExpr,
  type StructSetExpr,
  type Table,
  type TableCatch,
  type TableSizeExpr,
  type Tag,
  type UnreachableExpr,
  type ValueType,
  type Var,
  varIndex,
  varName,
} from '../ir/ir.ts';
import { BrOnOp, locOf } from '../ir/ir.ts';
import { totalFuncs } from '../ir/ir.ts';
import { nameEveryEntity } from '../ir/made-up-names.ts';
import { limitProblem } from '../ir/nesting.ts';
import { applyTextForm, decodeTextForm, TEXT_FORM_SECTION } from '../ir/text-form.ts';
import { pushAll } from '../core/arrays.ts';
import { commitPending, PlaceholderBudget } from '../ir/placeholders.ts';

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/** Options for {@link readBinaryIr}. */
export interface ReadBinaryOptions {
  /** Source filename used in error messages. Default: `'<input>'`. */
  filename?: string;
  /**
   * If true, the `name` custom section is parsed and the names
   * land on `func.name`, `global.name`, etc. If false, the section stays
   * in `module.customSections` unparsed (used by `wasm-strip`): the default here. The tools
   * and `readWasm` pass true.
   */
  readDebugNames?: boolean;
  /**
   * If true (default, as upstream's `stop_on_first_error`), the reader stops
   * at the first error rather than continuing. Pass `false` to collect more.
   *
   * ⚠️ It defaulted to false until 2026-09-29, and nothing passed it, so the
   * `ok()` guard that "halts decoding" never halted: past a bad byte the reader
   * decoded garbage and reported it — up to 9 errors for one malformed binary
   * (`binary.wast:126`: `expected valid local type (got 0x0)` after the real
   * `integer too large`), 75 of the spec's 715 (`bun run diagnostics`).
   */
  stopOnFirstError?: boolean;
}

// ---------------------------------------------------------------------------
// Internal decode frame (label stack entry for function body decoding)
// ---------------------------------------------------------------------------

type FrameKind =
  | 'root' // function body or init expression
  | 'block'
  | 'loop'
  | 'if_then'
  | 'if_else'
  | 'try'
  | 'try_table';

class Frame {
  kind: FrameKind;
  blockType: BlockType;
  label: string;
  stack: Expr[]; // pending value operands
  stmts: Expr[]; // completed statement-level expressions
  loc: Location;

  // if / if_else
  condition: Expr | undefined = undefined;
  ifTrue: Expr[] | undefined = undefined;

  // try
  catches: Catch[] | undefined = undefined;
  tryBody: Expr[] | undefined = undefined;

  // try_table
  tableCatches: TableCatch[] | undefined = undefined;

  // entry parameters, popped from the ENCLOSING stack at the opcode
  params: BlockParams | undefined = undefined;

  /**
   * Put a TYPED `pop` on the operand stack, recording WHERE it was pushed.
   *
   * A typed `pop` stands for a value that is on the wasm stack without any
   * instruction in this region producing it: a carrier's parameter, a `catch`
   * handler's payload (R13, R14), or a multi-result producer's earlier values
   * (R12). An instruction may consume it — so it goes on `stack` — and if none
   * does it is part of what the region holds, so it must be EMITTED, at the
   * point it appeared.
   *
   * `stmts` is what carries that position: the placeholder is appended there
   * when it is pushed, and {@link flush} drops it again if the stack no longer
   * holds it, which is exactly the case where something consumed it. Nothing
   * else reads `stmts` before `flush`, and `pushStmt` never copies a `pop`, so
   * it cannot be emitted twice.
   *
   * 🔧 Without the position, `[...stmts, ...stack]` emitted an entry value AFTER
   * the statements that ran with it already on the stack — and a region's type
   * is its LAST child's, so a parametrised `if`'s arm typed itself from the
   * parameter where the decoder typed it from the arm's last instruction. The
   * first fix for that tracked entry values only; a multi-value placeholder
   * pushed MID-region needs the same thing, so the rule is one rule now.
   */
  pushPlaceholder(type: ValueType, loc: Location): void {
    const p: Expr = { kind: 'pop', type, loc } as Expr;
    this.stack.push(p);
    this.stmts.push(p);
  }

  constructor(kind: FrameKind, blockType: BlockType, label: string, loc: Location) {
    this.kind = kind;
    this.blockType = blockType;
    this.label = label;
    this.stack = [];
    this.stmts = [];
    this.loc = loc;
  }

  flush(): Expr[] {
    // An UNTYPED `pop` nobody consumed is not part of the program: it stands for
    // a value a later instruction was expected to take, it writes nothing, and
    // as a statement it is a node no consumer can type.
    //
    // A TYPED one is different, and it is kept. It stands for a value the FORMAT
    // put on this region's stack — a carrier's parameters, a caught exception's
    // payload (R13, R14) — so it is part of what the region holds even when no
    // instruction takes it, and its type says what. binaryen-ts's decoder has
    // always kept these, and the region's type is its last child's on both
    // sides, so dropping them left a parametrised `if`'s arm typed `none` where
    // the decoder typed it from the parameter (6 nodes, One front end stage 2).
    // A typed `pop` sits in `stmts` at the position it was pushed
    // ({@link pushPlaceholder}); it belongs to the region only while the stack
    // still holds it, since leaving the stack is what consumption means.
    const live = new Set<Expr>(this.stack);
    const result = [
      ...this.stmts.filter((e) => e.kind !== 'pop' || live.has(e)),
      ...this.stack.filter((e) => e.kind !== 'pop'),
    ];
    this.stmts = [];
    this.stack = [];
    return result;
  }

  /**
   * Enter this region with one typed `pop` per value the format pushes here: a
   * carrier's parameters (R14), a `catch` handler's payload (R13). In parameter
   * order, so the LAST is on top and the first consumer takes it — the order
   * they were pushed in.
   *
   * Called again for an `else`, which is what that arm needs: `flush` emptied the
   * frame, and both arms start with the same parameters (evaluated once, before
   * the `if`).
   */
  seed(types: readonly ValueType[], loc: Location, missing: Missing): void {
    if (!missing(types.length)) return;
    for (const t of types) this.pushPlaceholder(t, loc);
  }
}

/**
 * Commit `expr` as a statement, flushing any pending operand values first.
 *
 * The decoder keeps two per-frame lists: `stack` holds values a following
 * instruction might still consume, `stmts` holds committed statements. At
 * `end`, {@link Frame.flush} concatenates them as `[...stmts, ...stack]` —
 * so a value that nobody ends up consuming is emitted AFTER every statement
 * that followed it in the original code.
 *
 * That reordering is silent and it changes what the module means. The case
 * that exposed it:
 *
 *   (block (result i32) (global.get $g) (global.set $g (i32.const 9)))
 *
 * `global.get` goes on the stack, `global.set` is a statement, and the block
 * came back out of `wasm2wat` as `global.set; global.get` — reading the NEW
 * value of the global instead of the old one. No error, just a different
 * program.
 *
 * A pending value is NOT necessarily dead — `global.get; i32.const 10;
 * i32.const 9; global.set; i32.add` consumes both pending values after the
 * statement. Draining commits them anyway, and the later `i32.add` then gets
 * `Nop` operands. That is an inaccurate TREE but a correct BINARY: emitting
 * the drained values in order leaves them on the runtime operand stack, and
 * the Nop operands encode to nothing that disturbs it, so `i32.add` still
 * finds its arguments. (Same mechanism the legacy-EH handler bodies rely on,
 * v1.2.9.) Ordering, by contrast, is not recoverable once lost — which is
 * why draining is the right trade.
 *
 * This mirrors the parser's `pushStmt`, which exists for the identical reason
 * on the other side of the round-trip (v1.3.0).
 */
function pushStmt(stack: Expr[], stmts: Expr[], expr: Expr): void {
  // A `pop` placeholder is NOT a pending instruction: it stands for a value a
  // later instruction will consume — a multi-result producer's earlier values
  // (`pushValues`) — and it writes nothing. It stays on the stack.
  //
  // 🔧 Draining it committed it as a statement, and the instruction that should
  // have consumed it took a fresh placeholder instead: two `local.set`s after a
  // two-result call read back as a stray `pop` statement and a `local.set` of
  // nothing, in 2,727 corpus functions (One front end, stage 2, 2026-09-19).
  commitPending(stack, stmts);
  stmts.push(expr);
}

/**
 * Commit an UNCONDITIONAL transfer — `br`, `br_table`, `return`,
 * `unreachable`, `throw_ref`, a `return_call*` — as upstream's folding counts
 * it (divergence W10b, owner 2026-09-19: "the more accurate the folded nature
 * the better").
 *
 * After a transfer the stack is polymorphic, so the next instruction may take
 * it as an operand: upstream `wasm2wat --fold-exprs` gives these a result
 * count (`GetExprArity`: 1, or a return call's results) and nests them —
 * `(br 0 (br_table 0 0 …))` — where a statement left them siblings. `values`
 * is that count: one goes on the operand stack; none, or several (one stack
 * slot cannot stand for a tuple, as for `br_if`, fix 4), stays a statement.
 * Order is kept either way: a later statement drains the stack first.
 */
function pushTransfer(stack: Expr[], stmts: Expr[], expr: Expr, values: number): void {
  if (values === 1) stack.push(expr);
  else pushStmt(stack, stmts, expr);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A carrier's result TYPES — one enumeration, which `blockResultCount` counts. */
function blockResultTypes(bt: BlockType, m: Module): readonly ValueType[] {
  if (bt.kind === 'void') return [];
  if (bt.kind === 'value') return [bt.type];
  const entry = m.types[bt.typeIdx];
  if (!entry || entry.kind !== 'func') return [];
  return entry.sig.results;
}

function blockResultCount(bt: BlockType, m: Module): number {
  return blockResultTypes(bt, m).length;
}

function blockParamCount(bt: BlockType, m: Module): number {
  if (bt.kind !== 'func_type') return 0;
  const entry = m.types[bt.typeIdx];
  if (!entry || entry.kind !== 'func') return 0;
  return entry.sig.params.length;
}

/**
 * A carrier's DECLARED results and the index its header named, if any (S6 step
 * 5, stage (c2)). A decoded header names an index exactly when it is written as
 * one, so `typeIndex` is present for every `func_type` header and no other.
 */
function headerOf(bt: BlockType, m: Module): { type: BlockResult; typeIndex?: number } {
  if (bt.kind === 'void') return { type: 'none' };
  if (bt.kind === 'value') return { type: bt.type };
  return { type: blockResult(getTypeSig(m, bt.typeIdx).results), typeIndex: bt.typeIdx };
}

/**
 * A carrier's entry parameters, popped from the enclosing `stack` (S6 step 5,
 * stage (c1)): the values move INTO the node instead of staying behind as
 * preceding siblings. Where the stack runs out the value is a `pop`, which
 * writes nothing, so the bytes are what they were.
 */
function entryParams(
  bt: BlockType,
  stack: Expr[],
  m: Module,
  missing: Missing,
): BlockParams | undefined {
  const n = blockParamCount(bt, m);
  if (n === 0 || bt.kind !== 'func_type') return undefined;
  return { types: [...getTypeSig(m, bt.typeIdx).params], values: popN(stack, n, missing) };
}

/**
 * Why a placeholder is TYPED, in one place, since three rules depend on it: the
 * type is what makes a `pop` a VALUE rather than a gap. {@link Frame.flush} keeps
 * a typed one and drops an untyped one; a region's type is its last child's; and
 * `deriveTypes` re-types a CONSUMED `pop` from its own simulated stack, so a
 * consumed placeholder costs nothing and an unconsumed one says what the region
 * holds. binaryen-ts's decoder has always built them this way — `enterParams`,
 * `seedElse`, the `catch` case's `tagParams.map(makePop)`, and `makePop` beneath
 * a multi-result producer. See {@link Frame.pushPlaceholder}.
 */

/**
 * How many values a branch to `depth` carries: a loop's params, a block's
 * results — and for the outermost label, the FUNCTION's results (`rootArity`).
 * The root frame's block type is void, so reading it gave 0, and a branch to
 * the function label carried nothing: `(drop (br_if 0 (i32.const 9) …))` in a
 * function returning `i32` read back as siblings (post-M8 fix 10, W9 (b)).
 */
function brTargetResultCount(
  labelStack: Frame[],
  depth: number,
  m: Module,
  rootArity: number,
): number {
  const idx = labelStack.length - 1 - depth;
  if (idx < 0) return 0;
  const frame = labelStack[idx]!;
  if (frame.kind === 'root') return rootArity;
  if (frame.kind === 'loop') return blockParamCount(frame.blockType, m);
  return blockResultCount(frame.blockType, m);
}

/**
 * The `n`th import of `kind` — an index space counts only its own kind.
 *
 * 🔧 `getFuncSig` and `getTagSig` read `m.imports[n]`, the nth import of ANY
 * kind, so once a global, table or memory import came first every call to an
 * imported function took the wrong signature: `(call $log (global.get $g))`
 * read back as a call with no operands beside a stray `global.get`. The bytes
 * were right; the tree every consumer reads was not (found by S7's
 * reader-agreement measurement, 2026-09-19).
 */
function importsOf(m: Module, kind: ExternalKind): readonly Import[] {
  // Every call asks. 🔧 Each walked the imports: a module of n imports and n calls took n² steps.
  const known = IMPORTS_BY_KIND.get(m);
  const byKind = known !== undefined && known.of === m.imports.length
    ? known.byKind
    : new Map<ExternalKind, Import[]>();
  if (byKind !== known?.byKind) {
    for (const imp of m.imports) {
      const list = byKind.get(imp.kind);
      if (list === undefined) byKind.set(imp.kind, [imp]);
      else list.push(imp);
    }
    IMPORTS_BY_KIND.set(m, { of: m.imports.length, byKind });
  }
  return byKind.get(kind) ?? [];
}

/** A module's imports of each kind, in order, while it has `of` of them. */
const IMPORTS_BY_KIND = new WeakMap<
  Module,
  { of: number; byKind: Map<ExternalKind, Import[]> }
>();

function getFuncSig(m: Module, funcIdx: number): FuncSignature {
  const imports = importsOf(m, ExternalKind.Func);
  if (funcIdx < imports.length) {
    const imp = imports[funcIdx];
    if (imp && imp.kind === ExternalKind.Func) return imp.func.sig;
    return { params: [], results: [] };
  }
  const def = m.functions[funcIdx - imports.length];
  return def ? def.sig : { params: [], results: [] };
}

function getTypeSig(m: Module, typeIdx: number): FuncSignature {
  const entry = m.types[typeIdx];
  if (!entry || entry.kind !== 'func') return { params: [], results: [] };
  return entry.sig;
}

function getTagSig(m: Module, tagIdx: number): FuncSignature {
  const imports = importsOf(m, ExternalKind.Tag);
  if (tagIdx < imports.length) {
    const imp = imports[tagIdx];
    if (imp && imp.kind === ExternalKind.Tag) return imp.tag.sig;
    return { params: [], results: [] };
  }
  const def = m.tags[tagIdx - imports.length];
  return def ? def.sig : { params: [], results: [] };
}

/** Whether so many placeholders more may be made; the reader has reported it when not. */
type Missing = (count: number) => boolean;

/** The last `n` of `stack`, or all it has: a branch's values, which may stand below its region. */
function popUpTo(stack: Expr[], n: number): Expr[] {
  const has = Math.max(0, Math.min(n, stack.length));
  return stack.splice(stack.length - has, has);
}

/** The last `n` of `stack`, a placeholder first for each it does not have. */
function popN(stack: Expr[], n: number, missing: Missing): Expr[] {
  const short = Math.max(0, n - stack.length);
  if (!missing(short)) return [];
  const result: Expr[] = [];
  for (let i = 0; i < short; i++) {
    result.push(operandPlaceholder({ filename: '', line: 0, column: 0, offset: 0 }));
  }
  pushAll(result, stack.splice(stack.length - (n - short), n - short));
  return result;
}

/**
 * Push one stack entry per VALUE `node` produces: a multi-result producer takes
 * `count` slots — the node itself on top, a `pop` placeholder beneath it for
 * each earlier value.
 *
 * 🔧 The stack held one entry per NODE, so a consumer popping two values took
 * the producer AND ITS NEIGHBOUR:
 * `(call $add2 (local.get 0) (call $take2 (call $pair)))`, with `$pair`
 * returning two values, read back with the `local.get` hanging on `$take2` and
 * a placeholder left for `$add2`. The bytes were right; the tree every consumer
 * reads was not (41 corpus functions; One front end, stage 2, 2026-09-19).
 * binaryen-ts's decoder has modelled it this way all along.
 */
function pushValues(
  frame: Frame,
  node: Expr,
  types: readonly ValueType[],
  loc: Location,
  missing: Missing,
): void {
  // 🔧 The placeholders were UNTYPED, and `flush` drops an untyped `pop`: a
  // two-result call whose FIRST value nothing consumed came back as the call
  // alone, where the decoder has `pop` then call (315 corpus functions, the
  // largest route difference left after R13 / R14). Typed, they carry their
  // value's type and survive in place (R12, completed 2026-09-20).
  if (missing(types.length - 1)) {
    for (const t of types.slice(0, -1)) frame.pushPlaceholder(t, loc);
  }
  frame.stack.push(node);
}

// ---------------------------------------------------------------------------
// BinaryReader class
// ---------------------------------------------------------------------------

/**
 * Single-class wasm binary decoder. Reads a `.wasm` byte buffer and
 * produces a {@link Module} IR by inlining every section decoder and
 * maintaining a per-frame operand stack during function-body decoding
 * (the stack-to-tree conversion that turns linear bytecode into the
 * IR's nested {@link Expr} shape).
 *
 * Prefer the higher-level {@link readBinaryIr} entry point in most
 * cases; instantiate `BinaryReader` directly only if you need fine-
 * grained control over partial section reads.
 */

/**
 * SIMD arith/convert sub-opcodes (the `0xfd` group) that pop ONE operand.
 * Everything else in the arith/convert space is binary (pop 2); the lone
 * non-relaxed ternary is `v128.bitselect` (0x52), handled separately. Derived
 * from the canonical names in `core/opcode.ts`. Used by `decodeSimdOp` — the
 * earlier code assumed every op in this space was binary, so it mis-popped a
 * second operand for every unary op (abs/neg/sqrt/ceil/floor/trunc/nearest/
 * popcnt/all_true/bitmask/extend/extadd_pairwise/trunc_sat/convert/not/
 * any_true/demote/promote), corrupting the operand-stack reconstruction.
 */
const SIMD_UNARY_OPS: ReadonlySet<number> = new Set([
  // Relaxed SIMD (sub-opcodes >= 0x100). Without these the decoder fell
  // through to its binary default and popped two operands for a one-operand
  // instruction, so wasm2wat emitted `nop`.
  0x101,
  0x102,
  0x103,
  0x104, // i32x4.relaxed_trunc_{f32x4_s,f32x4_u,f64x2_s_zero,f64x2_u_zero}
  0x4d,
  0x53, // v128.not, v128.any_true
  0x5e,
  0x5f, // f32x4.demote_f64x2_zero, f64x2.promote_low_f32x4
  0x60,
  0x61,
  0x62,
  0x63,
  0x64, // i8x16 abs/neg/popcnt/all_true/bitmask
  0x67,
  0x68,
  0x69,
  0x6a, // f32x4 ceil/floor/trunc/nearest
  0x74,
  0x75,
  0x7a, // f64x2 ceil/floor/trunc
  0x7c,
  0x7d,
  0x7e,
  0x7f, // extadd_pairwise (i16x8 x2, i32x4 x2)
  0x80,
  0x81,
  0x83,
  0x84, // i16x8 abs/neg/all_true/bitmask
  0x87,
  0x88,
  0x89,
  0x8a, // i16x8 extend_low/high s/u
  0x94, // f64x2.nearest
  0xa0,
  0xa1,
  0xa3,
  0xa4, // i32x4 abs/neg/all_true/bitmask
  0xa7,
  0xa8,
  0xa9,
  0xaa, // i32x4 extend_low/high s/u
  0xc0,
  0xc1,
  0xc3,
  0xc4, // i64x2 abs/neg/all_true/bitmask
  0xc7,
  0xc8,
  0xc9,
  0xca, // i64x2 extend_low/high s/u
  0xe0,
  0xe1,
  0xe3, // f32x4 abs/neg/sqrt
  0xec,
  0xed,
  0xef, // f64x2 abs/neg/sqrt
  0xf8,
  0xf9,
  0xfa,
  0xfb, // i32x4.trunc_sat_f32x4_s/u, f32x4.convert_i32x4_s/u
  0xfc,
  0xfd,
  0xfe,
  0xff, // i32x4.trunc_sat_f64x2_*_zero, f64x2.convert_low_*
]);

/**
 * How the reader's backstop begins the error it reports when the DECODER itself failed — a
 * defect of ours, or the process running out of memory — rather than the bytes: no verdict on
 * the input. 🔧 It was read as one: `invalidity()` (ir/prepare.ts) took it for the validator's
 * diagnostics, so a VALID module that ran the optimizer out of memory came back "not valid:
 * internal decode error: Out of memory" (security review round 2, 2026-11-13).
 */
export const INTERNAL_DECODE_ERROR = 'internal decode error';

/** Whether `errors` holds the backstop's error: the decoder failed, so they judge nothing. */
export function decoderFailed(errors: ErrorList): boolean {
  return errors.some((e) => e.message.startsWith(`${INTERNAL_DECODE_ERROR}: `));
}

export class BinaryReader {
  private data: Uint8Array;
  private pos = 0;
  /** The locals made so far, every function's and import's, params too: held to {@link maxModuleLocals}. */
  private moduleLocals = 0;
  /** The function results and tag parameters used so far: {@link moduleResultsProblem}. */
  private moduleResults = 0;
  /** The operand placeholders made so far, every function. */
  private placeholders: PlaceholderBudget | undefined;
  // Made when first asked for: an error in the constructor would pass the backstop by.
  private readonly missing: Missing = (n) => {
    this.placeholders ??= new PlaceholderBudget(this.data.length);
    return this.placeholders.take(n, (why) => this.err(why));
  };
  private errors: ErrorList;
  private filename: string;
  private hadError = false;
  private opts: ReadBinaryOptions;

  constructor(data: Uint8Array, errors: ErrorList, opts: ReadBinaryOptions = {}) {
    this.data = data;
    this.errors = errors;
    this.filename = opts.filename ?? '';
    this.opts = opts;
  }

  private loc(): Location {
    return { filename: this.filename, line: 0, column: 0, offset: this.pos };
  }

  private err(msg: string): void {
    // Stopping is enforced HERE as well as by the `ok()` loop guards: not every
    // sub-reader checks `ok()` between reads, and each one that does not would
    // otherwise report the garbage it decodes after the real error.
    if (this.hadError && this.opts.stopOnFirstError !== false) return;
    addError(this.errors, this.loc(), msg);
    this.hadError = true;
  }

  private ok(): boolean {
    return !this.hadError || this.opts.stopOnFirstError === false;
  }

  // ---------------------------------------------------------------------------
  // Low-level readers
  // ---------------------------------------------------------------------------

  private readU8(): number {
    if (this.pos >= this.data.length) {
      this.err('unexpected end of binary');
      return 0;
    }
    return this.data[this.pos++]!;
  }

  private peekU8(): number {
    if (this.pos >= this.data.length) return 0;
    return this.data[this.pos]!;
  }

  private readU32Le(): number {
    if (this.pos + 4 > this.data.length) {
      this.err('unexpected end of binary');
      return 0;
    }
    const v = (this.data[this.pos]! |
      (this.data[this.pos + 1]! << 8) |
      (this.data[this.pos + 2]! << 16) |
      (this.data[this.pos + 3]! << 24)) >>> 0;
    this.pos += 4;
    return v;
  }

  // INTENT OF THE FOUR HELPERS BELOW: the `decode*Leb128` functions in
  // `core/leb128.ts` THROW a RangeError on a truncated or over-long encoding,
  // which is right for a pure decoder — but this reader answers to a
  // Result-based contract, and every published binary tool
  // (`wasm2wat`, `wasm-validate`, `wasm-objdump`, `wasm-strip`) sits on top of
  // it. Letting the throw escape turned malformed INPUT into an uncaught
  // exception in a caller that was correctly checking `result`: ~102 of 585
  // truncated / single-byte-corrupted modules crashed each tool (T13.29).
  //
  // So each one converts the throw into a positioned diagnostic and returns a
  // safe zero; `this.hadError` then halts decoding through the existing
  // `ok()` guard. This mirrors T7.1's "never throw, never hang" rule, which was
  // applied to the WAT parser and never to the binary path.
  //
  // Do NOT make `core/leb128.ts` stop throwing to fix this — its callers
  // include the WAT parser, where a throw is the right signal.
  // The conversion belongs at THIS boundary.
  private lebError(e: unknown): void {
    this.err(e instanceof Error ? e.message : String(e));
    // Park the cursor at the end so a caller that ignores `hadError` cannot
    // spin on the same malformed bytes.
    this.pos = this.data.length;
  }

  private readU32Leb(): number {
    try {
      const [v, n] = decodeU32Leb128(this.data, this.pos);
      this.pos += n;
      return v;
    } catch (e) {
      this.lebError(e);
      return 0;
    }
  }

  private readS32Leb(): number {
    try {
      const [v, n] = decodeS32Leb128(this.data, this.pos);
      this.pos += n;
      return v;
    } catch (e) {
      this.lebError(e);
      return 0;
    }
  }

  private readS64Leb(): bigint {
    try {
      const [v, n] = decodeS64Leb128(this.data, this.pos);
      this.pos += n;
      return v;
    } catch (e) {
      this.lebError(e);
      return 0n;
    }
  }

  private readU64Leb(): bigint {
    try {
      const [v, n] = decodeU64Leb128(this.data, this.pos);
      this.pos += n;
      return v;
    } catch (e) {
      this.lebError(e);
      return 0n;
    }
  }

  private readF32Bits(): number {
    const v = this.readU32Le();
    return v;
  }

  private readF64Bits(): bigint {
    if (this.pos + 8 > this.data.length) {
      this.err('unexpected end of binary');
      return 0n;
    }
    let v = 0n;
    for (let i = 0; i < 8; i++) {
      v |= BigInt(this.data[this.pos++]!) << BigInt(i * 8);
    }
    return v;
  }

  private readBytes(n: number): Uint8Array {
    if (this.pos + n > this.data.length) {
      this.err('unexpected end of binary');
      return new Uint8Array(0);
    }
    const bytes = this.data.slice(this.pos, this.pos + n);
    this.pos += n;
    return bytes;
  }

  private readName(): string {
    const len = this.readU32Leb();
    const bytes = this.readBytes(len);
    try {
      return STRICT_NAME_DECODER.decode(bytes);
    } catch {
      this.err('malformed UTF-8 encoding');
      // Fall back to the lenient decode so the rest of the section still
      // parses and one bad name does not cascade into a wall of noise.
      return TEXT_DECODER.decode(bytes);
    }
  }

  // ---------------------------------------------------------------------------
  // Type helpers
  // ---------------------------------------------------------------------------

  /**
   * A VALUE type, where `what` names the slot for the error (`param`, `local`…).
   *
   * 🔧 This returned `b as Type` for ANY byte: a local of type `i8` (`0x78`, a
   * packed FIELD type) or `0x40` decoded, and nothing downstream checked it, so
   * wabt-ts ACCEPTED modules V8 and upstream reject. Found when `ValueType`
   * stopped admitting non-value `Type` members (S6 step 5, item 4 (b)) and this
   * cast became a lie. Upstream's messages: "expected valid local type", "…
   * param type (got -0x8)". A field's packed type is {@link readStorageType}.
   */
  private readValType(what = 'value'): ValueType {
    const at = this.pos;
    const b = this.readU8();
    // `0x64` / `0x63` introduce a CONCRETE typed reference — `(ref H)` /
    // `(ref null H)` — whose heap type follows as a signed LEB. Reading them
    // as a plain one-byte type left the heap type in the stream, desyncing
    // every subsequent field.
    if (b === Type.Ref || b === Type.RefNull) {
      return { heapType: this.readHeapTypeVar(), nullable: b === Type.RefNull };
    }
    if (!isValType(b)) {
      this.pos = at;
      this.err(`expected valid ${what} type (got 0x${b.toString(16)})`);
      this.pos = at + 1;
      return Type.I32;
    }
    return b;
  }

  /** A struct / array field's STORAGE type: a value type, or packed `i8` / `i16`. */
  private readStorageType(): StorageType {
    const b = this.peekU8();
    if (b === Type.I8 || b === Type.I16) {
      this.pos++;
      return b;
    }
    return this.readValType('field');
  }

  /**
   * Read a GC-proposal heap type immediate (signed LEB128). Negative values
   * are single-byte encodings of abstract heap types (matching the wabt-ts
   * `Type.AnyRef` / `EqRef` / … enum entries); non-negative values are
   * indices into the type section. Returns the same {@link HeapTypeRef} shape
   * the WAT parser produces.
   *
   * An UNRECOGNIZED abstract byte stays in the name arm deliberately: this
   * reader must not throw on malformed input (`malformed_never_throws`), and
   * the name arm is the one that already fails loudly at write time. Putting it
   * in the abstract arm would claim it is a keyword this build knows.
   */
  private readHeapTypeVar(): HeapTypeRef {
    const b = this.peekU8();
    // `0x62 u32` — `(exact $t)` (custom descriptors). A u32, not an s33: an
    // exact abstract type has no encoding.
    if (b === 0x62) {
      this.pos++;
      return heapExact(varIndex(this.readU32Leb()));
    }
    if ((b & 0x80) === 0) {
      // Single-byte form: either an abstract heap type (high bit set in the
      // signed sense, so unsigned byte ≥ 0x40) or a tiny non-negative index.
      this.pos++;
      if (b >= 0x40) {
        const name = abstractHeapTypeNameForByte(b);
        if (name !== null) return heapAbstract(name);
        // 🔧 Reported. It was only named, and nothing downstream checked the
        // name: the validator ACCEPTED `0x7f` (i32's code, not a heap type)
        // and the writer then refused the module (open-work 13, the code
        // lens: V8 says "Unknown heap type -1").
        this.err(`expected valid heap type (got 0x${b.toString(16)})`);
        return varName(`<heaptype:0x${b.toString(16)}>`);
      }
      return varIndex(b);
    }
    // Multi-byte LEB. May be a large positive index or a negative abstract
    // heap type that didn't fit in one byte (none of the GC spec entries
    // require this, but the decoder must round-trip what writers emit).
    const v = this.readS32Leb();
    if (v < 0) {
      // An abstract heap type is a 7-bit two's-complement value (-0x40 … -1),
      // whatever padding encodes it: its byte is `v & 0x7f`. 🔧 This took
      // `(-v) & 0x7f`, so a padded `func` (-16) read as 0x10, and an
      // out-of-range -112 read as `func` (0x70) and was accepted.
      const code = v & 0x7f;
      const name = v >= -0x40 ? abstractHeapTypeNameForByte(code) : null;
      if (name !== null) return heapAbstract(name);
      this.err(`expected valid heap type (got ${v})`);
      return varName(`<heaptype:${v}>`);
    }
    return varIndex(v);
  }

  private readBlockType(): BlockType {
    const b = this.peekU8();
    if ((b & 0x80) === 0) {
      this.pos++;
      if (b === 0x40) return BLOCK_TYPE_VOID;
      // ⚠️ `0x63` / `0x64` are `(ref null ht)` / `(ref ht)` — the tag byte is
      // FOLLOWED BY a heap type, exactly as in `readValueType`.
      //
      // Reading only the tag left that heap-type byte in the instruction
      // stream, where the next decode step consumed it as an OPCODE. A
      // `(block (result (ref 0)))` decoded as a block with a phantom
      // `unreachable` inside it and a block type missing its heap index — and
      // the module still round-tripped BYTE-IDENTICALLY, because the writer
      // emitted that phantom instruction as the very byte it was mis-read from.
      //
      // Byte equality hid it completely. What did not hide it: the spec suite,
      // where the same gap let two INVALID modules through (`ref.wast:65,69`)
      // because a heap index that was never stored could never be range-checked.
      if (b === Type.Ref || b === Type.RefNull) {
        return blockTypeValue({
          heapType: this.readHeapTypeVar(),
          nullable: b === Type.RefNull,
        });
      }
      if (b >= 0x40) {
        if (isValType(b)) return blockTypeValue(b);
        this.err('expected valid block signature type');
        return BLOCK_TYPE_VOID;
      }
      return blockTypeFuncType(b);
    }
    // Multi-byte: read as s33 for type index
    const v = this.readS32Leb();
    if (v < 0) {
      // 🔧 A value type is its one byte: `81 7f` (-127) was read as `i32` (the 4.3.0 review).
      this.err('expected valid block signature type');
      return BLOCK_TYPE_VOID;
    }
    return blockTypeFuncType(v);
  }

  /**
   * `allowPageSize` says whether the custom-page-sizes flag bit is legal here:
   * true for a memory, false for a TABLE, which is counted in elements and has
   * no page size. It is a parameter rather than a check on the decoded value
   * because those are different questions — a table carrying the bit is
   * malformed however plausible the value after it looks.
   */
  /**
   * Read a tag's ATTRIBUTE byte, which the spec defines as 0x00 (exception).
   *
   * Both tag paths read it into nowhere, so `0x01` and `0xff` decoded to
   * exactly the same tag as `0x00` — a malformed module accepted silently, and
   * the same "we consume it and ignore it" shape as the element kind byte and
   * the mutability byte (T12.8). Our own binary writer emits 0x00 with the
   * comment "only valid value"; this is the reader half of a rule the producer
   * already knew.
   *
   * Returns false when the caller should stop.
   */
  private readTagAttribute(): boolean {
    const attr = this.readU8();
    if (attr !== 0x00) {
      this.err(`malformed tag attribute: 0x${attr.toString(16)}`);
      return false;
    }
    return true;
  }

  private readLimits(allowPageSize = true): Limits {
    const flags = this.readU8();
    // Only four flag bits are defined (max / shared / 64-bit / custom page
    // size). Masking each one out individually meant an undefined bit was
    // silently IGNORED: `0x10` decoded as a plain `(memory 0)`.
    if ((flags & ~0x0f) !== 0) this.err(`malformed limits flags: 0x${flags.toString(16)}`);
    const hasMax = (flags & 0x01) !== 0;
    const isShared = (flags & 0x02) !== 0;
    const is64 = (flags & 0x04) !== 0;
    const hasCustomPageSize = (flags & 0x08) !== 0;
    // Every limit is a u64 on the wire (Wasm 3.0), whatever the index type;
    // the index type bounds the VALUE, which is the validator's call. Read as
    // u32 for a 32-bit memory or table, `(memory 0x1_0000_0000)` came back
    // MALFORMED ("integer too large") where wasm-tools and the spec say
    // INVALID (memory.wast, table.wast). binary-leb128.wast's too-long limits
    // are 11-byte LEBs: one past u64's ten, so they stay malformed.
    const readSize = (): bigint => this.readU64Leb();
    const initial = readSize();
    const max = hasMax ? readSize() : undefined;
    const limits: Limits = { initial, isShared, is64 };
    if (max !== undefined) limits.max = max;
    // ORDER: the page-size field TRAILS min/max, so it is read last — reading
    // it with the flag byte would mis-frame every following field. The VALUE is
    // not checked here; `validateModule` owns "is this a legal page size", so a
    // bad one is an invalid module with a named error rather than a decode
    // failure.
    if (hasCustomPageSize) {
      if (!allowPageSize) {
        this.err('malformed limits flags: a table has no page size');
        return limits;
      }
      const v = this.readU32Leb();
      // Bound only what the field must HOLD; legality (0 or 16) is the
      // validator's call. Unbounded, a log2 of 2^31 reached the WAT writer's
      // `2 ** log2` and printed `(pagesize Infinity)`.
      if (v > 64) {
        this.err(`invalid page size: 2^${v}`);
        return limits;
      }
      limits.pageSizeLog2 = v;
    }
    return limits;
  }

  private readMemArg(): { align: number; offset: bigint; memidx: Var } {
    const alignFlags = this.readU32Leb();
    // Bits 0-5 are the alignment exponent and bit 6 says an explicit memory
    // index follows. Nothing above bit 6 is defined, and `& 0x3f` DISCARDED
    // it: `align=0x80` decoded as alignment exponent 0, which is a different
    // instruction that V8 happily runs.
    if (alignFlags > 0x7f) this.err(`malformed memop flags: 0x${alignFlags.toString(16)}`);
    const hasMemIdx = (alignFlags & 0x40) !== 0;
    const alignLog2 = alignFlags & 0x3f;
    // `2 **`, NOT `1 <<`. JS shift operands are taken mod 32, so `1 << 32` is
    // 1 and `1 << 33` is 2: an absurd alignment exponent WRAPPED into a small
    // plausible one. The validator then compared that against the opcode's
    // natural alignment, found it smaller, and accepted a module V8 and
    // Wasmtime both reject — and `wasm2wat` printed it as `align=1`, so
    // re-encoding produced a VALID module that is a different instruction.
    // That is the T11 class (the pipeline must never repair invalid input),
    // reached through the decoder rather than the encoder. Exponents 31 and 63
    // happened to wrap to a NEGATIVE value and were rejected by accident,
    // which is why this looked covered.
    const align = 2 ** alignLog2;
    const memidx = hasMemIdx ? this.readU32Leb() : 0;
    // The memarg OFFSET is u64 under memory64 — align64.wast stores at
    // 0xffffffffffffffff — and reading it as u32 threw "LEB128 u32 overflow"
    // on a binary V8 accepts. A value that fits in u32 encodes identically, so
    // reading u64 unconditionally is safe; the IR field is already `bigint`.
    const offset = this.readU64Leb();
    return { align, offset, memidx: varIndex(memidx) };
  }

  private readRefType(): ValueType {
    // Element types can be CONCRETE typed references, whose heap type follows
    // the 0x64 / 0x63 marker. Reading a single byte left the heap type in the
    // stream, so every following field of the table entry was shifted by one
    // (`(table $x 1 (ref null $t))` came back as `(table 0 ref null)`).
    const t = this.readValType();
    // And it has to BE a reference type. `readValType` accepts any value type,
    // so an element segment declaring element type `i32` decoded to a table of
    // i32 rather than being rejected.
    if (typeof t === 'number' && !isReferenceType(t)) {
      this.err(`malformed reference type: 0x${(t as number).toString(16)}`);
    }
    return t;
  }

  // ---------------------------------------------------------------------------
  // Section readers
  // ---------------------------------------------------------------------------

  /**
   * Read the type section: a vector of REC GROUPS.
   *
   *   rectype  ::= 0x4e vec(subtype) | subtype
   *   subtype  ::= 0x50 vec(typeidx) comptype   (sub, non-final)
   *              | 0x4f vec(typeidx) comptype   (sub final)
   *              | comptype                     (shorthand for sub final, no supers)
   *
   * The vector counts GROUPS while the type index space counts SUBTYPES, so a
   * 2-type `(rec …)` is one vector slot and two indices. Reading the count as
   * a type count (the old behaviour) desyncs on the first explicit group.
   */
  private readTypeSection(m: Module, end: number): void {
    const groupCount = this.readU32Leb();
    // INTENT: the declared count and the entries present must AGREE. Running
    // out of input mid-section is `shortSection()`, not the end of the loop.
    //
    // This was the one section reader of eleven that put `this.pos < end` in
    // the loop CONDITION instead of checking it in the body — so a declared
    // count larger than the entries supplied simply stopped early and reported
    // nothing. `(type count 4294967295)` with no entries decoded to a module
    // with ZERO types and validated clean; V8 rejects it. Its ten siblings all
    // call `shortSection()` (or `this.err`) from inside the loop, which is the
    // pattern to copy (T13.33).
    for (let g = 0; g < groupCount && this.ok(); g++) {
      if (this.pos >= end) return this.shortSection();
      if (this.peekU8() === 0x4e) {
        this.pos++;
        const n = this.readU32Leb();
        const first = m.types.length;
        for (let i = 0; i < n && this.ok(); i++) {
          if (this.pos >= end) return this.shortSection();
          this.readSubType(m);
        }
        // Mark the group on its first entry so the writer can re-emit it — or,
        // for an EMPTY group, in the fidelity table (dropped until code lens
        // pass 3, divergence CL23).
        const head = m.types[first];
        if (head !== undefined) head.recGroupSize = n;
        else if (n === 0) m.fidelity.addEmptyRecGroup(first);
      } else {
        this.readSubType(m);
      }
    }
  }

  /** Read one subtype: the optional `sub` wrapper, then the comptype. */
  private readSubType(m: Module): void {
    const loc = this.loc();
    const marker = this.peekU8();
    let sub: { final: boolean; supertypes: Var[] } | undefined;
    if (marker === 0x4f || marker === 0x50) {
      this.pos++;
      const n = this.readU32Leb();
      const supertypes: Var[] = [];
      for (let i = 0; i < n && this.ok(); i++) supertypes.push(varIndex(this.readU32Leb()));
      sub = { final: marker === 0x4f, supertypes };
    }
    // Custom descriptors: `0x4C x` (describes), then `0x4D y` (descriptor).
    let describes: Var | undefined;
    let descriptor: Var | undefined;
    if (this.peekU8() === 0x4c) {
      this.pos++;
      describes = varIndex(this.readU32Leb());
    }
    if (this.peekU8() === 0x4d) {
      this.pos++;
      descriptor = varIndex(this.readU32Leb());
    }
    const before = m.types.length;
    this.readCompType(m, loc);
    // `sub` and the clauses ride on the entry the comptype just pushed.
    const entry = m.types[before];
    if (entry !== undefined) {
      if (sub !== undefined) entry.sub = sub;
      if (describes !== undefined) entry.describes = describes;
      if (descriptor !== undefined) entry.descriptor = descriptor;
    }
  }

  /** Reports `problem`, if there is one. */
  private limit(problem: string | undefined): void {
    if (problem !== undefined) this.err(problem);
  }

  /** The slots of a function's params: the first of its locals, counted with the module's. */
  private paramSlots(sig: FuncSignature): { type: ValueType }[] {
    if (!this.takeSignature(sig.results.length)) return [];
    return this.takeLocals(sig.params.length) ? sig.params.map((type) => ({ type })) : [];
  }

  /** Whether `n` more function results or tag parameters may be used; an error when not. */
  private takeSignature(n: number): boolean {
    this.moduleResults += n;
    const problem = moduleResultsProblem(this.moduleResults, this.data.length);
    this.limit(problem);
    return problem === undefined;
  }

  /** Whether `n` more locals may be made; an error when not. */
  private takeLocals(n: number): boolean {
    this.moduleLocals += n;
    if (this.moduleLocals <= maxModuleLocals(this.data.length)) return true;
    this.err(
      `too many locals: ${this.moduleLocals} in the module so far exceeds this decoder's ` +
        `limit of ${maxModuleLocals(this.data.length)} for a module of ` +
        `${this.data.length} bytes`,
    );
    return false;
  }

  /** Read the composite part: func (0x60), struct (0x5f), or array (0x5e). */
  private readCompType(m: Module, loc: Location): void {
    const marker = this.readU8();
    if (marker === 0x60) {
      const paramCount = this.readU32Leb();
      const params: ValueType[] = [];
      this.limit(countProblem('function type param', paramCount, MAX_FUNCTION_PARAMS));
      for (let j = 0; j < paramCount && this.ok(); j++) params.push(this.readValType('param'));
      const resultCount = this.readU32Leb();
      this.limit(countProblem('function type result', resultCount, MAX_FUNCTION_RESULTS));
      const results: ValueType[] = [];
      for (let j = 0; j < resultCount && this.ok(); j++) results.push(this.readValType('result'));
      m.types.push({ kind: 'func', name: '', sig: { params, results }, loc });
    } else if (marker === 0x5f) {
      const fieldCount = this.readU32Leb();
      const fields: Field[] = [];
      this.limit(countProblem('struct type field', fieldCount, MAX_STRUCT_FIELDS));
      for (let j = 0; j < fieldCount && this.ok(); j++) {
        const type = this.readStorageType();
        const mutable = this.readMutability();
        fields.push({ name: '', type, mutable });
      }
      m.types.push({ kind: 'struct', name: '', fields, loc });
    } else if (marker === 0x5e) {
      const type = this.readStorageType();
      const mutable = this.readMutability();
      m.types.push({ kind: 'array', name: '', field: { name: '', type, mutable }, loc });
    } else {
      this.err(`unknown type section entry marker: 0x${marker.toString(16)}`);
    }
  }

  /**
   * A section declared more entries than its own bytes can hold.
   *
   * Every entry loop used to be guarded by `this.pos < end`, which STOPS at
   * the section boundary and produces a module with fewer items than the
   * count said -- `(table 1 …)` with no table entry decoded to a module with
   * no tables at all, and an export section claiming two exports decoded to
   * one. The count is part of the encoding; falling short of it is malformed.
   */
  private shortSection(): void {
    this.err('unexpected end of section or function');
  }

  private readImportSection(m: Module, end: number): void {
    const count = this.readU32Leb();
    for (let i = 0; i < count && this.ok(); i++) {
      if (this.pos >= end) return this.shortSection();
      const loc = this.loc();
      const module_ = this.readName();
      const field = this.readName();
      const byte = this.readU8();
      // `0x20` — an EXACT function import (custom descriptors): a function
      // import in every other respect.
      const exact = byte === IMPORT_KIND_EXACT_FUNC;
      const kind = (exact ? ExternalKind.Func : byte) as ExternalKind;

      switch (kind) {
        case ExternalKind.Func: {
          const sigIdx = this.readU32Leb();
          const sig = getTypeSig(m, sigIdx);
          const func: Func = {
            name: '',
            loc,
            typeVar: varIndex(sigIdx),
            sig,
            nodeId: m.fidelity.record({ typeUse: 'resolved', sig }),
            // An imported function has params but no body and no declared locals.
            locals: this.paramSlots(sig),
            body: region([], loc),
          };
          m.imports.push({
            kind: ExternalKind.Func,
            module: module_,
            field,
            func,
            ...(exact ? { exact: true as const } : {}),
          });
          break;
        }
        case ExternalKind.Table: {
          const elemType = this.readRefType();
          const limits = this.readLimits(false);
          const table: Table = { name: '', loc, elemType, limits };
          m.imports.push({ kind: ExternalKind.Table, module: module_, field, table });
          break;
        }
        case ExternalKind.Memory: {
          const limits = this.readLimits();
          const memory: Memory = { name: '', loc, limits };
          m.imports.push({ kind: ExternalKind.Memory, module: module_, field, memory });
          break;
        }
        case ExternalKind.Global: {
          const type = this.readValType('global');
          const mutable = this.readMutability();
          const global: Global = { name: '', loc, type, mutable };
          m.imports.push({ kind: ExternalKind.Global, module: module_, field, global });
          break;
        }
        case ExternalKind.Tag: {
          // The attribute byte must be consumed before the type index, exactly
          // like readTagSection. The earlier code read the type index starting
          // at the attribute byte, so every imported tag resolved to type 0 and
          // the following bytes were misaligned for any subsequent import.
          if (!this.readTagAttribute()) break;
          const sigIdx = this.readU32Leb();
          const sig = getTypeSig(m, sigIdx);
          if (!this.takeSignature(sig.params.length)) break;
          // Which type, not only its signature (Q9).
          const tag: Tag = { name: '', loc, typeVar: varIndex(sigIdx), sig };
          m.imports.push({ kind: ExternalKind.Tag, module: module_, field, tag });
          break;
        }
        default:
          // ⚠️ `0x7f` is not a stray byte — it is the COMPACT IMPORTS proposal's
          // import kind, and it is worth naming rather than reporting as
          // "unknown". `Features.compactImports` exists and can be set, but
          // nothing reads it and nothing here decodes the form, so a caller who
          // enabled the flag and hit this got a diagnostic that pointed nowhere.
          //
          // Naming it is the whole fix. Implementing the proposal is not
          // planned: V8 gates it behind `--experimental-wasm-compact-imports`,
          // so binaries using it are not loadable by default anywhere.
          if (kind === 0x7f) {
            this.err(
              `compact imports (import kind 0x7f) are not supported: the proposal is ` +
                `experimental and this reader decodes only the standard import kinds`,
            );
          }
          this.err(`unknown import kind: ${kind}`);
      }
    }
  }

  private readFunctionSection(m: Module, end: number): void {
    const count = this.readU32Leb();
    for (let i = 0; i < count && this.ok(); i++) {
      if (this.pos >= end) return this.shortSection();
      const loc = this.loc();
      const sigIdx = this.readU32Leb();
      const sig = getTypeSig(m, sigIdx);
      m.functions.push({
        name: '',
        loc,
        typeVar: varIndex(sigIdx),
        sig,
        nodeId: m.fidelity.record({ typeUse: 'resolved', sig }),
        // The params occupy the first slots; the code section adds the rest.
        locals: this.paramSlots(sig),
        body: region([], loc),
      });
    }
  }

  private readTableSection(m: Module, end: number): void {
    const count = this.readU32Leb();
    for (let i = 0; i < count && this.ok(); i++) {
      if (this.pos >= end) return this.shortSection();
      const loc = this.loc();
      // The table-with-init form (reference-types proposal) is signalled by
      // a leading 0x40 byte BEFORE the reftype: `0x40 0x00 reftype limits
      // init_expr`. The simple form is just `reftype limits`. An earlier
      // version of this decoder peeked a flag AFTER the reftype, which
      // confused the limits-flag byte for a "hasInit" indicator and
      // misaligned every subsequent section read. Bug found by the Phase 7
      // bridge dry-run 2026-05-25.
      if (this.peekU8() === 0x40) {
        this.readU8(); // 0x40 tag
        // The byte after 0x40 is RESERVED and defined as 0x00. Reading it into
        // nowhere accepted any value: `40 03 …` decoded to exactly the same
        // table as `40 00 …`. Our own writer emits 0x00 and says so — this is
        // the reader half of a rule the producer already knew (T13.5).
        const reserved = this.readU8();
        if (reserved !== 0x00) {
          this.err(`malformed table init form: reserved byte 0x${reserved.toString(16)}`);
          return;
        }
        const elemType = this.readRefType();
        const limits = this.readLimits(false);
        const init = this.readInitExpr(m);
        m.tables.push({ name: '', loc, elemType, limits, init });
      } else {
        const elemType = this.readRefType();
        const limits = this.readLimits(false);
        m.tables.push({ name: '', loc, elemType, limits });
      }
    }
  }

  private readMemorySection(m: Module, end: number): void {
    const count = this.readU32Leb();
    for (let i = 0; i < count && this.ok(); i++) {
      if (this.pos >= end) return this.shortSection();
      const loc = this.loc();
      const limits = this.readLimits();
      m.memories.push({ name: '', loc, limits });
    }
  }

  private readGlobalSection(m: Module, end: number): void {
    const count = this.readU32Leb();
    for (let i = 0; i < count && this.ok(); i++) {
      if (this.pos >= end) return this.shortSection();
      const loc = this.loc();
      const type = this.readValType('global');
      const mutable = this.readMutability();
      const init = this.readInitExpr(m);
      m.globals.push({ name: '', loc, type, mutable, init });
    }
  }

  private readExportSection(m: Module, end: number): void {
    const count = this.readU32Leb();
    for (let i = 0; i < count && this.ok(); i++) {
      if (this.pos >= end) return this.shortSection();
      const loc = this.loc();
      const name = this.readName();
      const kindByte = this.readU8();
      // The `as ExternalKind` cast this replaced asserted a fact about the byte
      // instead of checking it, so ANY value became a valid export kind and the
      // module was accepted. The import section beside this one has always had
      // the equivalent `default: unknown import kind` arm -- the two dispatches
      // disagreed, and only one of them was wrong.
      //
      // Found by MEASUREMENT, not review: the A3 corruption sweep
      // (`bun run offsets`) flips each byte of a valid module and asks whether
      // reader AND validator still accept what V8 rejects. This field was the
      // one shape the whole pipeline waved through.
      if (
        kindByte !== ExternalKind.Func && kindByte !== ExternalKind.Table &&
        kindByte !== ExternalKind.Memory && kindByte !== ExternalKind.Global &&
        kindByte !== ExternalKind.Tag
      ) {
        this.err(`unknown export kind: ${kindByte}`);
        return;
      }
      const kind = kindByte as ExternalKind;
      const idx = this.readU32Leb();
      m.exports.push({ name, kind, var: varIndex(idx), loc });
    }
  }

  private readStartSection(m: Module, _end: number): void {
    const funcIdx = this.readU32Leb();
    m.start = varIndex(funcIdx);
  }

  private readElemSection(m: Module, end: number): void {
    const count = this.readU32Leb();
    for (let i = 0; i < count && this.ok(); i++) {
      if (this.pos >= end) return this.shortSection();
      const loc = this.loc();
      const flags = this.readU32Leb();
      // Three flag bits are defined (0 … 7); as for data segments, an
      // undefined one was ignored rather than refused.
      if (flags > 7) {
        this.err(`malformed element segment flags: ${flags}`);
        return;
      }
      const isPassive = (flags & 0x01) !== 0;
      const hasExplicitIndex = (flags & 0x02) !== 0;
      const usesExprs = (flags & 0x04) !== 0;

      let kind: 'active' | 'passive' | 'declared' = 'active';
      if (isPassive) {
        if (hasExplicitIndex) kind = 'declared';
        else kind = 'passive';
      }

      let tableVar: Var = varIndex(0);
      let offset: RegionExpr | undefined;

      if (!isPassive) {
        if (hasExplicitIndex) tableVar = varIndex(this.readU32Leb());
        offset = this.readInitExpr(m);
      }

      // The IMPLIED element type differs by form, and conflating them lost the
      // distinction the spec draws between `(elem … $f)` and
      // `(elem … funcref (ref.func $f))`:
      //
      //   funcidx (flags 0-3)  ->  NON-NULLABLE `(ref func)`; every entry is a
      //                            function index, so none can be null
      //   exprs   (flags 4)    ->  `funcref`, the nullable abstract type
      //
      // Only flags 0 and 4 leave it implicit; the rest spell it out.
      let elemType: ValueType = usesExprs
        ? Type.FuncRef
        : { heapType: heapAbstract('func'), nullable: false };
      if (isPassive || hasExplicitIndex) {
        if (usesExprs) {
          elemType = this.readRefType();
        } else {
          // The element KIND byte, which the spec defines as 0x00 and nothing
          // else. Reading it into nowhere accepted any byte at all.
          const kindByte = this.readU8();
          if (kindByte !== 0x00) this.err(`malformed element kind: 0x${kindByte.toString(16)}`);
        }
      }

      const elemExprs: RegionExpr[] = [];
      const elemCount = this.readU32Leb();

      if (usesExprs) {
        for (let j = 0; j < elemCount && this.ok(); j++) {
          elemExprs.push(this.readInitExpr(m));
        }
      } else {
        for (let j = 0; j < elemCount && this.ok(); j++) {
          const funcIdx = this.readU32Leb();
          const entryLoc = this.loc();
          const refExpr: Expr = { kind: 'ref.func', func: varIndex(funcIdx), loc: entryLoc };
          elemExprs.push(region([refExpr], entryLoc));
        }
      }

      m.elements.push({
        name: '',
        loc,
        kind,
        tableVar,
        ...(offset === undefined ? {} : { offset }),
        elemType,
        elemExprs,
      });
    }
  }

  private readTagSection(m: Module, end: number): void {
    const count = this.readU32Leb();
    for (let i = 0; i < count && this.ok(); i++) {
      if (this.pos >= end) return this.shortSection();
      const loc = this.loc();
      if (!this.readTagAttribute()) return;
      const sigIdx = this.readU32Leb();
      const sig = getTypeSig(m, sigIdx);
      if (!this.takeSignature(sig.params.length)) return;
      m.tags.push({ name: '', loc, typeVar: varIndex(sigIdx), sig });
    }
  }

  /**
   * The data-count section declares how many data segments follow.
   *
   * It was read and thrown away with the comment "we don't store it". It is
   * not decoration: `memory.init` and `data.drop` REQUIRE it (the code section
   * is decoded before the data section, so it is the only way to know a data
   * index is in range at that point), and when it is present it must agree
   * with the data section's own count.
   */
  private readDataCountSection(m: Module, _end: number): void {
    this.dataCount = this.readU32Leb();
    // Recorded so the writer keeps a DataCount the module did not need (W6).
    m.hasDataCountSection = true;
  }

  private readDataSection(m: Module, end: number): void {
    const count = this.readU32Leb();
    for (let i = 0; i < count && this.ok(); i++) {
      if (this.pos >= end) return this.shortSection();
      const loc = this.loc();
      const flags = this.readU32Leb();
      // 🔧 Only 0 (active), 1 (passive) and 2 (active, explicit memory) exist.
      // Each bit was tested alone and the rest IGNORED: `0x7f` read as passive
      // and `wasm-validate` passed it (open-work 13, the code lens: V8 says
      // "illegal flag value"; spec `bulk64`, `binary-leb128` mutants).
      if (flags > 2) {
        this.err(`malformed data segment flags: ${flags}`);
        return;
      }
      const isPassive = (flags & 0x01) !== 0;
      const hasExplicitMemIdx = (flags & 0x02) !== 0;

      const kind: 'active' | 'passive' = isPassive ? 'passive' : 'active';
      let memoryVar: Var = varIndex(0);
      let offset: RegionExpr | undefined;

      if (!isPassive) {
        if (hasExplicitMemIdx) memoryVar = varIndex(this.readU32Leb());
        offset = this.readInitExpr(m);
      }

      const dataLen = this.readU32Leb();
      // Where the bytes begin: a `reloc.DATA` entry's offset points into them
      // (open-work 24, `DataSegment.dataLoc`).
      const dataLoc = this.loc();
      const data = this.readBytes(dataLen);

      m.dataSegments.push({
        name: '',
        loc,
        kind,
        memoryVar,
        ...(offset === undefined ? {} : { offset }),
        data,
        dataLoc,
      });
    }
  }

  private readCodeSection(m: Module, end: number): void {
    const count = this.readU32Leb();
    // The code section has exactly one entry per DEFINED function, and
    // `m.functions` holds exactly those (imports live in `m.imports`), so the two
    // counts must agree. Neither side checked, so a
    // module declaring three functions and supplying two bodies decoded to a
    // function with an EMPTY body rather than an error.
    if (count !== m.functions.length) {
      this.err('function and code section have inconsistent lengths');
      return;
    }

    for (let i = 0; i < count && this.ok(); i++) {
      if (this.pos >= end) {
        this.err('unexpected end of section or function');
        return;
      }
      const bodySize = this.readU32Leb();
      const bodyEnd = this.pos + bodySize;
      if (bodyEnd > end) {
        this.err('unexpected end of section or function');
        return;
      }

      // The code section has one entry per DEFINED function (imports excluded),
      // so it lines up 1:1 with m.functions. A previous version added
      // countImports(m, ExternalKind.Func) to the index, which fired only when a module had
      // both imports and defined funcs — unexercised by tests until the
      // Phase 7 dry-run bridged a wabt IR through binaryen-ts.
      const func = m.functions[i];
      if (!func) {
        this.err(`code section function index out of range: ${i}`);
        this.pos = bodyEnd;
        continue;
      }

      func.loc = this.loc();

      // Local declarations. The counts are per-GROUP and the spec caps their
      // SUM at 2^32-1, so four groups of 2^30 overflow while no single one
      // does -- summing in a JS number keeps the check exact.
      const localDeclCount = this.readU32Leb();
      // 🔧 Each group takes at least two bytes (a count, a type). A count of
      // groups the body cannot hold is malformed, as V8 says ("local decls count
      // bigger than remaining function size") — the loop below ran it out: a
      // 5-byte body whose count byte became 0x80 read as ~2.8M groups, each read
      // failing silently past the end, 10–14 s per validation (open-work 13:
      // spec SIMD mutants; the first all-corpus throw-check ran for an hour).
      if (localDeclCount > (bodyEnd - this.pos) / 2) {
        this.err(`local declaration count ${localDeclCount} is larger than the function body`);
        return;
      }
      const groups: { type: ValueType; count: number }[] = [];
      let totalLocals = 0;
      for (let j = 0; j < localDeclCount && this.ok(); j++) {
        const declCount = this.readU32Leb();
        const type = this.readValType('local');
        totalLocals += declCount;
        groups.push({ type, count: declCount });
      }
      if (totalLocals > 0xffff_ffff) {
        this.err('too many locals');
        return;
      }
      // The groups are read BEFORE any slot is made: a single group may declare
      // 2^32 locals in five bytes (binary.41–44 do, deliberately), and the check
      // above is on their SUM. Materializing as they were read allocated a slot
      // per declared local and ran the decoder out of memory before the module
      // could be called malformed (M6c).
      if (totalLocals > MAX_MATERIALIZED_LOCALS) {
        this.err(
          `too many locals: ${totalLocals} exceeds this decoder's limit of ${MAX_MATERIALIZED_LOCALS}`,
        );
        return;
      }
      if (!this.takeLocals(totalLocals)) return;
      for (const g of groups) {
        for (let k = 0; k < g.count; k++) func.locals.push({ type: g.type });
      }

      func.body = region(this.decodeBody(bodyEnd, m, func), func.loc);
      if (this.ok() && this.pos !== bodyEnd) {
        this.err('unexpected end of section or function');
        return;
      }
      // The decoder is iterative; everything after it recurses per level. Past the one limit
      // every runtime shares (ir/nesting.ts), refused here, before anything recursive runs.
      const over = this.ok() ? limitProblem(func.body) : undefined;
      if (over !== undefined) {
        this.err(over);
        func.body = region([], func.loc);
        return;
      }
      this.pos = bodyEnd;
    }
  }

  /**
   * Give the module the names in its `name` section, once every definition
   * they name exists — the section may legally sit anywhere, even before the
   * code it names labels in. N1 P3 (`name-section.ts`).
   *
   * The section is ALSO kept as a raw custom section, at its own position,
   * whenever the module does not now hold exactly what it said: malformed,
   * something beyond the twelve subsections, a name with nowhere to go, or a
   * duplicate renamed. The writer then writes it back verbatim and generates
   * none, so a binary round trip loses nothing even then. When the module
   * does hold it all, the writer regenerates it from the IR.
   *
   * A module with TWO `name` sections holds more than the IR can: the earlier
   * is kept as bytes, and a raw `name` section stops the writer generating
   * one — so the one read for names, had it been left to regeneration, would
   * have been lost (C2 found it). Every one is then kept as bytes, each at its
   * own position.
   */
  /**
   * Returns the SHAPE of the local subsection, which its names alone do not
   * carry — a producer lists only the functions that have a named local (N6):
   * the function indices it listed, `null` when the section had no local
   * subsection, `undefined` when no section was read (then every function is
   * listed, as upstream `--debug-names` does).
   */
  private applyPendingNames(m: Module): ReadonlySet<number> | null | undefined {
    const pending = this.pendingNames;
    if (pending === null) return undefined;
    const parsed = parseNameSection(pending.custom.data);
    const applied = parsed !== null && applyNameSection(m, parsed.names);
    const listed = parsed === null
      ? undefined
      : parsed.subsections.has(NameSectionSubsection.Local)
      ? new Set(parsed.names.localNames.keys())
      : null;
    const another = m.customSections.some((c) => c.name === 'name');
    if (!(applied && parsed.complete) || another) {
      m.customSections.splice(pending.at, 0, pending.custom);
    } else {
      // The names are the IR's now; the section's PLACE is kept, so the writer
      // generates it where it was rather than last (M2f).
      m.customSections.splice(pending.at, 0, { ...pending.custom, data: null });
    }
    return listed;
  }

  // ---------------------------------------------------------------------------
  // Init expression decoder (constant expressions)
  // ---------------------------------------------------------------------------

  /**
   * A constant expression, as the {@link RegionExpr} it is held in — exactly the
   * instructions read, however many (owner, 2026-09-16, S6 step 5 item 6 (M2)).
   */
  private readInitExpr(m: Module): RegionExpr {
    const loc = this.loc();
    const r = region(this.decodeBody(this.data.length, m, null), loc);
    // Extended constants nest too (`i32.add` chains): the same limit, here as for a body.
    const over = this.ok() ? limitProblem(r) : undefined;
    if (over !== undefined) {
      this.err(over);
      return region([], loc);
    }
    return r;
  }

  // ---------------------------------------------------------------------------
  // Function body / expression decoder (operand-stack → tree IR)
  // ---------------------------------------------------------------------------

  private decodeBody(bodyEnd: number, m: Module, func: Func | null): Expr[] {
    const funcResultCount = func ? func.sig.results.length : 1;
    // What a branch to the outermost label carries: the function's results.
    // An init expression has no such label to branch to (invalid), so 0.
    const rootArity = func ? func.sig.results.length : 0;
    const rootLoc = this.loc();
    const labelStack: Frame[] = [new Frame('root', BLOCK_TYPE_VOID, '', rootLoc)];

    while (this.pos < bodyEnd && labelStack.length > 0 && this.ok()) {
      const loc = this.loc();
      const op = this.readU8();
      const frame = labelStack[labelStack.length - 1]!;
      const { stack, stmts } = frame;

      switch (op) {
        // --- Control ---
        case Opcode.Unreachable: {
          pushTransfer(stack, stmts, { kind: 'unreachable', loc } as UnreachableExpr, 1);
          break;
        }
        case Opcode.Nop: {
          pushStmt(stack, stmts, { kind: 'nop', loc } as NopExpr);
          break;
        }
        case Opcode.Block: {
          const bt = this.readBlockType();
          const f = new Frame('block', bt, '', loc);
          f.params = entryParams(bt, stack, m, this.missing);
          if (f.params) f.seed(f.params.types, loc, this.missing);
          labelStack.push(f);
          break;
        }
        case Opcode.Loop: {
          const bt = this.readBlockType();
          const f = new Frame('loop', bt, '', loc);
          f.params = entryParams(bt, stack, m, this.missing);
          if (f.params) f.seed(f.params.types, loc, this.missing);
          labelStack.push(f);
          break;
        }
        case Opcode.If: {
          const bt = this.readBlockType();
          const cond = stack.pop() ?? operandPlaceholder(loc);
          const f = new Frame('if_then', bt, '', loc);
          f.condition = cond;
          // The entry values sit BENEATH the condition.
          f.params = entryParams(bt, stack, m, this.missing);
          if (f.params) f.seed(f.params.types, loc, this.missing);
          labelStack.push(f);
          break;
        }
        case Opcode.Else: {
          if (frame.kind !== 'if_then') {
            this.err('else outside if');
            break;
          }
          const thenBody = frame.flush();
          frame.kind = 'if_else';
          frame.ifTrue = thenBody;
          // Both arms start with the SAME parameters on their stack: the values
          // were evaluated once, before the `if`, and each arm gets them at
          // entry. `flush` above emptied the frame, so the else arm is seeded
          // again (the decoder's `seedElse`).
          if (frame.params) frame.seed(frame.params.types, frame.loc, this.missing);
          break;
        }
        case Opcode.Try: {
          const bt = this.readBlockType();
          const f = new Frame('try', bt, '', loc);
          f.params = entryParams(bt, stack, m, this.missing);
          if (f.params) f.seed(f.params.types, loc, this.missing);
          f.catches = [];
          labelStack.push(f);
          break;
        }
        case Opcode.Catch: {
          const tagIdx = this.readU32Leb();
          if (frame.kind !== 'try') {
            this.err('catch outside try');
            break;
          }
          const body = frame.flush();
          if (frame.tryBody === undefined) {
            frame.tryBody = body;
          } else if (frame.catches && frame.catches.length > 0) {
            // `body` holds the PREVIOUS catch handler's instructions. Assign it
            // to that catch before opening the new one — otherwise every catch
            // except the last is left with an empty body (the End finalizer
            // only fills the final catch). Mirrors the catch_all case below.
            {
              const c = frame.catches[frame.catches.length - 1]!;
              c.body = region(body, locOf(c));
            }
          }
          if (frame.catches) {
            frame.catches.push({ loc, tag: varIndex(tagIdx), isRef: false, body: region([], loc) });
          }
          // `catch $tag` pushes the tag's parameters onto the handler's stack, so
          // the handler's leading `local.set`s consume them (R13). Seed one typed
          // `pop` each: an untyped placeholder only appeared where a consumer
          // asked for a value, so a handler that binds NOTHING lost the payload
          // entirely, where the decoder kept it.
          frame.seed(getTagSig(m, tagIdx).params, loc, this.missing);
          break;
        }
        case Opcode.CatchAll: {
          if (frame.kind !== 'try') {
            this.err('catch_all outside try');
            break;
          }
          const body = frame.flush();
          if (frame.tryBody === undefined) frame.tryBody = body;
          else if (frame.catches && frame.catches.length > 0) {
            const prev = frame.catches[frame.catches.length - 1]!;
            prev.body = region(body, locOf(prev));
          }
          if (frame.catches) frame.catches.push({ loc, isRef: false, body: region([], loc) });
          break;
        }
        case Opcode.Delegate: {
          const depth = this.readU32Leb();
          if (frame.kind !== 'try') {
            this.err('delegate outside try');
            break;
          }
          // 🔧 After a `catch` the handler was read as the body, and the body and its catches
          // dropped: an invalid module came out a valid one that did something else (the 4.3.0 review).
          if (frame.tryBody !== undefined) {
            this.err('delegate does not match a try: it follows a catch');
            break;
          }
          const tryBody = frame.flush();
          labelStack.pop();
          const parent = labelStack[labelStack.length - 1]!;
          const tryExpr: Expr = {
            kind: 'try',
            label: frame.label,
            ...headerOf(frame.blockType, m),
            ...(frame.params ? { params: frame.params } : {}),
            body: region(tryBody, frame.loc),
            catches: [],
            delegate: varIndex(depth),
            loc: frame.loc,
          };
          // 🔧 One stack entry whatever the result count: `i32.add` after a `try (result i32 i32)`
          // took the value UNDER the `try` for its left operand, and -O2 computed with it.
          const results = blockResultTypes(frame.blockType, m);
          if (results.length > 0) pushValues(parent, tryExpr, results, frame.loc, this.missing);
          else pushStmt(parent.stack, parent.stmts, tryExpr);
          break;
        }
        case Opcode.TryTable: {
          const bt = this.readBlockType();
          const catchCount = this.readU32Leb();
          const tableCatches: TableCatch[] = [];
          for (let i = 0; i < catchCount && this.ok(); i++) {
            const catchKind = this.readU8();
            if (catchKind > 0x03) {
              // Unknown catch-kind byte. 0x00/0x01 read a tag varint and
              // 0x02/0x03 don't; guessing either would desync the byte stream
              // for everything after. Fail loud; the outer `this.ok()` guard
              // then halts decoding (the partial IR is discarded by readBinaryIr).
              this.err(`unknown try_table catch kind: 0x${catchKind.toString(16)}`);
              break; // stop on a malformed catch clause
            }
            // catch 0x00, catch_ref 0x01, catch_all 0x02, catch_all_ref 0x03:
            // the low bit is `_ref`, and only the first pair names a tag.
            const isRef = (catchKind & 0x01) !== 0;
            const tag = catchKind <= 0x01 ? varIndex(this.readU32Leb()) : undefined;
            if (!this.ok()) break;
            const target = varIndex(this.readU32Leb());
            const tc: TableCatch = tag !== undefined
              ? { loc, tag, target, isRef }
              : { loc, target, isRef };
            tableCatches.push(tc);
          }
          const f = new Frame('try_table', bt, '', loc);
          f.params = entryParams(bt, stack, m, this.missing);
          f.tableCatches = tableCatches;
          labelStack.push(f);
          break;
        }
        case Opcode.End: {
          if (labelStack.length === 1) {
            // Root frame done
            const body = frame.flush();
            return body;
          }
          labelStack.pop();
          const parent = labelStack[labelStack.length - 1]!;

          const endBody = frame.flush();
          let node: Expr | undefined;

          switch (frame.kind) {
            case 'block':
              node = {
                kind: 'block',
                label: frame.label,
                ...headerOf(frame.blockType, m),
                ...(frame.params ? { params: frame.params } : {}),
                children: endBody,
                loc: frame.loc,
              };
              break;
            case 'loop':
              node = {
                kind: 'loop',
                label: frame.label,
                ...headerOf(frame.blockType, m),
                ...(frame.params ? { params: frame.params } : {}),
                body: region(endBody, frame.loc),
                loc: frame.loc,
              };
              break;
            case 'if_then':
              node = {
                kind: 'if',
                label: frame.label,
                ...headerOf(frame.blockType, m),
                ...(frame.params ? { params: frame.params } : {}),
                condition: frame.condition ?? operandPlaceholder(loc),
                ifTrue: region(endBody, frame.loc),
                ifFalse: null, // no `else` was written
                loc: frame.loc,
              };
              break;
            case 'if_else': {
              node = {
                kind: 'if',
                label: frame.label,
                ...headerOf(frame.blockType, m),
                ...(frame.params ? { params: frame.params } : {}),
                condition: frame.condition ?? operandPlaceholder(loc),
                ifTrue: region(frame.ifTrue ?? [], frame.loc),
                ifFalse: region(endBody, frame.loc), // even an EMPTY else was written
                loc: frame.loc,
              };
              break;
            }
            case 'try': {
              let tryBody = frame.tryBody;
              const catches = frame.catches ?? [];
              if (tryBody === undefined) {
                tryBody = endBody;
              } else {
                if (catches.length > 0) {
                  const last = catches[catches.length - 1]!;
                  last.body = region(endBody, locOf(last));
                }
              }
              node = {
                kind: 'try',
                label: frame.label,
                ...headerOf(frame.blockType, m),
                ...(frame.params ? { params: frame.params } : {}),
                body: region(tryBody, frame.loc),
                catches,
                loc: frame.loc,
              };
              break;
            }
            case 'try_table':
              node = {
                kind: 'try_table',
                label: frame.label,
                ...headerOf(frame.blockType, m),
                ...(frame.params ? { params: frame.params } : {}),
                body: region(endBody, frame.loc),
                catches: frame.tableCatches ?? [],
                loc: frame.loc,
              };
              break;
          }

          if (node !== undefined) {
            // A loop's blocktype means different things at its two ends, and
            // this used to force `0` for loops, conflating them:
            //
            //   - a BRANCH to a loop targets its START and carries its
            //     PARAMETERS (handled by `brTargetResultCount`, which reads
            //     `blockParamCount` for loop frames);
            //   - a loop reaching its END falls through and produces its
            //     RESULTS, exactly like a block.
            //
            // Forcing 0 here flushed `(loop (result i32) …)` as a statement
            // instead of pushing its value, so whatever consumed it found an
            // empty stack and took an `operandPlaceholder`. That is 2,095 of the
            // 2,140 placeholders in the corpus, all landing in `local.set.value`.
            //
            // The modules still round-tripped -- the writer spells a placeholder
            // by emitting linear form, which reassembles -- so this was invisible
            // in bytes and visible only as an IR that could not be folded.
            const rCount = blockResultCount(frame.blockType, m);
            if (rCount > 0) {
              pushValues(parent, node, blockResultTypes(frame.blockType, m), loc, this.missing);
            } else pushStmt(parent.stack, parent.stmts, node);
          }
          break;
        }

        // --- Branches ---
        case Opcode.Br: {
          const depth = this.readU32Leb();
          const rCount = brTargetResultCount(labelStack, depth, m, rootArity);
          // The target may carry SEVERAL results; pop them all and restore
          // stack order. Popping one dropped the rest for a multi-value label.
          const values = popUpTo(stack, rCount);
          pushTransfer(stack, stmts, { kind: 'br', target: varIndex(depth), values, loc }, 1);
          break;
        }
        case Opcode.BrIf: {
          const depth = this.readU32Leb();
          const rCount = brTargetResultCount(labelStack, depth, m, rootArity);
          const cond_ = stack.pop() ?? operandPlaceholder(loc);
          const values = popUpTo(stack, rCount);
          const node: Expr = { kind: 'br', target: varIndex(depth), condition: cond_, values, loc };
          // A `br_if` whose target carries ONE value leaves it on the stack
          // when it falls through, so it is an OPERAND. As a statement,
          // `(i32.add (br_if 0 v c) x)` read back as two siblings, which
          // `wasm2wat` printed unlike upstream's. Two or more values stay a
          // statement, as upstream folds them: one stack slot would let a
          // `drop` take the whole tuple.
          if (rCount === 1) stack.push(node);
          else pushStmt(stack, stmts, node);
          break;
        }
        case Opcode.BrTable: {
          const numTargets = this.readU32Leb();
          const targets: Var[] = [];
          for (let i = 0; i < numTargets && this.ok(); i++) {
            targets.push(varIndex(this.readU32Leb()));
          }
          const defaultDepth = this.readU32Leb();
          const defaultTarget = varIndex(defaultDepth);
          const value = stack.pop() ?? operandPlaceholder(loc);
          // The values carried to the target sit below the index, and every
          // target carries the same number (validation), so the default's
          // arity is the table's. They go INTO the node, as `br` takes its
          // own (post-M8 fix 9, divergence W9 (a)): left as preceding
          // statements, folded `wasm2wat` printed them as siblings where
          // upstream nests them. Only what the region holds is taken.
          const rCount = brTargetResultCount(labelStack, defaultDepth, m, rootArity);
          const values = popUpTo(stack, rCount);
          pushTransfer(stack, stmts, {
            kind: 'br_table',
            targets,
            defaultTarget,
            condition: value,
            values,
            loc,
          }, 1);
          break;
        }
        case Opcode.Return: {
          const values = funcResultCount > 0 ? popN(stack, funcResultCount, this.missing) : [];
          pushTransfer(stack, stmts, { kind: 'return', values, loc }, 1);
          break;
        }

        // --- Calls ---
        case Opcode.Call: {
          const funcIdx = this.readU32Leb();
          const sig = getFuncSig(m, funcIdx);
          const args = popN(stack, sig.params.length, this.missing);
          const callExpr: Expr = { kind: 'call', func: varIndex(funcIdx), operands: args, loc };
          if (sig.results.length > 0) pushValues(frame, callExpr, sig.results, loc, this.missing);
          else pushStmt(stack, stmts, callExpr);
          break;
        }
        case Opcode.CallIndirect: {
          const typeIdx = this.readU32Leb();
          const tableAt = this.pos;
          const tableIdx = this.readU32Leb();
          const overlong = this.pos - tableAt > 1;
          const sig = getTypeSig(m, typeIdx);
          const callee = stack.pop() ?? operandPlaceholder(loc);
          const args = popN(stack, sig.params.length, this.missing);
          const entry = m.types[typeIdx];
          const sigType: { params: ValueType[]; results: ValueType[] } =
            entry && entry.kind === 'func' ? entry.sig : { params: [], results: [] };
          const ciExpr: Expr = {
            kind: 'call_indirect',
            sig: sigType,
            typeVar: varIndex(typeIdx),
            nodeId: m.fidelity.record({
              typeUse: 'resolved',
              sig: sigType,
              ...(overlong ? { tableIndexOverlong: true as const } : {}),
            }),
            table: varIndex(tableIdx),
            operands: args,
            callee,
            loc,
          };
          if (sig.results.length > 0) pushValues(frame, ciExpr, sig.results, loc, this.missing);
          else pushStmt(stack, stmts, ciExpr);
          break;
        }
        case Opcode.CallRef: {
          const typeIdx = this.readU32Leb();
          const sig = getTypeSig(m, typeIdx);
          const callee = stack.pop() ?? operandPlaceholder(loc);
          const args = popN(stack, sig.params.length, this.missing);
          const crExpr: Expr = {
            kind: 'call_ref',
            sigType: varIndex(typeIdx),
            operands: args,
            callee,
            loc,
          };
          if (sig.results.length > 0) pushValues(frame, crExpr, sig.results, loc, this.missing);
          else pushStmt(stack, stmts, crExpr);
          break;
        }
        case Opcode.ReturnCall: {
          const funcIdx = this.readU32Leb();
          const sig = getFuncSig(m, funcIdx);
          const args = popN(stack, sig.params.length, this.missing);
          pushTransfer(stack, stmts, {
            kind: 'call',
            isReturn: true,
            func: varIndex(funcIdx),
            operands: args,
            loc,
          }, sig.results.length);
          break;
        }
        case Opcode.ReturnCallIndirect: {
          const typeIdx = this.readU32Leb();
          const tableIdx = this.readU32Leb();
          const sig = getTypeSig(m, typeIdx);
          const callee = stack.pop() ?? operandPlaceholder(loc);
          const args = popN(stack, sig.params.length, this.missing);
          const entry = m.types[typeIdx];
          const sigType: { params: ValueType[]; results: ValueType[] } =
            entry && entry.kind === 'func' ? entry.sig : { params: [], results: [] };
          pushTransfer(stack, stmts, {
            kind: 'call_indirect',
            isReturn: true,
            sig: sigType,
            typeVar: varIndex(typeIdx),
            nodeId: m.fidelity.record({ typeUse: 'resolved', sig: sigType }),
            table: varIndex(tableIdx),
            operands: args,
            callee,
            loc,
          }, sig.results.length);
          break;
        }
        case Opcode.ReturnCallRef: {
          const typeIdx = this.readU32Leb();
          const sig = getTypeSig(m, typeIdx);
          const callee = stack.pop() ?? operandPlaceholder(loc);
          const args = popN(stack, sig.params.length, this.missing);
          pushTransfer(stack, stmts, {
            kind: 'call_ref',
            isReturn: true,
            sigType: varIndex(typeIdx),
            operands: args,
            callee,
            loc,
          }, sig.results.length);
          break;
        }

        // --- Drop / Select ---
        case Opcode.Drop: {
          const value = stack.pop() ?? operandPlaceholder(loc);
          pushStmt(stack, stmts, { kind: 'drop', value, loc });
          break;
        }
        case Opcode.Select: {
          const cond_ = stack.pop() ?? operandPlaceholder(loc);
          const val2 = stack.pop() ?? operandPlaceholder(loc);
          const val1 = stack.pop() ?? operandPlaceholder(loc);
          // A bare `select`: the as-written fact is that NO result type was
          // spelled, which the empty list records.
          const nodeId = m.fidelity.record({ selectResultType: [] });
          stack.push({ kind: 'select', val1, val2, condition: cond_, resultType: [], loc, nodeId });
          break;
        }
        case Opcode.SelectT: {
          const numTypes = this.readU32Leb();
          const resultType: ValueType[] = [];
          for (let i = 0; i < numTypes && this.ok(); i++) {
            resultType.push(this.readValType('select'));
          }
          const cond_ = stack.pop() ?? operandPlaceholder(loc);
          const val2 = stack.pop() ?? operandPlaceholder(loc);
          const val1 = stack.pop() ?? operandPlaceholder(loc);
          const nodeId = m.fidelity.record(
            numTypes === 0
              ? { selectResultType: resultType, selectTyped: true }
              : { selectResultType: resultType },
          );
          stack.push({ kind: 'select', val1, val2, condition: cond_, resultType, loc, nodeId });
          break;
        }

        // --- Locals ---
        case Opcode.LocalGet: {
          const idx = this.readU32Leb();
          stack.push({ kind: 'local.get', var: varIndex(idx), loc } as LocalGetExpr);
          break;
        }
        case Opcode.LocalSet: {
          const idx = this.readU32Leb();
          const value = stack.pop() ?? operandPlaceholder(loc);
          pushStmt(stack, stmts, { kind: 'local.set', var: varIndex(idx), value, loc });
          break;
        }
        case Opcode.LocalTee: {
          const idx = this.readU32Leb();
          const value = stack.pop() ?? operandPlaceholder(loc);
          stack.push({ kind: 'local.tee', var: varIndex(idx), value, loc });
          break;
        }

        // --- Globals ---
        case Opcode.GlobalGet: {
          const idx = this.readU32Leb();
          stack.push({ kind: 'global.get', var: varIndex(idx), loc } as GlobalGetExpr);
          break;
        }
        case Opcode.GlobalSet: {
          const idx = this.readU32Leb();
          const value = stack.pop() ?? operandPlaceholder(loc);
          pushStmt(stack, stmts, { kind: 'global.set', var: varIndex(idx), value, loc });
          break;
        }

        // --- Tables ---
        case Opcode.TableGet: {
          const idx = this.readU32Leb();
          const index = stack.pop() ?? operandPlaceholder(loc);
          stack.push({ kind: 'table.get', table: varIndex(idx), index, loc });
          break;
        }
        case Opcode.TableSet: {
          const idx = this.readU32Leb();
          const value = stack.pop() ?? operandPlaceholder(loc);
          const index = stack.pop() ?? operandPlaceholder(loc);
          pushStmt(stack, stmts, { kind: 'table.set', table: varIndex(idx), index, value, loc });
          break;
        }

        // --- Memory load/store ---
        case Opcode.I32Load:
        case Opcode.I64Load:
        case Opcode.F32Load:
        case Opcode.F64Load:
        case Opcode.I32Load8S:
        case Opcode.I32Load8U:
        case Opcode.I32Load16S:
        case Opcode.I32Load16U:
        case Opcode.I64Load8S:
        case Opcode.I64Load8U:
        case Opcode.I64Load16S:
        case Opcode.I64Load16U:
        case Opcode.I64Load32S:
        case Opcode.I64Load32U: {
          const { align, offset: memOffset, memidx } = this.readMemArg();
          const address = stack.pop() ?? operandPlaceholder(loc);
          stack.push({
            kind: 'load',
            opcode: op,
            align,
            offset: memOffset,
            memidx,
            address,
            loc,
          });
          break;
        }
        case Opcode.I32Store:
        case Opcode.I64Store:
        case Opcode.F32Store:
        case Opcode.F64Store:
        case Opcode.I32Store8:
        case Opcode.I32Store16:
        case Opcode.I64Store8:
        case Opcode.I64Store16:
        case Opcode.I64Store32: {
          const { align, offset: memOffset, memidx } = this.readMemArg();
          const value = stack.pop() ?? operandPlaceholder(loc);
          const address = stack.pop() ?? operandPlaceholder(loc);
          pushStmt(stack, stmts, {
            kind: 'store',
            opcode: op,
            align,
            offset: memOffset,
            memidx,
            address,
            value,
            loc,
          });
          break;
        }
        case Opcode.MemorySize: {
          const memidx = this.readU32Leb();
          stack.push({ kind: 'memory.size', memidx: varIndex(memidx), loc } as MemorySizeExpr);
          break;
        }
        case Opcode.MemoryGrow: {
          const memidx = this.readU32Leb();
          const delta = stack.pop() ?? operandPlaceholder(loc);
          stack.push({ kind: 'memory.grow', memidx: varIndex(memidx), delta, loc });
          break;
        }

        // --- Constants ---
        case Opcode.I32Const: {
          const value = this.readS32Leb();
          stack.push({ kind: 'const', value: constI32(value), loc } as ConstExpr);
          break;
        }
        case Opcode.I64Const: {
          const value = this.readS64Leb();
          stack.push({ kind: 'const', value: constI64(value), loc } as ConstExpr);
          break;
        }
        case Opcode.F32Const: {
          const bits = this.readF32Bits();
          stack.push({ kind: 'const', value: constF32(bits), loc } as ConstExpr);
          break;
        }
        case Opcode.F64Const: {
          const bits = this.readF64Bits();
          stack.push({ kind: 'const', value: constF64(bits), loc } as ConstExpr);
          break;
        }

        // --- Numeric: comparisons (2 pops, 1 push) ---
        case Opcode.I32Eq:
        case Opcode.I32Ne:
        case Opcode.I32LtS:
        case Opcode.I32LtU:
        case Opcode.I32GtS:
        case Opcode.I32GtU:
        case Opcode.I32LeS:
        case Opcode.I32LeU:
        case Opcode.I32GeS:
        case Opcode.I32GeU:
        case Opcode.I64Eq:
        case Opcode.I64Ne:
        case Opcode.I64LtS:
        case Opcode.I64LtU:
        case Opcode.I64GtS:
        case Opcode.I64GtU:
        case Opcode.I64LeS:
        case Opcode.I64LeU:
        case Opcode.I64GeS:
        case Opcode.I64GeU:
        case Opcode.F32Eq:
        case Opcode.F32Ne:
        case Opcode.F32Lt:
        case Opcode.F32Gt:
        case Opcode.F32Le:
        case Opcode.F32Ge:
        case Opcode.F64Eq:
        case Opcode.F64Ne:
        case Opcode.F64Lt:
        case Opcode.F64Gt:
        case Opcode.F64Le:
        case Opcode.F64Ge: {
          const right = stack.pop() ?? operandPlaceholder(loc);
          const left = stack.pop() ?? operandPlaceholder(loc);
          stack.push({ kind: 'binary', opcode: op, left, right, loc });
          break;
        }

        // --- Numeric: unary (1 pop, 1 push) ---
        case Opcode.I32Eqz:
        case Opcode.I64Eqz:
        case Opcode.I32Clz:
        case Opcode.I32Ctz:
        case Opcode.I32Popcnt:
        case Opcode.I64Clz:
        case Opcode.I64Ctz:
        case Opcode.I64Popcnt:
        case Opcode.F32Abs:
        case Opcode.F32Neg:
        case Opcode.F32Ceil:
        case Opcode.F32Floor:
        case Opcode.F32Trunc:
        case Opcode.F32Nearest:
        case Opcode.F32Sqrt:
        case Opcode.F64Abs:
        case Opcode.F64Neg:
        case Opcode.F64Ceil:
        case Opcode.F64Floor:
        case Opcode.F64Trunc:
        case Opcode.F64Nearest:
        case Opcode.F64Sqrt:
        case Opcode.I32Extend8S:
        case Opcode.I32Extend16S:
        case Opcode.I64Extend8S:
        case Opcode.I64Extend16S:
        case Opcode.I64Extend32S: {
          const operand = stack.pop() ?? operandPlaceholder(loc);
          stack.push({ kind: 'unary', opcode: op, value: operand, loc });
          break;
        }

        // --- Numeric: binary (2 pops, 1 push) ---
        case Opcode.I32Add:
        case Opcode.I32Sub:
        case Opcode.I32Mul:
        case Opcode.I32DivS:
        case Opcode.I32DivU:
        case Opcode.I32RemS:
        case Opcode.I32RemU:
        case Opcode.I32And:
        case Opcode.I32Or:
        case Opcode.I32Xor:
        case Opcode.I32Shl:
        case Opcode.I32ShrS:
        case Opcode.I32ShrU:
        case Opcode.I32Rotl:
        case Opcode.I32Rotr:
        case Opcode.I64Add:
        case Opcode.I64Sub:
        case Opcode.I64Mul:
        case Opcode.I64DivS:
        case Opcode.I64DivU:
        case Opcode.I64RemS:
        case Opcode.I64RemU:
        case Opcode.I64And:
        case Opcode.I64Or:
        case Opcode.I64Xor:
        case Opcode.I64Shl:
        case Opcode.I64ShrS:
        case Opcode.I64ShrU:
        case Opcode.I64Rotl:
        case Opcode.I64Rotr:
        case Opcode.F32Add:
        case Opcode.F32Sub:
        case Opcode.F32Mul:
        case Opcode.F32Div:
        case Opcode.F32Min:
        case Opcode.F32Max:
        case Opcode.F32Copysign:
        case Opcode.F64Add:
        case Opcode.F64Sub:
        case Opcode.F64Mul:
        case Opcode.F64Div:
        case Opcode.F64Min:
        case Opcode.F64Max:
        case Opcode.F64Copysign: {
          const right = stack.pop() ?? operandPlaceholder(loc);
          const left = stack.pop() ?? operandPlaceholder(loc);
          stack.push({ kind: 'binary', opcode: op, left, right, loc });
          break;
        }

        // --- Conversions (1 pop, 1 push) ---
        case Opcode.I32WrapI64:
        case Opcode.I32TruncF32S:
        case Opcode.I32TruncF32U:
        case Opcode.I32TruncF64S:
        case Opcode.I32TruncF64U:
        case Opcode.I64ExtendI32S:
        case Opcode.I64ExtendI32U:
        case Opcode.I64TruncF32S:
        case Opcode.I64TruncF32U:
        case Opcode.I64TruncF64S:
        case Opcode.I64TruncF64U:
        case Opcode.F32ConvertI32S:
        case Opcode.F32ConvertI32U:
        case Opcode.F32ConvertI64S:
        case Opcode.F32ConvertI64U:
        case Opcode.F32DemoteF64:
        case Opcode.F64ConvertI32S:
        case Opcode.F64ConvertI32U:
        case Opcode.F64ConvertI64S:
        case Opcode.F64ConvertI64U:
        case Opcode.F64PromoteF32:
        case Opcode.I32ReinterpretF32:
        case Opcode.I64ReinterpretF64:
        case Opcode.F32ReinterpretI32:
        case Opcode.F64ReinterpretI64: {
          const operand = stack.pop() ?? operandPlaceholder(loc);
          stack.push({ kind: 'unary', opcode: op, value: operand, loc });
          break;
        }

        // --- Ref types ---
        case Opcode.RefNull: {
          // Heap-type immediate, decoded the same way as ref.test / ref.cast:
          // abstract codes come back as keyword name-vars, user-defined types
          // as index-vars. The earlier readValType() + varIndex() stashed the
          // raw byte (e.g. 0x70) in an INDEX var — round-tripping only by
          // accident, and printing as `ref.null 112` in wasm2wat output.
          stack.push(
            { kind: 'ref.null', refType: this.readHeapTypeVar(), loc } as RefNullExpr,
          );
          break;
        }
        case Opcode.RefIsNull: {
          const value = stack.pop() ?? operandPlaceholder(loc);
          stack.push({ kind: 'ref.is_null', value, loc });
          break;
        }
        case Opcode.RefFunc: {
          const funcIdx = this.readU32Leb();
          stack.push({ kind: 'ref.func', func: varIndex(funcIdx), loc } as RefFuncExpr);
          break;
        }
        case Opcode.RefEq: {
          const right = stack.pop() ?? operandPlaceholder(loc);
          const left = stack.pop() ?? operandPlaceholder(loc);
          stack.push({ kind: 'ref.eq', left, right, loc } as RefEqExpr);
          break;
        }
        case Opcode.RefAsNonNull: {
          const value = stack.pop() ?? operandPlaceholder(loc);
          stack.push({ kind: 'ref.as', value, loc });
          break;
        }
        case Opcode.BrOnNull:
        case Opcode.BrOnNonNull: {
          const depth = this.readU32Leb();
          const ref = stack.pop() ?? operandPlaceholder(loc);
          // The target may take `t*` below the ref. br_on_null's target takes
          // exactly those; br_on_non_null's takes them plus the (non-null)
          // ref, so one of its result slots is the ref itself.
          const want = brTargetResultCount(labelStack, depth, m, rootArity) -
            (op === Opcode.BrOnNonNull ? 1 : 0);
          const values = popUpTo(stack, want);
          const node: Expr = {
            kind: 'br_on',
            opcode: op === Opcode.BrOnNull ? BrOnOp.Null : BrOnOp.NonNull,
            target: varIndex(depth),
            ref,
            values,
            loc,
          };
          // br_on_null falls through with the (now non-null) ref still on the
          // stack, so it goes on the operand stack where a following
          // instruction can consume it — `pushStmt` keeps that safe from the
          // reordering hazard (T9.1). br_on_non_null branches AWAY with the
          // ref and falls through with nothing, so it is a statement.
          if (op === Opcode.BrOnNull) stack.push(node);
          else pushStmt(stack, stmts, node);
          break;
        }

        // --- Exceptions ---
        case Opcode.Throw: {
          const tagIdx = this.readU32Leb();
          const sig = getTagSig(m, tagIdx);
          const args = popN(stack, sig.params.length, this.missing);
          pushStmt(stack, stmts, { kind: 'throw', tag: varIndex(tagIdx), operands: args, loc });
          break;
        }
        case Opcode.ThrowRef: {
          const exnref = stack.pop() ?? operandPlaceholder(loc);
          pushTransfer(stack, stmts, { kind: 'throw_ref', exnref, loc }, 1);
          break;
        }
        case Opcode.Rethrow: {
          const depth = this.readU32Leb();
          pushStmt(stack, stmts, { kind: 'rethrow', target: varIndex(depth), loc } as RethrowExpr);
          break;
        }

        // --- Prefix: misc (0xfc) ---
        case PREFIX_MISC: {
          const miscOp = this.readU32Leb();
          this.decodeMiscOp(miscOp, stack, stmts, m, loc);
          break;
        }

        // --- Prefix: SIMD (0xfd) ---
        case PREFIX_SIMD: {
          const simdOp = this.readU32Leb();
          this.decodeSimdOp(simdOp, stack, stmts, m, loc);
          break;
        }

        // --- Prefix: Threads/Atomics (0xfe) ---
        case PREFIX_THREADS: {
          const atomicOp = this.readU32Leb();
          this.decodeAtomicOp(atomicOp, stack, stmts, m, loc);
          break;
        }

        // --- Prefix: GC (0xfb) ---
        case PREFIX_GC: {
          const gcOp = this.readU32Leb();
          this.decodeGcOp(gcOp, stack, stmts, m, loc);
          break;
        }

        default:
          this.err(`unknown opcode: 0x${op.toString(16)}`);
          break;
      }
    }

    // Reaching here means the body ran out before its root frame closed --
    // the root `end` returns directly, above. A function body and a constant
    // expression are BOTH terminated by an explicit `end` opcode, and one
    // missing it used to decode as though it had had one.
    if (this.ok()) this.err(func === null ? 'unexpected end' : 'END opcode expected');
    return labelStack.length > 0 ? labelStack[0]!.flush() : [];
  }

  // ---------------------------------------------------------------------------
  // Misc (0xfc) opcode decoder
  // ---------------------------------------------------------------------------

  private decodeMiscOp(op: number, stack: Expr[], stmts: Expr[], _m: Module, loc: Location): void {
    // Only a real instruction becomes an opcode (open-work 28: `InstrCode`); the message is the one
    // the `default` below has always given an unknown misc opcode.
    const code = (PREFIX_MISC << 16) | op;
    if (!isInstrCode(code)) {
      this.err(`unknown misc opcode: ${op}`);
      return;
    }
    const opcode = code;
    switch (op) {
      // Saturating truncation (unary, 1 pop 1 push)
      case MiscOpcode.I32TruncSatF32S:
      case MiscOpcode.I32TruncSatF32U:
      case MiscOpcode.I32TruncSatF64S:
      case MiscOpcode.I32TruncSatF64U:
      case MiscOpcode.I64TruncSatF32S:
      case MiscOpcode.I64TruncSatF32U:
      case MiscOpcode.I64TruncSatF64S:
      case MiscOpcode.I64TruncSatF64U: {
        const operand = stack.pop() ?? operandPlaceholder(loc);
        stack.push({ kind: 'unary', opcode, value: operand, loc });
        break;
      }
      case MiscOpcode.MemoryInit: {
        this.requireDataCount();
        const segIdx = this.readU32Leb();
        const memIdx = this.readU32Leb();
        const size = stack.pop() ?? operandPlaceholder(loc);
        const src = stack.pop() ?? operandPlaceholder(loc);
        const dest = stack.pop() ?? operandPlaceholder(loc);
        pushStmt(stack, stmts, {
          kind: 'memory.init',
          segment: varIndex(segIdx),
          memidx: varIndex(memIdx),
          dest,
          source: src,
          size,
          loc,
        });
        break;
      }
      case MiscOpcode.DataDrop: {
        this.requireDataCount();
        const segIdx = this.readU32Leb();
        pushStmt(
          stack,
          stmts,
          { kind: 'data.drop', segment: varIndex(segIdx), loc } as DataDropExpr,
        );
        break;
      }
      case MiscOpcode.MemoryCopy: {
        const destMemIdx = this.readU32Leb();
        const srcMemIdx = this.readU32Leb();
        const size = stack.pop() ?? operandPlaceholder(loc);
        const src = stack.pop() ?? operandPlaceholder(loc);
        const dest = stack.pop() ?? operandPlaceholder(loc);
        pushStmt(stack, stmts, {
          kind: 'memory.copy',
          destMemidx: varIndex(destMemIdx),
          srcMemidx: varIndex(srcMemIdx),
          dest,
          source: src,
          size,
          loc,
        });
        break;
      }
      case MiscOpcode.MemoryFill: {
        const memIdx = this.readU32Leb();
        const size = stack.pop() ?? operandPlaceholder(loc);
        const value = stack.pop() ?? operandPlaceholder(loc);
        const dest = stack.pop() ?? operandPlaceholder(loc);
        pushStmt(stack, stmts, {
          kind: 'memory.fill',
          memidx: varIndex(memIdx),
          dest,
          value,
          size,
          loc,
        });
        break;
      }
      case MiscOpcode.TableInit: {
        const segIdx = this.readU32Leb();
        const tableIdx = this.readU32Leb();
        const size = stack.pop() ?? operandPlaceholder(loc);
        const src = stack.pop() ?? operandPlaceholder(loc);
        const dest = stack.pop() ?? operandPlaceholder(loc);
        pushStmt(stack, stmts, {
          kind: 'table.init',
          segment: varIndex(segIdx),
          table: varIndex(tableIdx),
          dest,
          source: src,
          size,
          loc,
        });
        break;
      }
      case MiscOpcode.ElemDrop: {
        const segIdx = this.readU32Leb();
        pushStmt(
          stack,
          stmts,
          { kind: 'elem.drop', segment: varIndex(segIdx), loc } as ElemDropExpr,
        );
        break;
      }
      case MiscOpcode.TableCopy: {
        const dstIdx = this.readU32Leb();
        const srcIdx = this.readU32Leb();
        const size = stack.pop() ?? operandPlaceholder(loc);
        const source = stack.pop() ?? operandPlaceholder(loc);
        const dest = stack.pop() ?? operandPlaceholder(loc);
        pushStmt(stack, stmts, {
          kind: 'table.copy',
          destTable: varIndex(dstIdx),
          sourceTable: varIndex(srcIdx),
          dest,
          source,
          size,
          loc,
        });
        break;
      }
      case MiscOpcode.TableGrow: {
        const tableIdx = this.readU32Leb();
        const delta = stack.pop() ?? operandPlaceholder(loc);
        const initValue = stack.pop() ?? operandPlaceholder(loc);
        stack.push({ kind: 'table.grow', table: varIndex(tableIdx), value: initValue, delta, loc });
        break;
      }
      case MiscOpcode.TableSize: {
        const tableIdx = this.readU32Leb();
        stack.push({ kind: 'table.size', table: varIndex(tableIdx), loc } as TableSizeExpr);
        break;
      }
      case MiscOpcode.TableFill: {
        const tableIdx = this.readU32Leb();
        const size = stack.pop() ?? operandPlaceholder(loc);
        const value = stack.pop() ?? operandPlaceholder(loc);
        const start = stack.pop() ?? operandPlaceholder(loc);
        pushStmt(stack, stmts, {
          kind: 'table.fill',
          table: varIndex(tableIdx),
          dest: start,
          value,
          size,
          loc,
        });
        break;
      }
      case MiscOpcode.I64MulWideS:
      case MiscOpcode.I64MulWideU: {
        // Two operands, two results — lexed as `TokenType.Binary`, so the IR
        // node is a plain BinaryExpr like every other two-operand op.
        const right = stack.pop() ?? operandPlaceholder(loc);
        const left = stack.pop() ?? operandPlaceholder(loc);
        stack.push({
          kind: 'binary',
          opcode,
          left,
          right,
          loc,
        } as BinaryExpr);
        break;
      }
      case MiscOpcode.I64Add128:
      case MiscOpcode.I64Sub128: {
        // Four operands, in stack order. `wat2wasm` has always ACCEPTED and
        // encoded these (the lexer maps them to TokenType.Quaternary), so
        // without this case `wasm2wat` could not read back a module our own
        // front end had just written — the producer/consumer mismatch that
        // keeps costing us.
        const d = stack.pop() ?? operandPlaceholder(loc);
        const c = stack.pop() ?? operandPlaceholder(loc);
        const b = stack.pop() ?? operandPlaceholder(loc);
        const a = stack.pop() ?? operandPlaceholder(loc);
        stack.push({
          kind: 'quaternary',
          opcode,
          a,
          b,
          c,
          d,
          loc,
        } as QuaternaryExpr);
        break;
      }
      default:
        this.err(`unknown misc opcode: ${op}`);
    }
  }

  // ---------------------------------------------------------------------------
  // SIMD (0xfd) opcode decoder
  // ---------------------------------------------------------------------------

  private decodeSimdOp(op: number, stack: Expr[], stmts: Expr[], _m: Module, loc: Location): void {
    // Only a real instruction becomes an opcode (open-work 28: `InstrCode`). 🔧 Until 2026-10-13 the
    // binary fallback at the end took ANY other sub-opcode (a reserved 0xfd 0x9a, …) as a binary
    // op: `wasm-validate` passed it, `wasm2wat` printed `<opcode:0xfd009a>`, V8 refused it.
    // 🔧 `(prefix << 16) | op` is one key only for op < 0x10000: 0x80060 ORs into 0xfd0060, a real
    // opcode, and passed as it — then an opcode table that did not fit THREW from the validator
    // (open-work 13, the code lens: a `spec/simd_f32x4` mutant; V8 says "Invalid prefixed opcode
    // 524384"). `isInstrCode` cannot see that alias, so the range is checked first.
    const code = (PREFIX_SIMD << 16) | op;
    if (op > 0xffff || !isInstrCode(code)) {
      this.err(`unknown SIMD opcode: 0xfd 0x${op.toString(16)}`);
      return;
    }
    const opcode = code;

    // v128.load + extending loads (0x00-0x06): memarg, 1 pop (address),
    // 1 push (v128). `v128.load` is a `load`; the extending loads are
    // `simd.load` — the one rule every front end asks (`SIMD_LOAD_OPCODES`).
    // 🔧 They were `load` here and `simd.load` in binaryen-ts's decoder.
    if (op >= 0x00 && op <= 0x06) {
      const { align, offset, memidx } = this.readMemArg();
      const address = stack.pop() ?? operandPlaceholder(loc);
      const kind = isSimdLoadOpcode(opcode) ? 'simd.load' : 'load';
      stack.push({ kind, opcode, align, offset, memidx, address, loc });
      return;
    }

    // v128.loadN_splat (0x07-0x0a): memarg, 1 pop (address), 1 push (v128).
    // These must decode to `load_splat`, not plain `load` — the writer /
    // validator / bridge switch on the IR kind, not the opcode.
    if (op >= 0x07 && op <= 0x0a) {
      const { align, offset, memidx } = this.readMemArg();
      const address = stack.pop() ?? operandPlaceholder(loc);
      stack.push({
        kind: 'simd.load',
        opcode,
        align,
        offset,
        memidx,
        address,
        loc,
      });
      return;
    }

    // v128.store (0x0b): memarg, 2 pops (address, value), void. NOT a
    // load_zero (the zero-extending loads are 0x5c / 0x5d, handled below).
    if (op === 0x0b) {
      const { align, offset, memidx } = this.readMemArg();
      const value = stack.pop() ?? operandPlaceholder(loc);
      const address = stack.pop() ?? operandPlaceholder(loc);
      pushStmt(stack, stmts, {
        kind: 'store',
        opcode,
        align,
        offset,
        memidx,
        address,
        value,
        loc,
      });
      return;
    }

    if (op === 0x0c) {
      // v128.const: 16 literal bytes
      const bytes = this.readBytes(16);
      stack.push({ kind: 'const', value: constV128(bytes), loc });
      return;
    }

    if (op === 0x0d) {
      // i8x16.shuffle: 16 lane indices, 2 pops, 1 push
      const lanes = this.readBytes(16);
      const right = stack.pop() ?? operandPlaceholder(loc);
      const left = stack.pop() ?? operandPlaceholder(loc);
      stack.push({ kind: 'simd.shuffle', lanes, left, right, loc });
      return;
    }

    if (op === 0x0e) {
      // i8x16.swizzle: binary
      const right = stack.pop() ?? operandPlaceholder(loc);
      const left = stack.pop() ?? operandPlaceholder(loc);
      stack.push({ kind: 'binary', opcode, left, right, loc });
      return;
    }

    // splat ops (0x0f-0x14): unary, 1 pop, 1 push
    if (op >= 0x0f && op <= 0x14) {
      const operand = stack.pop() ?? operandPlaceholder(loc);
      stack.push({ kind: 'unary', opcode, value: operand, loc });
      return;
    }

    // Lane ops (0x15-0x22): extract_lane (vec → scalar) or
    // replace_lane (vec, scalar → vec). The replace family is the six
    // opcodes at the odd-ish positions in the run; extract is everything
    // else in the range.
    if (op >= 0x15 && op <= 0x22) {
      const lane = this.readU8();
      const isReplace = op === 0x17 || op === 0x1a || op === 0x1c || op === 0x1e ||
        op === 0x20 || op === 0x22;
      if (isReplace) {
        // Stack order: vec was pushed first, then scalar — pop scalar first.
        const value = stack.pop() ?? operandPlaceholder(loc);
        const vec = stack.pop() ?? operandPlaceholder(loc);
        stack.push({
          kind: 'simd.replace',
          opcode,
          lane,
          vec,
          value,
          loc,
        });
      } else {
        const vec = stack.pop() ?? operandPlaceholder(loc);
        stack.push({ kind: 'simd.extract', opcode, lane, vec, loc });
      }
      return;
    }

    // load*_lane (0x54-0x57): memarg + lane, 2 pops (address, vec), 1 push.
    // NOTE: 0x58-0x5b are STORE*_lane (handled below), not load — the earlier
    // 0x54-0x5b range swallowed the stores and decoded them as loads.
    if (op >= 0x54 && op <= 0x57) {
      const { align, offset, memidx } = this.readMemArg();
      const lane = this.readU8();
      const vec = stack.pop() ?? operandPlaceholder(loc);
      const address = stack.pop() ?? operandPlaceholder(loc);
      stack.push({
        kind: 'simd.load_store_lane',
        opcode,
        align,
        offset,
        memidx,
        lane,
        address,
        vec,
        loc,
      });
      return;
    }

    // v128.load32_zero (0x5c), v128.load64_zero (0x5d)
    if (op === 0x5c || op === 0x5d) {
      const { align, offset, memidx } = this.readMemArg();
      const address = stack.pop() ?? operandPlaceholder(loc);
      stack.push({
        kind: 'simd.load',
        opcode,
        align,
        offset,
        memidx,
        address,
        loc,
      });
      return;
    }

    // store*_lane (0x58-0x5b): memarg + lane, 2 pops (address, vec), void.
    if (op >= 0x58 && op <= 0x5b) {
      const { align, offset, memidx } = this.readMemArg();
      const lane = this.readU8();
      const vec = stack.pop() ?? operandPlaceholder(loc);
      const address = stack.pop() ?? operandPlaceholder(loc);
      pushStmt(stack, stmts, {
        kind: 'simd.load_store_lane',
        opcode,
        align,
        offset,
        memidx,
        lane,
        address,
        vec,
        loc,
      });
      return;
    }

    // Remaining SIMD arith / convert / compare / bitwise ops (no immediates).
    // These reach here as the 0x23-0x53 and 0x5e-0xff ranges; arity is NOT
    // uniformly binary, so dispatch by the actual operand count.
    // Ternary: v128.bitselect (0x52) plus the relaxed set — relaxed_madd /
    // nmadd (0x105-0x108), relaxed_laneselect (0x109-0x10c), and
    // relaxed_dot_i8x16_i7x16_add_s (0x113). Arities mirror the lexer's
    // TokenType.Ternary entries.
    if (op === 0x52 || (op >= 0x105 && op <= 0x10c) || op === 0x113) {
      // v128.bitselect: 3 pops (a, b, mask), 1 push.
      const c = stack.pop() ?? operandPlaceholder(loc);
      const b = stack.pop() ?? operandPlaceholder(loc);
      const a = stack.pop() ?? operandPlaceholder(loc);
      stack.push({ kind: 'simd.ternary', opcode, a, b, c, loc });
      return;
    }
    if (SIMD_UNARY_OPS.has(op)) {
      // 1 pop, 1 push (abs/neg/sqrt/ceil/.../convert/not/any_true/...).
      const operand = stack.pop() ?? operandPlaceholder(loc);
      stack.push({ kind: 'unary', opcode, value: operand, loc });
      return;
    }
    // Default: binary (2 pops, 1 push) — add/sub/mul/div/min/max/pmin/pmax,
    // all compares, and/or/xor/andnot, narrow, shifts (vec + i32 count),
    // q15mulr, avgr, extmul, dot — and the relaxed-SIMD binaries (swizzle,
    // min/max, q15mulr, dot). The relaxed TERNARIES (madd/nmadd, laneselect,
    // dot_add) are taken as ternary above, the relaxed truncs as unary.
    const right = stack.pop() ?? operandPlaceholder(loc);
    const left = stack.pop() ?? operandPlaceholder(loc);
    stack.push({ kind: 'binary', opcode, left, right, loc });
  }

  // ---------------------------------------------------------------------------
  // Atomics (0xfe) opcode decoder
  // ---------------------------------------------------------------------------

  private decodeAtomicOp(
    op: number,
    stack: Expr[],
    stmts: Expr[],
    _m: Module,
    loc: Location,
  ): void {
    // Only a real instruction becomes an opcode (open-work 28: `InstrCode`); the message is the
    // one the end of this decoder has always given an unknown atomic opcode. As for SIMD: past
    // 0xffff the combined key would alias a real opcode, so the range is checked first.
    const code = (PREFIX_THREADS << 16) | op;
    if (op > 0xffff || !isInstrCode(code)) {
      this.err(`unknown atomic opcode: 0xfe 0x${op.toString(16)}`);
      return;
    }
    const opcode = code;

    if (op === 0x03) {
      // atomic.fence: consistency_model byte
      const consistencyModel = this.readU8();
      pushStmt(stack, stmts, { kind: 'atomic.fence', consistencyModel, loc } as AtomicFenceExpr);
      return;
    }

    if (op === 0x00) {
      // memory.atomic.notify: memarg, 2 pops (address, count), 1 push (notify count)
      const { align, offset, memidx } = this.readMemArg();
      const count = stack.pop() ?? operandPlaceholder(loc);
      const address = stack.pop() ?? operandPlaceholder(loc);
      stack.push({ kind: 'atomic.notify', align, offset, memidx, address, count, loc });
      return;
    }

    if (op === 0x01 || op === 0x02) {
      // memory.atomic.wait32/64: memarg, 3 pops (address, expected, timeout), 1 push
      const { align, offset, memidx } = this.readMemArg();
      const timeout = stack.pop() ?? operandPlaceholder(loc);
      const expected = stack.pop() ?? operandPlaceholder(loc);
      const address = stack.pop() ?? operandPlaceholder(loc);
      stack.push({
        kind: 'atomic.wait',
        opcode,
        align,
        offset,
        memidx,
        address,
        expected,
        timeout,
        loc,
      });
      return;
    }

    // Atomic loads (0x10-0x16): memarg, 1 pop (address), 1 push
    if (op >= 0x10 && op <= 0x16) {
      const { align, offset, memidx } = this.readMemArg();
      const address = stack.pop() ?? operandPlaceholder(loc);
      stack.push({
        kind: 'atomic.load',
        opcode,
        align,
        offset,
        memidx,
        address,
        loc,
      });
      return;
    }

    // Atomic stores (0x17-0x1d): memarg, 2 pops (address, value), void
    if (op >= 0x17 && op <= 0x1d) {
      const { align, offset, memidx } = this.readMemArg();
      const value = stack.pop() ?? operandPlaceholder(loc);
      const address = stack.pop() ?? operandPlaceholder(loc);
      pushStmt(stack, stmts, {
        kind: 'atomic.store',
        opcode,
        align,
        offset,
        memidx,
        address,
        value,
        loc,
      });
      return;
    }

    // Atomic RMW (0x1e-0x47): memarg, 2 pops (address, value), 1 push (old value)
    if (op >= 0x1e && op <= 0x47) {
      const { align, offset, memidx } = this.readMemArg();
      const value = stack.pop() ?? operandPlaceholder(loc);
      const address = stack.pop() ?? operandPlaceholder(loc);
      stack.push({
        kind: 'atomic.rmw',
        opcode,
        align,
        offset,
        memidx,
        address,
        value,
        loc,
      });
      return;
    }

    // Atomic cmpxchg (0x48-0x4e): memarg, 3 pops (address, expected, replacement), 1 push
    if (op >= 0x48 && op <= 0x4e) {
      const { align, offset, memidx } = this.readMemArg();
      const replacement = stack.pop() ?? operandPlaceholder(loc);
      const expected = stack.pop() ?? operandPlaceholder(loc);
      const address = stack.pop() ?? operandPlaceholder(loc);
      stack.push({
        kind: 'atomic.cmpxchg',
        opcode,
        align,
        offset,
        memidx,
        address,
        expected,
        replacement,
        loc,
      });
      return;
    }

    this.err(`unknown atomic opcode: 0xfe 0x${op.toString(16)}`);
  }

  // ---------------------------------------------------------------------------
  // Main module reader
  // ---------------------------------------------------------------------------

  /**
   * Read a mutability byte, which is 0 or 1 and NOTHING else.
   *
   * Every site read it as `this.readU8() !== 0`, so 0x02, 0x04 and 0xff all
   * decoded as MUTABLE. That is a silent wrong value in a global's type, and
   * the spec calls all three malformed.
   */
  private readMutability(): boolean {
    const b = this.readU8();
    if (b > 1) this.err(`malformed mutability: 0x${b.toString(16)}`);
    return b === 1;
  }

  /**
   * `memory.init` and `data.drop` may only appear in a module that HAS a
   * data-count section.
   *
   * The code section is decoded before the data section, so without the count
   * up front there is no way to know a data index is in range at the point it
   * is used -- which is exactly why the proposal added the section. A module
   * with data segments but no data-count section still decoded fine here.
   */
  private requireDataCount(): void {
    if (this.dataCount === null) this.err('data count section required');
  }

  /** Count from the data-count section, or null when there is none. */
  private dataCount: number | null = null;

  /**
   * The last `name` section so far, held until the module is complete: its raw form,
   * and where among `m.customSections` it would go if it has to be kept as bytes.
   */
  private pendingNames: { custom: Custom & { data: Uint8Array }; at: number } | null = null;

  /**
   * The first `binaryang.text-form` section (S7, `text-form.ts`). It is kept
   * among the customs as it is read, in its place, and applied once the module
   * is complete — its functions exist only then. Applied, it leaves the customs
   * (the fidelity table holds it now, and the writers put it back last); one
   * that does not decode, or does not fit this module, stays as raw bytes.
   */
  private pendingTextForm: Custom & { data: Uint8Array } | null = null;

  private applyPendingTextForm(m: Module): void {
    const pending = this.pendingTextForm;
    if (pending === null) return;
    const entries = decodeTextForm(pending.data);
    if (entries !== null && applyTextForm(m, entries)) {
      m.customSections = m.customSections.filter((c) => c !== pending);
    }
  }

  readModule(): Module {
    const m = makeModule();
    m.filename = this.filename;
    // Set again when a name section is read; a binary without one must not
    // gain one on the way back out (`Module.hasNameSection`).
    m.hasNameSection = false;

    // Magic + version.
    //
    // The magic is judged AS SOON AS IT IS READ, before the version. Reading
    // both first meant a 4-byte input — enough bytes to prove the magic wrong —
    // failed on the VERSION read and reported `unexpected end of binary`, a
    // length fault, for a module whose actual fault is its content. The spec
    // names the expected error for exactly these two fixtures: "magic header
    // not detected" (T13.37).
    //
    // The `data.length >=` guards keep the genuinely-short cases honest: with
    // fewer than 4 bytes there is nothing to compare, `readU32Le` has already
    // reported the truncation, and "unexpected end of binary" IS the right
    // diagnosis.
    const magic = this.readU32Le();
    if (this.data.length < 4) return m;
    if (magic !== WASM_MAGIC) {
      this.err(`magic header not detected: bad magic 0x${magic.toString(16)}`);
      return m;
    }
    const version = this.readU32Le();
    if (this.data.length < 8) return m;
    if (version !== WASM_VERSION) {
      this.err(`unknown binary version: ${version}`);
      return m;
    }

    // Section loop.
    //
    // A module lists each non-custom section AT MOST ONCE and in ONE fixed
    // order. Neither rule was checked: an unknown id fell into `default` and
    // was skipped, a repeated or misordered section was read as if it were the
    // first, and the trailing `this.pos = sectionEnd` resynchronised silently
    // whenever a section's contents disagreed with its declared size. So a
    // module with two code sections decoded to the SECOND one's bodies, and a
    // section whose size ran past its contents lost the difference without a
    // word (T12.8).
    let lastRank = -1;
    const seen = new Set<number>();
    // Anchor for custom sections: the last NON-custom section seen, or null
    // while we are still before the first one. See `Custom.precedingSection`.
    let lastKnownSection: BinarySection | null = null;
    while (this.pos < this.data.length && this.ok()) {
      const sectionId = this.readU8() as BinarySection;
      if (sectionId !== BinarySection.Custom && sectionOrderRank(sectionId) < 0) {
        this.err(`malformed section id: ${sectionId}`);
        return m;
      }
      const sectionSize = this.readU32Leb();
      const sectionEnd = this.pos + sectionSize;
      if (sectionEnd > this.data.length) {
        this.err('length out of bounds');
        return m;
      }
      if (sectionId !== BinarySection.Custom) {
        const rank = sectionOrderRank(sectionId);
        if (seen.has(sectionId)) {
          this.err(`unexpected content after last section: duplicate section ${sectionId}`);
          return m;
        }
        if (rank < lastRank) {
          this.err(`unexpected content after last section: section ${sectionId} out of order`);
          return m;
        }
        seen.add(sectionId);
        lastRank = rank;
        lastKnownSection = sectionId;
      }
      const sectionBodyStart = this.pos;

      // Track section metadata
      const meta: SectionMeta = {
        section: sectionId,
        offset: sectionBodyStart,
        size: sectionSize,
        count: 0,
      };

      switch (sectionId) {
        case BinarySection.Custom: {
          const name = this.readName();
          // A custom section IS a name plus a payload, so a section too small
          // to hold its own name is malformed. An empty one decoded to a
          // custom section named "".
          if (this.pos > sectionEnd) {
            this.err('unexpected end');
            return m;
          }
          const dataStart = this.pos;
          const data = this.data.slice(dataStart, sectionEnd);
          const custom = {
            name,
            data,
            loc: this.loc(),
            precedingSection: lastKnownSection,
          } satisfies Custom;
          // The LAST name section is read for its names once the module is
          // complete (`applyPendingNames`) — as upstream wasm2wat and
          // wasm-tools both do; an earlier one is just bytes, put back at
          // its own position.
          //
          // 🔧 This used to pass the payload from `nameStart` -- BEFORE the
          // section's own name -- so the parser read the string "name" as
          // subsections and never found one.
          if (name === 'name' && this.opts.readDebugNames) {
            const earlier = this.pendingNames;
            if (earlier !== null) m.customSections.splice(earlier.at, 0, earlier.custom);
            this.pendingNames = { custom, at: m.customSections.length };
            m.hasNameSection = true;
          } else {
            if (name === TEXT_FORM_SECTION && this.pendingTextForm === null) {
              this.pendingTextForm = custom;
            }
            m.customSections.push(custom);
          }
          this.pos = sectionEnd;
          break;
        }
        case BinarySection.Type:
          this.readTypeSection(m, sectionEnd);
          break;
        case BinarySection.Import:
          this.readImportSection(m, sectionEnd);
          break;
        case BinarySection.Function:
          this.readFunctionSection(m, sectionEnd);
          break;
        case BinarySection.Table:
          this.readTableSection(m, sectionEnd);
          break;
        case BinarySection.Memory:
          this.readMemorySection(m, sectionEnd);
          break;
        case BinarySection.Global:
          this.readGlobalSection(m, sectionEnd);
          break;
        case BinarySection.Export:
          this.readExportSection(m, sectionEnd);
          break;
        case BinarySection.Start:
          this.readStartSection(m, sectionEnd);
          break;
        case BinarySection.Elem:
          this.readElemSection(m, sectionEnd);
          break;
        case BinarySection.Code:
          this.readCodeSection(m, sectionEnd);
          break;
        case BinarySection.Data:
          this.readDataSection(m, sectionEnd);
          break;
        case BinarySection.DataCount:
          this.readDataCountSection(m, sectionEnd);
          break;
        case BinarySection.Tag:
          this.readTagSection(m, sectionEnd);
          break;
        default:
          // Every id `sectionOrderRank` admits has a case above; reaching here means the two
          // lists disagree. It REPORTS, never skips the section silently (code lens pass 2).
          this.err(`malformed section id: ${sectionId}`);
          return m;
      }

      meta.size = this.pos - sectionBodyStart;
      m.sectionMeta.push(meta);

      if (this.ok() && this.pos !== sectionEnd) {
        // Reading LESS than the section declared leaves bytes no producer
        // could have meant; reading MORE means the contents ran off the end of
        // their own section. The spec names the two separately.
        this.err(
          this.pos < sectionEnd ? 'section size mismatch' : 'unexpected end of section or function',
        );
        return m;
      }
      this.pos = sectionEnd;
    }

    if (this.ok() && this.dataCount !== null && this.dataCount !== m.dataSegments.length) {
      this.err('data count and data section have inconsistent lengths');
    }
    // A function section with no code section at all is the same mismatch the
    // code reader checks when both are present -- but that reader never runs,
    // so the module decoded to functions with empty bodies.
    if (this.ok() && m.functions.length > 0 && !seen.has(BinarySection.Code)) {
      this.err('function and code section have inconsistent lengths');
    }
    if (this.ok()) {
      this.applyPendingTextForm(m);
      const listed = this.applyPendingNames(m);
      // Every entity named, the real names recorded (owner decision 4; M7c3b
      // b1b) — as binaryen-ts's decoder does. No section read: every function
      // is listed in the local subsection, as before.
      nameEveryEntity(
        m,
        listed !== undefined ? listed : new Set(Array.from({ length: totalFuncs(m) }, (_, i) => i)),
      );
    }

    return m;
  }

  // ---------------------------------------------------------------------------
  // GC (0xfb) opcode decoder
  // ---------------------------------------------------------------------------

  private decodeGcOp(op: number, stack: Expr[], stmts: Expr[], m: Module, loc: Location): void {
    const nop = (): PopExpr => operandPlaceholder(loc);
    switch (op) {
      case GcOpcode.RefI31: {
        const value = stack.pop() ?? nop();
        stack.push({ kind: 'ref.i31', value, loc } as RefI31Expr);
        return;
      }
      case GcOpcode.AnyConvertExtern:
      case GcOpcode.ExternConvertAny: {
        const value = stack.pop() ?? nop();
        stack.push({
          kind: op === GcOpcode.AnyConvertExtern ? 'any.convert_extern' : 'extern.convert_any',
          value,
          loc,
        });
        return;
      }
      case GcOpcode.I31GetS:
      case GcOpcode.I31GetU: {
        const i31 = stack.pop() ?? nop();
        stack.push({
          kind: 'i31.get',
          i31,
          signed: op === GcOpcode.I31GetS,
          loc,
        } as I31GetExpr);
        return;
      }
      case GcOpcode.StructNew: {
        const typeIdx = this.readU32Leb();
        const t = m.types[typeIdx];
        const fieldCount = t && t.kind === 'struct' ? t.fields.length : 0;
        const operands = popN(stack, fieldCount, this.missing);
        stack.push({
          kind: 'struct.new',
          typeVar: varIndex(typeIdx),
          operands,
          loc,
        } as StructNewExpr);
        return;
      }
      case GcOpcode.StructNewDefault: {
        const typeIdx = this.readU32Leb();
        stack.push({
          kind: 'struct.new',
          defaultInit: true,
          operands: [],
          typeVar: varIndex(typeIdx),
          loc,
        } as StructNewExpr);
        return;
      }
      // Custom descriptors: the descriptor is the TOP operand, above the fields.
      case GcOpcode.StructNewDesc:
      case GcOpcode.StructNewDefaultDesc: {
        const typeIdx = this.readU32Leb();
        const desc = stack.pop() ?? nop();
        const t = m.types[typeIdx];
        const isDefault = op === GcOpcode.StructNewDefaultDesc;
        const fieldCount = !isDefault && t && t.kind === 'struct' ? t.fields.length : 0;
        const operands = popN(stack, fieldCount, this.missing);
        stack.push({
          kind: 'struct.new',
          ...(isDefault ? { defaultInit: true as const } : {}),
          typeVar: varIndex(typeIdx),
          operands,
          desc,
          loc,
        } as StructNewExpr);
        return;
      }
      case GcOpcode.RefGetDesc: {
        const typeIdx = this.readU32Leb();
        const ref = stack.pop() ?? nop();
        stack.push(
          { kind: 'ref.get_desc', typeVar: varIndex(typeIdx), ref, loc } as RefGetDescExpr,
        );
        return;
      }
      case GcOpcode.StructGet:
      case GcOpcode.StructGetS:
      case GcOpcode.StructGetU: {
        const typeIdx = this.readU32Leb();
        const fieldIdx = this.readU32Leb();
        const ref = stack.pop() ?? nop();
        const signed = op === GcOpcode.StructGetS
          ? true
          : op === GcOpcode.StructGetU
          ? false
          : undefined;
        const node: StructGetExpr = {
          kind: 'struct.get',
          typeVar: varIndex(typeIdx),
          fieldVar: varIndex(fieldIdx),
          ref,
          loc,
        };
        if (signed !== undefined) (node as { signed?: boolean }).signed = signed;
        stack.push(node);
        return;
      }
      case GcOpcode.StructSet: {
        const typeIdx = this.readU32Leb();
        const fieldIdx = this.readU32Leb();
        const value = stack.pop() ?? nop();
        const ref = stack.pop() ?? nop();
        pushStmt(stack, stmts, {
          kind: 'struct.set',
          typeVar: varIndex(typeIdx),
          fieldVar: varIndex(fieldIdx),
          ref,
          value,
          loc,
        } as StructSetExpr);
        return;
      }
      case GcOpcode.ArrayNew: {
        const typeIdx = this.readU32Leb();
        const length = stack.pop() ?? nop();
        const init = stack.pop() ?? nop();
        stack.push({
          kind: 'array.new',
          typeVar: varIndex(typeIdx),
          init,
          length,
          loc,
        } as ArrayNewExpr);
        return;
      }
      case GcOpcode.ArrayNewDefault: {
        const typeIdx = this.readU32Leb();
        const length = stack.pop() ?? nop();
        stack.push({
          kind: 'array.new',
          typeVar: varIndex(typeIdx),
          length,
          loc,
        } as ArrayNewExpr);
        return;
      }
      case GcOpcode.ArrayNewFixed: {
        const typeIdx = this.readU32Leb();
        const n = this.readU32Leb();
        const operands = popN(stack, n, this.missing);
        stack.push({
          kind: 'array.new_fixed',
          typeVar: varIndex(typeIdx),
          operands,
          loc,
        } as ArrayNewFixedExpr);
        return;
      }
      case GcOpcode.ArrayNewData: {
        const typeIdx = this.readU32Leb();
        const dataIdx = this.readU32Leb();
        this.requireDataCount();
        const length = stack.pop() ?? nop();
        const offset = stack.pop() ?? nop();
        stack.push({
          kind: 'array.new_data',
          typeVar: varIndex(typeIdx),
          dataVar: varIndex(dataIdx),
          offset,
          length,
          loc,
        } as ArrayNewDataExpr);
        return;
      }
      case GcOpcode.ArrayNewElem: {
        const typeIdx = this.readU32Leb();
        const elemIdx = this.readU32Leb();
        const length = stack.pop() ?? nop();
        const offset = stack.pop() ?? nop();
        stack.push({
          kind: 'array.new_elem',
          typeVar: varIndex(typeIdx),
          elemVar: varIndex(elemIdx),
          offset,
          length,
          loc,
        } as ArrayNewElemExpr);
        return;
      }
      case GcOpcode.ArrayGet:
      case GcOpcode.ArrayGetS:
      case GcOpcode.ArrayGetU: {
        const typeIdx = this.readU32Leb();
        const index = stack.pop() ?? nop();
        const ref = stack.pop() ?? nop();
        const signed = op === GcOpcode.ArrayGetS
          ? true
          : op === GcOpcode.ArrayGetU
          ? false
          : undefined;
        const node: ArrayGetExpr = {
          kind: 'array.get',
          typeVar: varIndex(typeIdx),
          ref,
          index,
          loc,
        };
        if (signed !== undefined) (node as { signed?: boolean }).signed = signed;
        stack.push(node);
        return;
      }
      case GcOpcode.ArrayFill: {
        const typeIdx = this.readU32Leb();
        const size = stack.pop() ?? nop();
        const value = stack.pop() ?? nop();
        const offset = stack.pop() ?? nop();
        const ref = stack.pop() ?? nop();
        pushStmt(stack, stmts, {
          kind: 'array.fill',
          typeVar: varIndex(typeIdx),
          ref,
          offset,
          value,
          size,
          loc,
        });
        return;
      }
      case GcOpcode.ArrayCopy: {
        const destTypeIdx = this.readU32Leb();
        const srcTypeIdx = this.readU32Leb();
        const size = stack.pop() ?? nop();
        const srcOffset = stack.pop() ?? nop();
        const srcRef = stack.pop() ?? nop();
        const destOffset = stack.pop() ?? nop();
        const destRef = stack.pop() ?? nop();
        pushStmt(stack, stmts, {
          kind: 'array.copy',
          destTypeVar: varIndex(destTypeIdx),
          srcTypeVar: varIndex(srcTypeIdx),
          destRef,
          destOffset,
          srcRef,
          srcOffset,
          size,
          loc,
        });
        return;
      }
      case GcOpcode.ArrayInitData:
      case GcOpcode.ArrayInitElem: {
        const typeIdx = this.readU32Leb();
        const segIdx = this.readU32Leb();
        if (op === GcOpcode.ArrayInitData) this.requireDataCount();
        const size = stack.pop() ?? nop();
        const srcOffset = stack.pop() ?? nop();
        const destOffset = stack.pop() ?? nop();
        const ref = stack.pop() ?? nop();
        pushStmt(stack, stmts, {
          kind: op === GcOpcode.ArrayInitData ? 'array.init_data' : 'array.init_elem',
          typeVar: varIndex(typeIdx),
          segment: varIndex(segIdx),
          ref,
          destOffset,
          srcOffset,
          size,
          loc,
        });
        return;
      }
      case GcOpcode.ArraySet: {
        const typeIdx = this.readU32Leb();
        const value = stack.pop() ?? nop();
        const index = stack.pop() ?? nop();
        const ref = stack.pop() ?? nop();
        pushStmt(stack, stmts, {
          kind: 'array.set',
          typeVar: varIndex(typeIdx),
          ref,
          index,
          value,
          loc,
        } as ArraySetExpr);
        return;
      }
      case GcOpcode.ArrayLen: {
        // array.len has no type immediate — it works on any array ref.
        const ref = stack.pop() ?? nop();
        stack.push({ kind: 'array.len', ref, loc } as ArrayLenExpr);
        return;
      }
      case GcOpcode.RefTest:
      case GcOpcode.RefTestNullable: {
        const heapType = this.readHeapTypeVar();
        const ref = stack.pop() ?? nop();
        stack.push({
          kind: 'ref.test',
          heapType,
          nullable: op === GcOpcode.RefTestNullable,
          ref,
          loc,
        } as RefTestExpr);
        return;
      }
      case GcOpcode.BrOnCast:
      case GcOpcode.BrOnCastFail: {
        const flags = this.readU8();
        // Two flag bits (each type nullable); an undefined one was ignored and
        // accepted (open-work 13, the code lens: V8 says "invalid br_on_cast flags").
        if (flags > 3) this.err(`malformed cast flags: 0x${flags.toString(16)}`);
        const depth = this.readU32Leb();
        const fromHeap = this.readHeapTypeVar();
        const toHeap = this.readHeapTypeVar();
        const value = stack.pop() ?? nop();
        // Onto the operand STACK, not straight to stmts: br_on_cast falls
        // through with its ref still there, and a following instruction in
        // the same block may consume it. Ordering is safe because `pushStmt`
        // drains pending values ahead of the next statement (T9.1) — before
        // that, a stack push here sank the branch past the rest of the block.
        stack.push({
          kind: 'br_on',
          opcode: op === GcOpcode.BrOnCastFail ? BrOnOp.CastFail : BrOnOp.Cast,
          target: varIndex(depth),
          from: { heapType: fromHeap, nullable: (flags & 1) !== 0 },
          to: { heapType: toHeap, nullable: (flags & 2) !== 0 },
          // The cast forms join the family's `ref`; they carry no values.
          ref: value,
          values: [],
          loc,
        } as BrOnExpr);
        return;
      }
      case GcOpcode.RefCast:
      case GcOpcode.RefCastNullable: {
        const heapType = this.readHeapTypeVar();
        const ref = stack.pop() ?? nop();
        stack.push({
          kind: 'ref.cast',
          heapType,
          nullable: op === GcOpcode.RefCastNullable,
          ref,
          loc,
        } as RefCastExpr);
        return;
      }
      case GcOpcode.RefCastDescEq:
      case GcOpcode.RefCastDescEqNullable: {
        const heapType = this.readHeapTypeVar();
        const desc = stack.pop() ?? nop();
        const ref = stack.pop() ?? nop();
        stack.push({
          kind: 'ref.cast',
          heapType,
          nullable: op === GcOpcode.RefCastDescEqNullable,
          ref,
          desc,
          loc,
        } as RefCastExpr);
        return;
      }
      case GcOpcode.BrOnCastDescEq:
      case GcOpcode.BrOnCastDescEqFail: {
        // As br_on_cast, with the descriptor above the ref.
        const flags = this.readU8();
        // Two flag bits (each type nullable); an undefined one was ignored and
        // accepted (open-work 13, the code lens: V8 says "invalid br_on_cast flags").
        if (flags > 3) this.err(`malformed cast flags: 0x${flags.toString(16)}`);
        const depth = this.readU32Leb();
        const fromHeap = this.readHeapTypeVar();
        const toHeap = this.readHeapTypeVar();
        const desc = stack.pop() ?? nop();
        const value = stack.pop() ?? nop();
        stack.push({
          kind: 'br_on',
          opcode: op === GcOpcode.BrOnCastDescEqFail ? BrOnOp.CastDescEqFail : BrOnOp.CastDescEq,
          target: varIndex(depth),
          from: { heapType: fromHeap, nullable: (flags & 1) !== 0 },
          to: { heapType: toHeap, nullable: (flags & 2) !== 0 },
          ref: value,
          desc,
          values: [],
          loc,
        } as BrOnExpr);
        return;
      }
      default:
        this.err(`unknown GC opcode: 0xfb 0x${op.toString(16)}`);
        return;
    }
  }
}

/**
 * Map a single-byte abstract-heap-type code (as encoded by the GC proposal)
 * to its bare WAT keyword. Returns null for codes that aren't abstract heap
 * types. Thin alias over the canonical table in `core/types.ts` — the `Type`
 * enum values ARE the heap-type byte encodings.
 */
function abstractHeapTypeNameForByte(b: number): AbstractHeap | null {
  return typeToHeapTypeName(b as Type);
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Decode a wasm binary into a {@link Module} IR. Errors accumulate in
 * the caller-supplied {@link ErrorList} rather than throwing.
 */
export function readBinaryIr(
  data: Uint8Array,
  errors: ErrorList,
  opts: ReadBinaryOptions = {},
): Module {
  const reader = new BinaryReader(data, errors, opts);
  try {
    return reader.readModule();
  } catch (e) {
    // Backstop. The LEB helpers convert their own RangeErrors, but this is a
    // decoder for UNTRUSTED bytes behind four published entrypoints whose
    // contract is `{ errors, result }` — one unconverted throw anywhere in
    // 3000 lines becomes a crash in a caller that was checking `result`
    // correctly. Report and return an empty module rather than propagate
    // (T13.29).
    addError(
      errors,
      unknownLocation(),
      isStackExhausted(e)
        ? NESTING_TOO_DEEP
        : `${INTERNAL_DECODE_ERROR}: ${e instanceof Error ? e.message : String(e)}`,
    );
    return makeModule();
  }
}
