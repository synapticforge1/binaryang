// Ported from WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/Inlining.cpp
// Copyright 2016 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/inlining
 *
 * Inlining pass — replaces direct calls to small functions with the callee body.
 *
 * Two registered passes are provided:
 *
 * - `Inlining` — inline only, no post-inline optimization.
 * - `InliningOptimizing` — inline then run Vacuum + OptimizeInstructions on
 *   each modified function (mirrors upstream `InliningOptimizing`).
 *
 * Inlineability heuristics (size = instruction node count in body):
 *
 * - Always inline if `size <= 2` (trivially small), or if the body is one instruction on the
 *   parameters in order (upstream's `TrivialInstruction::Shrinks`).
 * - Inline a single-caller function that is not exported or used globally, at ANY size
 *   (`ONE_CALLER_INLINE_MAX_SIZE` is unbounded, as upstream's default; `--pass-arg
 *   one-caller-inline-max-size@N` bounds it).
 * - Otherwise, only with `optimizeLevel >= 3` and `shrinkLevel` 0: a function with no calls and
 *   no loops, if `size <= 20`.
 *
 * Guarded exclusions:
 * - Recursive calls (callee === caller) are never inlined.
 * - Imported functions (no body in this module) are never inlined.
 * - Functions referenced from element segments (used indirectly) are considered
 *   globally used and not removed after inlining, though they may still be
 *   inlined at their call sites.
 *
 * Reference: `WebAssembly/binaryen/src/passes/Inlining.cpp`
 *
 * @license Apache-2.0
 */

import {
  asRegion,
  asStatement,
  type BlockExpr,
  type BreakExpr,
  type CallExpr,
  type Expression,
  ExpressionKind,
  type IfExpr,
  labelName,
  type LocalGetExpr,
  type LocalSetExpr,
  makeBlock,
  makeBreak,
  makeCall,
  makeDrop,
  makeF32Const,
  makeF64Const,
  makeI32Const,
  makeI64Const,
  makeIf,
  makeLocalGet,
  makeLocalSet,
  makeRefNull,
  makeReturn,
  makeUnary,
  makeUnreachable,
  makeV128Const,
  typeOf,
  UnaryOp,
} from '../ir/expressions.ts';
import { elemFuncNames, type Local, type WasmFunction, type WasmModule } from '../ir/module.ts';
import type { ExprType, Var } from '../ir/ir.ts';
import { isRef, None, Unreachable, ValType } from '../ir/types.ts';
import { isRefType, type ValueType } from '../ir/gc-types.ts';
import {
  mapChildrenShallow,
  mapExpression,
  mapWithSequences,
  type Sequence,
  visitChildren,
  walkExpression,
} from '../ir/walk.ts';
import { deepFn } from '../ir/deep.ts';
import { operandsInOrder, stackUse } from '../ir/phantoms.ts';
import { cutDeadCodeIn } from './spill-stack-values.ts';
import { pushAll } from '../core/arrays.ts';
import { slots } from '../ir/derive-types.ts';
import { MAX_NESTING_DEPTH, nestingDepth } from '../ir/nesting.ts';
import { optimizeNode } from './optimize-instructions.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';
import { vacuumNode } from './vacuum.ts';
import { blockResult, requireIndex, varIndex } from '../ir/ir.ts';
import { varName } from '../ir/ir.ts';
import { requireName } from '../ir/ir.ts';
import { ExternalKind } from '../core/binary.ts';

// ---------------------------------------------------------------------------
// Size thresholds (matching upstream defaults in pass.h)
// ---------------------------------------------------------------------------

const ALWAYS_INLINE_MAX_SIZE = 2;
/** Upstream's default is -1, unlimited (`pass.h`); `--pass-arg one-caller-inline-max-size@N` limits it. */
const ONE_CALLER_INLINE_MAX_SIZE = Number.POSITIVE_INFINITY;
const FLEXIBLE_INLINE_MAX_SIZE = 20;
const MAX_ITERATIONS = 5;

// ---------------------------------------------------------------------------
// Function metadata
// ---------------------------------------------------------------------------

interface FunctionInfo {
  size: number;
  refs: number;
  hasLoops: boolean;
  hasCalls: boolean;
  usedGlobally: boolean;
  /** One instruction on `local.get 0, 1, …` in order: inlined, it is never larger than the call. */
  shrinks: boolean;
}

/**
 * Upstream 133's `TrivialInstruction::Shrinks`: the body is ONE instruction — not a construct —
 * whose operands are `local.get 0`, `local.get 1`, … in order, each once. Inlining it puts the
 * instruction where the call was and the arguments where the gets were: about a call's bytes,
 * and the arguments meet the instruction (constants fold). Upstream inlines these at every
 * level; it does not ask that every parameter be read (asking it measured the same: corpus -Oz
 * 807,938 both).
 */
function _shrinksInlined(fn: WasmFunction): boolean {
  const body = fn.body.kind === ExpressionKind.Region ? fn.body.children : [fn.body];
  if (body.length !== 1) return false;
  const only = body[0]!;
  switch (only.kind) {
    case ExpressionKind.Block:
    case ExpressionKind.Loop:
    case ExpressionKind.If:
    case ExpressionKind.Try:
    case ExpressionKind.TryTable:
    case ExpressionKind.Region:
      return false;
  }
  let next = 0;
  let shrinks = true;
  visitChildren(only, (c) => {
    if (c.kind === ExpressionKind.LocalGet && requireIndex(c.var, 'local index') === next) next++;
    else shrinks = false;
  });
  return shrinks;
}

function buildFunctionInfo(module: WasmModule): Map<string, FunctionInfo> {
  const info = new Map<string, FunctionInfo>();

  // Initialise an entry for every defined function.
  for (const fn of module.functions) {
    info.set(fn.name, {
      size: 0,
      refs: 0,
      hasLoops: false,
      hasCalls: false,
      usedGlobally: false,
      shrinks: _shrinksInlined(fn),
    });
  }

  // Scan each function body.
  for (const fn of module.functions) {
    const entry = info.get(fn.name)!;
    walkExpression(fn.body, (e) => {
      if (countsTowardSize(e)) entry.size++;
      if (e.kind === ExpressionKind.Loop) entry.hasLoops = true;
      if (e.kind === ExpressionKind.Call) {
        entry.hasCalls = true;
        // Count reference to the callee.
        const target = info.get(requireName(e.func, 'call target'));
        if (target) target.refs++;
      }
      if (e.kind === ExpressionKind.RefFunc) {
        const target = info.get(requireName(e.func, 'ref.func'));
        if (target) {
          target.refs++;
          target.usedGlobally = true;
        }
      }
    });
  }

  // Exports make a function globally used.
  for (const ex of module.exports) {
    if (ex.kind === ExternalKind.Func) {
      const entry = info.get(requireName(ex.var, 'export'));
      if (entry) entry.usedGlobally = true;
    }
  }

  // The start function is called by the host at instantiation, so it is
  // globally used even when no call site references it.
  if (module.start !== undefined) {
    const entry = info.get(requireName(module.start, 'start'));
    if (entry) entry.usedGlobally = true;
  }

  // Element segment references make a function globally used.
  for (const seg of module.elements) {
    for (const name of elemFuncNames(seg)) {
      const entry = info.get(name);
      if (entry) {
        entry.usedGlobally = true;
        entry.refs++;
      }
    }
  }

  return info;
}

// ---------------------------------------------------------------------------
// Inlineability decision
// ---------------------------------------------------------------------------

/**
 * Upstream's `worthFullInlining` (open-work 2, step 5): tiny functions always;
 * a function with ONE caller at any size (it disappears, so inlining it costs
 * nothing); anything else only when speed is all that counts — `-O3` without
 * shrinking — and only a leaf without loops.
 */
function isInlineable(
  info: FunctionInfo,
  opts: PassOptions,
): boolean {
  if (info.size <= ALWAYS_INLINE_MAX_SIZE) return true;
  // 🔧 Missing until open-work 31 step 21 (upstream's `TrivialInstruction::Shrinks`): corpus
  // -Oz 809,018 → 807,938, -O2 / -Os the same, the six -Oz −6 / -O2 −14.
  if (info.shrinks) return true;
  const oneCallerMax = Number(
    opts.passArgs?.['one-caller-inline-max-size'] ?? ONE_CALLER_INLINE_MAX_SIZE,
  );
  if (info.refs === 1 && !info.usedGlobally && info.size <= oneCallerMax) return true;
  if (opts.shrinkLevel > 0 || opts.optimizeLevel < 3) return false;
  // 🔧 Was `!hasCalls || !hasLoops`: upstream refuses a function with calls
  // AND one with loops (`allowFunctionsWithLoops` defaults to false).
  if (info.hasCalls || info.hasLoops) return false;
  return info.size <= FLEXIBLE_INLINE_MAX_SIZE;
}

// ---------------------------------------------------------------------------
// Split inlining (Pattern A / Pattern B) — port of upstream FunctionSplitter
// (`WebAssembly/binaryen/src/passes/Inlining.cpp` lines 740-1240). Enabled by setting
// `PassOptions.partialInliningIfs >= 1`. Disabled by default (matches upstream
// which also defaults to 0). Trades code size for speed: turns a call + branch
// on the cold path into a single branch by inlining only the "fast-path"
// portion of a function at every call site, leaving the heavy work as an
// outlined helper.
// ---------------------------------------------------------------------------

/** Classification result for {@link FunctionSplitter.getSplitMode}. */
type SplitMode =
  | 'Uninlineable'
  /** The function isn't worth splitting on its own, but the would-be outlined
   *  chunk is small enough to fully inline — skip the inlineable/outlined
   *  intermediate state and just full-inline the whole function. */
  | 'Full'
  /** `if (simple_cond) return; ... lots of code ...` */
  | 'SplitPatternA'
  /** `if (simple_A_1) heavy_1; if (simple_A_2) heavy_2; ... [simple_final]` */
  | 'SplitPatternB';

/** Upstream's `isSimple` — the allow-list of expressions cheap enough to
 *  duplicate at every call site as part of a partial inline. Intentionally
 *  narrow: `LocalGet` / `GlobalGet` / `Unary(simple)` / `RefIsNull(simple)`.
 *  Notably NOT `Const` (no benefit — already trivial), NOT `Binary` (compute
 *  cost matters). Matches `WebAssembly/binaryen/src/passes/Inlining.cpp:1222`. */
function isSimple(e: Expression): boolean {
  let at = e;
  while (at.type !== Unreachable) {
    if (at.kind === ExpressionKind.LocalGet || at.kind === ExpressionKind.GlobalGet) return true;
    if (at.kind !== ExpressionKind.Unary && at.kind !== ExpressionKind.RefIsNull) return false;
    at = at.value;
  }
  return false;
}

/** Returns the i-th item in a sequence of initial items. If `e` is a Block,
 *  this indexes into `children`; otherwise the sole "item" is `e` itself at
 *  index 0. Returns `null` past the end. Mirrors upstream `getItem`. */
function getItem(e: Expression, i = 0): Expression | null {
  if (e.kind === ExpressionKind.Block) {
    const b = e as BlockExpr;
    return b.children[i] ?? null;
  }
  return i === 0 ? e : null;
}

/**
 * `e` with its i-th item — as {@link getItem} reads it — replaced by `item`. A
 * rebuild, not an assignment: a node is not written through (S6 step 5 item
 * 5 (6c) — the merged node is readonly).
 */
function setItem(e: Expression, i: number, item: Expression): Expression {
  if (e.kind === ExpressionKind.Block) {
    return { ...e, children: e.children.map((c, j) => (j === i ? item : c)) };
  }
  if (i !== 0) throw new Error(`inlining: no item ${i} in a ${e.kind}`);
  return item;
}

/** Returns the i-th item if it's an `IfExpr`, else `null`. */
function getIf(e: Expression, i = 0): IfExpr | null {
  const item = getItem(e, i);
  return item && item.kind === ExpressionKind.If ? item as IfExpr : null;
}

/** Does the expression tree contain a `br`/`br_if` targeting `label`? */
function hasBreakTo(e: Expression, label: string): boolean {
  let found = false;
  walkExpression(e, (n) => {
    if (n.kind === ExpressionKind.Break && labelName((n as BreakExpr).target) === label) {
      found = true;
    }
    if (n.kind === ExpressionKind.Switch) {
      if (n.targets.some((t) => labelName(t) === label) || labelName(n.defaultTarget) === label) {
        found = true;
      }
    }
  });
  return found;
}

/** Does the expression tree contain a `Return` instruction? */
function hasReturn(e: Expression): boolean {
  let found = false;
  walkExpression(e, (n) => {
    if (n.kind === ExpressionKind.Return) found = true;
  });
  return found;
}

/** Collects local indices written by any `LocalSet` in the subtree. */
function collectLocalSets(e: Expression, into: Set<number>): void {
  walkExpression(e, (n) => {
    if (n.kind === ExpressionKind.LocalSet) {
      into.add(requireIndex((n as LocalSetExpr).var, 'local index'));
    }
  });
}

/** Collects local indices read by any `LocalGet` in the subtree. */
function collectLocalGets(e: Expression): number[] {
  const out: number[] = [];
  walkExpression(e, (n) => {
    if (n.kind === ExpressionKind.LocalGet) {
      out.push(requireIndex((n as LocalGetExpr).var, 'local.get'));
    }
  });
  return out;
}

/** Builds `(local.get i)` for each parameter of `fn`, in order. The forwarded
 *  args bind the inlineable shell's params (which are identical to the original
 *  function's params) into the outlined call. */
function getForwardedArgs(fn: WasmFunction): Expression[] {
  return fn.sig.params.map((type, i) => makeLocalGet(varIndex(i), type));
}

/** Per-pass cache of which functions we've split, and the inlineable templates
 *  produced. The templates are NOT added to `module.functions` — they are pure
 *  body sources used by `inlineCallSite`. The outlined functions ARE real and
 *  do get added to the module. Matches upstream's structure. */
class FunctionSplitter {
  private cache = new Map<string, WasmFunction>();

  private readonly module: WasmModule;
  private readonly opts: PassOptions;

  constructor(module: WasmModule, opts: PassOptions) {
    this.module = module;
    this.opts = opts;
  }

  /** Classify `fn` per upstream's two patterns. Returns `"Uninlineable"` if
   *  no pattern matches or partial inlining is disabled. */
  getSplitMode(fn: WasmFunction, info: FunctionInfo): SplitMode {
    if (this.opts.partialInliningIfs <= 0) return 'Uninlineable';

    // The split patterns are upstream's, written against a body that is one
    // item or a block of items (`getItem`). `asStatement` gives exactly that
    // shape, so the pattern logic below reads the body as it always did.
    // `doSplitA` / `doSplitB` must read it the same way — they re-find the ifs
    // this found.
    const body = asStatement(fn.body, blockResult(fn.sig.results));

    // A block with a self-targeted break can't be safely outlined.
    if (body.kind === ExpressionKind.Block) {
      const b = body as BlockExpr;
      if (b.label && hasBreakTo(body, b.label)) return 'Uninlineable';
    }

    const iff = getIf(body);
    if (!iff) return 'Uninlineable';
    if (!isSimple(iff.condition)) return 'Uninlineable';

    // ---- Pattern A: `if (simple) return; ...rest` ----
    if (
      !iff.ifFalse && fn.sig.results.length === 0 &&
      asStatement(iff.ifTrue, None).kind === ExpressionKind.Return
    ) {
      // Must be a block — otherwise the whole function is just the if and the
      // normal inliner would have taken it already.
      if (body.kind !== ExpressionKind.Block) return 'Uninlineable';

      const outlinedSize = info.size - measureSize(iff);
      if (this.outlinedFunctionWorthInlining(info, outlinedSize)) return 'Full';

      return 'SplitPatternA';
    }

    // ---- Pattern B: sequence of `if (simple) { heavy }` plus optional final ----
    const maxIfs = this.opts.partialInliningIfs;
    let numIfs = 0;
    while (numIfs <= maxIfs && getIf(body, numIfs)) numIfs++;
    if (numIfs === 0 || numIfs > maxIfs) return 'Uninlineable';

    const finalItem = getItem(body, numIfs);
    if (finalItem && !isSimple(finalItem)) return 'Uninlineable';
    if (finalItem && getItem(body, numIfs + 1)) return 'Uninlineable';

    const writtenLocals = new Set<number>();
    for (let i = 0; i < numIfs; i++) {
      const ifI = getIf(body, i)!;
      if (!isSimple(ifI.condition) || ifI.ifFalse) return 'Uninlineable';

      const bodyType = ifI.ifTrue.type;
      if (bodyType === None) {
        if (hasReturn(ifI.ifTrue)) return 'Uninlineable';
      } else if (bodyType !== Unreachable) {
        // An if-without-else must have type none or unreachable. Anything
        // else would mean the if produces a value, which Pattern B doesn't
        // currently outline cleanly.
        return 'Uninlineable';
      }

      if (finalItem) collectLocalSets(ifI, writtenLocals);
    }
    if (finalItem) {
      for (const localIdx of collectLocalGets(finalItem)) {
        if (writtenLocals.has(localIdx)) return 'Uninlineable';
      }
    }

    if (numIfs === 1) {
      const ifI = getIf(body, 0)!;
      const outlinedSize = measureSize(ifI.ifTrue);
      if (this.outlinedFunctionWorthInlining(info, outlinedSize)) return 'Full';
    }

    return 'SplitPatternB';
  }

  /** Returns (and caches) the inlineable-shell `WasmFunction` for `fn`. The
   *  template is never added to `module.functions`; its body just serves as
   *  the substitution payload for `inlineCallSite`. Outlined functions
   *  created along the way DO get pushed to `module.functions`. */
  getInlineableTemplate(fn: WasmFunction, mode: SplitMode): WasmFunction {
    const cached = this.cache.get(fn.name);
    if (cached) return cached;
    const template = mode === 'SplitPatternA' ? this.doSplitA(fn) : this.doSplitB(fn);
    this.cache.set(fn.name, template);
    return template;
  }

  /** Conservative estimate of whether the outlined remainder would itself be
   *  worth full-inlining at the same call sites. If yes, the caller skips the
   *  split intermediate state and just full-inlines the original. Mirrors
   *  upstream's `outlinedFunctionWorthInlining`. */
  private outlinedFunctionWorthInlining(origin: FunctionInfo, sizeEstimate: number): boolean {
    const projected: FunctionInfo = { ...origin, size: sizeEstimate };
    // Use the same predicate the standard inliner uses, with optimizeLevel
    // bumped to 3 so the "flexible" tier kicks in — this matches upstream's
    // `worthFullInlining` which is the equivalent of our isInlineable() call
    // at the highest tier.
    return isInlineable(projected, { ...this.opts, optimizeLevel: 3 });
  }

  /** Pattern A split: turn `if (cond) return; ...rest` into:
   *    inlineable shell: `if (eqz cond) call $outlined(args)`
   *    outlined function: `...rest`
   *  Note that flipping the condition with `i32.eqz` lets the inlineable
   *  shell preserve the original early-exit semantics — the call to outlined
   *  happens only when the original would have continued past the `return`. */
  private doSplitA(fn: WasmFunction): WasmFunction {
    // A block by construction: `getSplitMode` returns SplitPatternA only when
    // this same view of the body is one.
    const body = asStatement(fn.body, blockResult(fn.sig.results)) as BlockExpr;
    const originalIf = getIf(body)!;

    // Outlined function: body minus the first if.
    const outlinedBody = asRegion(makeBlock(
      body.children.slice(1).map((c) => deepCopy(c)),
      body.label,
    ));
    const outlined: WasmFunction = {
      name: `byn-split-outlined-A$${fn.name}`,
      sig: { params: fn.sig.params.slice(), results: fn.sig.results.slice() },
      locals: copyLocals(fn.locals),
      body: outlinedBody,
    };
    this.module.functions.push(outlined);

    // Inlineable shell: just the if, condition flipped, body replaced with
    // a call to the outlined function.
    // No `else`, so `makeIf` types it `none` — which a one-armed `if` is; the
    // literal this replaced copied the original's type instead.
    const shellIf = makeIf(
      makeUnary(UnaryOp.EqzI32, deepCopy(originalIf.condition)),
      makeCall(varName(outlined.name), getForwardedArgs(fn), None),
    );

    return {
      name: `byn-split-inlineable-A$${fn.name}`,
      sig: { params: fn.sig.params.slice(), results: fn.sig.results.slice() },
      locals: copyLocals(fn.locals),
      body: asRegion(shellIf),
    };
  }

  /** Pattern B split: for each of the first MaxIfs ifs in the body, outline
   *  the if's body into its own function and replace the if's body with a
   *  call to it (wrapped in `return` when the outlined function returns a
   *  value matching the original's result type). */
  private doSplitB(fn: WasmFunction): WasmFunction {
    const maxIfs = this.opts.partialInliningIfs;
    // Read the body the way `getSplitMode` did, or the ifs it counted are not
    // the ones found here.
    let inlineableBody = deepCopy(asStatement(fn.body, blockResult(fn.sig.results)));

    for (let i = 0; i < maxIfs; i++) {
      const ifI = getIf(inlineableBody, i);
      if (!ifI) break;

      const valueReturned = fn.sig.results.length > 0 && ifI.ifTrue.type !== None &&
        ifI.ifTrue.type !== Unreachable;
      const outlinedResults = valueReturned ? fn.sig.results.slice() : [];

      const outlined: WasmFunction = {
        name: `byn-split-outlined-B$${fn.name}$${i}`,
        sig: { params: fn.sig.params.slice(), results: outlinedResults },
        locals: copyLocals(fn.locals),
        body: ifI.ifTrue,
      };
      this.module.functions.push(outlined);

      const callType = valueReturned ? (outlinedResults[0] as ValType) : None;
      const call = makeCall(varName(outlined.name), getForwardedArgs(fn), callType);
      inlineableBody = setItem(inlineableBody, i, {
        ...ifI,
        ifTrue: asRegion(valueReturned ? makeReturn([call]) : call),
      });
    }

    return {
      name: `byn-split-inlineable-B$${fn.name}`,
      sig: { params: fn.sig.params.slice(), results: fn.sig.results.slice() },
      locals: copyLocals(fn.locals),
      body: asRegion(inlineableBody),
    };
  }
}

/** Shallow-copy a locals array (`Local` is a flat record with no nested objects). */
function copyLocals(locals: Local[]): Local[] {
  return locals.map((l) => ({ ...l }));
}

// ---------------------------------------------------------------------------
// Deep copy
// ---------------------------------------------------------------------------

/**
 * Structural deep copy of an expression tree.
 *
 * Required before inlining a body at multiple call sites: the IR's tree
 * ownership rule is one parent per node, so each call site needs its own
 * objects.
 *
 * This used to be a hand-written switch whose `default` returned the node
 * unchanged, commented "no children to copy". That claim was false — the
 * switch covered 29 of 79 expression kinds, so every SIMD, GC, EH, table
 * and tuple node was returned AS-IS and its subtree stayed shared between the
 * original callee and every inlined copy. Demonstrated: inlining a callee
 * containing a `SIMDExtract` at two call sites left a node reachable from two
 * tree positions.
 *
 * Delegating to `mapExpression` removes the second, drifting dispatcher:
 * `_mapChildren` in walk.ts already enumerates every kind and THROWS on an
 * unhandled one, so a future node cannot silently reintroduce sharing. The
 * callback returns a fresh object for each node, and `mapExpression` rebuilds
 * bottom-up, so leaves are copied too.
 */
function deepCopy(expr: Expression): Expression {
  return mapExpression(expr, (e) => ({ ...e }));
}

// ---------------------------------------------------------------------------
// Label collection
// ---------------------------------------------------------------------------

/** Returns all block/loop label names defined or referenced in a tree. */
function collectLabels(expr: Expression): Set<string> {
  const labels = new Set<string>();
  walkExpression(expr, (e) => {
    if (e.kind === ExpressionKind.Block && e.label !== '') labels.add(e.label);
    if (e.kind === ExpressionKind.Loop) labels.add(e.label);
    if (e.kind === ExpressionKind.Break) labels.add(labelName(e.target));
    if (e.kind === ExpressionKind.Switch) {
      e.targets.forEach((t) => labels.add(labelName(t)));
      labels.add(labelName(e.defaultTarget));
    }
  });
  return labels;
}

/** Generates a label name that does not appear in `used`, then adds it. */
function freshLabel(base: string, used: Set<string>): string {
  let label = base;
  let n = 0;
  while (used.has(label)) label = `${base}$${++n}`;
  used.add(label);
  return label;
}

// ---------------------------------------------------------------------------
// Zero initialiser for a local type
// ---------------------------------------------------------------------------

function zeroForType(type: ValueType): Expression | null {
  if (isRefType(type)) {
    // A `(ref null $T)` local defaults to `ref.null $T`. A NON-nullable
    // `(ref $T)` has no zero value at all — wasm requires it be set before use,
    // and the pass runner's non-nullable-local fixup owns that case. Returning
    // `null` here means "no reset", which is the correct answer for it.
    return type.nullable ? makeRefNull(type) : null;
  }
  switch (type) {
    case ValType.I32:
      return makeI32Const(0);
    case ValType.I64:
      return makeI64Const(0n);
    case ValType.F32:
      return makeF32Const(0);
    case ValType.F64:
      return makeF64Const(0);
    case ValType.V128:
      return makeV128Const(new Uint8Array(16));
    default:
      // Reference-typed local: its wasm default is `null`. In the coarse
      // ref-type model every ref local is nullable, so `ref.null` is the
      // correct per-entry reset (the pass runner fixes up any non-nullable
      // locals afterward). Returning `null` here — as the old code did for all
      // non-numeric types — skipped the reset, so an inlined callee's ref/v128
      // local kept the PREVIOUS execution's value when the call site runs more
      // than once (e.g. inside a loop): a stale-value miscompile.
      if (isRef(type)) return makeRefNull(type);
      return null;
  }
}

// ---------------------------------------------------------------------------
// Core substitution — remap locals and convert returns to breaks
// ---------------------------------------------------------------------------

/** Remaps local indices and (when `rewriteReturns` is true) replaces `return`
 * with `br $returnLabel` in a deep-copied callee body.
 *
 * For tail-call (`return_call`) inlining we pass `rewriteReturns = false`:
 * the callee's `return`s should propagate as the caller's `return`s directly,
 * because `return_call $f(args)` semantically *is* `return f(args)` — the
 * callee frame replaces the caller frame, and the callee's return exits the
 * caller. See Phase 5.2. */
/**
 * The caller slot a callee local index maps to. See { substituteBody}'s
 * `remap` for why a miss is an error rather than an `undefined` index.
 */
function remapSlot(mapping: number[], index: number): number {
  const slot = mapping[index];
  if (slot === undefined) {
    throw new Error(
      `Inlining: callee local ${index} has no caller slot (mapping covers ${mapping.length})`,
    );
  }
  return slot;
}

function substituteBody(
  body: Expression,
  localMapping: number[],
  returnLabel: string,
  rewriteReturns = true,
  frameLabel: string | undefined = undefined,
): Expression {
  // A branch to the callee's FUNCTION FRAME (`bodyFrameLabel`: `br_if 0` at the top of its body)
  // leaves the callee; inlined, it must leave the wrapper block instead. Copied as it was it
  // named a label the caller does not have, and -O2 and above refused a valid module: "cfg:
  // branch to "$l0_frame", which no enclosing construct declares" (code lens pass 3, 2026-10-28).
  // At a tail-call site the wrapper is returned, so the wrapper is the right target there too.
  const retarget = (v: Var): Var =>
    frameLabel !== undefined && labelName(v) === frameLabel ? varName(returnLabel) : v;
  // A callee local with no slot in the caller used to remap to `undefined`,
  // producing a `local.get`/`local.set` whose index is not a number. Nothing
  // downstream checks that, so it reached the encoder and was written as
  // garbage rather than reported. The mapping is built with one entry per
  // callee local, so a miss means the body references a local the function
  // never declared — an IR bug worth naming.
  const remap = (index: number): number => {
    const mapped = localMapping[index];
    if (mapped === undefined) {
      throw new Error(
        `Inlining: callee local ${index} has no caller slot ` +
          `(mapping covers ${localMapping.length})`,
      );
    }
    return mapped;
  };

  return mapExpression(body, (e): Expression => {
    switch (e.kind) {
      case ExpressionKind.LocalGet:
        return { ...e, var: varIndex(remap(requireIndex(e.var, 'local index'))) };

      case ExpressionKind.LocalSet:
        return { ...e, var: varIndex(remap(requireIndex(e.var, 'local index'))) };

      case ExpressionKind.LocalTee:
        return { ...e, var: varIndex(remap(requireIndex(e.var, 'local index'))) };

      case ExpressionKind.Return: {
        if (!rewriteReturns) return e;
        // An unconditional `br` always transfers control, so its type is
        // `unreachable` (mirrors `makeBreak` / upstream `Break::finalize`). The
        // old code stamped it with the value's type (e.g. `i32`), which mistypes
        // any block that infers its type from this `br` as its last child.
        return makeBreak(returnLabel, undefined, e.values);
      }

      case ExpressionKind.Break:
      case ExpressionKind.BrOn:
      case ExpressionKind.Rethrow:
        return frameLabel === undefined ? e : { ...e, target: retarget(e.target) };
      case ExpressionKind.Switch:
        return frameLabel === undefined
          ? e
          : { ...e, targets: e.targets.map(retarget), defaultTarget: retarget(e.defaultTarget) };
      case ExpressionKind.TryTable:
        return frameLabel === undefined
          ? e
          : { ...e, catches: e.catches.map((c) => ({ ...c, target: retarget(c.target) })) };
      case ExpressionKind.Try:
        return frameLabel === undefined || e.delegate === undefined
          ? e
          : { ...e, delegate: retarget(e.delegate) };

      // A TAIL call in the callee returns from the CALLEE: inlined at a plain call site, it must
      // become an ordinary call whose results leave the wrapper block, like a `return`. Copied as
      // it was, it returned from the CALLER instead — skipping the rest of the caller's code
      // (`(i32.add (call $tailer x) (global.get $g))` lost the add: 1000 for 1007), or, for a
      // void callee inside a caller with results, writing an invalid module (code lens pass 3,
      // 2026-10-28; upstream's inliner does this conversion too). Under a `try` the conversion
      // is NOT equivalent — see `tailCallUnderTry`, which keeps such a callee out.
      case ExpressionKind.Call:
      case ExpressionKind.CallIndirect:
      case ExpressionKind.CallRef: {
        if (!rewriteReturns || !(e as { isReturn?: true }).isReturn) return e;
        const plain = { ...e } as Expression & { isReturn?: true };
        delete plain.isReturn;
        return typeOf(plain) === None
          ? makeBlock([plain, makeBreak(returnLabel)], null, None)
          : makeBreak(returnLabel, undefined, [plain]);
      }

      default:
        return e;
    }
  });
}

/**
 * Whether `fn` has a tail call inside a `try` / `try_table`. Such a call has LEFT the `try` when
 * its callee runs, so the `try` never catches what that callee throws; inlining `fn` at a plain
 * call site turns the tail call into an ordinary call, which the `try` WOULD catch. So `fn` is not
 * inlined there (the mirror of the `hasTry` rule in `inlineCallsIn`, for the caller's side).
 */
function tailCallUnderTry(fn: WasmFunction): boolean {
  let hasTry = false;
  let tailCalls = false;
  walkExpression(fn.body, (e) => {
    if (e.kind === ExpressionKind.Try || e.kind === ExpressionKind.TryTable) hasTry = true;
    else if (isTailCall(e)) tailCalls = true;
  });
  if (!hasTry || !tailCalls) return false;
  const left: { e: Expression; inTry: boolean }[] = [{ e: fn.body, inTry: false }];
  while (left.length > 0) {
    const { e, inTry } = left.pop()!;
    if (inTry && isTailCall(e)) return true;
    const within = inTry || e.kind === ExpressionKind.Try || e.kind === ExpressionKind.TryTable;
    visitChildren(e, (c) => {
      left.push({ e: c, inTry: within });
    });
  }
  return false;
}

/** A `return_call`, `return_call_indirect` or `return_call_ref`. */
function isTailCall(e: Expression): boolean {
  return (e.kind === ExpressionKind.Call || e.kind === ExpressionKind.CallIndirect ||
    e.kind === ExpressionKind.CallRef) && (e as { isReturn?: true }).isReturn === true;
}

// ---------------------------------------------------------------------------
// Core inlining of a single call site
// ---------------------------------------------------------------------------

/**
 * Returns the replacement expression for a `call $callee(args)` node.
 *
 * Adds new locals to `into.locals` for all of `callee`'s locals (params + vars).
 * The label hint is an integer appended to the generated block label to reduce
 * collision risk when inlining the same function at multiple call sites.
 */
function inlineCallSite(
  callee: WasmFunction,
  call: CallExpr,
  into: WasmFunction,
  labelHint: number,
  usedLabels: Set<string>,
): Expression | Sequence {
  // 1. Extend caller locals with a copy of all callee locals.
  const baseIndex = into.locals.length;
  const mapping: number[] = [];
  for (let i = 0; i < callee.locals.length; i++) {
    mapping.push(baseIndex + i);
    into.locals.push({ ...callee.locals[i] } as Local);
  }

  // 2. Pick a unique block label.
  const labelBase = labelHint > 0
    ? `__inlined_func$${callee.name}$${labelHint}`
    : `__inlined_func$${callee.name}`;
  const label = freshLabel(labelBase, usedLabels);

  // 3. Build the block contents.
  const children: Expression[] = [];

  // Assign call operands to param slots (operands moved from the call node).
  //
  // An arity mismatch here used to build `local.set` nodes with `value:
  // undefined` — the call site simply had fewer operands than the callee has
  // params, and the inliner filled the difference with nothing. That is the
  // WT-2b "call need N got M" shape reached from the optimizer instead of the
  // decoder, so it gets the same treatment: refuse.
  if (call.operands.length !== callee.sig.params.length) {
    throw new Error(
      'Inlining: call to ' + callee.name + ' passes ' + call.operands.length +
        ' operands but the function declares ' + callee.sig.params.length + ' params',
    );
  }
  if (isTupleOperandCall(call)) {
    // The multi-value operand first, its last value to the last parameter; then each earlier
    // value, top of the stack first, from a `pop` (see `isTupleOperandCall`).
    for (let i = call.operands.length - 1; i >= 0; i--) {
      children.push(makeLocalSet(varIndex(remapSlot(mapping, i)), call.operands[i]!));
    }
  } else {
    for (const [i, operand] of call.operands.entries()) {
      children.push(makeLocalSet(varIndex(remapSlot(mapping, i)), operand));
    }
  }

  // Zero-initialise non-param locals (needed for correctness in loops).
  const varBase = callee.sig.params.length;
  for (let i = varBase; i < callee.locals.length; i++) {
    const zero = zeroForType(callee.locals[i]!.type);
    if (zero !== null) {
      children.push(makeLocalSet(varIndex(remapSlot(mapping, i)), zero));
    }
  }

  // Deep copy the callee body then substitute locals (and, for non-tail
  // calls, rewrite `return` → `br $wrapperLabel`). For tail calls we leave
  // returns alone so they propagate out as the caller's returns.
  const bodyCopy = deepCopy(callee.body);

  // 4. Result type of the wrapper block: the callee's WHOLE result type, as
  //    upstream (`block->type = retType`). 🔧 It was `results[0]`, so a
  //    `(result i32 i32)` callee sat in a block declaring one value and the
  //    module was refused — 16 corpus modules at -O3 (`inlining_multivalue.test.ts`).
  const retType: ExprType = callee.sig.results.length === 0
    ? None
    : callee.sig.results.length === 1
    ? callee.sig.results[0]!
    : [...callee.sig.results];

  // The callee's body becomes a STATEMENT of the wrapper block, which a region
  // cannot be; `children` is `Expression[]`, so only the encoder would object.
  // A body of several instructions becomes an unnamed block DECLARING the
  // callee's results — what that same list declared as a function body, so it
  // validates here exactly as it did there. (One instruction stands as itself:
  // as the whole body it already yields them, or never falls through.)
  //
  // 🔧 The block was typed like the region, by its LAST instruction, and two
  // repairs followed from that: a multi-value callee's block was retyped when
  // its values came from several instructions, and an `unreachable` was
  // appended when the body ended in `none` or `unreachable` (a callee
  // returning only through `return` → `br`). Declaring the results is both.
  const body = asRegion(
    substituteBody(bodyCopy, mapping, label, !call.isReturn, callee.bodyFrameLabel),
  );
  const substituted = asStatement(body, retType);
  children.push(substituted);

  // 5. If the original call was unreachable (an operand was unreachable),
  //    propagate unreachability: wrap in sequence ending with unreachable.
  const block = makeBlock(children, label, retType);

  if (call.type === Unreachable && !call.isReturn) {
    // `drop` takes ONE value; a multi-value wrapper's values need no consumer
    // before an `unreachable`, which discards whatever the stack holds. A
    // {@link Sequence}, not a block: the call left the stack polymorphic, and a
    // block's `end` would not.
    return {
      sequence: [
        block.type !== None && !Array.isArray(block.type) ? makeDrop(block) : block,
        makeUnreachable(),
      ],
    };
  }

  // Tail-call (`return_call`) inlining. The callee's frame semantically
  // replaces the caller's, so:
  //   - Value-returning callee: the wrapper block's value is the value the
  //     caller returns. Wrap in `(return <block>)`.
  //   - Void-returning callee: execute the wrapper for side effects, then
  //     return from the caller with no value. Sequence `[block, return(null)]`.
  // Either way, `substituteBody` was called with `rewriteReturns=false`, so
  // any explicit `return` inside the callee body propagates out of the
  // caller as the caller's own return — matching tail-call semantics.
  if (call.isReturn) {
    if (retType === None) {
      return { sequence: [block, makeReturn()] };
    }
    return makeReturn([block]);
  }

  return block;
}

// ---------------------------------------------------------------------------
// Walk a function body and inline eligible calls
// ---------------------------------------------------------------------------

/**
 * Whether `e` reaches into the stack it is evaluated on (not inside a region of
 * its own): a `pop`, or a `br_on_*`, whose branch carries the values BENEATH
 * its operands to its label. 🔧 The `br_on` case: inlined, `(call $f
 * (br_on_cast_desc_eq 0 …) …)` put the branch inside the wrapper block, away from
 * the two values under it — "expected 3 elements on the stack for branch, found
 * 1" at -O3 (`proposals/custom-descriptors`, 2026-09-29).
 */
const takesFromStack = deepFn<Expression, boolean>(
  (e, of) =>
    e.kind === ExpressionKind.Pop || e.kind === ExpressionKind.BrOn ||
    operandsInOrder(e).some((o) => of(o)),
  () => false,
);

/**
 * Whether a call's operands are ONE multi-value operand's results, whole: `(call $f (pop) (call $g
 * …))`, `$g` returning two values and `$f` taking them (the reader keeps `$g` as the node for
 * its LAST value; the `pop`s are its earlier ones). Binaryen inlines such a call, its operand a
 * tuple. Here the wrapper block evaluates the operand INSIDE it, sets the last parameter from it
 * and the earlier ones from `pop`s, so every value the operand pushes is on the block's own stack
 * (open-work 31, step 33: `27_number-parsing`'s one-caller lowercase helper).
 */
function isTupleOperandCall(call: CallExpr): boolean {
  const n = call.operands.length;
  if (n < 2) return false;
  for (let i = 0; i < n - 1; i++) {
    if (call.operands[i]!.kind !== ExpressionKind.Pop) return false;
  }
  const last = call.operands[n - 1]!;
  // What it LEAVES, not its type: `(call $two (call $two …))` leaves the inner call's first value
  // too, for code outside the wrapper block (random programs, 2026-12-23).
  return stackUse([last])?.leaves === n && slots(typeOf(last)).length === n &&
    !takesFromStack(last);
}

/** The kinds a statement's first-evaluated operand is followed through (see `spillLeadingPops`). */
const FIRST_OPERAND_KINDS: ReadonlySet<string> = new Set<string>([
  ExpressionKind.LocalSet,
  ExpressionKind.LocalTee,
  ExpressionKind.GlobalSet,
  ExpressionKind.Drop,
  ExpressionKind.Unary,
  ExpressionKind.Binary,
  ExpressionKind.Load,
  ExpressionKind.Store,
  ExpressionKind.Select,
  ExpressionKind.Call,
  ExpressionKind.CallIndirect,
  ExpressionKind.Return,
  ExpressionKind.If,
  ExpressionKind.Break,
]);

/** How many of a call's operands, from the first, are bare `pop`s. */
function leadingPops(call: CallExpr): number {
  let k = 0;
  while (k < call.operands.length && call.operands[k]!.kind === ExpressionKind.Pop) k++;
  return k;
}

/**
 * Give the leading `pop`s of a call `wants` locals, set just before its statement, so the call
 * can be inlined (open-work 31, step 32). A multi-value call's earlier results reach the next
 * statement's call as `pop`s — `(local.set $l (call $g)) (call $f (pop) (pop) (local.get $l))` —
 * which binaryen, holding the results in a tuple local, inlines; a `pop` cannot enter the
 * inliner's wrapper block. Only for a call its statement evaluates FIRST (reached through first
 * operands alone): nothing has been pushed before it, so its `pop`s take exactly the values the
 * statements before left, and so do the `local.set`s put there. 🔧 Step 21's spill had no such
 * rule and wrote invalid -O3 modules.
 */
function spillLeadingPops(fn: WasmFunction, wants: (call: CallExpr) => boolean): void {
  const spill = (s: Expression): Expression[] | undefined => {
    const path: Expression[] = [];
    let e = s;
    for (;;) {
      if (e.kind === ExpressionKind.Call && leadingPops(e) > 0 && wants(e)) break;
      if (!FIRST_OPERAND_KINDS.has(e.kind)) return undefined;
      const first = operandsInOrder(e)[0];
      if (first === undefined) return undefined;
      path.push(e);
      e = first;
    }
    const call = e as CallExpr;
    const k = leadingPops(call);
    const rest = call.operands.slice(k);
    // Nor where a later operand PUSHES a value the `pop`s take: `(call $f (pop) (f64.add (call
    // $g …) …))`, `$g` two-valued, its first value the `pop`'s — set before the statement, the
    // `local.set` would find the stack empty (-O3, twelve corpus math modules). No node of a
    // later operand may take from the stack or leave more than one value.
    let stackBound = false;
    for (const o of rest) {
      walkExpression(o, (x) => {
        if (x.kind === ExpressionKind.Pop || slots(typeOf(x)).length > 1) stackBound = true;
      });
      if (stackBound) return undefined;
    }
    const out: Expression[] = [];
    const gets: Expression[] = [];
    const temps: number[] = [];
    for (let i = 0; i < k; i++) {
      temps.push(fn.locals.length);
      fn.locals.push({ type: call.operands[i]!.type as ValueType });
    }
    // The top of the stack is the LAST `pop`'s value: set from the last first.
    for (let i = k - 1; i >= 0; i--) out.push(makeLocalSet(varIndex(temps[i]!), call.operands[i]!));
    for (let i = 0; i < k; i++) {
      gets.push(makeLocalGet(varIndex(temps[i]!), call.operands[i]!.type as ValueType));
    }
    let rebuilt: Expression = { ...call, operands: [...gets, ...rest] } as CallExpr;
    let child: Expression = call;
    for (let i = path.length - 1; i >= 0; i--) {
      const parent = path[i]!;
      const from = child;
      const to = rebuilt;
      rebuilt = mapChildrenShallow(parent, (c) => (c === from ? to : c));
      child = parent;
    }
    out.push(rebuilt);
    return out;
  };
  fn.body = mapExpression(fn.body, (e) => {
    if (e.kind !== ExpressionKind.Block && e.kind !== ExpressionKind.Region) return e;
    let changed = false;
    const children: Expression[] = [];
    for (const s of e.children) {
      const r = spill(s);
      if (r === undefined) children.push(s);
      else {
        changed = true;
        pushAll(children, r);
      }
    }
    return changed ? { ...e, children } as Expression : e;
  });
}

/**
 * Walks `fn.body` bottom-up and replaces eligible `Call` nodes.
 *
 * @returns `true` if at least one call was inlined.
 */
function inlineIntoFunction(
  fn: WasmFunction,
  inlineable: Map<string, WasmFunction>,
  _opts: PassOptions,
  labelHint: { value: number },
  consumed: Map<string, number>,
  inlinedInto: ReadonlySet<string>,
): boolean {
  const usedLabels = collectLabels(fn.body);
  let changed = false;
  // 🔧 A `return_call` LEAVES the frame, and with it every `try` around it:
  // an exception the callee throws is not caught there. Inlined, the callee's
  // `throw` sits inside the `try`, which catches it — spec legacy
  // `try_catch.wast` / `try_delegate.wast` `return-call-in-try-*` returned
  // normally at -Oz once inlining ran there (open-work 2, step 5). The walk is
  // bottom-up, so which calls are inside a `try` is not known at the call:
  // in a function with any `try`, no `return_call` is inlined.
  let hasTry = false;
  let hasPop = false;
  walkExpression(fn.body, (x) => {
    if (x.kind === ExpressionKind.Try || x.kind === ExpressionKind.TryTable) hasTry = true;
    else if (x.kind === ExpressionKind.Pop) hasPop = true;
  });

  // Rebuilds the body's blocks: only where there is a `pop` to spill.
  if (hasPop) {
    spillLeadingPops(fn, (call) => {
      if (call.isReturn) return false;
      const name = requireName(call.func, 'call target');
      const callee = inlineable.get(name);
      return callee !== undefined && name !== fn.name && !inlinedInto.has(name) &&
        !tailCallUnderTry(callee);
    });
  }

  fn.body = mapWithSequences(fn.body, (e): Expression | Sequence => {
    if (e.kind !== ExpressionKind.Call) return e;
    const call = e as CallExpr;
    if (call.isReturn && hasTry) return e;
    if (requireName(call.func, 'call target') === fn.name) return e; // skip recursive calls
    const callee = inlineable.get(requireName(call.func, 'call target'));
    if (!callee) return e;
    // Upstream's `inlinedInto.contains(inlinedFunction)`: a function something was inlined INTO
    // earlier in this iteration is not itself inlined now. With callees first in the module, each
    // caller would otherwise copy the whole tail already inlined into its callee — a chain of N
    // grew quadratically in time and memory (400 links: 7 s, 2.7 GB) where upstream takes one
    // link per iteration.
    if (inlinedInto.has(callee.name)) return e;
    // At a plain call site the callee's tail calls become ordinary calls (`substituteBody`),
    // which is not equivalent under a `try` in the callee.
    if (!call.isReturn && tailCallUnderTry(callee)) return e;
    // 🔧 An operand that takes a value FROM THE STACK — a `pop`, the extra
    // result of a multi-result call before it — would become a `local.set`
    // inside the wrapper block, which cannot reach the stack outside it: -O3
    // emitted "not enough arguments on the stack for local.set" for
    // `spec/call/call.0.wasm` and `spec/fac/fac.0.wasm` (Q2). The spill makes
    // every single-result producer explicit first, so what is left is a tuple,
    // which no local can hold. Such a call is not inlined.
    // 🔧 Nor one whose operand LEAVES values on the stack: a multi-result
    // operand supplies its last value and leaves the rest for code after the
    // call. Inlined, those land inside the wrapper block — "expected 0 elements
    // on the stack for fallthru, found 2" at -O3 for `(call $f (block (result
    // i32 i32 eqref) …) …)` (`proposals/custom-descriptors`, 2026-09-29).
    // What it leaves, not its type: `(call $f (i32.eqz (call $two)))` leaves one more than its own.
    // (`spillLeadingPops` gives leading `pop`s locals first, where it can.)
    if (
      !isTupleOperandCall(call) &&
      call.operands.some((o) => takesFromStack(o) || (stackUse([o])?.leaves ?? 1) > 1)
    ) return e;

    changed = true;
    // One ACTION, counted as it happens — upstream's `inlinedUses[name]++`.
    consumed.set(callee.name, (consumed.get(callee.name) ?? 0) + 1);
    return inlineCallSite(callee, call, fn, labelHint.value++, usedLabels);
  });

  return changed;
}

// ---------------------------------------------------------------------------
// Pass classes
// ---------------------------------------------------------------------------

/**
 * Inlining pass.
 *
 * Iterates until no more inlining opportunities are found, up to
 * `MAX_ITERATIONS` rounds.
 */
export class InliningPass implements Pass {
  readonly name: string = 'Inlining';
  readonly description: string = 'Inlines small direct-call targets to eliminate call overhead.';
  readonly requiresNonNullableLocalFixups = true;

  /** Whether to run Vacuum + OptimizeInstructions on modified functions. */
  protected readonly optimize: boolean = false;

  /** Per-pass cache of split-inlining decisions. Shared across iterations so a
   *  function only gets classified + split once per `run`. Recreated on each
   *  new `run` call. */
  private _splitter: FunctionSplitter | null = null;

  run(module: WasmModule, opts: PassOptions): void {
    const numOriginal = module.functions.length;
    const maxIter = Math.min(MAX_ITERATIONS, numOriginal + 1);

    this._splitter = opts.partialInliningIfs > 0 ? new FunctionSplitter(module, opts) : null;

    for (let iter = 0; iter < maxIter; iter++) {
      if (!this._iteration(module, opts)) break;
    }
    // The dead code the passes before this one left (MergeBlocks, mostly), and any made here: no pass
    // of the round that starts now is to meet it, as none meets what was dead at the start (owner,
    // 2026-12-23).
    cutDeadCodeIn(module);

    this._splitter = null;
  }

  private _iteration(module: WasmModule, opts: PassOptions): boolean {
    const info = buildFunctionInfo(module);

    // Build a set of defined (non-imported) function names for quick lookup.
    const importedNames = new Set(
      module.imports.filter((i) => i.kind === ExternalKind.Func).map((i) => i.func.name),
    );

    // Collect inlineable functions. Two passes: first the standard
    // size-threshold inliner, then (if `partialInliningIfs > 0`) the split
    // inliner picks up any function the normal inliner rejected.
    const inlineable = new Map<string, WasmFunction>();
    for (const fn of module.functions) {
      if (importedNames.has(fn.name)) continue;
      // Synthetic outlined-* functions skip both classifiers — they would
      // either get inlined right back into the shells we just produced
      // (defeating the split) or thrash the iteration counter.
      if (fn.name.startsWith('byn-split-outlined-')) continue;
      const fi = info.get(fn.name);
      if (fi && isInlineable(fi, opts)) {
        inlineable.set(fn.name, fn);
      }
    }

    if (this._splitter) {
      for (const fn of module.functions) {
        if (importedNames.has(fn.name)) continue;
        if (inlineable.has(fn.name)) continue;
        if (fn.name.startsWith('byn-split-')) continue;
        const fi = info.get(fn.name);
        if (!fi) continue;
        const mode = this._splitter.getSplitMode(fn, fi);
        if (mode === 'Uninlineable') continue;
        if (mode === 'Full') {
          // Outlined chunk would itself be inlineable — skip the
          // intermediate and inline the whole original.
          inlineable.set(fn.name, fn);
          continue;
        }
        // SplitPatternA or SplitPatternB: use the inlineable shell as the
        // substitution template under the original function's name. Calls to
        // `fn` get rewritten to the shell body (which contains a call to the
        // outlined function the splitter just added to module.functions).
        inlineable.set(fn.name, this._splitter.getInlineableTemplate(fn, mode));
      }
    }

    if (inlineable.size === 0) return false;
    // The lengths a label's callee name can have: calleeOfLabel tries a prefix only at one of them
    // (review rounds 5 and 6: a crafted label of many `$` was quadratic). Once per iteration.
    const nameLengths = new Set<number>();
    for (const name of inlineable.keys()) nameLengths.add(name.length);

    const labelHint = { value: 0 };
    const inlinedUses = new Map<string, number>();
    /** Call sites inlined THIS iteration, per callee — what the removal below counts. */
    const consumed = new Map<string, number>();
    let anyInlined = false;
    /** Functions an inlining went INTO this iteration (upstream's `inlinedInto`). */
    const inlinedInto = new Set<string>();

    for (const fn of module.functions) {
      if (importedNames.has(fn.name)) continue;
      // Don't inline into a function that was itself inlined elsewhere this
      // iteration (avoids unsafe mutation of a function being read as callee).
      if (inlinedUses.has(fn.name)) continue;

      // A callee's body goes INSIDE the call site's blocks, so inlining ADDS depth: a chain of
      // single-caller functions, each 250 deep, came out 2,000 deep — past what the next pass and
      // the writers may recurse over (a host stack overflow on V8, a refusal on Bun: C-H2). A
      // function the inlining would take past the nesting limit is left as it was, still correct
      // and simply not inlined into.
      const before = fn.body;
      const here = new Map<string, number>();
      const changed = inlineIntoFunction(fn, inlineable, opts, labelHint, here, inlinedInto);
      if (!changed) continue;
      if (nestingDepth(fn.body, MAX_NESTING_DEPTH) > MAX_NESTING_DEPTH) {
        fn.body = before;
        continue;
      }
      for (const [name, n] of here) consumed.set(name, (consumed.get(name) ?? 0) + n);

      anyInlined = true;
      inlinedInto.add(fn.name);

      // Post-inline cleanup (InliningOptimizing only). Inlining drops the
      // callee body into a wrapper block plus zero-init local.sets for the
      // callee's locals; Vacuum collapses unnecessary block/nop shells and
      // OptimizeInstructions constant-folds any newly-revealed identities
      // (e.g. callee body that becomes `(i32.const 5)` after substitution).
      // Without this step, `InliningOptimizing` was indistinguishable from
      // plain `Inlining` — the `optimize` flag existed but was never read.
      if (this.optimize) {
        fn.body = mapExpression(fn.body, vacuumNode);
        fn.body = mapExpression(fn.body, optimizeNode);
      }

      // Mark each callee that was inlined — both so dead-callee removal can tell
      // when ALL of a callee's references were consumed, and so we skip inlining
      // INTO a function that was itself inlined this iteration. The wrapper label
      // is `__inlined_func$<callee.name>` with an optional `$<hint>` suffix. The
      // old `name.split("$")[1]` mis-recovered the callee: `callee.name` itself
      // starts with `$` (e.g. `$func5`), so `split("$")` was
      // `["__inlined_func", "", "func5"]` and `[1]` was the empty string — so
      // nothing was ever counted and fully-inlined functions were never removed.
      // Recover the callee by matching the known inlineable names (which may
      // themselves contain `$`, e.g. the `byn-split-*` helpers), preferring the
      // longest match to disambiguate a name that is a prefix of another.
      const bodyBefore = fn.body;
      walkExpression(bodyBefore, (e) => {
        if (e.kind === ExpressionKind.Block && e.label.startsWith('__inlined_func$')) {
          const rest = e.label.slice('__inlined_func$'.length);
          const calleeName = calleeOfLabel(rest, inlineable, nameLengths);
          if (calleeName !== undefined) {
            inlinedUses.set(calleeName, (inlinedUses.get(calleeName) ?? 0) + 1);
          }
        }
      });
    }

    if (!anyInlined) return false;

    // Remove functions no longer needed: every call site counted before this
    // iteration was consumed by it, and nothing references them now.
    //
    // 🔧 The consumed count was taken by counting `__inlined_func$<name>`
    // wrapper blocks in each caller's body — which holds EARLIER iterations'
    // wrappers too. A recursive `$fact` inlined into `$_start` twice over two
    // iterations looked fully consumed (2 wrappers against 2 refs: `$_start`'s
    // call and its own self-call), yet the second copy still called `$fact`. It
    // was removed and encoding refused ("unresolved call target reference" on
    // three corpus modules at -O3, `inlining_recursion.test.ts`). Consumption is
    // now counted per ACTION, as upstream counts it, and the recount of what
    // REMAINS is a second, independent guard.
    //
    // Only a function this pass INLINED is a candidate, as upstream
    // (`inlinedUses.contains(name)`). 🔧 A never-inlined unreferenced function
    // (0 consumed of 0 refs) used to be removed too — divergence I1, the only
    // dead-function removal -O3 had. Dead code is RemoveUnusedModuleElements'
    // job, now scheduled where upstream schedules it (owner, 2026-09-14;
    // `dead_function_removal.test.ts`).
    // Repeated until nothing more goes, so a callee referenced only from another
    // callee removed in the same round goes with it.
    for (let before = -1; before !== module.functions.length;) {
      before = module.functions.length;
      const after = buildFunctionInfo(module);
      module.functions = module.functions.filter((fn) => {
        const fi = info.get(fn.name);
        const now = after.get(fn.name);
        if (!consumed.has(fn.name)) return true;
        if (!fi || !now || fi.usedGlobally || now.usedGlobally) return true;
        const allConsumed = (consumed.get(fn.name) ?? 0) >= fi.refs;
        return !(allConsumed && now.refs === 0);
      });
    }

    return true;
  }
}

/**
 * The inlineable callee a wrapper label names: the LONGEST name that is `rest` or a prefix of
 * it followed by `$` (the hint suffix). Looks each such prefix up, so it costs the length of the
 * label, not the number of inlineable functions: scanning them all for every wrapper was
 * quadratic (20,000 functions in a chain: 24 s at --inlining). `lengths` holds the lengths of
 * the inlineable names: a prefix of any other length cannot match, so it is neither cut nor
 * looked up. Rounds 5 and 6: a crafted label of 1,000,000 `$` took 71 s with every `$` a probe,
 * and still 6 s at 240,000 with one long name when the bound was the longest length. Now a
 * label costs its length plus at most one prefix lookup per DISTINCT name length at a `$`, and a
 * module holds at most about √(2 × its name characters) distinct lengths: a label's work is
 * bounded by its length times that root, not by the number of `$` in it (round 7: 4,000 crafted
 * labels against 1,500 lengths, 1.2 s, called directly; a label the pass makes matches at once).
 */
function calleeOfLabel(
  rest: string,
  inlineable: ReadonlyMap<string, unknown>,
  lengths?: ReadonlySet<number>,
): string | undefined {
  const tried = (n: number) => lengths === undefined || lengths.has(n);
  if (tried(rest.length) && inlineable.has(rest)) return rest;
  // Down to `at === 0`: a callee named "" (possible from a binary module's name section) is the
  // shortest prefix, as the old scan over every name found it (review round 4, basic note).
  // `lastIndexOf('$', -1)` searches from 0 again, so the loop ends after position 0 by hand.
  for (
    let at = rest.lastIndexOf('$');
    at >= 0;
    at = at === 0 ? -1 : rest.lastIndexOf('$', at - 1)
  ) {
    if (!tried(at)) continue;
    const name = rest.slice(0, at);
    if (inlineable.has(name)) return name;
  }
  return undefined;
}

/**
 * Inlining pass with post-inline optimization.
 *
 * After each inlining iteration runs Vacuum and OptimizeInstructions on
 * every modified function to clean up the inlined code.
 */
export class InliningOptimizingPass extends InliningPass {
  override readonly name: string = 'InliningOptimizing';
  override readonly description: string =
    'Inlines small direct-call targets and optimizes the resulting code.';
  protected override readonly optimize: boolean = true;
}

registerPass(InliningPass);
registerPass(InliningOptimizingPass);

// ---------------------------------------------------------------------------
// Exported helpers (used by tests)
// ---------------------------------------------------------------------------

export { calleeOfLabel, deepCopy, measureSize };

/** Counts instruction nodes in an expression tree. */
function measureSize(expr: Expression): number {
  let n = 0;
  walkExpression(expr, (e) => {
    if (countsTowardSize(e)) n++;
  });
  return n;
}

/**
 * Whether `e` counts toward a size. A region of ONE instruction does not; any
 * other region does.
 *
 * ⚠️ The inlining thresholds (≤2 always, ≤10 one caller, ≤20 flexible) are node
 * COUNTS, calibrated against upstream's IR — where a one-instruction body is
 * the instruction itself and a longer one is a block. Counting every region
 * would add a node to every such body and to each `if` arm, and quietly move
 * which functions inline. This rule gives exactly the count the pre-region IR
 * gave: a lone expression (0 extra), a wrapper block or an empty body's
 * block / `nop` (1).
 */
function countsTowardSize(e: Expression): boolean {
  return e.kind !== ExpressionKind.Region || e.children.length !== 1;
}
