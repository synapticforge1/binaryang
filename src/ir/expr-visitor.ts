// Ported from WebAssembly/wabt (https://github.com/WebAssembly/wabt)
// Original source: include/wabt/expr-visitor.h, src/expr-visitor.cc
// Copyright 2017 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module
 * Post-order expression visitor for the wabt-ts IR.
 *
 * The visitor walks a tree of {@link Expr} nodes depth-first (post-order):
 * children are visited before their parent. This matches the bottom-up
 * construction order required by the binaryen-ts bridge.
 *
 * Callers implement {@link ExprVisitorDelegate} (or extend {@link NopDelegate})
 * and pass it to {@link ExprVisitor}. Each delegate method returns
 * `Result.Ok` to continue or `Result.Error` to abort the walk early.
 *
 * Block-like expressions (`block`, `loop`, `if`, `try`, `try_table`) receive
 * Begin/End callbacks that bracket their body traversal.
 */

import { Result } from '../core/result.ts';
import { MAX_NESTING_DEPTH, NestingLimitError } from './nesting.ts';
import { tiedTarget } from './code-metadata-ties.ts';
import type {
  ArrayCopyExpr,
  ArrayFillExpr,
  ArrayGetExpr,
  ArrayInitSegmentExpr,
  ArrayLenExpr,
  ArrayNewDataExpr,
  ArrayNewElemExpr,
  ArrayNewExpr,
  ArrayNewFixedExpr,
  ArraySetExpr,
  AtomicFenceExpr,
  AtomicLoadExpr,
  AtomicNotifyExpr,
  AtomicRmwCmpxchgExpr,
  AtomicRmwExpr,
  AtomicStoreExpr,
  AtomicWaitExpr,
  BinaryExpr,
  BlockExpr,
  BlockParams,
  BrExpr,
  BrOnExpr,
  BrTableExpr,
  CallExpr,
  CallIndirectExpr,
  CallRefExpr,
  Catch,
  CodeMetadataExpr,
  ConstExpr,
  DataDropExpr,
  DropExpr,
  ElemDropExpr,
  Expr,
  ExternConvertExpr,
  Func,
  GlobalGetExpr,
  GlobalSetExpr,
  I31GetExpr,
  IfExpr,
  LoadExpr,
  LoadSplatExpr,
  LocalGetExpr,
  LocalSetExpr,
  LocalTeeExpr,
  LoopExpr,
  MemoryCopyExpr,
  MemoryFillExpr,
  MemoryGrowExpr,
  MemoryInitExpr,
  MemorySizeExpr,
  NopExpr,
  QuaternaryExpr,
  RefAsNonNullExpr,
  RefCastExpr,
  RefEqExpr,
  RefFuncExpr,
  RefGetDescExpr,
  RefI31Expr,
  RefIsNullExpr,
  RefNullExpr,
  RefTestExpr,
  RethrowExpr,
  ReturnExpr,
  SelectExpr,
  SimdExtractExpr,
  SimdLoadLaneExpr,
  SimdReplaceExpr,
  SimdShuffleOpExpr,
  StoreExpr,
  StructGetExpr,
  StructNewExpr,
  StructSetExpr,
  TableCopyExpr,
  TableFillExpr,
  TableGetExpr,
  TableGrowExpr,
  TableInitExpr,
  TableSetExpr,
  TableSizeExpr,
  TernaryExpr,
  ThrowExpr,
  ThrowRefExpr,
  TryExpr,
  TryTableExpr,
  UnaryExpr,
  UnreachableExpr,
} from './ir.ts';

// ---------------------------------------------------------------------------
// Delegate interface
// ---------------------------------------------------------------------------

/**
 * Callback interface for {@link ExprVisitor}.
 *
 * Each method returns `Result.Ok` to continue or `Result.Error` to abort
 * the walk. Methods may be omitted — the visitor treats absent methods as
 * returning `Result.Ok`.
 */
export interface ExprVisitorDelegate {
  /**
   * Called for EVERY instruction, before its kind's own callback (and before
   * its operands are visited) — for a check that holds for all kinds alike,
   * such as the validator's feature gate (open-work 22, D1).
   *
   * ⚠️ Deliberately NOT named `on…`: the text-form, WAT-writer and
   * binary-writer delegates are Proxies that treat every `on…` / `begin…` /
   * `end…` name as an instruction callback. Named `onAnyExpr`, it was — and
   * each of them recorded every instruction twice (18 test files, 2026-10-06).
   */
  everyExpr?(e: Expr): void;
  onNopExpr?(e: NopExpr): Result;
  onUnreachableExpr?(e: UnreachableExpr): Result;
  onReturnExpr?(e: ReturnExpr): Result;
  onDropExpr?(e: DropExpr): Result;
  onSelectExpr?(e: SelectExpr): Result;

  beginBlockExpr?(e: BlockExpr): Result;
  endBlockExpr?(e: BlockExpr): Result;
  beginLoopExpr?(e: LoopExpr): Result;
  endLoopExpr?(e: LoopExpr): Result;
  beginIfExpr?(e: IfExpr): Result;
  afterIfTrueExpr?(e: IfExpr): Result;
  endIfExpr?(e: IfExpr): Result;

  onBrExpr?(e: BrExpr): Result;
  onBrOnExpr?(e: BrOnExpr): Result;
  onBrTableExpr?(e: BrTableExpr): Result;

  onConstExpr?(e: ConstExpr): Result;

  onLocalGetExpr?(e: LocalGetExpr): Result;
  onLocalSetExpr?(e: LocalSetExpr): Result;
  onLocalTeeExpr?(e: LocalTeeExpr): Result;
  onGlobalGetExpr?(e: GlobalGetExpr): Result;
  onGlobalSetExpr?(e: GlobalSetExpr): Result;

  onUnaryExpr?(e: UnaryExpr): Result;
  onBinaryExpr?(e: BinaryExpr): Result;
  onTernaryExpr?(e: TernaryExpr): Result;
  onQuaternaryExpr?(e: QuaternaryExpr): Result;

  onLoadExpr?(e: LoadExpr): Result;
  onStoreExpr?(e: StoreExpr): Result;
  onMemorySizeExpr?(e: MemorySizeExpr): Result;
  onMemoryGrowExpr?(e: MemoryGrowExpr): Result;
  onMemoryCopyExpr?(e: MemoryCopyExpr): Result;
  onMemoryFillExpr?(e: MemoryFillExpr): Result;
  onMemoryInitExpr?(e: MemoryInitExpr): Result;
  onDataDropExpr?(e: DataDropExpr): Result;

  onCallExpr?(e: CallExpr): Result;
  onCallIndirectExpr?(e: CallIndirectExpr): Result;
  onCallRefExpr?(e: CallRefExpr): Result;

  onRefNullExpr?(e: RefNullExpr): Result;
  onRefIsNullExpr?(e: RefIsNullExpr): Result;
  onRefFuncExpr?(e: RefFuncExpr): Result;
  onRefAsNonNullExpr?(e: RefAsNonNullExpr): Result;
  onRefEqExpr?(e: RefEqExpr): Result;
  onExternConvertExpr?(e: ExternConvertExpr): Result;
  onRefI31Expr?(e: RefI31Expr): Result;
  onI31GetExpr?(e: I31GetExpr): Result;
  onStructNewExpr?(e: StructNewExpr): Result;
  onStructGetExpr?(e: StructGetExpr): Result;
  onStructSetExpr?(e: StructSetExpr): Result;
  onArrayNewExpr?(e: ArrayNewExpr): Result;
  onArrayNewFixedExpr?(e: ArrayNewFixedExpr): Result;
  onArrayNewDataExpr?(e: ArrayNewDataExpr): Result;
  onArrayNewElemExpr?(e: ArrayNewElemExpr): Result;
  onArrayGetExpr?(e: ArrayGetExpr): Result;
  onArraySetExpr?(e: ArraySetExpr): Result;
  onArrayFillExpr?(e: ArrayFillExpr): Result;
  onArrayCopyExpr?(e: ArrayCopyExpr): Result;
  onArrayInitSegmentExpr?(e: ArrayInitSegmentExpr): Result;
  onArrayLenExpr?(e: ArrayLenExpr): Result;
  onRefTestExpr?(e: RefTestExpr): Result;
  onRefCastExpr?(e: RefCastExpr): Result;
  onRefGetDescExpr?(e: RefGetDescExpr): Result;

