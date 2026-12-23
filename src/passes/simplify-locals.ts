// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/SimplifyLocals.cpp
// Copyright 2015 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/simplify-locals
 *
 * SimplifyLocals pass — SINKS a `local.set`'s value forward to the first
 * `local.get` that reads it (open-work 2, step 3b):
 *
 * - the local has no other `local.get` in the function → the get becomes the
 *   value, and the set goes;
 * - it has others → the get becomes `local.tee(value)`, and the set goes.
 *
 * Only along STRAIGHT-LINE code: a set is a candidate ("sinkable") from where it
 * stands until the walk, in evaluation order, meets
 *
 * - a branch, return, throw, loop, `if` arm or `try` — any control flow, so
 *   the set never becomes conditional and never crosses a merge;
 * - the end of a block (a branch to it may skip the set);
 * - code whose effects may not change places with the value's
 *   ({@link invalidates}: a write it reads, a call, a trap, …).
 *
 * The value moves; nothing it does is lost or reordered against anything it
 * could observe. A value that holds control flow of its own, or a `pop`, never
 * moves this way; a `pop` or a multi-value call moves by the stack's rules
 * ({@link _stackSinks}). Repeated to a fixed point, as a sink exposes another.
 *
 * A block whose every way out sets one local gets that value as its RESULT,
 * set once ({@link _structureRound}, upstream's `optimizeBlockReturn`; open-work
 * 31), and so does an `if` ({@link _ifRound}, upstream's `optimizeIfElseReturn`
 * and `optimizeIfReturn`; open-work 31 step 52, which RemoveUnusedBrs'
 * `optimizeSetIf` completes).
 *
 * @license Apache-2.0
 */

import {
  blockParamsOf,
  type BreakExpr,
  type Expression,
  ExpressionKind,
  labelName,
  type LocalGetExpr,
  type LocalSetExpr,
  makeBlock,
  makeBreak,
  makeDrop,
  makeLocalGet,
  makeLocalSet,
  makeLocalTee,
  makeNop,
  makeRegion,
  neverFallsThrough,
  typeOf,
} from '../ir/expressions.ts';
import type { WasmFunction, WasmModule } from '../ir/module.ts';
import { None, Unreachable } from '../ir/types.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';
import { MAX_NESTING_DEPTH } from '../ir/nesting.ts';
import {
  branchTargets,
  mapChildrenShallow,
  mapExpression,
  visitChildren,
  walkExpression,
} from '../ir/walk.ts';
import { requireIndex, type ValueType, varIndex } from '../ir/ir.ts';
import { slots } from '../ir/derive-types.ts';
import { pushAll } from '../core/arrays.ts';
import { operandsInOrder } from '../ir/phantoms.ts';
import {
  type Caught,
  deepEffects,
  type Effects,
  hasTry,
  invalidates,
  mergeEffects,
  shallowEffects,
  transfersControlFlow,
  writesCaught,
} from '../ir/effects.ts';
import { handlerLocals } from './cfg.ts';
import { deepFn } from '../ir/deep.ts';
import { structuralJson } from '../ir/structural-json.ts';

/** Rounds before giving up on a fixed point; each round is linear. */
const MAX_ROUNDS = 10;

/** Sinks each `local.set` into the first `local.get` that reads it. */
export class SimplifyLocalsPass implements Pass {
  readonly name: string = 'SimplifyLocals';
  readonly description: string =
    'Sinks a local.set into the local.get that reads it, along straight-line code.';
  readonly requiresNonNullableLocalFixups = true;
  /** Whether a sink into one of several reads may leave a `local.tee`. */
  protected readonly allowTee: boolean = true;
  /** Whether a block may get a set's value as its result ({@link _structureRound}). */
  protected readonly allowStructure: boolean = true;

  run(module: WasmModule, _options: PassOptions): void {
    for (const fn of module.functions) {
      // Block results only once sinking stops: a fold can expose a sink, but each costs a walk.
      for (let round = 0; round < MAX_ROUNDS; round++) {
        if (
          !_sinkRound(fn, this.allowTee) && !(this.allowStructure && _structureRound(fn)) &&
          !(this.allowStructure && _ifRound(fn)) && !_equivalentRound(fn)
        ) break;
      }
    }
  }
}

registerPass(SimplifyLocalsPass);

/**
 * SimplifyLocals with no tees and no block results: a set sinks only into the one read of its
 * local, as the value itself. Upstream's `simplify-locals-notee-nostructure`, which -O4 runs after
 * Flatten and before LocalCSE ("flatten adds many new and redundant [locals]").
 */
export class SimplifyLocalsNoTeeNoStructurePass extends SimplifyLocalsPass {
  override readonly name: string = 'SimplifyLocalsNoTeeNoStructure';
  override readonly description: string =
    'SimplifyLocals with no local.tee and no block results: a set sinks only into its one read.';
  protected override readonly allowTee: boolean = false;
  protected override readonly allowStructure: boolean = false;
}

registerPass(SimplifyLocalsNoTeeNoStructurePass);

/**
 * SimplifyLocals with no block or `if` results: sinks (tees allowed) only. Upstream's
 * `simplify-locals-nostructure`, which every -O level runs before CoalesceLocals (open-work 31
 * step 53).
 */
export class SimplifyLocalsNoStructurePass extends SimplifyLocalsPass {
  override readonly name: string = 'SimplifyLocalsNoStructure';
  override readonly description: string =
    'SimplifyLocals with no block or if results: a set sinks into its reads, as a tee if several.';
  protected override readonly allowStructure: boolean = false;
}

registerPass(SimplifyLocalsNoStructurePass);

/** Whether `e` is nothing but reads and writes of locals. */
function _onlyLocals(e: Effects): boolean {
  return !(e.globalsRead.size > 0 || e.globalsWritten.size > 0 || e.readsMemory || e.writesMemory ||
    e.readsTable || e.writesTable || e.readsHeap || e.writesHeap || e.calls || e.trap ||
    e.trapsOtherwise || e.branches || e.pop || e.unknown);
}

interface Sinkable {
  set: LocalSetExpr;
  /**
   * The value's effects, and the write of the local itself; `undefined` while the set is the
   * newest and nothing has asked for them yet (see `flush` in {@link _sinkRound}).
   */
  effects: Effects | undefined;
  /** The value's height as it will stand once its own sinks are done (its root is level 1). */
  height: number;
}

/**
 * A set whose value the walk is inside: where the value starts and how tall it has grown, and
 * what the walk has learned of the value on its way through, so that nothing walks the value
 * again at its set (open-work 60, A1: three more walks of every value made a chain of n nested
 * sets n², and each set's effects held the chain's locals: 2,000 inlined calls, 352 MB).
 */
interface OpenValue {
  /** The level of the value's root, as the nesting limit counts levels. */
  base: number;
  /** The deepest level under the root (root = 1), counting the sinks done into it so far. */
  height: number;
  /** The deepest level of a node in the value as it stands (ir/nesting.ts's `expressionHeight`). */
  deepest: number;
  /** The walk's count of nodes when the value opened: a set counted before it lies outside. */
  start: number;
  /** A node of the value has an unknown effect, or is a `pop`. */
  unknown: boolean;
  /** A node of the value leaves more than one value ({@link _leavesValues}). */
  multi: boolean;
  /** The sets outside the value that were sunk into gets inside it, in the order sunk. */
  outside: LocalSetExpr[];
}

