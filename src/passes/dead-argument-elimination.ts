// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/DeadArgumentElimination.cpp, src/passes/param-utils.cpp,
//   src/ir/localize.h (`ChildLocalizer`), src/ir/return-utils.cpp, src/ir/possible-constant.h
// Copyright 2016, 2018, 2022, 2024 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module passes/dead-argument-elimination
 *
 * DeadArgumentElimination (open-work 63, group 1, step 65; upstream's `dae` and `dae-optimizing`),
 * for a function every reference to which is a direct `call` (not exported, never a `ref.func`
 * operand, in code or in the module's own: which covers tables and `call_ref`), round after round
 * until a round changes nothing:
 *
 * - a parameter every call passes the same constant (a constant expression, or the read of the
 *   same immutable global) is set to it on entry, and so no longer read from the caller;
 * - a parameter whose incoming value nothing reads (liveness at the entry: `local-graph.ts`) is
 *   removed from the function, where every call's operand for it can go (no side effect that may
 *   not be removed, not unreachable), and becomes a plain local; where an operand cannot go, the
 *   calls to that function have their operands moved into locals before them
 *   (`ChildLocalizer`), and the next round removes it;
 * - a result every call drops is removed (not from a function that makes a tail call or is one's
 *   target), the drops with it;
 * - `dae-optimizing` then runs precompute-propagate and the function passes on what changed
 *   (upstream's `OptUtils::optimizeAfterInlining`).
 *
 * Upstream's, kept: the order within a round; a round that removes parameters from only one
 * function, with one caller, and has nothing to localize is "unprofitable", after which no more
 * parameters are removed in this run (inlining does long call chains better); results only in a
 * round that changed nothing else.
 *
 * Not here (open-work 63 group 2, the GC languages): refining parameter and result types to what
 * the calls pass and the returns give, and the `unreachable` upstream adds after a call whose
 * removed result was uninhabitable.
 *
 * Reference: `WebAssembly/binaryen/src/passes/DeadArgumentElimination.cpp`
 *
 * @license Apache-2.0
 */

import { ExternalKind } from '../core/binary.ts';
import {
  deepEffects,
  hasTry,
  hasUnremovableSideEffects,
  invalidates,
  transfersControlFlow,
} from '../ir/effects.ts';
import {
  type Expression,
  ExpressionKind,
  makeBlock,
  makeDrop,
  makeLocalGet,
  makeLocalSet,
  makeReturn,
  makeUnreachable,
  type RegionExpr,
  typeOf,
} from '../ir/expressions.ts';
import { type BlockResult, requireIndex, type ValueType, type Var, varIndex } from '../ir/ir.ts';
import type { WasmFunction, WasmModule } from '../ir/module.ts';
import { deepFn } from '../ir/deep.ts';
import { structuralJson } from '../ir/structural-json.ts';
import { freshCopy } from '../ir/unshare.ts';
import { isSealed, isTransfer, operandsInOrder } from '../ir/phantoms.ts';
import { makeTypeInterner } from '../ir/synthesize-types.ts';
import { None, Unreachable } from '../ir/types.ts';
import {
  branchTargets,
  mapExpression,
  mapWithSequences,
  type Sequence,
  walkExpression,
} from '../ir/walk.ts';
import { LOCAL_GRAPH_MAX_WORDS, localGraphSummary } from './local-graph.ts';
import { optimizeFunctions, type Pass, type PassOptions, registerPass } from './pass.ts';

type CallNode = Extract<Expression, { kind: typeof ExpressionKind.Call }>;

/**
 * Each call's id in this round, set on the node at scan time and carried by `mapExpression`'s
 * copies (it copies a node even when nothing under it changed, so identity does not last: a
 * function whose parameter goes is re-mapped before the calls in it are edited).
 */
const CALL_ID = Symbol('dae call id');
interface CallEdit {
  /** Operand positions removed. */
  removed?: Set<number>;
  /** The call's result was removed: its type becomes none (unless unreachable). */
  noResult?: true;
}
/** Marks a `drop` whose call's result is removed: the drop goes, the call stays. */
const UNDROP = Symbol('dae undrop');
/** Marks a call whose operands are to be moved into locals. */
const LOCALIZE = Symbol('dae localize');
/** Marks the `(drop v) (return)` made of a `return v`, to go into the list it stands in. */
const SPLICE = Symbol('dae splice');
type Marked = Expression & {
  [CALL_ID]?: number;
  [UNDROP]?: true;
  [LOCALIZE]?: true;
  [SPLICE]?: true;
};

/** What one round's scan finds. */
interface Scan {
  /** Defined functions by name, their index in `module.functions`. */
  index: Map<string, number>;
  /** Per defined function: the direct calls to it. */
  calls: CallNode[][];
  /** Per defined function: reached other than by a direct call. */
  unseen: boolean[];
  /** Per defined function: it makes a tail call; it is a tail call's target. */
  hasTailCalls: boolean[];
  tailCallee: boolean[];
  /** Calls whose value is dropped. */
  dropped: Set<CallNode>;
  /** Per defined function: the parameters whose incoming value nothing reads. */
  unusedParams: Set<number>[];
}

/** Removes parameters and results no caller needs from functions only ever called directly. */
export class DeadArgumentEliminationPass implements Pass {
  readonly name: string = 'DeadArgumentElimination';
  readonly description: string =
    'Remove parameters and results no caller needs from functions only called directly.';
  // A non-nullable reference parameter can become a local.
  readonly requiresNonNullableLocalFixups = true;
  /** `dae-optimizing`: the function passes again on what changed. */
  protected readonly optimize: boolean = false;

  run(module: WasmModule, options: PassOptions): void {
    const state = { unprofitableRemovalIters: 0 };
    // To convergence, as upstream (a cap only against a defect: no input has come near it).
    for (let round = 0; round < 10_000; round++) {
      if (!this.iteration(module, options, state)) return;
    }
  }

  private iteration(
    module: WasmModule,
    options: PassOptions,
    state: { unprofitableRemovalIters: number },
  ): boolean {
    const scan = scanModule(module);
    const n = module.functions.length;
    const worthOptimizing = new Set<WasmFunction>();
    const callTargetsToLocalize = new Set<string>();
    const changedSig = new Set<WasmFunction>();
    const callEdits = new Map<number, CallEdit>();
    const edit = (c: CallNode): CallEdit => {
      const id = (c as Marked)[CALL_ID]!;
      let e = callEdits.get(id);
      if (e === undefined) callEdits.set(id, e = {});
      return e;
    };

    // Constant arguments: set on entry, and so the parameter is unused.
    for (let i = 0; i < n; i++) {
      const fn = module.functions[i]!;
      const calls = scan.calls[i]!;
      if (scan.unseen[i] || calls.length === 0) continue;
      for (const p of applyConstantValues(module, fn, calls)) scan.unusedParams[i]!.add(p);
    }

    // Unused parameters removed, unless an earlier round was unprofitable.
    if (state.unprofitableRemovalIters === 0) {
      let removals = 0;
      let singleCallerRemovals = 0;
      for (let i = 0; i < n; i++) {
        const fn = module.functions[i]!;
        if (scan.unseen[i] || fn.sig.params.length === 0) continue;
        const calls = scan.calls[i]!;
        if (calls.length === 0) continue;
        const { removed, failure } = removeParameters(fn, scan.unusedParams[i]!, calls, edit);
        if (removed.length > 0) {
          worthOptimizing.add(fn);
          changedSig.add(fn);
          if (calls.length === 1) singleCallerRemovals++;
          removals++;
        }
        if (failure && calls.every(localizable)) callTargetsToLocalize.add(fn.name);
      }
      if (removals === 1 && singleCallerRemovals === 1 && callTargetsToLocalize.size === 0) {
        state.unprofitableRemovalIters++;
      }
    }

    // Results every call drops, in a round that changed nothing else.
    if (worthOptimizing.size === 0) {
      for (let i = 0; i < n; i++) {
        const fn = module.functions[i]!;
        // One result only: a `drop` takes one value, and the rest are read by later `pop`s, which
        // upstream's IR does not have.
        if (fn.sig.results.length !== 1 || scan.unseen[i]) continue;
        if (scan.hasTailCalls[i] || scan.tailCallee[i]) continue;
        const calls = scan.calls[i]!;
        if (calls.length === 0 || !calls.every((c) => scan.dropped.has(c))) continue;
        for (const c of calls) edit(c).noResult = true;
        removeReturns(fn);
        changedSig.add(fn);
        worthOptimizing.add(fn);
      }
    }

    // The calls' edits, in every function (a call to a changed function may be anywhere).
    if (callEdits.size > 0) {
      for (const fn of module.functions) fn.body = applyCallEdits(fn.body, callEdits);
    }
    if (changedSig.size > 0) {
      const intern = makeTypeInterner(module);
      for (const fn of changedSig) fn.typeVar = varIndex(intern(fn.sig));
    }

    // 🔧 Only operands that moved are a change: asked to, and with nothing to move, each round found
    // the same call and the pass ran 10,000 of them (random programs, the 4.3.0 review).
    const localized = callTargetsToLocalize.size > 0 &&
      localizeCallsTo(module, callTargetsToLocalize);
    // Upstream's `optimizeAfterInlining`: precompute-propagate and the function passes, on these.
    if (this.optimize) optimizeFunctions(module, options, worthOptimizing, ['PrecomputePropagate']);
    return worthOptimizing.size > 0 || localized;
  }
}

/** Upstream's `dae-optimizing`: DAE, then the function passes on each function it changed. */
export class DeadArgumentEliminationOptimizingPass extends DeadArgumentEliminationPass {
  override readonly name: string = 'DeadArgumentEliminationOptimizing';
  override readonly description: string =
    'Dead argument elimination, then the function passes again on what it changed.';
  protected override readonly optimize: boolean = true;
}

registerPass(DeadArgumentEliminationPass);
registerPass(DeadArgumentEliminationOptimizingPass);

/** Upstream's `DAEScanner` over every function and the module's own code. */
function scanModule(module: WasmModule): Scan {
  const n = module.functions.length;
  const index = new Map(module.functions.map((f, i) => [f.name, i] as const));
  const scan: Scan = {
    index,
    calls: Array.from({ length: n }, () => []),
    unseen: new Array<boolean>(n).fill(false),
    hasTailCalls: new Array<boolean>(n).fill(false),
    tailCallee: new Array<boolean>(n).fill(false),
    dropped: new Set(),
    unusedParams: Array.from({ length: n }, () => new Set<number>()),
  };
  const target = (
    v: Var,
  ): number | undefined => (v.kind === 'name' ? index.get(v.name) : undefined);
  const unseen = (v: Var) => {
    const i = target(v);
    if (i !== undefined) scan.unseen[i] = true;
  };
  let ids = 0;
  const visit = (root: Expression, caller: number | undefined) =>
    walkExpression(root, (e) => {
      switch (e.kind) {
        case ExpressionKind.Call: {
          (e as Marked)[CALL_ID] = ids++;
          const i = target(e.func);
          if (i !== undefined) scan.calls[i]!.push(e);
          if (e.isReturn === true && caller !== undefined) {
            scan.hasTailCalls[caller] = true;
            if (i !== undefined) scan.tailCallee[i] = true;
          }
          return;
        }
        case ExpressionKind.CallIndirect:
        case ExpressionKind.CallRef:
          if (e.isReturn === true && caller !== undefined) scan.hasTailCalls[caller] = true;
          return;
        case ExpressionKind.Drop:
          if (e.value.kind === ExpressionKind.Call) scan.dropped.add(e.value);
          return;
        case ExpressionKind.RefFunc:
          unseen(e.func);
          return;
        default:
          return;
      }
    });
  module.functions.forEach((f, i) => visit(f.body, i));
  for (const g of module.globals) if (g.init !== undefined) visit(g.init, undefined);
  for (const t of module.tables) if (t.init !== undefined) visit(t.init, undefined);
  for (const s of module.elements) {
    s.elemExprs.forEach((r) => visit(r, undefined));
    if (s.offset !== undefined) visit(s.offset, undefined);
  }
  for (const s of module.dataSegments) if (s.offset !== undefined) visit(s.offset, undefined);
  for (const e of module.exports) if (e.kind === ExternalKind.Func) unseen(e.var);

  // The parameters live at the entry: a read the entry's value may reach.
  module.functions.forEach((f, i) => {
    const numParams = f.sig.params.length;
    if (numParams === 0) return;
    const params = new Set(Array.from({ length: numParams }, (_, p) => p));
    const g = localGraphSummary(f, LOCAL_GRAPH_MAX_WORDS, params);
    if (g === undefined) return; // too large to tell: every parameter used
    const used = new Set<number>();
    for (const [get, r] of g.reads) {
      if (r.entry && get.kind === ExpressionKind.LocalGet) used.add(requireIndex(get.var, 'dae'));
    }
    for (let p = 0; p < numParams; p++) if (!used.has(p)) scan.unusedParams[i]!.add(p);
  });
  return scan;
}

/**
 * Upstream's `PossibleConstantValues`: the one value every call passes, when it is a constant
 * expression or the read of an immutable global. Its key, or undefined.
 */
function constantKey(module: WasmModule, e: Expression): string | undefined {
  switch (e.kind) {
    case ExpressionKind.Const:
      return 'c' + structuralJson(e.value);
    case ExpressionKind.RefNull:
      return 'n' + structuralJson(e.type);
    case ExpressionKind.RefFunc:
      return 'f' + structuralJson(e.func.kind === 'name' ? e.func.name : e.func);
    case ExpressionKind.GlobalGet: {
      if (e.var.kind !== 'name') return undefined;
      const name = e.var.name;
      let g = module.globals.find((x) => x.name === name);
      for (const imp of module.imports) {
        if (g === undefined && imp.kind === ExternalKind.Global && imp.global.name === name) {
          g = imp.global;
        }
      }
      return g !== undefined && !g.mutable ? 'g' + name : undefined;
    }
    default:
      return undefined;
  }
}

/** Upstream's `ParamUtils::applyConstantValues`: the parameters given a constant on entry. */
function applyConstantValues(module: WasmModule, fn: WasmFunction, calls: CallNode[]): number[] {
  const optimized: number[] = [];
  const sets: Expression[] = [];
  for (let p = 0; p < fn.sig.params.length; p++) {
    let key: string | undefined;
    for (const c of calls) {
      const k = constantKey(module, c.operands[p]!);
      if (k === undefined || (key !== undefined && k !== key)) {
        key = undefined;
        break;
      }
      key = k;
    }
    if (key === undefined) continue;
    sets.push(makeLocalSet(varIndex(p), freshCopy(calls[0]!.operands[p]!)));
    optimized.push(p);
  }
  // Upstream prepends each in turn (`makeSequence(set, body)`): the last parameter's first.
  if (sets.length > 0) fn.body = { ...fn.body, children: [...sets.reverse(), ...fn.body.children] };
  return optimized;
}

/**
 * Upstream's `ParamUtils::removeParameters`: from the last parameter down, each unused one whose
 * operand every call can lose. `failure` when some could not go.
 */
function removeParameters(
  fn: WasmFunction,
  unused: ReadonlySet<number>,
  calls: CallNode[],
  edit: (c: CallNode) => CallEdit,
): { removed: number[]; failure: boolean } {
  const removed: number[] = [];
  for (let p = fn.sig.params.length - 1; p >= 0; p--) {
    if (!unused.has(p)) continue;
    const ok = calls.every((c) => {
      const op = c.operands[p]!;
      return typeOf(op) !== Unreachable && !hasUnremovableSideEffects(op) && ownsItsValue(c, p);
    });
    if (!ok) continue;
    removeParameter(fn, p);
    for (const c of calls) (edit(c).removed ??= new Set()).add(p);
    removed.push(p);
  }
  return { removed, failure: removed.length < unused.size };
}

/**
 * Whether a call's operand `p` gives its parameter's value and nothing else, so that both can go.
 * 🔧 In `(call $c (pop) (call $two))` the last operand gives both parameters: with either one's
 * operand removed the call left a value, or lacked one. Nor under a `br_on_*` in a later operand,
 * whose branch carries the values beneath it to its label.
 */
function ownsItsValue(call: CallNode, p: number): boolean {
  if (!isSealed(call.operands[p]!)) return false;
  let carried = false;
  for (const later of call.operands.slice(p + 1)) {
    walkExpression(later, (e) => {
      if (e.kind === ExpressionKind.BrOn) carried = true;
    });
  }
  return !carried;
}

/** One parameter becomes a local appended after the others; the indices above it move down. */
function removeParameter(fn: WasmFunction, p: number): void {
  const type = fn.sig.params[p]!;
  fn.sig = { params: fn.sig.params.filter((_, i) => i !== p), results: fn.sig.results };
  const newIndex = fn.locals.length - 1;
  // "It's cumbersome to adjust local names": upstream clears them.
  fn.locals = [...fn.locals.filter((_, i) => i !== p), { type }].map((l) => ({ type: l.type }));
  const remap = (v: Var): Var => {
    const i = requireIndex(v, 'dae');
    return varIndex(i === p ? newIndex : i > p ? i - 1 : i);
  };
  fn.body = mapExpression(fn.body, (e) => {
    switch (e.kind) {
      case ExpressionKind.LocalGet:
      case ExpressionKind.LocalSet:
      case ExpressionKind.LocalTee:
        return { ...e, var: remap(e.var) };
      default:
        return e;
    }
  }) as RegionExpr;
}

/** The edited calls' operands and types, and the drops of calls whose result went. */
function applyCallEdits(body: RegionExpr, edits: ReadonlyMap<number, CallEdit>): RegionExpr {
  return mapExpression(body, (e) => {
    const m = e as Marked;
    const ed = e.kind === ExpressionKind.Call && m[CALL_ID] !== undefined
      ? edits.get(m[CALL_ID])
      : undefined;
    if (e.kind === ExpressionKind.Call && ed !== undefined) {
      const operands = ed.removed === undefined
        ? e.operands
        : e.operands.filter((_, i) => !ed.removed!.has(i));
      const type = ed.noResult === true && e.type !== Unreachable ? None : e.type;
      const out = { ...e, operands, type } as Marked;
      if (ed.noResult === true) (out as Marked)[UNDROP] = true;
      return out;
    }
    if (e.kind === ExpressionKind.Drop && (e.value as Marked)[UNDROP] === true) {
      const call = { ...e.value } as Marked;
      delete call[UNDROP];
      return call;
    }
    return e;
  }) as RegionExpr;
}

/**
 * Upstream's `ReturnUtils::removeReturns`, with the result type: each `return v` becomes
 * `(drop v) (return)`, and a value the body ends with is dropped (a branch to the function's own
 * frame carries it too: the body becomes a block with that label, dropped).
 */
function removeReturns(fn: WasmFunction): void {
  const resultType = fn.sig.results.length === 1 ? fn.sig.results[0]! : undefined;
  fn.sig = { params: fn.sig.params, results: [] };
  let body = mapExpression(fn.body, (e) => {
    if (e.kind === ExpressionKind.Return && e.values.length > 0) {
      const seq = makeBlock([...e.values.map((v) => makeDrop(v)), makeReturn()]);
      (seq as Marked)[SPLICE] = true;
      return seq;
    }
    // In a list, the two go in its place: binaryen writes no unnamed block.
    if (
      (e.kind === ExpressionKind.Block || e.kind === ExpressionKind.Region) &&
      e.children.some((c) => (c as Marked)[SPLICE] === true)
    ) {
      const children = e.children.flatMap((c) =>
        (c as Marked)[SPLICE] === true ? c.kind === ExpressionKind.Block ? c.children : [c] : [c]
      );
      return { ...e, children } as Expression;
    }
    return e;
  }) as RegionExpr;
  // What the body ends with, from its last child: the region's own `type` may be stale, as a pass
  // that removed a final `return v` leaves `v` the fallthrough and the region still `unreachable`
  // (the 52_VoidExpr corpus module, after dae-optimizing's function passes).
  const lastChild = body.children[body.children.length - 1];
  const t = lastChild === undefined ? None : typeOf(lastChild);
  const frame = fn.bodyFrameLabel;
  if (
    frame !== undefined && frame !== '' && branchTargets(body).has(frame) &&
    resultType !== undefined
  ) {
    // A branch to the function's frame carries the value too: the body becomes that block.
    const block = makeBlock(body.children, frame, resultType);
    body = { ...body, children: [makeDrop(block)], type: None };
    fn.bodyFrameLabel = undefined;
  } else if (lastChild !== undefined && t !== None && t !== Unreachable) {
    body = { ...body, children: [...body.children.slice(0, -1), makeDrop(lastChild)], type: None };
  }
  fn.body = body;
}

/**
 * Whether `e` reaches into the stack it is evaluated on: a `pop`; a `br_on_*`, whose branch
 * carries the values BENEATH its operands to its label; or several values, the ones beyond the
 * last read by later `pop`s. Upstream's IR has none of these, so its ChildLocalizer never meets
 * them; set to a local, such an operand is cut from those values (Inlining's `takesFromStack`).
 */
const reachesStack = deepFn<Expression, boolean>(
  (e, of) =>
    e.kind === ExpressionKind.Pop || e.kind === ExpressionKind.BrOn ||
    Array.isArray(typeOf(e)) || operandsInOrder(e).some((o) => of(o)),
  () => false,
);

/**
 * Whether a call's operands can be set to locals before it. 🔧 Not when one reaches into the
 * stack: localized, `(call $take (br_on_cast …) …)` with two values under the `br_on` gave a
 * module that could not be written (`br_on_passthrough.test.ts`, -O2, on the port to
 * `fix/defects-gaps`). The parameter then stays, as it did before localizing.
 */
function localizable(call: CallNode): boolean {
  return !call.operands.some(reachesStack);
}

/**
 * Upstream's `ParamUtils::localizeCallsTo`: each call to these has its operands made locals.
 * Whether one had any to make.
 */
function localizeCallsTo(module: WasmModule, targets: ReadonlySet<string>): boolean {
  let moved = false;
  // What a call stands for, where it is not reached: its target's results.
  const results = new Map(module.functions.map((f) => [f.name, f.sig.results] as const));
  for (const fn of module.functions) {
    let any = false;
    walkExpression(fn.body, (e) => {
      if (e.kind === ExpressionKind.Call && e.func.kind === 'name' && targets.has(e.func.name)) {
        (e as Marked)[LOCALIZE] = true;
        any = true;
      }
    });
    if (!any) continue;
    const caught = hasTry(fn.body);
    fn.body = mapWithSequences(fn.body as RegionExpr, (e) => {
      if (e.kind !== ExpressionKind.Call || (e as Marked)[LOCALIZE] !== true) return e;
      const call = { ...e } as Marked & CallNode;
      delete call[LOCALIZE];
      const r = results.get((call.func as { name: string }).name) ?? [];
      const standsFor = r.length === 0 ? None : r.length === 1 ? r[0]! : [...r];
      const localized = childLocalize(fn, call, standsFor, caught);
      if (localized !== call) moved = true;
      return localized;
    });
  }
  return moved;
}

/**
 * Upstream's `ChildLocalizer` for a call: an operand with a side effect that may not be removed,
 * or one ordered with another operand, is set to a new local before the call; from an unreachable
 * operand on, the operands are kept for their effects and the call is not reached.
 */
function childLocalize(
  fn: WasmFunction,
  call: CallNode,
  standsFor: BlockResult,
  caught: boolean,
): Expression | Sequence {
  const ops = call.operands;
  const effects = ops.map((o) => {
    const e = deepEffects(o);
    if (e.branches) e.branches = transfersControlFlow(o);
    return e;
  });
  const sets: Expression[] = [];
  const newOps: Expression[] = [];
  let unreachableChild = false;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!;
    if (typeOf(op) === Unreachable) {
      sets.push(op);
      newOps.push(makeUnreachable());
      unreachableChild = true;
      continue;
    }
    if (unreachableChild) {
      sets.push(makeDrop(op));
      newOps.push(makeUnreachable());
      continue;
    }
    let needLocal = hasUnremovableSideEffects(op);
    if (!needLocal) {
      needLocal = effects.some((other, j) => j !== i && invalidates(effects[i]!, other, caught));
    }
    if (needLocal) {
      const type = typeOf(op) as ValueType;
      const local = fn.locals.length;
      fn.locals = [...fn.locals, { type }];
      sets.push(makeLocalSet(varIndex(local), op));
      newOps.push(makeLocalGet(varIndex(local), type));
    } else {
      newOps.push(op);
    }
  }
  if (sets.length === 0) return call;
  const parent = { ...call, operands: newOps } as Expression;
  // A tail call leaves the function: no block stands for that, as a block gives what it declares.
  // 🔧 `return_call`'s was typed by its callee's result, among values it had nothing to do with
  // (random programs, the 4.3.0 review).
  if (isTransfer(call)) return { sequence: unreachableChild ? sets : [...sets, parent] };
  // Upstream's block here is typed `unreachable`; ours declares the type the call stands for.
  if (unreachableChild) return makeBlock(sets, '', standsFor);
  return makeBlock([...sets, parent], '', typeOf(call) as never);
}