  onTableGetExpr?(e: TableGetExpr): Result;
  onTableSetExpr?(e: TableSetExpr): Result;
  onTableGrowExpr?(e: TableGrowExpr): Result;
  onTableSizeExpr?(e: TableSizeExpr): Result;
  onTableFillExpr?(e: TableFillExpr): Result;
  onTableCopyExpr?(e: TableCopyExpr): Result;
  onTableInitExpr?(e: TableInitExpr): Result;
  onElemDropExpr?(e: ElemDropExpr): Result;

  onThrowExpr?(e: ThrowExpr): Result;
  onThrowRefExpr?(e: ThrowRefExpr): Result;
  onRethrowExpr?(e: RethrowExpr): Result;
  beginTryExpr?(e: TryExpr): Result;
  onCatchExpr?(e: TryExpr, c: Catch, catchIndex: number): Result;
  onDelegateExpr?(e: TryExpr): Result;
  endTryExpr?(e: TryExpr): Result;
  beginTryTableExpr?(e: TryTableExpr): Result;
  endTryTableExpr?(e: TryTableExpr): Result;

  onSimdExtractExpr?(e: SimdExtractExpr): Result;
  onSimdReplaceExpr?(e: SimdReplaceExpr): Result;
  onSimdShuffleOpExpr?(e: SimdShuffleOpExpr): Result;
  onSimdLoadLaneExpr?(e: SimdLoadLaneExpr): Result;
  onLoadSplatExpr?(e: LoadSplatExpr): Result;

  onAtomicLoadExpr?(e: AtomicLoadExpr): Result;
  onAtomicStoreExpr?(e: AtomicStoreExpr): Result;
  onAtomicRmwExpr?(e: AtomicRmwExpr): Result;
  onAtomicRmwCmpxchgExpr?(e: AtomicRmwCmpxchgExpr): Result;
  onAtomicWaitExpr?(e: AtomicWaitExpr): Result;
  onAtomicNotifyExpr?(e: AtomicNotifyExpr): Result;
  onAtomicFenceExpr?(e: AtomicFenceExpr): Result;

  /** `target`: the instruction it annotates — the next in its list, if any. */
  onCodeMetadataExpr?(e: CodeMetadataExpr, target?: Expr): Result;
}

// ---------------------------------------------------------------------------
// NopDelegate — base class with all callbacks omitted (treated as Ok)
// ---------------------------------------------------------------------------

/** Extend this class and override only the methods you need. */
export class NopDelegate implements ExprVisitorDelegate {}

// ---------------------------------------------------------------------------
// ExprVisitor
// ---------------------------------------------------------------------------

/**
 * Post-order walker for {@link Expr} trees. Constructed with an
 * {@link ExprVisitorDelegate}; calling `visitFunc` / `visitExprList`
 * dispatches `onXyzExpr` callbacks on the delegate in stack-machine
 * (post-order) sequence — operands before composite nodes.
 *
 * Used by the binary writer, WAT writer, validator, name resolver, and
 * any consumer that needs a callback per instruction.
 */
export class ExprVisitor {
  private readonly d: ExprVisitorDelegate;

  constructor(delegate: ExprVisitorDelegate) {
    this.d = delegate;
  }

  /**
   * How many nodes deep the walk is now: the one nesting limit's count, kept as the walk goes
   * (a node is a level, a region is not), so an over-deep tree is refused at once, in the limit's
   * words, by every entry — an API-built module included — never by the host's stack (C-H4).
   * Each public entry restores it, so a walk that threw leaves nothing behind.
   */
  private level = 0;

  /** Walks a list of instructions; throws {@link NestingLimitError} past {@link MAX_NESTING_DEPTH}. */
  visitExprList(exprs: Expr[]): Result {
    const saved = this.level;
    try {
      return this.visitList(exprs);
    } finally {
      this.level = saved;
    }
  }

  private visitList(exprs: Expr[]): Result {
    for (let i = 0; i < exprs.length; i++) {
      const expr = exprs[i]!;
      // A code-metadata annotation belongs to the NEXT instruction in its list;
      // the delegate is told which, since in folded form that instruction's own
      // opcode comes after its operands' (see `onCodeMetadataExpr`).
      // 🔧 An annotation is a NODE, one level under what holds it, as `nestingDepth` and the
      // README's unit count it: it went uncounted here, so a delegate that recursed from it was
      // one level further than the limit promises (4.1.x review, basic note).
      let r: Result;
      if (expr.kind === 'code_metadata') {
        if (this.level >= MAX_NESTING_DEPTH) throw new NestingLimitError('ExprVisitor');
        this.level++;
        try {
          // 🔧 The next item is not always it: an instruction that gives a value is inside the
          // one that takes it, and the hint moved there (the 4.3.0 review; in 4.2.0 too).
          r = this.d.onCodeMetadataExpr?.(expr, tiedTarget(expr) ?? exprs[i + 1]) ?? Result.Ok;
        } finally {
          this.level--;
        }
      } else r = this.dispatch(expr);
      if (r === Result.Error) return Result.Error;
    }
    return Result.Ok;
  }

  /** A carrier's entry values (`params.values`), which run before it. */
  private visitEntryValues(e: { readonly params?: BlockParams }): Result {
    for (const v of e.params?.values ?? []) {
      const r = this.dispatch(v);
      if (r === Result.Error) return r;
    }
    return Result.Ok;
  }

  visitFunc(func: Func): Result {
    return this.visitExprList(func.body.children);
  }

  visitExpr(expr: Expr): Result {
    const saved = this.level;
    try {
      return this.dispatch(expr);
    } finally {
      this.level = saved;
    }
  }

  /** Set while {@link visitShallow} runs: the one node visited in full. */
  private shallowTop: Expr | undefined;
  private shallowOperand: ((e: Expr) => void) | undefined;

  /**
   * Visit `expr` ONE level deep: each operand is handed to `onOperand`, in
   * evaluation order, instead of being visited; then the delegate's callback
   * for `expr` itself runs — its head, opcode and immediates alone.
   *
   * For a PLAIN instruction only. A structured one (block, loop, if, try,
   * try_table) visits its body through the same dispatch, so its body's
   * instructions would arrive here as "operands".
   */
  visitShallow(expr: Expr, onOperand: (e: Expr) => void): Result {
    const saved = [this.shallowTop, this.shallowOperand] as const;
    const level = this.level;
    this.shallowTop = expr;
    this.shallowOperand = onOperand;
    try {
      return this.dispatch(expr);
    } finally {
      [this.shallowTop, this.shallowOperand] = saved;
      this.level = level;
    }
  }

  // ---------------------------------------------------------------------------
  // Internal dispatch — post-order: children first, then callback on parent
  // ---------------------------------------------------------------------------