/** One pass over `fn`: find every sink, then apply them. True if any. */
function _sinkRound(fn: WasmFunction, allowTee = true): boolean {
  const gets = new Map<number, number>();
  walkExpression(fn.body, (e) => {
    if (e.kind === ExpressionKind.LocalGet) {
      const i = requireIndex(e.var, 'local index');
      gets.set(i, (gets.get(i) ?? 0) + 1);
    }
  });

  // get → the set it takes the value of; sets that go.
  const sinks = new Map<LocalGetExpr, LocalSetExpr>();
  const sunk = new Set<LocalSetExpr>();
  const sinkables = new Map<number, Sinkable>();
  // A kept set's effects are its value's, its own write, and those of the sets OUTSIDE its value
  // that were sunk into gets inside it (as rewritten, not as read: the fuzzer's seed 128). A set
  // sunk from INSIDE the value adds nothing: its value and its own sinks are in the value already.
  // They are worked out when first asked for: in a chain of nested sets, each taken by the next
  // get, nothing asks (open-work 60, A1).
  /** When the walk finished each set: one finished before a value opened lies outside it. */
  const setOrder = new Map<LocalSetExpr, number>();
  /** Each kept set's {@link OpenValue.outside}. */
  const outsideOf = new Map<LocalSetExpr, readonly LocalSetExpr[]>();
  // Held only while something may ask again: for a set that waits, or was sunk into a value whose
  // own effects are still to be worked out. 🔧 All of them were kept to the end of the function,
  // each with every local of a value up to 256 levels deep: 50 KB a statement at -O4 (the release
  // review of 4.3.0). One asked for after it went is worked out again, so letting go is never wrong.
  const effectsDone = new Map<LocalSetExpr, Effects>();
  /** Whether each set's value may transfer control out of itself, the sets sunk into it included. */
  const mayLeave = new Map<LocalSetExpr, boolean>();
  const effectsOf = (set: LocalSetExpr): Effects => {
    const known = effectsDone.get(set);
    if (known !== undefined) return known;
    // The sets it depends on, first; a set depends only on sets finished before it, so there is
    // no cycle, and a chain of them does not spend the call stack.
    const work: LocalSetExpr[] = [set];
    while (work.length > 0) {
      const s = work[work.length - 1]!;
      if (effectsDone.has(s)) {
        work.pop();
        continue;
      }
      const deps = outsideOf.get(s)!;
      const missing = deps.filter((d) => !effectsDone.has(d));
      if (missing.length > 0) {
        pushAll(work, missing);
        continue;
      }
      const effects = mergeEffects(deepEffects(s.value), shallowEffects(s));
      for (const d of deps) mergeEffects(effects, effectsDone.get(d)!);
      effectsDone.set(s, effects);
      mayLeave.set(
        s,
        effects.branches && (deps.some((d) => mayLeave.get(d)!) || transfersControlFlow(s.value)),
      );
      // A set is read by the one value it was sunk into, and by the values around that one.
      const around = open.filter((v) => v.start <= setOrder.get(s)!);
      for (const d of deps) {
        if (!around.some((v) => setOrder.get(d)! < v.start)) effectsDone.delete(d);
      }
      work.pop();
    }
    return effectsDone.get(set)!;
  };
  // The sets waiting, found by the local their value writes / reads: a node that only touches
  // locals (most of them) asks which waiting sets it conflicts with and goes to those, not
  // through all of them — n sets of n different locals made that n² (20,000 sets: 45 s).
  const writing = new Map<number, Set<number>>();
  const reading = new Map<number, Set<number>>();
  /** The sets waiting whose value may leave them by a branch out of it. */
  const leaving = new Set<number>();
  /** In a `try`, the sets waiting whose value calls: it may leave for a handler. */
  const throwing = new Set<number>();
  const indexOf = (m: Map<number, Set<number>>, local: number) => {
    let at = m.get(local);
    if (at === undefined) m.set(local, at = new Set());
    return at;
  };
  /** The newest set kept, while its effects are not yet worked out (or indexed). */
  let fresh: number | undefined;
  /** Works out and indexes the newest set's effects: before anything compares against them. */
  const flush = () => {
    if (fresh === undefined) return;
    const i = fresh;
    fresh = undefined;
    const s = sinkables.get(i)!;
    const effects = s.effects = effectsOf(s.set);
    for (const x of effects.localsWritten) indexOf(writing, x).add(i);
    for (const x of effects.localsRead) indexOf(reading, x).add(i);
    if (mayLeave.get(s.set)!) leaving.add(i);
    if (tryDepth > 0 && effects.calls) throwing.add(i);
  };
  const drop = (i: number) => {
    const s = sinkables.get(i);
    if (s === undefined) return;
    sinkables.delete(i);
    if (!sunk.has(s.set)) effectsDone.delete(s.set);
    if (i === fresh) {
      fresh = undefined;
      return;
    }
    for (const x of s.effects!.localsWritten) writing.get(x)!.delete(i);
    for (const x of s.effects!.localsRead) reading.get(x)!.delete(i);
    leaving.delete(i);
    throwing.delete(i);
  };
  const keep = (i: number, s: Sinkable) => {
    flush();
    drop(i); // a re-set goes last, as the newest
    sinkables.set(i, s);
    fresh = i;
    if (sinkables.size > MAX_SINKABLES) drop(sinkables.keys().next().value!);
  };
  const clear = () => {
    fresh = undefined;
    for (const s of sinkables.values()) effectsDone.delete(s.set);
    sinkables.clear();
    writing.clear();
    reading.clear();
    leaving.clear();
    throwing.clear();
  };
  /** The locals a handler may read, worked out at the first `try`. */
  let handled: Caught | undefined;
  /** What a throw where the walk is may be seen to have missed ({@link invalidates}). */
  const caughtHere = (): Caught =>
    tryDepth === 0 ? false : handled ??= handlerLocals(fn.body, fn.bodyFrameLabel);
  /** How many `try` / `try_table` the walk is inside (see the call rule in `visit`). */
  let tryDepth = 0;
  const invalidate = (by: Effects) => {
    flush();
    if (_onlyLocals(by)) {
      // A waiting set conflicts with a node that only touches locals when its value writes one the
      // node reads or writes, or reads one the node writes ({@link invalidates}, specialised).
      for (const x of by.localsRead) for (const i of [...(writing.get(x) ?? [])]) drop(i);
      for (const x of by.localsWritten) {
        for (const i of [...(writing.get(x) ?? [])]) drop(i);
        for (const i of [...(reading.get(x) ?? [])]) drop(i);
      }
      // 🔧 A write to ANY local, before a value that may leave: where it goes (a branch's target)
      // that write is not done yet, and was. For a handler, a local it may read.
      if (by.localsWritten.size > 0) { for (const i of [...leaving]) drop(i); }
      if (throwing.size > 0 && writesCaught(by, caughtHere())) {
        for (const i of [...throwing]) drop(i);
      }
      return;
    }
    const caught = caughtHere();
    for (const [i, s] of sinkables) if (invalidates(s.effects!, by, caught)) drop(i);
  };
  /**
   * The most sets waiting to sink at once. Every node of the straight line is checked against all
   * of them, so a run of n sets of n different locals (what SSANoMerge makes of a reused one)
   * was n² (20,000 sets: 45 s). Past the number the OLDEST waits no more: it stays where it is,
   * still correct, only not sunk.
   */
  const MAX_SINKABLES = 1024;

  /**
   * THE BOUND. A sink nests the value under the get's parents, and a chain of sets each read once
   * by the next would build ONE expression as deep as the chain is long (a function of 20,000
   * `x = x * 3 + a - 2;` ran the optimizer out of stack, then out of memory: wasmtk's letter
   * C48, 2026-11-20). So a set is not sunk into a get when the result would pass
   * {@link MAX_NESTING_DEPTH}: it stays where it is. `level` is the level of the node being
   * visited, as the nesting limit counts levels; `open` holds the sets whose value the walk is in,
   * the innermost last, each with the height its value has grown to by the sinks done into it.
   */
  let level = 0;
  const open: OpenValue[] = [];
  /** The nodes the walk has reached so far. */
  let tick = 0;
  const visitSteps = function* (e: Expression): Generator<Expression, void, void> {
    tick++;
    const within = open[open.length - 1];
    if (within !== undefined && slots(typeOf(e)).length > 1) within.multi = true;
    if (e.kind === ExpressionKind.Region) {
      yield* nodeSteps(e);
      return;
    }
    level++;
    if (within !== undefined && level > within.deepest) within.deepest = level;
    if (e.kind === ExpressionKind.LocalSet) open.push(_openValue(level + 1, tick));
    yield* nodeSteps(e);
    if (e.kind === ExpressionKind.LocalSet) _closeValue(open, setOrder);
    level--;
  };
  const nodeSteps = function* (e: Expression): Generator<Expression, void, void> {
    switch (e.kind) {
      case ExpressionKind.If:
        yield e.condition;
        clear();
        yield e.ifTrue;
        clear();
        if (e.ifFalse !== null) yield e.ifFalse;
        clear();
        return;
      case ExpressionKind.Loop:
        clear();
        yield e.body;
        clear();
        return;
      case ExpressionKind.Block:
        for (const c of e.children) yield c;
        // A branch to it may arrive here without what the block set — and a
        // branch names its target by DEPTH as well as by label, so an empty
        // label proves nothing.
        clear();
        return;
      case ExpressionKind.Region:
        for (const c of e.children) yield c;
        return;
      case ExpressionKind.Try:
      case ExpressionKind.TryTable:
        clear();
        tryDepth++;
        // 🔧 Each on its own: a handler runs only after a throw, so a set at the body's end must not sink
        // into it, nor one of a handler's into the next (the release review of 4.3.0: it was lost
        // when nothing threw).
        for (const c of childrenOf(e)) {
          yield c;
          clear();
        }
        tryDepth--;
        return;
    }
    for (const c of childrenOf(e)) yield c;

    if (e.kind === ExpressionKind.LocalGet) {
      const i = requireIndex(e.var, 'local index');
      const s = sinkables.get(i);
      const enclosing = open[open.length - 1];
      // What the get becomes is the value, or a tee around it (one level more).
      const tee = s !== undefined &&
        !(gets.get(i) === 1 && _sameType(typeOf(s.set.value), typeOf(e)));
      const add = s === undefined ? 0 : s.height + (tee ? 1 : 0);
      if (s !== undefined && tee && !allowTee) {
        // Only into the one read, as the value itself: the set stays.
        drop(i);
      } else if (s !== undefined && level + add - 1 > MAX_NESTING_DEPTH) {
        // It would nest past the limit: the set stays, and this get reads it as it stands.
        drop(i);
      } else if (s !== undefined) {
        if (enclosing !== undefined) {
          enclosing.height = Math.max(enclosing.height, level - enclosing.base + add);
        }
        sinks.set(e, s.set);
        sunk.add(s.set);
        if (enclosing !== undefined && setOrder.get(s.set)! < enclosing.start) {
          enclosing.outside.push(s.set);
        } else {
          effectsDone.delete(s.set);
        }
        drop(i);
        // Nothing still waiting needs checking against the value landing here:
        // each was checked against the value's nodes where they stood, and
        // keeps its order relative to it.
        return;
      }
      // 🔧 A read is an effect too: a value that WRITES this local (a tee
      // inside it) may not move past it. Returning before this let one do
      // (the fuzzer's seed 128).
    }
    // A `pop` stops nothing waiting: it emits nothing and has no effect, and what waits is one
    // value that its own instructions push and its get takes, so the stack under it is the
    // same wherever it runs (open-work 31 step 19: a multi-value call's earlier values, standing
    // as bare `pop`s, kept every set before them in place). A value that holds one is not kept.
    if (e.kind === ExpressionKind.Pop) {
      const within = open[open.length - 1];
      if (within !== undefined) within.unknown = true;
      return;
    }
    const own = shallowEffects(e);
    // Every node but a structure, a get and a `pop` comes here: those three have neither an unknown
    // effect nor a `pop` of their own (effects.ts), and a `pop` is marked above.
    if (own.unknown || own.pop) {
      const within = open[open.length - 1];
      if (within !== undefined) within.unknown = true;
    }
    // Stated outright, though {@link invalidates} would agree: every sinkable
    // writes its local, and a branch conflicts with any effect.
    // 🔧 Inside a `try` a CALL is a branch too: it may throw to a catch in this function, which
    // then sees the locals as they were at the call. A set sunk past it (into a tee after the
    // call) was not done yet when the handler read it: `f(1)` returned 0 where the module returns
    // 1, at --simplify-locals, -O2, -O3 and -Oz (code lens pass 3, 2026-10-28; upstream does
    // not move a local write across a throwing call in a try). Outside every `try` a throw leaves
    // the function, and its locals with it, so nothing changes there; nor for a local that no
    // handler reads ({@link handlerLocals}): `invalidate` asks.
    if (own.branches || own.unknown) {
      clear();
    } else {
      invalidate(own);
    }
    if (e.kind === ExpressionKind.LocalSet) {
      const i = requireIndex(e.var, 'local index');
      // Its own value, still open: what the walk learned of it (OpenValue). The sets sunk into it
      // from outside have neither an unknown effect nor a `pop`: they were kept.
      const value = open[open.length - 1]!;
      setOrder.set(e, tick);
      // 🔧 A value that ANOTHER set was sunk into runs that set's value — and,
      // as a tee, its write — wherever this one moves. Its effects are as
      // rewritten, not as read (the fuzzer's seed 128: a tee moved past a get
      // of its local): `effectsOf`.
      // A value that leaves values under its own (a multi-value call) moves only by the stack's
      // rules: {@link _stackSinks}.
      if (!value.unknown && !value.multi) {
        outsideOf.set(e, value.outside);
        const height = Math.max(value.deepest - value.base + 1, value.height);
        keep(i, { set: e, effects: undefined, height });
      }
    }
  };
  // Nesting option 2 (2026-11-30): the walk's steps are generators, run by `visitChild` — the
  // recursive twins for the first levels (speed), the steps on their own stack past them.
  let visitDepth = 0;
  const visitChild = (e: Expression): void => {
    if (visitDepth >= RECURSIVE_LEVELS) {
      const steps: Generator<Expression, void, void>[] = [visitSteps(e)];
      while (steps.length > 0) {
        const step = steps[steps.length - 1]!.next();
        if (step.done) steps.pop();
        else steps.push(visitSteps(step.value));
      }
      return;
    }
    visitDepth++;
    try {
      visitRecursive(e);
    } finally {
      visitDepth--;
    }
  };
  // <recursive-twin simplify-visit> generated by scripts/nesting/twins.ts — do not edit
  const visitRecursive = (e: Expression): void => {
    tick++;
    const within = open[open.length - 1];
    if (within !== undefined && slots(typeOf(e)).length > 1) within.multi = true;
    if (e.kind === ExpressionKind.Region) {
      nodeRecursive(e);
      return;
    }
    level++;
    if (within !== undefined && level > within.deepest) within.deepest = level;
    if (e.kind === ExpressionKind.LocalSet) open.push(_openValue(level + 1, tick));
    nodeRecursive(e);
    if (e.kind === ExpressionKind.LocalSet) _closeValue(open, setOrder);
    level--;
  };
  // </recursive-twin simplify-visit>
  // <recursive-twin simplify-node> generated by scripts/nesting/twins.ts — do not edit
  const nodeRecursive = (e: Expression): void => {
    switch (e.kind) {
      case ExpressionKind.If:
        visitChild(e.condition);
        clear();
        visitChild(e.ifTrue);
        clear();
        if (e.ifFalse !== null) visitChild(e.ifFalse);
        clear();
        return;
      case ExpressionKind.Loop:
        clear();
        visitChild(e.body);
        clear();
        return;
      case ExpressionKind.Block:
        for (const c of e.children) visitChild(c);
        // A branch to it may arrive here without what the block set — and a
        // branch names its target by DEPTH as well as by label, so an empty
        // label proves nothing.
        clear();
        return;
      case ExpressionKind.Region:
        for (const c of e.children) visitChild(c);
        return;
      case ExpressionKind.Try:
      case ExpressionKind.TryTable:
        clear();
        tryDepth++;
        // 🔧 Each on its own: a handler runs only after a throw, so a set at the body's end must not sink
        // into it, nor one of a handler's into the next (the release review of 4.3.0: it was lost
        // when nothing threw).
        for (const c of childrenOf(e)) {
          visitChild(c);
          clear();
        }
        tryDepth--;
        return;
    }
    for (const c of childrenOf(e)) visitChild(c);

    if (e.kind === ExpressionKind.LocalGet) {
      const i = requireIndex(e.var, 'local index');
      const s = sinkables.get(i);
      const enclosing = open[open.length - 1];
      // What the get becomes is the value, or a tee around it (one level more).
      const tee = s !== undefined &&
        !(gets.get(i) === 1 && _sameType(typeOf(s.set.value), typeOf(e)));
      const add = s === undefined ? 0 : s.height + (tee ? 1 : 0);
      if (s !== undefined && tee && !allowTee) {
        // Only into the one read, as the value itself: the set stays.
        drop(i);
      } else if (s !== undefined && level + add - 1 > MAX_NESTING_DEPTH) {
        // It would nest past the limit: the set stays, and this get reads it as it stands.
        drop(i);
      } else if (s !== undefined) {
        if (enclosing !== undefined) {
          enclosing.height = Math.max(enclosing.height, level - enclosing.base + add);
        }
        sinks.set(e, s.set);
        sunk.add(s.set);
        if (enclosing !== undefined && setOrder.get(s.set)! < enclosing.start) {
          enclosing.outside.push(s.set);
        } else {
          effectsDone.delete(s.set);
        }
        drop(i);
        // Nothing still waiting needs checking against the value landing here:
        // each was checked against the value's nodes where they stood, and
        // keeps its order relative to it.
        return;
      }
      // 🔧 A read is an effect too: a value that WRITES this local (a tee
      // inside it) may not move past it. Returning before this let one do
      // (the fuzzer's seed 128).
    }
    // A `pop` stops nothing waiting: it emits nothing and has no effect, and what waits is one
    // value that its own instructions push and its get takes, so the stack under it is the
    // same wherever it runs (open-work 31 step 19: a multi-value call's earlier values, standing
    // as bare `pop`s, kept every set before them in place). A value that holds one is not kept.
    if (e.kind === ExpressionKind.Pop) {
      const within = open[open.length - 1];
      if (within !== undefined) within.unknown = true;
      return;
    }
    const own = shallowEffects(e);
    // Every node but a structure, a get and a `pop` comes here: those three have neither an unknown
    // effect nor a `pop` of their own (effects.ts), and a `pop` is marked above.
    if (own.unknown || own.pop) {
      const within = open[open.length - 1];
      if (within !== undefined) within.unknown = true;
    }
    // Stated outright, though {@link invalidates} would agree: every sinkable
    // writes its local, and a branch conflicts with any effect.
    // 🔧 Inside a `try` a CALL is a branch too: it may throw to a catch in this function, which
    // then sees the locals as they were at the call. A set sunk past it (into a tee after the
    // call) was not done yet when the handler read it: `f(1)` returned 0 where the module returns
    // 1, at --simplify-locals, -O2, -O3 and -Oz (code lens pass 3, 2026-10-28; upstream does
    // not move a local write across a throwing call in a try). Outside every `try` a throw leaves
    // the function, and its locals with it, so nothing changes there; nor for a local that no
    // handler reads ({@link handlerLocals}): `invalidate` asks.
    if (own.branches || own.unknown) {
      clear();
    } else {
      invalidate(own);
    }
    if (e.kind === ExpressionKind.LocalSet) {
      const i = requireIndex(e.var, 'local index');
      // Its own value, still open: what the walk learned of it (OpenValue). The sets sunk into it
      // from outside have neither an unknown effect nor a `pop`: they were kept.
      const value = open[open.length - 1]!;
      setOrder.set(e, tick);
      // 🔧 A value that ANOTHER set was sunk into runs that set's value — and,
      // as a tee, its write — wherever this one moves. Its effects are as
      // rewritten, not as read (the fuzzer's seed 128: a tee moved past a get
      // of its local): `effectsOf`.
      // A value that leaves values under its own (a multi-value call) moves only by the stack's
      // rules: {@link _stackSinks}.
      if (!value.unknown && !value.multi) {
        outsideOf.set(e, value.outside);
        const height = Math.max(value.deepest - value.base + 1, value.height);
        keep(i, { set: e, effects: undefined, height });
      }
    }
  };
  // </recursive-twin simplify-node>
  visitChild(fn.body);
  // The stack's values, only in a round with no other sink: each is checked against the tree as
  // it stands, and a sink above may move what it was checked against.
  const direct = new Set<LocalSetExpr>();
  if (sinks.size === 0) _stackSinks(fn, gets, sinks, sunk, direct, allowTee);
  if (sinks.size === 0) return false;

  // Apply, in evaluation order: a set is rebuilt (its value may hold sinks of
  // its own) before the get it moves to.
  const moved = new Map<LocalSetExpr, Expression>();
  const rebuildSteps = function* (e: Expression): Generator<Expression, Expression, Expression> {
    if (e.kind === ExpressionKind.LocalSet && sunk.has(e)) {
      const value: Expression = yield e.value;
      moved.set(e, value);
      return makeNop();
    }
    if (e.kind === ExpressionKind.LocalGet) {
      const set = sinks.get(e);
      if (set === undefined) return e;
      const value = moved.get(set);
      if (value === undefined) throw new Error('SimplifyLocals: a get before its set');
      // A stack sink: the value as it is (a multi-value call gives its consumer its last value).
      if (direct.has(set)) return value;
      const i = requireIndex(e.var, 'local index');
      const type = typeOf(e);
      // The only read: the value itself, when its type is the local's (a
      // subtype would retype the parent). Else a tee.
      if (gets.get(i) === 1 && _sameType(typeOf(value), type)) return value;
      return makeLocalTee(e.var, value, type as never);
    }
    const out: Expression[] = [];
    for (const c of childrenOf(e, true)) {
      const d: Expression = yield c;
      out.push(d);
    }
    let j = 0;
    const r = mapChildrenShallow(e, () => out[j++]!);
    if (
      (r.kind === ExpressionKind.Block || r.kind === ExpressionKind.Region) &&
      r.children.some((c) => c.kind === ExpressionKind.Nop)
    ) {
      // The sets that went leave no `nop` behind (a pipeline without Vacuum
      // would keep it); `nop`s that were there stay.
      const before = (e as typeof r).children;
      const children = r.children.filter((c, k) =>
        !(c.kind === ExpressionKind.Nop && before[k]!.kind === ExpressionKind.LocalSet)
      );
      return { ...r, children } as Expression;
    }
    return r;
  };
  // The recursive twin for the first levels, the steps on their own stack past them.
  let rebuildDepth = 0;
  const rebuildChild = (e: Expression): Expression => {
    if (rebuildDepth >= RECURSIVE_LEVELS) {
      const steps: Generator<Expression, Expression, Expression>[] = [rebuildSteps(e)];
      let input: Expression | undefined;
      for (;;) {
        const step = steps[steps.length - 1]!.next(input!);
        if (step.done) {
          steps.pop();
          if (steps.length === 0) return step.value;
          input = step.value;
        } else {
          steps.push(rebuildSteps(step.value));
          input = undefined;
        }
      }
    }
    rebuildDepth++;
    try {
      return rebuildRecursive(e);
    } finally {
      rebuildDepth--;
    }
  };
  // <recursive-twin simplify-rebuild> generated by scripts/nesting/twins.ts — do not edit
  const rebuildRecursive = (e: Expression): Expression => {
    if (e.kind === ExpressionKind.LocalSet && sunk.has(e)) {
      const value: Expression = rebuildChild(e.value);
      moved.set(e, value);
      return makeNop();
    }
    if (e.kind === ExpressionKind.LocalGet) {
      const set = sinks.get(e);
      if (set === undefined) return e;
      const value = moved.get(set);
      if (value === undefined) throw new Error('SimplifyLocals: a get before its set');
      // A stack sink: the value as it is (a multi-value call gives its consumer its last value).
      if (direct.has(set)) return value;
      const i = requireIndex(e.var, 'local index');
      const type = typeOf(e);
      // The only read: the value itself, when its type is the local's (a
      // subtype would retype the parent). Else a tee.
      if (gets.get(i) === 1 && _sameType(typeOf(value), type)) return value;
      return makeLocalTee(e.var, value, type as never);
    }
    const out: Expression[] = [];
    for (const c of childrenOf(e, true)) {
      const d: Expression = rebuildChild(c);
      out.push(d);
    }
    let j = 0;
    const r = mapChildrenShallow(e, () => out[j++]!);
    if (
      (r.kind === ExpressionKind.Block || r.kind === ExpressionKind.Region) &&
      r.children.some((c) => c.kind === ExpressionKind.Nop)
    ) {
      // The sets that went leave no `nop` behind (a pipeline without Vacuum
      // would keep it); `nop`s that were there stay.
      const before = (e as typeof r).children;
      const children = r.children.filter((c, k) =>
        !(c.kind === ExpressionKind.Nop && before[k]!.kind === ExpressionKind.LocalSet)
      );
      return { ...r, children } as Expression;
    }
    return r;
  };
  // </recursive-twin simplify-rebuild>
  fn.body = rebuildChild(fn.body) as typeof fn.body;
  return true;
}