  /**
   * Visits `root` and everything under it, post-order, with NO recursion (nesting option 2,
   * 2026-11-30): each node's steps are a generator ({@link dispatchGen}) that yields the child to
   * visit next and is resumed with that child's result; the open generators are this loop's
   * stack, not the host's. A leaf, about half of all nodes, is visited directly. The callbacks,
   * their order and the level count are the recursive walk's: `dispatchGen` is its code, each
   * `this.dispatch(child)` a `yield child`. The recursion held ~690 nested blocks on V8 and was
   * the ceiling of the reader, the validator, both writers and `wasm2wat`.
   */
  private dispatch(e: Expr): Result {
    // The first RECURSIVE_LEVELS levels: the recursive twin, as fast as the walk always was.
    // Deeper, the steps below, on their own stack.
    if (this.level < RECURSIVE_LEVELS) {
      if (this.shallowOperand !== undefined && e !== this.shallowTop) {
        this.shallowOperand(e);
        return Result.Ok;
      }
      const counted = e.kind !== 'region';
      if (counted) this.level++;
      let r: Result;
      if (LEAVES.has(e.kind)) r = this.dispatchNode(e);
      else {
        this.d.everyExpr?.(e);
        r = this.visitEntryValues(e as { readonly params?: BlockParams });
        if (r !== Result.Error) r = nodeRecursive(this, e);
      }
      if (counted) this.level--;
      return r;
    }
    const open: { gen: Generator<Expr, Result, Result>; counted: boolean }[] = [];
    let result: Result = Result.Ok;
    let next: Expr | undefined = e;
    for (;;) {
      if (next !== undefined) {
        const node: Expr = next;
        next = undefined;
        if (this.shallowOperand !== undefined && node !== this.shallowTop) {
          this.shallowOperand(node);
          result = Result.Ok;
        } else {
          const counted = node.kind !== 'region'; // a region is a list, not a level
          if (counted) {
            if (this.level >= MAX_NESTING_DEPTH) throw new NestingLimitError('ExprVisitor');
            this.level++;
          }
          if (LEAVES.has(node.kind)) {
            result = this.dispatchNode(node);
            if (counted) this.level--;
          } else {
            // First, as the recursive walk did: the hook every node gets, then a carrier's entry
            // values (which run before it). Then its steps, from the top.
            this.d.everyExpr?.(node);
            result = this.visitEntryValues(node as { readonly params?: BlockParams }); // none: Ok at once
            if (result === Result.Error) {
              if (counted) this.level--;
            } else {
              open.push({ gen: nodeSteps(this, node), counted });
              result = Result.Ok; // the first `next` starts the generator; its argument is unused
            }
          }
        }
      }
      const top = open[open.length - 1];
      if (top === undefined) return result;
      const step = top.gen.next(result);
      if (step.done) {
        open.pop();
        if (top.counted) this.level--;
        result = step.value;
      } else next = step.value;
    }
  }

  /**
   * A node with nothing under it ({@link LEAVES}), visited at once: its arm of {@link nodeSteps}
   * runs to its end without yielding.
   */
  private dispatchNode(e: Expr): Result {
    this.d.everyExpr?.(e);
    return leafResult(this.d, e);
  }
}

// ---------------------------------------------------------------------------
// The walk's steps (nesting option 2, 2026-11-30) — outside the class, so its members stay as
// they were: the API surface counts private ones. They read the visitor's own fields.
// ---------------------------------------------------------------------------

/** A node's steps: it yields the next node to visit and is resumed with that node's result. */
type Steps = Generator<Expr, Result, Result>;

/** The kinds with nothing under them: visited at once, with no generator kept open. */
const LEAVES: ReadonlySet<string> = new Set([
  'nop',
  'unreachable',
  'const',
  'local.get',
  'global.get',
  'memory.size',
  'table.size',
  'ref.null',
  'ref.func',
  'atomic.fence',
  'data.drop',
  'elem.drop',
  'rethrow',
  'code_metadata',
  'pop',
]);

/**
 * A leaf's one callback ({@link LEAVES}) — called directly, with no generator: half of all nodes
 * are leaves, and a generator for each cost the optimizer ~0.6 s of its -Oz run (2026-11-30).
 */
function leafResult(d: ExprVisitorDelegate, e: Expr): Result {
  switch (e.kind) {
    case 'nop':
      return d.onNopExpr?.(e) ?? Result.Ok;
    case 'unreachable':
      return d.onUnreachableExpr?.(e) ?? Result.Ok;
    case 'const':
      return d.onConstExpr?.(e) ?? Result.Ok;
    case 'local.get':
      return d.onLocalGetExpr?.(e) ?? Result.Ok;
    case 'global.get':
      return d.onGlobalGetExpr?.(e) ?? Result.Ok;
    case 'memory.size':
      return d.onMemorySizeExpr?.(e) ?? Result.Ok;
    case 'table.size':
      return d.onTableSizeExpr?.(e) ?? Result.Ok;
    case 'ref.null':
      return d.onRefNullExpr?.(e) ?? Result.Ok;
    case 'ref.func':
      return d.onRefFuncExpr?.(e) ?? Result.Ok;
    case 'atomic.fence':
      return d.onAtomicFenceExpr?.(e) ?? Result.Ok;
    case 'data.drop':
      return d.onDataDropExpr?.(e) ?? Result.Ok;
    case 'elem.drop':
      return d.onElemDropExpr?.(e) ?? Result.Ok;
    case 'rethrow':
      return d.onRethrowExpr?.(e) ?? Result.Ok;
    case 'code_metadata':
      return d.onCodeMetadataExpr?.(e) ?? Result.Ok;
    case 'pop':
      return Result.Ok; // a value already on the stack: no hook
    default:
      throw new Error(`ExprVisitor: ${e.kind} is not a leaf`);
  }
}

/** `visitList` as steps: each instruction yielded, to be visited; an annotation told at once. */
function* listSteps(v: ExprVisitor, exprs: Expr[]): Steps {
  for (let i = 0; i < exprs.length; i++) {
    const expr = exprs[i]!;
    let r: Result;
    if (expr.kind === 'code_metadata') {
      // As in `visitList`: the annotation is a node one level under what holds it.
      if (v['level'] >= MAX_NESTING_DEPTH) throw new NestingLimitError('ExprVisitor');
      v['level']++;
      try {
        r = v['d'].onCodeMetadataExpr?.(expr, tiedTarget(expr) ?? exprs[i + 1]) ?? Result.Ok;
      } finally {
        v['level']--;
      }
    } else r = yield expr;
    if (r === Result.Error) return Result.Error;
  }
  return Result.Ok;
}

/**
 * One node's visit, post-order — the recursive walk's `dispatchNode`, mechanically: each
 * `this.dispatch(child)` is a `yield child`, each `this.visitList(list)` a `yield*` of its
 * steps. `everyExpr` and a carrier's entry values come first, from the visitor (`dispatch`).
 */