/** Holds control flow of its own — a value that never moves. */
function _hasStructure(e: Expression): boolean {
  let found = false;
  walkExpression(e, (x) => {
    if (_hasStructureKind(x)) found = true;
  });
  return found;
}

function _sameType(a: unknown, b: unknown): boolean {
  return a === b || structuralJson(a) === structuralJson(b);
}

/** Holds a node that leaves more than one value (a multi-value call): the rest stay under. */
function _leavesValues(e: Expression): boolean {
  let found = false;
  walkExpression(e, (x) => {
    if (slots(typeOf(x)).length > 1) found = true;
  });
  return found;
}

/**
 * Locals known to hold one value, along straight-line code (upstream's EquivalentSets): after
 * `local.set $x (local.get $y)`, until either is written or the code merges, a read of either
 * reads the same value.
 */
class EquivalentLocals {
  private readonly classes = new Map<number, Set<number>>();

  /** `x` holds a value of its own now. */
  reset(x: number): void {
    const s = this.classes.get(x);
    if (s === undefined) return;
    s.delete(x);
    this.classes.delete(x);
  }

  /** `x` now holds what `y` holds. */
  add(x: number, y: number): void {
    this.reset(x);
    let s = this.classes.get(y);
    if (s === undefined) this.classes.set(y, s = new Set([y]));
    s.add(x);
    this.classes.set(x, s);
  }

  /** Whether `x` and `y` hold one value. */
  check(x: number, y: number): boolean {
    return x === y || this.classes.get(x)?.has(y) === true;
  }

  /** The locals holding what `x` holds, itself included; `undefined` when none but it. */
  of(x: number): ReadonlySet<number> | undefined {
    return this.classes.get(x);
  }

  clear(): void {
    this.classes.clear();
  }
}

/**
 * Upstream SimplifyLocals' late EquivalentOptimizer (open-work 31, step 45): along straight-line
 * code, a read of a local that holds the same value as another (a copy, `local.set $x
 * (local.get $y)`, and neither written since) reads whichever of them has more reads in the
 * function, so the other may lose its last; and a copy into a local that already holds the value
 * goes (a tee, for its value). The sinking then makes the copy a `local.tee` at its first read:
 *
 * ```
 * (local.set $4 (local.get $7)) … (local.get $7) … (local.get $7)
 *   → … (local.tee $4 (local.get $7)) … (local.get $4)
 * ```
 *
 * The code merges, and what is known is cleared, where upstream's LinearExecutionWalker clears
 * it: entering a loop, around an `if`'s arms and a `try`'s parts, at the end of a block a branch
 * may target, and after a branch. True if anything changed.
 */
function _equivalentRound(fn: WasmFunction): boolean {
  const count: number[] = fn.locals.map(() => 0);
  walkExpression(fn.body, (e) => {
    if (e.kind === ExpressionKind.LocalGet) count[requireIndex(e.var, 'local index')]!++;
  });
  const typeKey = fn.locals.map((l) => structuralJson(l.type));
  const known = new EquivalentLocals();
  /** A read → the local it reads instead. */
  const canon = new Map<Expression, number>();
  /** Copies into a local that already holds the value: a set goes, a tee becomes its value. */
  const removed = new Set<Expression>();
  const indexOf = (get: Expression): number =>
    canon.get(get) ?? requireIndex((get as LocalGetExpr).var, 'local index');

  type Task = { enter: Expression } | { exit: Expression } | { clear: true };
  const tasks: Task[] = [{ enter: fn.body }];
  const CLEAR: Task = { clear: true };
  while (tasks.length > 0) {
    const t = tasks.pop()!;
    if ('clear' in t) {
      known.clear();
      continue;
    }
    if ('enter' in t) {
      const e = t.enter;
      const later: Task[] = [];
      switch (e.kind) {
        case ExpressionKind.If:
          later.push({ enter: e.condition }, CLEAR, { enter: e.ifTrue }, CLEAR);
          if (e.ifFalse !== null) later.push({ enter: e.ifFalse }, CLEAR);
          break;
        case ExpressionKind.Loop:
          later.push(CLEAR, { enter: e.body }, CLEAR);
          break;
        case ExpressionKind.Block:
          for (const c of e.children) later.push({ enter: c });
          if (e.label !== '') later.push(CLEAR);
          break;
        case ExpressionKind.Region:
          for (const c of e.children) later.push({ enter: c });
          break;
        case ExpressionKind.Try:
        case ExpressionKind.TryTable:
          later.push(CLEAR);
          for (const c of childrenOf(e)) later.push({ enter: c }, CLEAR);
          break;
        default:
          for (const c of childrenOf(e)) later.push({ enter: c });
          later.push({ exit: e });
      }
      for (let i = later.length - 1; i >= 0; i--) tasks.push(later[i]!);
      continue;
    }
    const e = t.exit;
    if (e.kind === ExpressionKind.LocalGet) {
      const i = requireIndex(e.var, 'local index');
      const same = known.of(i);
      if (same !== undefined) {
        // Upstream's rule: the most read, not counting this read, and only when it is more read.
        const reads = (k: number) => count[k]! - (k === i ? 1 : 0);
        let best = i;
        for (const k of same) {
          if (k !== best && reads(k) > reads(best) && typeKey[k] === typeKey[i]) best = k;
        }
        if (best !== i) {
          canon.set(e, best);
          count[best]!++;
          count[i]!--;
        }
      }
    } else if (e.kind === ExpressionKind.LocalSet || e.kind === ExpressionKind.LocalTee) {
      const x = requireIndex(e.var, 'local index');
      let v: Expression = e.value;
      while (v.kind === ExpressionKind.LocalTee) v = v.value;
      if (v.kind === ExpressionKind.LocalGet) {
        const y = indexOf(v);
        if (known.check(x, y)) {
          // Already there: a plain copy of a read goes, and its read with it; a tee is its value.
          if (e.kind === ExpressionKind.LocalTee) removed.add(e);
          else if (e.value === v) {
            removed.add(e);
            count[y]!--;
          }
        } else {
          known.add(x, y);
        }
      } else {
        known.reset(x);
      }
    }
    if (shallowEffects(e).branches) known.clear();
  }
  if (canon.size === 0 && removed.size === 0) return false;

  // Rebuilt bottom-up, each node looked up as it WAS, on an explicit stack (nesting option 2).
  type Frame = { e: Expression; kids: Expression[]; out: Expression[] };
  const frame = (e: Expression): Frame => ({ e, kids: childrenOf(e, true), out: [] });
  const stack: Frame[] = [frame(fn.body)];
  let body: Expression | undefined;
  while (body === undefined) {
    const top = stack[stack.length - 1]!;
    if (top.out.length < top.kids.length) {
      const c = top.kids[top.out.length]!;
      if (removed.has(c) && c.kind === ExpressionKind.LocalSet) top.out.push(makeNop());
      else stack.push(frame(c));
      continue;
    }
    stack.pop();
    const to = canon.get(top.e);
    let r: Expression;
    if (to !== undefined) r = makeLocalGet(varIndex(to), fn.locals[to]!.type as ValueType);
    else if (removed.has(top.e)) r = top.out[0]!;
    else {
      let j = 0;
      r = mapChildrenShallow(top.e, () => top.out[j++]!);
    }
    const parent = stack[stack.length - 1];
    if (parent === undefined) body = r;
    else parent.out.push(r);
  }
  fn.body = body as typeof fn.body;
  return true;
}