function* nodeSteps(v: ExprVisitor, e: Expr): Steps {
  switch (e.kind) {
    // --- No children, single callback ---
    case 'nop':
    case 'unreachable':
    case 'const':
    case 'local.get':
    case 'global.get':
    case 'memory.size':
    case 'table.size':
    case 'ref.null':
    case 'ref.func':
    case 'atomic.fence':
    case 'data.drop':
    case 'elem.drop':
    case 'rethrow':
    case 'code_metadata':
      return leafResult(v['d'], e);

    // --- N children then callback ---
    case 'return': {
      for (const v of e.values) {
        const r: Result = yield v;
        if (r === Result.Error) return r;
      }
      return v['d'].onReturnExpr?.(e) ?? Result.Ok;
    }
    case 'drop': {
      const r: Result = yield e.value;
      if (r === Result.Error) return r;
      return v['d'].onDropExpr?.(e) ?? Result.Ok;
    }
    case 'local.set': {
      const r: Result = yield e.value;
      if (r === Result.Error) return r;
      return v['d'].onLocalSetExpr?.(e) ?? Result.Ok;
    }
    case 'local.tee': {
      const r: Result = yield e.value;
      if (r === Result.Error) return r;
      return v['d'].onLocalTeeExpr?.(e) ?? Result.Ok;
    }
    case 'global.set': {
      const r: Result = yield e.value;
      if (r === Result.Error) return r;
      return v['d'].onGlobalSetExpr?.(e) ?? Result.Ok;
    }
    case 'unary': {
      const r: Result = yield e.value;
      if (r === Result.Error) return r;
      return v['d'].onUnaryExpr?.(e) ?? Result.Ok;
    }
    case 'ref.is_null': {
      const r: Result = yield e.value;
      if (r === Result.Error) return r;
      return v['d'].onRefIsNullExpr?.(e) ?? Result.Ok;
    }
    case 'ref.as': {
      const r: Result = yield e.value;
      if (r === Result.Error) return r;
      return v['d'].onRefAsNonNullExpr?.(e) ?? Result.Ok;
    }
    case 'ref.eq': {
      let r: Result = yield e.left;
      if (r === Result.Error) return r;
      r = yield e.right;
      if (r === Result.Error) return r;
      return v['d'].onRefEqExpr?.(e) ?? Result.Ok;
    }
    case 'ref.i31': {
      const r: Result = yield e.value;
      if (r === Result.Error) return r;
      return v['d'].onRefI31Expr?.(e) ?? Result.Ok;
    }
    case 'any.convert_extern':
    case 'extern.convert_any': {
      const r: Result = yield e.value;
      if (r === Result.Error) return r;
      return v['d'].onExternConvertExpr?.(e) ?? Result.Ok;
    }
    case 'i31.get': {
      const r: Result = yield e.i31;
      if (r === Result.Error) return r;
      return v['d'].onI31GetExpr?.(e) ?? Result.Ok;
    }
    case 'struct.new': {
      for (const op of e.operands) {
        const r: Result = yield op;
        if (r === Result.Error) return r;
      }
      // `struct.new(_default)_desc`: the descriptor is the LAST operand.
      if (e.desc !== undefined) {
        const r: Result = yield e.desc;
        if (r === Result.Error) return r;
      }
      return v['d'].onStructNewExpr?.(e) ?? Result.Ok;
    }
    case 'struct.get': {
      const r: Result = yield e.ref;
      if (r === Result.Error) return r;
      return v['d'].onStructGetExpr?.(e) ?? Result.Ok;
    }
    case 'struct.set': {
      let r: Result = yield e.ref;
      if (r === Result.Error) return r;
      r = yield e.value;
      if (r === Result.Error) return r;
      return v['d'].onStructSetExpr?.(e) ?? Result.Ok;
    }
    case 'array.new': {
      // `init` is absent for the default form, which walks only the length.
      let r = e.init === undefined ? Result.Ok : (yield e.init);
      if (r === Result.Error) return r;
      r = yield e.length;
      if (r === Result.Error) return r;
      return v['d'].onArrayNewExpr?.(e) ?? Result.Ok;
    }
    case 'array.new_fixed': {
      for (const op of e.operands) {
        const r: Result = yield op;
        if (r === Result.Error) return r;
      }
      return v['d'].onArrayNewFixedExpr?.(e) ?? Result.Ok;
    }
    case 'array.new_data': {
      let r: Result = yield e.offset;
      if (r === Result.Error) return r;
      r = yield e.length;
      if (r === Result.Error) return r;
      return v['d'].onArrayNewDataExpr?.(e) ?? Result.Ok;
    }
    case 'array.new_elem': {
      let r: Result = yield e.offset;
      if (r === Result.Error) return r;
      r = yield e.length;
      if (r === Result.Error) return r;
      return v['d'].onArrayNewElemExpr?.(e) ?? Result.Ok;
    }
    case 'array.get': {
      let r: Result = yield e.ref;
      if (r === Result.Error) return r;
      r = yield e.index;
      if (r === Result.Error) return r;
      return v['d'].onArrayGetExpr?.(e) ?? Result.Ok;
    }
    case 'array.set': {
      let r: Result = yield e.ref;
      if (r === Result.Error) return r;
      r = yield e.index;
      if (r === Result.Error) return r;
      r = yield e.value;
      if (r === Result.Error) return r;
      return v['d'].onArraySetExpr?.(e) ?? Result.Ok;
    }
    case 'array.fill': {
      for (const sub of [e.ref, e.offset, e.value, e.size]) {
        if ((yield sub) === Result.Error) return Result.Error;
      }
      return v['d'].onArrayFillExpr?.(e) ?? Result.Ok;
    }
    case 'array.copy': {
      for (const sub of [e.destRef, e.destOffset, e.srcRef, e.srcOffset, e.size]) {
        if ((yield sub) === Result.Error) return Result.Error;
      }
      return v['d'].onArrayCopyExpr?.(e) ?? Result.Ok;
    }
    case 'array.init_data':
    case 'array.init_elem': {
      for (const sub of [e.ref, e.destOffset, e.srcOffset, e.size]) {
        if ((yield sub) === Result.Error) return Result.Error;
      }
      return v['d'].onArrayInitSegmentExpr?.(e) ?? Result.Ok;
    }
    case 'array.len': {
      const r: Result = yield e.ref;
      if (r === Result.Error) return r;
      return v['d'].onArrayLenExpr?.(e) ?? Result.Ok;
    }
    case 'ref.test': {
      const r: Result = yield e.ref;
      if (r === Result.Error) return r;
      return v['d'].onRefTestExpr?.(e) ?? Result.Ok;
    }
    case 'ref.cast': {
      const r: Result = yield e.ref;
      if (r === Result.Error) return r;
      // `ref.cast_desc_eq`: the descriptor is above the ref.
      if (e.desc !== undefined) {
        const rd = yield e.desc;
        if (rd === Result.Error) return rd;
      }
      return v['d'].onRefCastExpr?.(e) ?? Result.Ok;
    }
    case 'ref.get_desc': {
      const r: Result = yield e.ref;
      if (r === Result.Error) return r;
      return v['d'].onRefGetDescExpr?.(e) ?? Result.Ok;
    }
    case 'memory.grow': {
      const r: Result = yield e.delta;
      if (r === Result.Error) return r;
      return v['d'].onMemoryGrowExpr?.(e) ?? Result.Ok;
    }
    case 'table.get': {
      const r: Result = yield e.index;
      if (r === Result.Error) return r;
      return v['d'].onTableGetExpr?.(e) ?? Result.Ok;
    }
    case 'load': {
      const r: Result = yield e.address;
      if (r === Result.Error) return r;
      return v['d'].onLoadExpr?.(e) ?? Result.Ok;
    }
    case 'atomic.load': {
      const r: Result = yield e.address;
      if (r === Result.Error) return r;
      return v['d'].onAtomicLoadExpr?.(e) ?? Result.Ok;
    }
    case 'simd.load': {
      const r: Result = yield e.address;
      if (r === Result.Error) return r;
      return v['d'].onLoadSplatExpr?.(e) ?? Result.Ok;
    }
    case 'simd.extract': {
      const r: Result = yield e.vec;
      if (r === Result.Error) return r;
      return v['d'].onSimdExtractExpr?.(e) ?? Result.Ok;
    }
    case 'simd.replace': {
      let r: Result = yield e.vec;
      if (r === Result.Error) return r;
      r = yield e.value;
      if (r === Result.Error) return r;
      return v['d'].onSimdReplaceExpr?.(e) ?? Result.Ok;
    }
    case 'throw_ref': {
      const r: Result = yield e.exnref;
      if (r === Result.Error) return r;
      return v['d'].onThrowRefExpr?.(e) ?? Result.Ok;
    }

    // --- Two children then callback ---
    case 'binary': {
      let r: Result = yield e.left;
      if (r === Result.Error) return r;
      r = yield e.right;
      if (r === Result.Error) return r;
      return v['d'].onBinaryExpr?.(e) ?? Result.Ok;
    }
    case 'store': {
      let r: Result = yield e.address;
      if (r === Result.Error) return r;
      r = yield e.value;
      if (r === Result.Error) return r;
      return v['d'].onStoreExpr?.(e) ?? Result.Ok;
    }
    case 'atomic.store': {
      let r: Result = yield e.address;
      if (r === Result.Error) return r;
      r = yield e.value;
      if (r === Result.Error) return r;
      return v['d'].onAtomicStoreExpr?.(e) ?? Result.Ok;
    }
    case 'atomic.rmw': {
      let r: Result = yield e.address;
      if (r === Result.Error) return r;
      r = yield e.value;
      if (r === Result.Error) return r;
      return v['d'].onAtomicRmwExpr?.(e) ?? Result.Ok;
    }
    case 'atomic.notify': {
      let r: Result = yield e.address;
      if (r === Result.Error) return r;
      r = yield e.count;
      if (r === Result.Error) return r;
      return v['d'].onAtomicNotifyExpr?.(e) ?? Result.Ok;
    }
    case 'table.set': {
      let r: Result = yield e.index;
      if (r === Result.Error) return r;
      r = yield e.value;
      if (r === Result.Error) return r;
      return v['d'].onTableSetExpr?.(e) ?? Result.Ok;
    }
    case 'table.grow': {
      let r: Result = yield e.value;
      if (r === Result.Error) return r;
      r = yield e.delta;
      if (r === Result.Error) return r;
      return v['d'].onTableGrowExpr?.(e) ?? Result.Ok;
    }
    case 'simd.shuffle': {
      let r: Result = yield e.left;
      if (r === Result.Error) return r;
      r = yield e.right;
      if (r === Result.Error) return r;
      return v['d'].onSimdShuffleOpExpr?.(e) ?? Result.Ok;
    }
    case 'simd.load_store_lane': {
      let r: Result = yield e.address;
      if (r === Result.Error) return r;
      r = yield e.vec;
      if (r === Result.Error) return r;
      return v['d'].onSimdLoadLaneExpr?.(e) ?? Result.Ok;
    }

    // --- Branches with optional values ---
    case 'br': {
      // Values are pushed in stack order before the branch opcode.
      for (const v of e.values) {
        const r: Result = yield v;
        if (r === Result.Error) return r;
      }
      // A `br` with a condition is `br_if`: the condition is pushed after
      // the carried values, so it dispatches last.
      if (e.condition !== undefined) {
        const rc = yield e.condition;
        if (rc === Result.Error) return rc;
      }
      return v['d'].onBrExpr?.(e) ?? Result.Ok;
    }
    case 'br_table': {
      // Carried values are pushed first, then the index.
      for (const v of e.values) {
        const rv = yield v;
        if (rv === Result.Error) return rv;
      }
      const r: Result = yield e.condition;
      if (r === Result.Error) return r;
      return v['d'].onBrTableExpr?.(e) ?? Result.Ok;
    }
    case 'br_on': {
      // Carried values are pushed first, then the ref being tested.
      for (const v of e.values) {
        const rv = yield v;
        if (rv === Result.Error) return rv;
      }
      const r: Result = yield e.ref;
      if (r === Result.Error) return r;
      // `br_on_cast_desc_eq(_fail)`: the descriptor is above the ref.
      if (e.desc !== undefined) {
        const rd = yield e.desc;
        if (rd === Result.Error) return rd;
      }
      return v['d'].onBrOnExpr?.(e) ?? Result.Ok;
    }

    // --- Three children ---
    case 'select': {
      let r: Result = yield e.val1;
      if (r === Result.Error) return r;
      r = yield e.val2;
      if (r === Result.Error) return r;
      r = yield e.condition;
      if (r === Result.Error) return r;
      return v['d'].onSelectExpr?.(e) ?? Result.Ok;
    }
    case 'memory.copy': {
      let r: Result = yield e.dest;
      if (r === Result.Error) return r;
      r = yield e.source;
      if (r === Result.Error) return r;
      r = yield e.size;
      if (r === Result.Error) return r;
      return v['d'].onMemoryCopyExpr?.(e) ?? Result.Ok;
    }
    case 'memory.fill': {
      let r: Result = yield e.dest;
      if (r === Result.Error) return r;
      r = yield e.value;
      if (r === Result.Error) return r;
      r = yield e.size;
      if (r === Result.Error) return r;
      return v['d'].onMemoryFillExpr?.(e) ?? Result.Ok;
    }
    case 'memory.init': {
      let r: Result = yield e.dest;
      if (r === Result.Error) return r;
      r = yield e.source;
      if (r === Result.Error) return r;
      r = yield e.size;
      if (r === Result.Error) return r;
      return v['d'].onMemoryInitExpr?.(e) ?? Result.Ok;
    }
    case 'table.copy': {
      let r: Result = yield e.dest;
      if (r === Result.Error) return r;
      r = yield e.source;
      if (r === Result.Error) return r;
      r = yield e.size;
      if (r === Result.Error) return r;
      return v['d'].onTableCopyExpr?.(e) ?? Result.Ok;
    }
    case 'table.fill': {
      let r: Result = yield e.dest;
      if (r === Result.Error) return r;
      r = yield e.value;
      if (r === Result.Error) return r;
      r = yield e.size;
      if (r === Result.Error) return r;
      return v['d'].onTableFillExpr?.(e) ?? Result.Ok;
    }
    case 'table.init': {
      let r: Result = yield e.dest;
      if (r === Result.Error) return r;
      r = yield e.source;
      if (r === Result.Error) return r;
      r = yield e.size;
      if (r === Result.Error) return r;
      return v['d'].onTableInitExpr?.(e) ?? Result.Ok;
    }
    case 'atomic.cmpxchg': {
      let r: Result = yield e.address;
      if (r === Result.Error) return r;
      r = yield e.expected;
      if (r === Result.Error) return r;
      r = yield e.replacement;
      if (r === Result.Error) return r;
      return v['d'].onAtomicRmwCmpxchgExpr?.(e) ?? Result.Ok;
    }
    case 'atomic.wait': {
      let r: Result = yield e.address;
      if (r === Result.Error) return r;
      r = yield e.expected;
      if (r === Result.Error) return r;
      r = yield e.timeout;
      if (r === Result.Error) return r;
      return v['d'].onAtomicWaitExpr?.(e) ?? Result.Ok;
    }
    case 'simd.ternary': {
      let r: Result = yield e.a;
      if (r === Result.Error) return r;
      r = yield e.b;
      if (r === Result.Error) return r;
      r = yield e.c;
      if (r === Result.Error) return r;
      return v['d'].onTernaryExpr?.(e) ?? Result.Ok;
    }

    // --- Four children ---
    case 'quaternary': {
      let r: Result = yield e.a;
      if (r === Result.Error) return r;
      r = yield e.b;
      if (r === Result.Error) return r;
      r = yield e.c;
      if (r === Result.Error) return r;
      r = yield e.d;
      if (r === Result.Error) return r;
      return v['d'].onQuaternaryExpr?.(e) ?? Result.Ok;
    }

    // --- Calls: visit args in order, then callback ---
    case 'call': {
      for (const arg of e.operands) {
        const r: Result = yield arg;
        if (r === Result.Error) return r;
      }
      return v['d'].onCallExpr?.(e) ?? Result.Ok;
    }
    case 'call_indirect': {
      for (const arg of e.operands) {
        const r: Result = yield arg;
        if (r === Result.Error) return r;
      }
      const r: Result = yield e.callee;
      if (r === Result.Error) return r;
      return v['d'].onCallIndirectExpr?.(e) ?? Result.Ok;
    }
    case 'call_ref': {
      for (const arg of e.operands) {
        const r: Result = yield arg;
        if (r === Result.Error) return r;
      }
      const r: Result = yield e.callee;
      if (r === Result.Error) return r;
      return v['d'].onCallRefExpr?.(e) ?? Result.Ok;
    }

    // --- Throw: visit args ---
    case 'throw': {
      for (const arg of e.operands) {
        const r: Result = yield arg;
        if (r === Result.Error) return r;
      }
      return v['d'].onThrowExpr?.(e) ?? Result.Ok;
    }

    // --- Block-like: Begin / body / End ---
    case 'block': {
      let r: Result;
      r = v['d'].beginBlockExpr?.(e) ?? Result.Ok;
      if (r === Result.Error) return r;
      r = yield* listSteps(v, e.children);
      if (r === Result.Error) return r;
      return v['d'].endBlockExpr?.(e) ?? Result.Ok;
    }
    case 'loop': {
      let r: Result;
      r = v['d'].beginLoopExpr?.(e) ?? Result.Ok;
      if (r === Result.Error) return r;
      r = yield* listSteps(v, e.body.children);
      if (r === Result.Error) return r;
      return v['d'].endLoopExpr?.(e) ?? Result.Ok;
    }
    case 'if': {
      // Entry values sit BENEATH the condition on the stack.
      let r: Result;
      r = yield e.condition;
      if (r === Result.Error) return r;
      r = v['d'].beginIfExpr?.(e) ?? Result.Ok;
      if (r === Result.Error) return r;
      r = yield* listSteps(v, e.ifTrue.children);
      if (r === Result.Error) return r;
      r = v['d'].afterIfTrueExpr?.(e) ?? Result.Ok;
      if (r === Result.Error) return r;
      r = yield* listSteps(v, e.ifFalse?.children ?? []);
      if (r === Result.Error) return r;
      return v['d'].endIfExpr?.(e) ?? Result.Ok;
    }
    case 'try': {
      let r: Result;
      r = v['d'].beginTryExpr?.(e) ?? Result.Ok;
      if (r === Result.Error) return r;
      r = yield* listSteps(v, e.body.children);
      if (r === Result.Error) return r;
      if (e.delegate !== undefined) {
        return v['d'].onDelegateExpr?.(e) ?? Result.Ok;
      }
      for (const [i, c] of e.catches.entries()) {
        r = v['d'].onCatchExpr?.(e, c, i) ?? Result.Ok;
        if (r === Result.Error) return r;
        r = yield* listSteps(v, c.body.children);
        if (r === Result.Error) return r;
      }
      return v['d'].endTryExpr?.(e) ?? Result.Ok;
    }
    case 'try_table': {
      let r: Result;
      r = v['d'].beginTryTableExpr?.(e) ?? Result.Ok;
      if (r === Result.Error) return r;
      r = yield* listSteps(v, e.body.children);
      if (r === Result.Error) return r;
      return v['d'].endTryTableExpr?.(e) ?? Result.Ok;
    }

    // A region reached as an expression (its slots are walked above, through
    // 'children', so no hook fires twice): its instructions, nothing else.
    case 'region':
      return yield* listSteps(v, e.children);

    // A leaf: it stands for a value already on the stack, so there is
    // nothing below it to walk and no delegate hook to fire.
    case 'pop':
      return leafResult(v['d'], e);
    default: {
      // Exhaustiveness: a new expression kind makes this a type error.
      e satisfies never;
      return Result.Ok;
    }
  }
}