/** How many statements past its set a stack sink looks for the get. */
const STACK_REACH = 32;

/**
 * Sinks of the values the wasm STACK holds (open-work 31, step 19): a set whose value is a `pop`,
 * or a multi-value call (which leaves its first values under its last), into the one get of its
 * local. The walk above never moves either: where such a value stands decides which stack values
 * it finds, or leaves. This moves one only where nothing it finds changes:
 *
 * - the get is in a LATER statement of the same list, and the statements between leave the stack
 *   as they found it: no `pop`, no value left, no branch, no multi-value node, nothing touching
 *   the local, and (for a call) nothing its effects may not change places with;
 * - in its own statement, nothing is EMITTED before the get: only `pop`s come before it in
 *   evaluation order, and no construct (`block`, `if`, …) stands on the way down.
 *
 * So the binary runs the same instructions on the same stack, without the `local.set` and the
 * `local.get`: a multi-value call's last value goes straight to its consumer and its first ones
 * wait under it, where the `pop`s take them. Upstream reaches the same code through its tuple
 * locals (divergence SL1). Measured with the bare-`pop` rule in the walk: corpus -Oz 810,645 →
 * 809,312 (−1,333; -O2 −1,329, -O3 −1,943, -Os −1,345), the six unchanged (no multi-value calls).
 *
 * 🔧 Before this the walk sank a multi-value call like any value, into a get with a value before
 * it, where its first values went OVER that value: valid, and wrong (`simplify_locals_stack.test.ts`,
 * "a call whose get follows another value"; only hand-written stack code makes the shape).
 */
function _stackSinks(
  fn: WasmFunction,
  gets: ReadonlyMap<number, number>,
  sinks: Map<LocalGetExpr, LocalSetExpr>,
  sunk: Set<LocalSetExpr>,
  direct: Set<LocalSetExpr>,
  allowTee = true,
): void {
  const lists: Expression[][] = [];
  const seen = new Set<Expression>();
  let shared = false;
  // A `try` anywhere: a call may throw to a handler that reads a local, so a write may not be
  // delayed past one — the sinks into a local read elsewhere too are not tried (the walk's
  // `tryDepth` rule, more simply).
  walkExpression(fn.body, (e) => {
    if (seen.has(e)) shared = true;
    seen.add(e);
    if (e.kind === ExpressionKind.Block || e.kind === ExpressionKind.Region) lists.push(e.children);
  });
  const caught = hasTry(fn.body);
  // An edit by node identity needs a tree, not a graph.
  if (shared) return;
  // Windows only for the locals a stack value is set to: the rest never ask.
  const wanted = new Set<number>();
  for (const list of lists) {
    for (const e of list) {
      if (
        e.kind === ExpressionKind.LocalSet &&
        (e.value.kind === ExpressionKind.Pop || slots(typeOf(e.value)).length > 1)
      ) wanted.add(requireIndex(e.var, 'local index'));
    }
  }
  if (wanted.size === 0) return;
  const reads = _readsOf(fn, lists, gets, wanted);
  for (const list of lists) {
    // 🔧 One sink per stretch of a list per round: each is checked against the statements as
    // they stand, and a sink moves code within its stretch (from its set to the statement it
    // lands in). A second that starts inside that stretch was checked against code the first
    // moves: a `pop` sunk as a tee into a call's argument, and in the same round that call moved
    // past two reads by a pair sink, read one of them instead (38_MathHyperbolic at -O3, the
    // direct-behaviour gate, step 20). The next round sees the moved code. (A narrower fence,
    // only around the sinks that move a call, measured the same: corpus -Oz 809,018 both.)
    let fence = -1;
    for (let at = 0; at < list.length; at++) {
      if (at <= fence) continue;
      const set = list[at]!;
      if (set.kind !== ExpressionKind.LocalSet) continue;
      const value = set.value;
      const multi = value.kind !== ExpressionKind.Pop && slots(typeOf(value)).length > 1;
      if (value.kind !== ExpressionKind.Pop && !multi) continue;
      const i = requireIndex(set.var, 'local index');
      const read = reads(set);
      // A `pop` goes into the first get, as a tee when others read it; a multi-value call
      // cannot be a tee's value, so only into its one reader.
      if (multi && read.count !== 1) continue;
      if (!allowTee && read.count !== 1) continue;
      if (caught && !read.exact && read.count !== 1) continue;
      if (multi) {
        const landed = _pairSink(list, at, reads, sinks, sunk, direct, caught);
        if (landed >= 0) {
          fence = landed;
          continue;
        }
      }
      let effects: Effects | undefined;
      if (multi) {
        effects = deepEffects(value);
        if (effects.pop || effects.branches || effects.unknown || _hasStructure(value)) continue;
      }
      const gives = multi ? slots(typeOf(value)).at(-1) : typeOf(value);
      const isGet = (x: Expression) =>
        x.kind === ExpressionKind.LocalGet && requireIndex(x.var, 'local index') === i;
      for (let k = at + 1; k < list.length && k <= at + STACK_REACH; k++) {
        const s = list[k]!;
        if (sunk.has(s as LocalSetExpr)) break;
        // A bare `pop` emits nothing: a multi-value producer's earlier value, standing before it
        // in its list (`(pop) (call $two …)` at a function's end).
        if (s.kind === ExpressionKind.Pop) continue;
        const path = _pathTo(s, isGet);
        if (path !== undefined) {
          const get = path[path.length - 1] as LocalGetExpr;
          if (_sameType(gives, typeOf(get)) && _firstEmitted(path)) {
            sinks.set(get, set);
            sunk.add(set);
            // Its only reader: the value itself, no tee (the get's type is the pop's).
            if (multi || read.count === 1) direct.add(set);
            fence = k;
          }
          break;
        }
        if (typeOf(s) !== None) break;
        const between = deepEffects(s);
        if (
          between.pop || between.branches || between.unknown || between.localsRead.has(i) ||
          between.localsWritten.has(i) || _leavesValues(s) ||
          (effects !== undefined && invalidates(effects, between, caught))
        ) break;
      }
    }
  }
}

/**
 * A two-value call whose values are read TOGETHER (open-work 31 step 20): `(local.set $l (call))
 * (local.set $f (pop))`, then, later, a consumer whose operands run `… (local.get $f) (local.get
 * $l) …` — each local read there only. The call moves to the second get and the `pop` to the
 * first, `(… (pop) (call) …)`: the shape the reader makes of `…; call; consumer`, with no local
 * at all. The call now runs after what stood between and what the consumer evaluates before the
 * pair, so all of it must be able to change places with the call ({@link invalidates}), branch
 * nowhere, hold no `pop` and leave no extra value, and nothing on the way down is a construct.
 * Upstream gets `…; call; local.set $l; local.get $l; consumer` here, two more instructions.
 * Returns the index of the statement it lands in, or -1.
 */
function _pairSink(
  list: readonly Expression[],
  at: number,
  reads: (set: LocalSetExpr) => Reads,
  sinks: Map<LocalGetExpr, LocalSetExpr>,
  sunk: Set<LocalSetExpr>,
  direct: Set<LocalSetExpr>,
  caught: boolean,
): number {
  const last = list[at] as LocalSetExpr;
  const first = list[at + 1];
  const results = slots(typeOf(last.value));
  if (
    results.length !== 2 || first?.kind !== ExpressionKind.LocalSet ||
    first.value.kind !== ExpressionKind.Pop
  ) return -1;
  const l = requireIndex(last.var, 'local index');
  const f = requireIndex(first.var, 'local index');
  // Each value has one reader (the pair's gets, found below).
  if (l === f || reads(last).count !== 1 || reads(first).count !== 1) return -1;
  const effects = deepEffects(last.value);
  if (effects.pop || effects.branches || effects.unknown || _hasStructure(last.value)) {
    return -1;
  }
  /** Code the call moves past: it leaves the stack alone and may change places with the call. */
  const quiet = (e: Expression) => {
    const by = deepEffects(e);
    return !(by.pop || by.branches || by.unknown || by.localsRead.has(l) || by.localsRead.has(f) ||
      by.localsWritten.has(l) || by.localsWritten.has(f) || _leavesValues(e) ||
      invalidates(effects, by, caught));
  };
  const isFirst = (x: Expression) =>
    x.kind === ExpressionKind.LocalGet && requireIndex(x.var, 'local index') === f;
  for (let k = at + 2; k < list.length && k <= at + STACK_REACH; k++) {
    const s = list[k]!;
    if (sunk.has(s as LocalSetExpr)) return -1;
    const path = _pathTo(s, isFirst);
    if (path === undefined) {
      if (typeOf(s) !== None || !quiet(s)) return -1;
      continue;
    }
    const getF = path[path.length - 1] as LocalGetExpr;
    const parent = path[path.length - 2];
    if (parent === undefined) return -1;
    const operands = operandsInOrder(parent);
    const getL = operands[operands.indexOf(getF) + 1];
    if (
      getL?.kind !== ExpressionKind.LocalGet || requireIndex(getL.var, 'local index') !== l ||
      !_sameType(results[0], typeOf(getF)) || !_sameType(results[1], typeOf(getL))
    ) return -1;
    // Down the path: no construct, and what runs before each step lets the call pass.
    for (let d = 0; d + 1 < path.length; d++) {
      const node = path[d]!;
      if (_hasStructureKind(node)) return -1;
      const ops = operandsInOrder(node);
      const step = ops.indexOf(path[d + 1]!);
      if (step < 0) return -1;
      for (let o = 0; o < step; o++) if (!quiet(ops[o]!)) return -1;
    }
    sinks.set(getF, first);
    sinks.set(getL, last);
    sunk.add(first);
    sunk.add(last);
    direct.add(first);
    direct.add(last);
    return k;
  }
  return -1;
}

/** How many gets read a set's value; `exact` when counted in its window, not the function. */
interface Reads {
  count: number;
  exact: boolean;
}

/** How far a set's window reaches before the set counts as read anywhere. */
const WINDOW_REACH = 64;

/**
 * Who reads each set's value, for the locals a function REUSES (step 20: coalescing gives one
 * local to many short-lived values, so a local read four times may hold four values read once
 * each). A set standing as a statement opens a WINDOW: the statements after it in its list, up
 * to and including the next statement that is a set of the same local (its value is read before
 * it writes), with no branch and no other write of the local inside; at the function body's end
 * the window may stay open. When every get of a local lies in some window, each get reads the
 * set whose window holds it, and only that one: a set's readers are its window's gets. Otherwise
 * (a get before any set, in a loop that reaches back, in a handler, after a branch) the count is
 * the local's gets in the whole function, as before.
 */
function _readsOf(
  fn: WasmFunction,
  lists: readonly Expression[][],
  gets: ReadonlyMap<number, number>,
  wanted: ReadonlySet<number>,
): (set: LocalSetExpr) => Reads {
  const inWindows = new Map<LocalSetExpr, number>();
  const covered = new Map<number, number>();
  const broken = new Set<number>();
  for (const list of lists) {
    for (let at = 0; at < list.length; at++) {
      const set = list[at]!;
      if (set.kind !== ExpressionKind.LocalSet) continue;
      const x = requireIndex(set.var, 'local index');
      if (!wanted.has(x) || broken.has(x)) continue;
      let n = 0;
      let closed = false;
      let ok = true;
      for (let k = at + 1; k < list.length; k++) {
        if (k > at + WINDOW_REACH) {
          ok = false;
          break;
        }
        const s = list[k]!;
        const by = deepEffects(s);
        if (by.branches || by.unknown) {
          ok = false;
          break;
        }
        walkExpression(s, (g) => {
          if (g.kind === ExpressionKind.LocalGet && requireIndex(g.var, 'local index') === x) n++;
        });
        if (s.kind === ExpressionKind.LocalSet && requireIndex(s.var, 'local index') === x) {
          // Its own value may write the local too (a tee): then it is not a clean end.
          if (deepEffects(s.value).localsWritten.has(x)) ok = false;
          closed = true;
          break;
        }
        if (by.localsWritten.has(x)) {
          ok = false;
          break;
        }
      }
      if (!ok || (!closed && list !== fn.body.children)) {
        broken.add(x);
        continue;
      }
      inWindows.set(set, n);
      covered.set(x, (covered.get(x) ?? 0) + n);
    }
  }
  return (set) => {
    const x = requireIndex(set.var, 'local index');
    const n = inWindows.get(set);
    if (n !== undefined && !broken.has(x) && covered.get(x) === (gets.get(x) ?? 0)) {
      return { count: n, exact: true };
    }
    return { count: gets.get(x) ?? 0, exact: false };
  };
}