/**
 * How many levels the recursive twins walk before the steps take over: far under any host's
 * stack, and deeper than ordinary code nests, so ordinary code never pays for a generator.
 */
const RECURSIVE_LEVELS = 200;

// <recursive-twin visitor-list> generated by scripts/nesting/twins.ts — do not edit
function listRecursive(self: ExprVisitor, exprs: Expr[]): Result {
  for (let i = 0; i < exprs.length; i++) {
    const expr = exprs[i]!;
    let r: Result;
    if (expr.kind === 'code_metadata') {
      // As in `visitList`: the annotation is a node one level under what holds it.
      if (self['level'] >= MAX_NESTING_DEPTH) throw new NestingLimitError('ExprVisitor');
      self['level']++;
      try {
        r = self['d'].onCodeMetadataExpr?.(expr, tiedTarget(expr) ?? exprs[i + 1]) ?? Result.Ok;
      } finally {
        self['level']--;
      }
    } else r = self['dispatch'](expr);
    if (r === Result.Error) return Result.Error;
  }
  return Result.Ok;
}
// </recursive-twin visitor-list>

// <recursive-twin visitor-node> generated by scripts/nesting/twins.ts — do not edit
function nodeRecursive(self: ExprVisitor, e: Expr): Result {
  switch (e.kind) {
    // --- No children, single callback ---
    case 'nop':
    case 'unreachable':
    case 'const':
    case 'local.get':
    case 'global.get':
    case 'memory.size':
    case 'table.size':
    case 'ref.null':
    case 'ref.func':
    case 'atomic.fence':
    case 'data.drop':
    case 'elem.drop':
    case 'rethrow':
    case 'code_metadata':
      return leafResult(self['d'], e);

    // --- N children then callback ---
    case 'return': {
      for (const v of e.values) {
        const r: Result = self['dispatch'](v);
        if (r === Result.Error) return r;
      }
      return self['d'].onReturnExpr?.(e) ?? Result.Ok;
    }
    case 'drop': {
      const r: Result = self['dispatch'](e.value);
      if (r === Result.Error) return r;
      return self['d'].onDropExpr?.(e) ?? Result.Ok;
    }
    case 'local.set': {
      const r: Result = self['dispatch'](e.value);
      if (r === Result.Error) return r;
      return self['d'].onLocalSetExpr?.(e) ?? Result.Ok;
    }
    case 'local.tee': {
      const r: Result = self['dispatch'](e.value);
      if (r === Result.Error) return r;
      return self['d'].onLocalTeeExpr?.(e) ?? Result.Ok;
    }
    case 'global.set': {
      const r: Result = self['dispatch'](e.value);
      if (r === Result.Error) return r;
      return self['d'].onGlobalSetExpr?.(e) ?? Result.Ok;
    }
    case 'unary': {
      const r: Result = self['dispatch'](e.value);
      if (r === Result.Error) return r;
      return self['d'].onUnaryExpr?.(e) ?? Result.Ok;
    }
    case 'ref.is_null': {
      const r: Result = self['dispatch'](e.value);
      if (r === Result.Error) return r;
      return self['d'].onRefIsNullExpr?.(e) ?? Result.Ok;
    }
    case 'ref.as': {
      const r: Result = self['dispatch'](e.value);
      if (r === Result.Error) return r;
      return self['d'].onRefAsNonNullExpr?.(e) ?? Result.Ok;
    }
    case 'ref.eq': {
      let r: Result = self['dispatch'](e.left);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.right);
      if (r === Result.Error) return r;
      return self['d'].onRefEqExpr?.(e) ?? Result.Ok;
    }
    case 'ref.i31': {
      const r: Result = self['dispatch'](e.value);
      if (r === Result.Error) return r;
      return self['d'].onRefI31Expr?.(e) ?? Result.Ok;
    }
    case 'any.convert_extern':
    case 'extern.convert_any': {
      const r: Result = self['dispatch'](e.value);
      if (r === Result.Error) return r;
      return self['d'].onExternConvertExpr?.(e) ?? Result.Ok;
    }
    case 'i31.get': {
      const r: Result = self['dispatch'](e.i31);
      if (r === Result.Error) return r;
      return self['d'].onI31GetExpr?.(e) ?? Result.Ok;
    }
    case 'struct.new': {
      for (const op of e.operands) {
        const r: Result = self['dispatch'](op);
        if (r === Result.Error) return r;
      }
      // `struct.new(_default)_desc`: the descriptor is the LAST operand.
      if (e.desc !== undefined) {
        const r: Result = self['dispatch'](e.desc);
        if (r === Result.Error) return r;
      }
      return self['d'].onStructNewExpr?.(e) ?? Result.Ok;
    }
    case 'struct.get': {
      const r: Result = self['dispatch'](e.ref);
      if (r === Result.Error) return r;
      return self['d'].onStructGetExpr?.(e) ?? Result.Ok;
    }
    case 'struct.set': {
      let r: Result = self['dispatch'](e.ref);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.value);
      if (r === Result.Error) return r;
      return self['d'].onStructSetExpr?.(e) ?? Result.Ok;
    }
    case 'array.new': {
      // `init` is absent for the default form, which walks only the length.
      let r = e.init === undefined ? Result.Ok : self['dispatch'](e.init);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.length);
      if (r === Result.Error) return r;
      return self['d'].onArrayNewExpr?.(e) ?? Result.Ok;
    }
    case 'array.new_fixed': {
      for (const op of e.operands) {
        const r: Result = self['dispatch'](op);
        if (r === Result.Error) return r;
      }
      return self['d'].onArrayNewFixedExpr?.(e) ?? Result.Ok;
    }
    case 'array.new_data': {
      let r: Result = self['dispatch'](e.offset);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.length);
      if (r === Result.Error) return r;
      return self['d'].onArrayNewDataExpr?.(e) ?? Result.Ok;
    }
    case 'array.new_elem': {
      let r: Result = self['dispatch'](e.offset);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.length);
      if (r === Result.Error) return r;
      return self['d'].onArrayNewElemExpr?.(e) ?? Result.Ok;
    }
    case 'array.get': {
      let r: Result = self['dispatch'](e.ref);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.index);
      if (r === Result.Error) return r;
      return self['d'].onArrayGetExpr?.(e) ?? Result.Ok;
    }
    case 'array.set': {
      let r: Result = self['dispatch'](e.ref);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.index);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.value);
      if (r === Result.Error) return r;
      return self['d'].onArraySetExpr?.(e) ?? Result.Ok;
    }
    case 'array.fill': {
      for (const sub of [e.ref, e.offset, e.value, e.size]) {
        if (self['dispatch'](sub) === Result.Error) return Result.Error;
      }
      return self['d'].onArrayFillExpr?.(e) ?? Result.Ok;
    }
    case 'array.copy': {
      for (const sub of [e.destRef, e.destOffset, e.srcRef, e.srcOffset, e.size]) {
        if (self['dispatch'](sub) === Result.Error) return Result.Error;
      }
      return self['d'].onArrayCopyExpr?.(e) ?? Result.Ok;
    }
    case 'array.init_data':
    case 'array.init_elem': {
      for (const sub of [e.ref, e.destOffset, e.srcOffset, e.size]) {
        if (self['dispatch'](sub) === Result.Error) return Result.Error;
      }
      return self['d'].onArrayInitSegmentExpr?.(e) ?? Result.Ok;
    }
    case 'array.len': {
      const r: Result = self['dispatch'](e.ref);
      if (r === Result.Error) return r;
      return self['d'].onArrayLenExpr?.(e) ?? Result.Ok;
    }
    case 'ref.test': {
      const r: Result = self['dispatch'](e.ref);
      if (r === Result.Error) return r;
      return self['d'].onRefTestExpr?.(e) ?? Result.Ok;
    }
    case 'ref.cast': {
      const r: Result = self['dispatch'](e.ref);
      if (r === Result.Error) return r;
      // `ref.cast_desc_eq`: the descriptor is above the ref.
      if (e.desc !== undefined) {
        const rd = self['dispatch'](e.desc);
        if (rd === Result.Error) return rd;
      }
      return self['d'].onRefCastExpr?.(e) ?? Result.Ok;
    }
    case 'ref.get_desc': {
      const r: Result = self['dispatch'](e.ref);
      if (r === Result.Error) return r;
      return self['d'].onRefGetDescExpr?.(e) ?? Result.Ok;
    }
    case 'memory.grow': {
      const r: Result = self['dispatch'](e.delta);
      if (r === Result.Error) return r;
      return self['d'].onMemoryGrowExpr?.(e) ?? Result.Ok;
    }
    case 'table.get': {
      const r: Result = self['dispatch'](e.index);
      if (r === Result.Error) return r;
      return self['d'].onTableGetExpr?.(e) ?? Result.Ok;
    }
    case 'load': {
      const r: Result = self['dispatch'](e.address);
      if (r === Result.Error) return r;
      return self['d'].onLoadExpr?.(e) ?? Result.Ok;
    }
    case 'atomic.load': {
      const r: Result = self['dispatch'](e.address);
      if (r === Result.Error) return r;
      return self['d'].onAtomicLoadExpr?.(e) ?? Result.Ok;
    }
    case 'simd.load': {
      const r: Result = self['dispatch'](e.address);
      if (r === Result.Error) return r;
      return self['d'].onLoadSplatExpr?.(e) ?? Result.Ok;
    }
    case 'simd.extract': {
      const r: Result = self['dispatch'](e.vec);
      if (r === Result.Error) return r;
      return self['d'].onSimdExtractExpr?.(e) ?? Result.Ok;
    }
    case 'simd.replace': {
      let r: Result = self['dispatch'](e.vec);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.value);
      if (r === Result.Error) return r;
      return self['d'].onSimdReplaceExpr?.(e) ?? Result.Ok;
    }
    case 'throw_ref': {
      const r: Result = self['dispatch'](e.exnref);
      if (r === Result.Error) return r;
      return self['d'].onThrowRefExpr?.(e) ?? Result.Ok;
    }

    // --- Two children then callback ---
    case 'binary': {
      let r: Result = self['dispatch'](e.left);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.right);
      if (r === Result.Error) return r;
      return self['d'].onBinaryExpr?.(e) ?? Result.Ok;
    }
    case 'store': {
      let r: Result = self['dispatch'](e.address);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.value);
      if (r === Result.Error) return r;
      return self['d'].onStoreExpr?.(e) ?? Result.Ok;
    }
    case 'atomic.store': {
      let r: Result = self['dispatch'](e.address);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.value);
      if (r === Result.Error) return r;
      return self['d'].onAtomicStoreExpr?.(e) ?? Result.Ok;
    }
    case 'atomic.rmw': {
      let r: Result = self['dispatch'](e.address);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.value);
      if (r === Result.Error) return r;
      return self['d'].onAtomicRmwExpr?.(e) ?? Result.Ok;
    }
    case 'atomic.notify': {
      let r: Result = self['dispatch'](e.address);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.count);
      if (r === Result.Error) return r;
      return self['d'].onAtomicNotifyExpr?.(e) ?? Result.Ok;
    }
    case 'table.set': {
      let r: Result = self['dispatch'](e.index);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.value);
      if (r === Result.Error) return r;
      return self['d'].onTableSetExpr?.(e) ?? Result.Ok;
    }
    case 'table.grow': {
      let r: Result = self['dispatch'](e.value);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.delta);
      if (r === Result.Error) return r;
      return self['d'].onTableGrowExpr?.(e) ?? Result.Ok;
    }
    case 'simd.shuffle': {
      let r: Result = self['dispatch'](e.left);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.right);
      if (r === Result.Error) return r;
      return self['d'].onSimdShuffleOpExpr?.(e) ?? Result.Ok;
    }
    case 'simd.load_store_lane': {
      let r: Result = self['dispatch'](e.address);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.vec);
      if (r === Result.Error) return r;
      return self['d'].onSimdLoadLaneExpr?.(e) ?? Result.Ok;
    }

    // --- Branches with optional values ---
    case 'br': {
      // Values are pushed in stack order before the branch opcode.
      for (const v of e.values) {
        const r: Result = self['dispatch'](v);
        if (r === Result.Error) return r;
      }
      // A `br` with a condition is `br_if`: the condition is pushed after
      // the carried values, so it dispatches last.
      if (e.condition !== undefined) {
        const rc = self['dispatch'](e.condition);
        if (rc === Result.Error) return rc;
      }
      return self['d'].onBrExpr?.(e) ?? Result.Ok;
    }
    case 'br_table': {
      // Carried values are pushed first, then the index.
      for (const v of e.values) {
        const rv = self['dispatch'](v);
        if (rv === Result.Error) return rv;
      }
      const r: Result = self['dispatch'](e.condition);
      if (r === Result.Error) return r;
      return self['d'].onBrTableExpr?.(e) ?? Result.Ok;
    }
    case 'br_on': {
      // Carried values are pushed first, then the ref being tested.
      for (const v of e.values) {
        const rv = self['dispatch'](v);
        if (rv === Result.Error) return rv;
      }
      const r: Result = self['dispatch'](e.ref);
      if (r === Result.Error) return r;
      // `br_on_cast_desc_eq(_fail)`: the descriptor is above the ref.
      if (e.desc !== undefined) {
        const rd = self['dispatch'](e.desc);
        if (rd === Result.Error) return rd;
      }
      return self['d'].onBrOnExpr?.(e) ?? Result.Ok;
    }

    // --- Three children ---
    case 'select': {
      let r: Result = self['dispatch'](e.val1);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.val2);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.condition);
      if (r === Result.Error) return r;
      return self['d'].onSelectExpr?.(e) ?? Result.Ok;
    }
    case 'memory.copy': {
      let r: Result = self['dispatch'](e.dest);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.source);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.size);
      if (r === Result.Error) return r;
      return self['d'].onMemoryCopyExpr?.(e) ?? Result.Ok;
    }
    case 'memory.fill': {
      let r: Result = self['dispatch'](e.dest);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.value);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.size);
      if (r === Result.Error) return r;
      return self['d'].onMemoryFillExpr?.(e) ?? Result.Ok;
    }
    case 'memory.init': {
      let r: Result = self['dispatch'](e.dest);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.source);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.size);
      if (r === Result.Error) return r;
      return self['d'].onMemoryInitExpr?.(e) ?? Result.Ok;
    }
    case 'table.copy': {
      let r: Result = self['dispatch'](e.dest);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.source);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.size);
      if (r === Result.Error) return r;
      return self['d'].onTableCopyExpr?.(e) ?? Result.Ok;
    }
    case 'table.fill': {
      let r: Result = self['dispatch'](e.dest);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.value);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.size);
      if (r === Result.Error) return r;
      return self['d'].onTableFillExpr?.(e) ?? Result.Ok;
    }
    case 'table.init': {
      let r: Result = self['dispatch'](e.dest);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.source);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.size);
      if (r === Result.Error) return r;
      return self['d'].onTableInitExpr?.(e) ?? Result.Ok;
    }
    case 'atomic.cmpxchg': {
      let r: Result = self['dispatch'](e.address);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.expected);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.replacement);
      if (r === Result.Error) return r;
      return self['d'].onAtomicRmwCmpxchgExpr?.(e) ?? Result.Ok;
    }
    case 'atomic.wait': {
      let r: Result = self['dispatch'](e.address);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.expected);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.timeout);
      if (r === Result.Error) return r;
      return self['d'].onAtomicWaitExpr?.(e) ?? Result.Ok;
    }
    case 'simd.ternary': {
      let r: Result = self['dispatch'](e.a);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.b);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.c);
      if (r === Result.Error) return r;
      return self['d'].onTernaryExpr?.(e) ?? Result.Ok;
    }

    // --- Four children ---
    case 'quaternary': {
      let r: Result = self['dispatch'](e.a);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.b);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.c);
      if (r === Result.Error) return r;
      r = self['dispatch'](e.d);
      if (r === Result.Error) return r;
      return self['d'].onQuaternaryExpr?.(e) ?? Result.Ok;
    }

    // --- Calls: visit args in order, then callback ---
    case 'call': {
      for (const arg of e.operands) {
        const r: Result = self['dispatch'](arg);
        if (r === Result.Error) return r;
      }
      return self['d'].onCallExpr?.(e) ?? Result.Ok;
    }
    case 'call_indirect': {
      for (const arg of e.operands) {
        const r: Result = self['dispatch'](arg);
        if (r === Result.Error) return r;
      }
      const r: Result = self['dispatch'](e.callee);
      if (r === Result.Error) return r;
      return self['d'].onCallIndirectExpr?.(e) ?? Result.Ok;
    }
    case 'call_ref': {
      for (const arg of e.operands) {
        const r: Result = self['dispatch'](arg);
        if (r === Result.Error) return r;
      }
      const r: Result = self['dispatch'](e.callee);
      if (r === Result.Error) return r;
      return self['d'].onCallRefExpr?.(e) ?? Result.Ok;
    }

    // --- Throw: visit args ---
    case 'throw': {
      for (const arg of e.operands) {
        const r: Result = self['dispatch'](arg);
        if (r === Result.Error) return r;
      }
      return self['d'].onThrowExpr?.(e) ?? Result.Ok;
    }

    // --- Block-like: Begin / body / End ---
    case 'block': {
      let r: Result;
      r = self['d'].beginBlockExpr?.(e) ?? Result.Ok;
      if (r === Result.Error) return r;
      r = listRecursive(self, e.children);
      if (r === Result.Error) return r;
      return self['d'].endBlockExpr?.(e) ?? Result.Ok;
    }
    case 'loop': {
      let r: Result;
      r = self['d'].beginLoopExpr?.(e) ?? Result.Ok;
      if (r === Result.Error) return r;
      r = listRecursive(self, e.body.children);
      if (r === Result.Error) return r;
      return self['d'].endLoopExpr?.(e) ?? Result.Ok;
    }
    case 'if': {
      // Entry values sit BENEATH the condition on the stack.
      let r: Result;
      r = self['dispatch'](e.condition);
      if (r === Result.Error) return r;
      r = self['d'].beginIfExpr?.(e) ?? Result.Ok;
      if (r === Result.Error) return r;
      r = listRecursive(self, e.ifTrue.children);
      if (r === Result.Error) return r;
      r = self['d'].afterIfTrueExpr?.(e) ?? Result.Ok;
      if (r === Result.Error) return r;
      r = listRecursive(self, e.ifFalse?.children ?? []);
      if (r === Result.Error) return r;
      return self['d'].endIfExpr?.(e) ?? Result.Ok;
    }
    case 'try': {
      let r: Result;
      r = self['d'].beginTryExpr?.(e) ?? Result.Ok;
      if (r === Result.Error) return r;
      r = listRecursive(self, e.body.children);
      if (r === Result.Error) return r;
      if (e.delegate !== undefined) {
        return self['d'].onDelegateExpr?.(e) ?? Result.Ok;
      }
      for (const [i, c] of e.catches.entries()) {
        r = self['d'].onCatchExpr?.(e, c, i) ?? Result.Ok;
        if (r === Result.Error) return r;
        r = listRecursive(self, c.body.children);
        if (r === Result.Error) return r;
      }
      return self['d'].endTryExpr?.(e) ?? Result.Ok;
    }
    case 'try_table': {
      let r: Result;
      r = self['d'].beginTryTableExpr?.(e) ?? Result.Ok;
      if (r === Result.Error) return r;
      r = listRecursive(self, e.body.children);
      if (r === Result.Error) return r;
      return self['d'].endTryTableExpr?.(e) ?? Result.Ok;
    }

    // A region reached as an expression (its slots are walked above, through
    // 'children', so no hook fires twice): its instructions, nothing else.
    case 'region':
      return listRecursive(self, e.children);

    // A leaf: it stands for a value already on the stack, so there is
    // nothing below it to walk and no delegate hook to fire.
    case 'pop':
      return leafResult(self['d'], e);
    default: {
      // Exhaustiveness: a new expression kind makes this a type error.
      e satisfies never;
      return Result.Ok;
    }
  }
}
// </recursive-twin visitor-node>