/**
 * The nodes from `root` down to the first node that is `target` in `visitChildren`' order, both
 * included; undefined when there is none. (That order is evaluation order but for a branch's
 * condition, which it visits first: {@link _firstEmitted} refuses the path through one then.)
 */
function _pathTo(root: Expression, target: (e: Expression) => boolean): Expression[] | undefined {
  const parent = new Map<Expression, Expression>();
  const todo = [root];
  while (todo.length > 0) {
    const e = todo.pop()!;
    if (target(e)) {
      const path = [e];
      for (let x = e; x !== root;) path.push(x = parent.get(x)!);
      return path.reverse();
    }
    const kids: Expression[] = [];
    visitChildren(e, (c) => {
      parent.set(c, e);
      kids.push(c);
    });
    for (let c = kids.length - 1; c >= 0; c--) todo.push(kids[c]!);
  }
  return undefined;
}

/** Nothing on `path` is a construct, and only `pop`s run before each step down it. */
function _firstEmitted(path: readonly Expression[]): boolean {
  for (let k = 0; k + 1 < path.length; k++) {
    const parent = path[k]!;
    if (_hasStructureKind(parent)) return false;
    const operands = operandsInOrder(parent);
    const at = operands.indexOf(path[k + 1]!);
    if (at < 0) return false;
    for (let o = 0; o < at; o++) if (operands[o]!.kind !== ExpressionKind.Pop) return false;
  }
  return true;
}

/** A construct: a node with instructions of its own. */
function _hasStructureKind(e: Expression): boolean {
  switch (e.kind) {
    case ExpressionKind.Block:
    case ExpressionKind.Loop:
    case ExpressionKind.If:
    case ExpressionKind.Try:
    case ExpressionKind.TryTable:
    case ExpressionKind.Region:
      return true;
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// Block result values from sets (open-work 31, upstream's optimizeBlockReturn)
// ---------------------------------------------------------------------------

/** `e` is `local.set` (not a tee) whose value is a real value: the index, else undefined. */
function _setIndex(e: Expression | undefined): number | undefined {
  if (e?.kind !== ExpressionKind.LocalSet || typeOf(e.value) === Unreachable) return undefined;
  return requireIndex(e.var, 'local index');
}

/**
 * Sets at every way out of a block, of one local, become the block's RESULT, set once:
 *
 *     (block $b …(local.set $x a) (br $b)… …(local.set $x c))
 *  →  (local.set $x (block $b (result T) …(br $b a)… …c))
 *
 * `T` is the local's declared type. Every branch to the block must be a value-less `br` or
 * `br_if` standing in a list (any other branch to it, or a label declared twice, stops it). At
 * each, and at the block's end, a set of the local must be sinkable: later in its list only
 * statements it may change places with (`_armSinkables`; a `br_if`'s condition too). Of the
 * locals set at all of them, the lowest index (upstream's ordered map). Each value moves to its
 * way out: a `br`'s value; a `br_if`'s, as a tee, the branch dropped, as it still falls
 * through; the end's, the block's result. One `local.set` per way out but one goes. True when
 * something changed. Upstream's `optimizeBlockReturn` (step 58, which added the sinkables and
 * `br_if`; before it, only a set right before a plain `br` and as the last statement). Kept
 * from before, beyond upstream: a block that never falls through, when every way out is a
 * plain `br`, takes the sets at its ways alone (upstream's sinkables are empty there; held to
 * upstream, the six −51 where this gives −75, step 58).
 */
function _structureRound(fn: WasmFunction): boolean {
  // One walk indexes the function: the value-less `br`s and `br_if`s in a list, and every label
  // reference.
  const seen = new Set<Expression>();
  const declared = new Map<string, number>();
  const refs = new Map<string, number>();
  const ways = new Map<string, Array<{ list: Expression[]; at: number }>>();
  let shared = false;
  const ref = (l: string) => refs.set(l, (refs.get(l) ?? 0) + 1);
  walkExpression(fn.body, (e) => {
    if (seen.has(e)) shared = true;
    seen.add(e);
    switch (e.kind) {
      case ExpressionKind.Block:
      case ExpressionKind.Loop:
      case ExpressionKind.If:
      case ExpressionKind.Try:
      case ExpressionKind.TryTable:
        if (e.label !== '') declared.set(e.label, (declared.get(e.label) ?? 0) + 1);
        break;
    }
    for (const l of branchTargetList(e)) ref(l);
    if (e.kind !== ExpressionKind.Block && e.kind !== ExpressionKind.Region) return;
    e.children.forEach((c, at) => {
      if (c.kind !== ExpressionKind.Break || c.values.length !== 0) return;
      const l = labelName(c.target);
      ways.set(l, [...(ways.get(l) ?? []), { list: e.children, at }]);
    });
  });
  // An edit by node identity needs a tree, not a graph.
  if (shared) return false;

  const typeOfLocal = (i: number) => fn.locals[i]?.type;
  const caught = hasTry(fn.body);

  // The sets that may move to a way out: the sinkables before it in its list, and for a
  // `br_if` past its condition too (upstream notes the branch after its condition is visited).
  const atWay = (w: { list: Expression[]; at: number }): Map<number, number> => {
    const out = _armSinkables(w.list.slice(0, w.at), caught);
    const condition = (w.list[w.at] as BreakExpr).condition;
    if (condition === undefined) return out;
    const by = deepEffects(condition);
    for (const [i, at] of out) {
      if (
        by.localsRead.has(i) || by.localsWritten.has(i) || by.pop ||
        invalidates(deepEffects(w.list[at]!), by, caught)
      ) out.delete(i);
    }
    return out;
  };

  // The blocks: each whose every way out sets one local. Nested ones fold in the same round:
  // no set passes a branch (`invalidates`), so a set belongs to one way out of one block only,
  // and the rebuild below recurses through both.
  const chosen = new Map<
    Expression,
    { t: ValueType; label: string; set: LocalSetExpr; end: LocalSetExpr | undefined }
  >();
  const removed = new Set<Expression>();
  const brs = new Map<Expression, LocalSetExpr>();
  walkExpression(fn.body, (e) => {
    if (
      e.kind !== ExpressionKind.Block || e.label === '' || e.type !== None ||
      blockParamsOf(e) !== undefined || declared.get(e.label) !== 1
    ) return;
    const into = ways.get(e.label) ?? [];
    if (into.length === 0 || refs.get(e.label) !== into.length) return;
    // The fall-through sets the local too — or there is none: the last statement never falls
    // through (often the block's own last `br`, one of the ways above). Without one, only plain
    // `br`s: a `br_if`'s tee already writes the local the block's set would write again, and
    // when that set is later found dead, its dropped block keeps the tee (MergeBlocks takes no
    // value with side effects out of a branch): zig-debug +222 bytes on the six (step 58).
    const last = e.children[e.children.length - 1];
    const fallsThrough = last !== undefined && !neverFallsThrough(last);
    const conditional = (w: { list: Expression[]; at: number }) =>
      (w.list[w.at] as BreakExpr).condition !== undefined;
    if (!fallsThrough && into.some(conditional)) return;
    const atEnd = fallsThrough ? _armSinkables(e.children, caught) : undefined;
    const atWays = into.map(atWay);
    // Of the locals set at every way out, the lowest index, as upstream's ordered map gives.
    const i = _lowest(
      [...(atEnd ?? atWays[0]!).keys()].filter((k) =>
        atWays.every((m) => m.has(k)) && typeOfLocal(k) !== undefined
      ),
    );
    if (i === undefined) return;
    const sets = into.map((w, n) => w.list[atWays[n]!.get(i)!] as LocalSetExpr);
    const end = atEnd === undefined ? undefined : e.children[atEnd.get(i)!] as LocalSetExpr;
    if ([...sets, ...(end === undefined ? [] : [end])].some((s) => removed.has(s))) return;
    chosen.set(e, { t: typeOfLocal(i)!, label: e.label, set: end ?? sets[0]!, end });
    into.forEach((w, n) => {
      removed.add(sets[n]!);
      brs.set(w.list[w.at]!, sets[n]!);
    });
    if (end !== undefined) removed.add(end);
  });
  if (chosen.size === 0) return false;
  // Top-down over the ORIGINAL nodes, which the index above names.
  const rebuild = deepFn<Expression, Expression>((e, of) => {
    const set = brs.get(e);
    if (set !== undefined) {
      const br = e as BreakExpr;
      const label = labelName(br.target);
      if (br.condition === undefined) return makeBreak(label, undefined, [of(set.value)]);
      // A `br_if` still falls through: the local is written on both paths, by a tee.
      const t = typeOfLocal(requireIndex(set.var, 'local index'))!;
      const value = makeLocalTee(set.var, of(set.value), t);
      return makeDrop(makeBreak(label, of(br.condition), [value]));
    }
    if (e.kind !== ExpressionKind.Block && e.kind !== ExpressionKind.Region) {
      return mapChildrenShallow(e, of);
    }
    const children = e.children.filter((c) => !removed.has(c)).map((c) => of(c));
    const block = chosen.get(e);
    if (block === undefined) return { ...e, children } as Expression;
    const body = block.end === undefined ? children : [...children, of(block.end.value)];
    return makeLocalSet(block.set.var, makeBlock(body, block.label, block.t));
  }, (e) => e);
  fn.body = rebuild(fn.body) as typeof fn.body;
  return true;
}

/** The labels `e` itself names as a branch target (not its operands'). */
function branchTargetList(e: Expression): string[] {
  switch (e.kind) {
    case ExpressionKind.Break:
    case ExpressionKind.BrOn:
    case ExpressionKind.Rethrow:
      return [labelName(e.target)];
    case ExpressionKind.Switch:
      return [...e.targets, e.defaultTarget].map(labelName);
    case ExpressionKind.TryTable:
      return e.catches.map((c) => labelName(c.target));
    case ExpressionKind.Try:
      return e.delegate === undefined ? [] : [labelName(e.delegate)];
    default:
      return [];
  }
}

/** Levels the recursive twins walk before the steps take over. */
const RECURSIVE_LEVELS = 200;

/**
 * A node's direct children: in `visitChildren`' order, or (`mapped`) in `mapChildrenShallow`'s,
 * the order a rebuild hands them back in.
 */
function childrenOf(e: Expression, mapped = false): Expression[] {
  const kids: Expression[] = [];
  if (mapped) {
    mapChildrenShallow(e, (c) => {
      kids.push(c);
      return c;
    });
  } else visitChildren(e, (c) => kids.push(c));
  return kids;
}

/**
 * Sets of one local ending an `if`'s arms become the `if`'s RESULT, set once (open-work 31 step
 * 52, upstream's `optimizeIfElseReturn`):
 *
 *     (if c (then …(local.set $x a)) (else …(local.set $x b)))  →  (local.set $x (if c (then … a) (else … b)))
 *
 * An arm that never falls through gives nothing and needs nothing: the other's set alone moves.
 * An `if` without an `else` gets one that reads the local (`optimizeIfReturn`, which upstream calls
 * speculative: RemoveUnusedBrs' `optimizeSetIf` undoes it when nothing comes of it), only for a
 * local a read before any write may hold (a defaultable type).
 *
 * A set need not end its arm: one whose value may move to the end does, past statements that push
 * nothing, neither read nor write the local, and may change places with it (upstream's sinkables).
 * Of several, the lowest local index, as upstream's ordered map gives.
 */
function _ifRound(fn: WasmFunction): boolean {
  let changed = false;
  const caught = hasTry(fn.body);
  fn.body = mapExpression(fn.body, (e) => {
    if (e.kind !== ExpressionKind.If || e.type !== None || blockParamsOf(e) !== undefined) return e;
    if (
      typeOf(e.condition) === Unreachable || branchTargets(e.ifTrue).has(e.label) ||
      (e.ifFalse !== null && branchTargets(e.ifFalse).has(e.label))
    ) return e;
    const t = e.ifTrue.children;
    const f = e.ifFalse?.children;
    const inT = _armSinkables(t, caught);
    let i: number | undefined;
    if (f === undefined) {
      if (_ends(t)) return e;
      i = _lowest(inT.keys());
      const type = i === undefined ? undefined : fn.locals[i]?.type;
      if (type === undefined || !_defaultable(type)) return e;
    } else {
      const inF = _armSinkables(f, caught);
      if (_ends(t)) i = _ends(f) ? undefined : _lowest(inF.keys());
      else if (_ends(f)) i = _lowest(inT.keys());
      else i = _lowest([...inT.keys()].filter((k) => inF.has(k)));
    }
    const type = i === undefined ? undefined : fn.locals[i]?.type as ValueType | undefined;
    if (i === undefined || type === undefined) return e;
    type Arm = typeof e.ifTrue;
    const arm = (list: readonly Expression[], region: Arm, at: number | undefined): Arm => {
      if (at === undefined) return region;
      const set = list[at] as LocalSetExpr;
      return {
        ...region,
        type,
        children: [...list.slice(0, at), ...list.slice(at + 1), set.value],
      };
    };
    const atT = _ends(t) ? undefined : inT.get(i);
    const atF = f === undefined || _ends(f) ? undefined : _armSinkables(f, caught).get(i);
    const target = ((atT !== undefined ? t[atT] : f![atF!]) as LocalSetExpr).var;
    changed = true;
    return makeLocalSet(target, {
      ...e,
      type,
      ifTrue: arm(t, e.ifTrue, atT),
      ifFalse: f === undefined
        ? makeRegion([makeLocalGet(target, type)], type)
        : arm(f, e.ifFalse!, atF),
    } as Expression);
  });
  return changed;
}

/** An arm that never falls through: it gives the `if` no value and needs none. */
function _ends(list: readonly Expression[]): boolean {
  const last = list[list.length - 1];
  return last !== undefined && (neverFallsThrough(last) || typeOf(last) === Unreachable);
}

/** The lowest of some local indices. */
function _lowest(indices: Iterable<number>): number | undefined {
  let low: number | undefined;
  for (const i of indices) if (low === undefined || i < low) low = i;
  return low;
}

/** A local a read before any write may hold: not a non-nullable reference. */
function _defaultable(t: ValueType): boolean {
  return typeof t !== 'object' || (t as { nullable?: boolean }).nullable === true;
}

/**
 * The sets in an arm's list whose value may move to its end, by local: each statement after the
 * set pushes nothing, neither reads nor writes the local, and may change places with it.
 */
function _armSinkables(list: readonly Expression[], caught: boolean): Map<number, number> {
  const out = new Map<number, number>();
  for (let at = list.length - 1; at >= 0; at--) {
    const i = _setIndex(list[at]);
    if (i === undefined || out.has(i)) continue;
    const set = list[at] as LocalSetExpr;
    const effects = deepEffects(set);
    if (effects.pop || effects.unknown || _leavesValues(set.value)) continue;
    let ok = true;
    for (let k = at + 1; k < list.length && ok; k++) {
      const s = list[k]!;
      const by = deepEffects(s);
      ok = typeOf(s) === None && !by.localsRead.has(i) && !by.localsWritten.has(i) &&
        !by.pop && !invalidates(effects, by, caught);
    }
    if (ok) out.set(i, at);
  }
  return out;
}

/**
 * Closes the innermost set's value: its grown height reaches the set whose value holds it (a set
 * inside a block that is itself a value — open-work 31 step 53, values with control flow sink).
 */
function _closeValue(open: OpenValue[], setOrder: ReadonlyMap<LocalSetExpr, number>): void {
  const inner = open.pop()!;
  const outer = open[open.length - 1];
  if (outer === undefined) return;
  if (inner.height > 0) {
    outer.height = Math.max(outer.height, inner.base - outer.base + inner.height);
  }
  // The inner value lies in the outer one: what the walk learned of it holds there too, but a set
  // sunk into it from inside the outer value is inside the outer value.
  if (inner.deepest > outer.deepest) outer.deepest = inner.deepest;
  outer.unknown ||= inner.unknown;
  outer.multi ||= inner.multi;
  for (const s of inner.outside) if (setOrder.get(s)! < outer.start) outer.outside.push(s);
}

/** A value the walk enters: its root at `base`, after `start` nodes. */
function _openValue(base: number, start: number): OpenValue {
  return {
    base,
    height: 0,
    deepest: base - 1,
    start,
    unknown: false,
    multi: false,
    outside: [],
  };
}
