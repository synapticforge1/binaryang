// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/SimplifyGlobals.cpp, src/ir/linear-execution.h (version_134)
// Copyright 2019, 2021 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/simplify-globals
 *
 * SimplifyGlobals (open-work 31 step 50): upstream's pass, which the image of "an immutable
 * constant global's read is its constant" in Precompute (step 6d) took a part of. Each round:
 *
 * - a mutable global that is not imported or exported and is never written becomes immutable;
 * - a global read once, in another global's initialiser only, and never written, is folded into
 *   that initialiser;
 * - the writes of a global no one reads, of one written only its initial value, or of one read
 *   only to decide whether to write it (`if (g == X) g = Y`, or a function that is
 *   `if (g == X) return; g = Y`), become drops of their values, and the global immutable;
 * - a read of an immutable global that copies an earlier immutable one reads the earlier one;
 * - constant values of globals go into the initialisers that read them, and into segment offsets;
 * - a read of an immutable global with a constant initialiser is that constant, and a read after
 *   a write of a constant, on a straight run of code, is that constant.
 *
 * Rounds repeat while removing read-only-to-write sets may open more. `SimplifyGlobalsOptimizing`
 * also re-runs the function passes on each function it changed, as upstream's does: here on a
 * copy of the module, keeping the result for the changed functions only (no per-function runner;
 * the output is the same).
 *
 * Reference: `WebAssembly/binaryen/src/passes/SimplifyGlobals.cpp`
 *
 * @license Apache-2.0
 */

import {
  type Expression,
  ExpressionKind,
  type GlobalGetExpr,
  type GlobalSetExpr,
  type IfExpr,
  makeDrop,
  makeRegion,
} from '../ir/expressions.ts';
import { deepEffects, hasSideEffects, shallowEffects } from '../ir/effects.ts';
import { elemFuncNames, type WasmFunction, type WasmModule } from '../ir/module.ts';
import { None } from '../ir/types.ts';
import { mapExpression, visitChildren, walkExpression } from '../ir/walk.ts';
import { type Global, type RegionExpr, type Var, varIndex, varName } from '../ir/ir.ts';
import { ExternalKind } from '../core/binary.ts';
import { structuralJson } from '../ir/structural-json.ts';
import { freshCopy } from '../ir/unshare.ts';
import { optimizeFunctions, type Pass, type PassOptions, registerPass } from './pass.ts';

/** What is known of one global, in the global index space (imports first). */
interface GlobalInfo {
  imported: boolean;
  exported: boolean;
  written: number;
  read: number;
  /** Written a value that may differ from its initial one. */
  nonInitWritten: boolean;
  /** Read only to decide whether to write it (see the module note). */
  readOnlyToWrite: number;
}

/** A global of the index space: an import's, or a definition's. */
interface Slot {
  global: Global;
  imported: boolean;
}

function slotsOf(module: WasmModule): Slot[] {
  const out: Slot[] = [];
  for (const i of module.imports) {
    if (i.kind === ExternalKind.Global) out.push({ global: i.global, imported: true });
  }
  for (const g of module.globals) out.push({ global: g, imported: false });
  return out;
}

/** A global's index from its `Var`: an index, or a name looked up. */
function indexer(slots: readonly Slot[]): (v: Var) => number {
  const byName = new Map<string, number>();
  slots.forEach((s, i) => {
    if (s.global.name !== '') byName.set(s.global.name, i);
  });
  return (v) => (v.kind === 'index' ? v.value : byName.get(v.name) ?? -1);
}

/** The effects analysis's key for a global reference, as `effects.ts` writes it. */
const keyOf = (v: Var): string => (v.kind === 'index' ? `#${v.value}` : v.name);

/**
 * A constant expression (upstream `Properties::isConstantExpression`, its single-value forms):
 * a constant, a null, a function reference, or an `i31` of a constant.
 */
function isConstantExpression(e: Expression | undefined): boolean {
  if (e === undefined) return false;
  switch (e.kind) {
    case ExpressionKind.Const:
    case ExpressionKind.RefNull:
    case ExpressionKind.RefFunc:
      return true;
    case ExpressionKind.RefI31:
      return e.value.kind === ExpressionKind.Const;
    default:
      return false;
  }
}

/** A region's one expression, if it is exactly one. */
const only = (r: RegionExpr | undefined): Expression | undefined =>
  r?.children.length === 1 ? r.children[0] : undefined;

/** Every expression the module holds outside functions: initialisers and segment offsets. */
function moduleCode(module: WasmModule): RegionExpr[] {
  const out: RegionExpr[] = [];
  for (const g of module.globals) if (g.init !== undefined) out.push(g.init);
  for (const e of module.elements) {
    if (e.offset !== undefined) out.push(e.offset);
    for (const x of e.elemExprs) out.push(x);
  }
  for (const d of module.dataSegments) if (d.offset !== undefined) out.push(d.offset);
  return out;
}

/** Rewrites every expression outside functions with `fn`, bottom-up. */
function mapModuleCode(module: WasmModule, fn: (e: Expression) => Expression): void {
  for (const g of module.globals) if (g.init !== undefined) g.init = mapExpression(g.init, fn);
  for (const e of module.elements) {
    if (e.offset !== undefined) e.offset = mapExpression(e.offset, fn);
    e.elemExprs = e.elemExprs.map((x) => mapExpression(x, fn));
  }
  for (const d of module.dataSegments) {
    if (d.offset !== undefined) d.offset = mapExpression(d.offset, fn);
  }
}

// ---------------------------------------------------------------------------
// The scan (upstream `GlobalUseScanner`)
// ---------------------------------------------------------------------------

class Scanner {
  private readonly slots: readonly Slot[];
  private readonly index: (v: Var) => number;
  private readonly infos: GlobalInfo[];
  /** {@link onlyToWrite}'s answers. */
  private readonly answered = new Map<IfExpr, number | undefined>();

  constructor(slots: readonly Slot[], index: (v: Var) => number, infos: GlobalInfo[]) {
    this.slots = slots;
    this.index = index;
    this.infos = infos;
  }

  /** Counts the reads and writes in `root`, and the read-only-to-write shapes. */
  scan(root: Expression): void {
    const ifs: IfExpr[] = [];
    walkExpression(root, (e) => {
      if (e.kind === ExpressionKind.GlobalSet) this.visitSet(e);
      else if (e.kind === ExpressionKind.GlobalGet) {
        const i = this.index(e.var);
        if (i >= 0) this.infos[i]!.read++;
      } else if (e.kind === ExpressionKind.If && e.ifFalse === null) ifs.push(e);
    });
    // The `if`s inside another come after it: from the last, each finds theirs answered.
    for (let i = ifs.length - 1; i >= 0; i--) {
      const g = this.onlyToWrite(ifs[i]!);
      if (g !== undefined) this.infos[g]!.readOnlyToWrite++;
    }
  }

  private visitSet(e: GlobalSetExpr): void {
    const i = this.index(e.var);
    if (i < 0) return;
    const info = this.infos[i]!;
    info.written++;
    const slot = this.slots[i]!;
    const init = only(slot.global.init);
    if (
      slot.imported || !isConstantExpression(e.value) || !isConstantExpression(init) ||
      structuralJson(stripLoc(e.value)) !== structuralJson(stripLoc(init!))
    ) {
      info.nonInitWritten = true;
    }
  }

  /** A function that is `if (g == X) return; g = Y` (upstream `visitFunction`). */
  scanFunction(fn: WasmFunction): void {
    const body = fn.body;
    if (body.type !== undefined && body.type !== None) return;
    if (body.children.length !== 2) return;
    const iff = body.children[0]!;
    if (iff.kind !== ExpressionKind.If || iff.ifFalse !== null) return;
    if (only(iff.ifTrue)?.kind !== ExpressionKind.Return) return;
    const g = this.readsGlobalOnlyToWriteIt(iff.condition, body.children[1]!);
    if (g !== undefined) this.infos[g]!.readOnlyToWrite++;
  }

  /**
   * {@link readsGlobalOnlyToWriteIt} of an `if`, worked out once. Asked again for every read under
   * it, by every `if` around it, it doubled its time with each level of nested conditions: 22
   * levels took 24 s.
   */
  private onlyToWrite(iff: IfExpr): number | undefined {
    if (!this.answered.has(iff)) {
      this.answered.set(iff, this.readsGlobalOnlyToWriteIt(iff.condition, iff.ifTrue));
    }
    return this.answered.get(iff);
  }

  /**
   * The global `condition` reads only to decide whether `code` runs, when all `code` does is write
   * that global (upstream `readsGlobalOnlyToWriteIt`); `undefined` otherwise.
   */
  readsGlobalOnlyToWriteIt(condition: Expression, code: Expression): number | undefined {
    const codeEffects = deepEffects(code);
    if (codeEffects.globalsWritten.size !== 1) return undefined;
    const written = [...codeEffects.globalsWritten][0]!;
    codeEffects.globalsWritten.clear();
    if (hasAnything(codeEffects)) return undefined;
    // An actual `global.set` of it (not a call with that effect).
    let global: number | undefined;
    walkExpression(code, (e) => {
      if (e.kind === ExpressionKind.GlobalSet) {
        const i = this.index(e.var);
        if (i >= 0 && keyOf(e.var) === written) global = i;
      }
    });
    if (global === undefined) return undefined;
    const conditionEffects = deepEffects(condition);
    if (!conditionEffects.globalsRead.has(written) || !this.slots[global]!.global.mutable) {
      // Upstream asks for a read of the MUTABLE global.
      return undefined;
    }
    let found = false;
    walkExpression(condition, (e) => {
      if (e.kind === ExpressionKind.GlobalGet && this.index(e.var) === global) found = true;
    });
    if (!found) return undefined;
    if (!hasUnremovableSideEffects(conditionEffects)) return global;
    // Side effects: safe only if the global's value flows to nothing that has one, but to the
    // condition (or to a nested read-only-to-write `if`'s condition).
    return this.flowsOnlyToCondition(condition, global) ? global : undefined;
  }

  /** Upstream's `FlowScanner`: each read of `global` in `condition`, up through its parents. */
  private flowsOnlyToCondition(condition: Expression, global: number): boolean {
    type Frame = { e: Expression; kids: Expression[]; next: number };
    const stack: Frame[] = [];
    const push = (e: Expression) => {
      const kids: Expression[] = [];
      visitChildren(e, (c) => kids.push(c));
      stack.push({ e, kids, next: 0 });
    };
    push(condition);
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      if (top.next < top.kids.length) {
        push(top.kids[top.next++]!);
        continue;
      }
      stack.pop();
      const e = top.e;
      if (e.kind !== ExpressionKind.GlobalGet || this.index(e.var) !== global) continue;
      // `stack` now holds e's parents, innermost last.
      let child: Expression = e;
      for (let i = stack.length - 1; i >= 0; i--) {
        const parent = stack[i]!.e;
        if (hasUnremovableSideEffects(shallowEffects(parent))) return false;
        if (parent.kind === ExpressionKind.If && (parent as IfExpr).condition === child) {
          const iff = parent as IfExpr;
          if (iff.ifFalse === null && this.onlyToWrite(iff) === global) break;
          return false;
        }
        child = parent;
      }
    }
    return true;
  }
}

/** Upstream `EffectAnalyzer::hasAnything`: any effect at all, a local access included. */
function hasAnything(e: ReturnType<typeof deepEffects>): boolean {
  return hasSideEffects(e) || e.localsRead.size > 0 || e.localsWritten.size > 0 ||
    e.globalsRead.size > 0 || e.globalsWritten.size > 0 || e.readsMemory || e.writesMemory ||
    e.readsTable || e.writesTable || e.readsHeap || e.writesHeap || e.calls || e.trap ||
    e.branches;
}

/** Upstream `hasUnremovableSideEffects`: a side effect, a trap included (traps may happen). */
function hasUnremovableSideEffects(e: ReturnType<typeof deepEffects>): boolean {
  return hasSideEffects(e);
}

/** A node without its source location, to compare two constants. */
function stripLoc(e: Expression): Expression {
  const { loc: _loc, ...rest } = e as Expression & { loc?: unknown };
  return rest as Expression;
}

// ---------------------------------------------------------------------------
// The straight-line walk (upstream `LinearExecutionWalker`)
// ---------------------------------------------------------------------------

/**
 * Visits `root`'s nodes children first, calling `clear` where upstream's LinearExecutionWalker
 * notes the code is not linear. `connectAdjacentBlocks` as upstream's: an `if`'s condition
 * flows into its `then` arm, and a `br_if`, `br_on_*` or call that may throw does not end the run.
 */
function walkLinear(
  root: Expression,
  visit: (e: Expression) => void,
  clear: () => void,
  connectAdjacentBlocks: boolean,
): void {
  type Task = { enter: Expression } | { visit: Expression } | { clear: true };
  const CLEAR: Task = { clear: true };
  const tasks: Task[] = [{ enter: root }];
  while (tasks.length > 0) {
    const t = tasks.pop()!;
    if ('clear' in t) {
      clear();
      continue;
    }
    if ('visit' in t) {
      visit(t.visit);
      continue;
    }
    const e = t.enter;
    const later: Task[] = [];
    const kids = (): Expression[] => {
      const k: Expression[] = [];
      visitChildren(e, (c) => k.push(c));
      return k;
    };
    switch (e.kind) {
      case ExpressionKind.Block:
        for (const c of e.children) later.push({ enter: c });
        if (e.label !== '') later.push(CLEAR);
        break;
      case ExpressionKind.Region:
        for (const c of e.children) later.push({ enter: c });
        break;
      case ExpressionKind.If:
        later.push({ enter: e.condition });
        if (!connectAdjacentBlocks) later.push(CLEAR);
        later.push({ enter: e.ifTrue }, CLEAR);
        if (e.ifFalse !== null) later.push({ enter: e.ifFalse });
        later.push(CLEAR);
        break;
      case ExpressionKind.Loop:
        later.push(CLEAR, { enter: e.body });
        break;
      case ExpressionKind.Break:
        for (const c of kids()) later.push({ enter: c });
        if (e.condition === undefined || !connectAdjacentBlocks) later.push(CLEAR);
        break;
      case ExpressionKind.Switch:
      case ExpressionKind.Return:
      case ExpressionKind.Throw:
      case ExpressionKind.Rethrow:
      case ExpressionKind.Unreachable:
        for (const c of kids()) later.push({ enter: c });
        later.push(CLEAR);
        break;
      case ExpressionKind.BrOn:
        for (const c of kids()) later.push({ enter: c });
        if (!connectAdjacentBlocks) later.push(CLEAR);
        break;
      case ExpressionKind.Call:
      case ExpressionKind.CallIndirect:
      case ExpressionKind.CallRef:
        for (const c of kids()) later.push({ enter: c });
        // A call may throw, or returns: not linear after it (unless blocks are connected).
        if (!connectAdjacentBlocks) later.push(CLEAR);
        break;
      case ExpressionKind.Try: {
        later.push({ enter: e.body });
        for (const c of kids().slice(1)) later.push(CLEAR, { enter: c });
        later.push(CLEAR);
        break;
      }
      case ExpressionKind.TryTable:
        later.push({ enter: e.body }, CLEAR);
        break;
      default:
        for (const c of kids()) later.push({ enter: c });
    }
    later.push({ visit: e });
    for (let i = later.length - 1; i >= 0; i--) tasks.push(later[i]!);
  }
}

// ---------------------------------------------------------------------------
// The pass
// ---------------------------------------------------------------------------

class SimplifyGlobals {
  private slots: Slot[] = [];
  private index: (v: Var) => number = () => -1;
  private infos: GlobalInfo[] = [];

  private readonly module: WasmModule;
  private readonly options: PassOptions;
  private readonly optimize: boolean;

  constructor(module: WasmModule, options: PassOptions, optimize: boolean) {
    this.module = module;
    this.options = options;
    this.optimize = optimize;
  }

  run(): void {
    while (this.iteration());
  }

  private iteration(): boolean {
    this.analyze();
    this.foldSingleUses();
    const more = this.removeUnneededWrites();
    this.preferEarlierImports();
    this.propagateConstantsToGlobals();
    this.propagateConstantsToCode();
    return more;
  }

  private analyze(): void {
    const module = this.module;
    this.slots = slotsOf(module);
    this.index = indexer(this.slots);
    this.infos = this.slots.map((s) => ({
      imported: s.imported,
      exported: false,
      written: 0,
      read: 0,
      nonInitWritten: false,
      readOnlyToWrite: 0,
    }));
    for (const ex of module.exports) {
      if (ex.kind !== ExternalKind.Global) continue;
      const i = this.index(ex.var);
      if (i >= 0) this.infos[i]!.exported = true;
    }
    const scanner = new Scanner(this.slots, this.index, this.infos);
    for (const fn of module.functions) {
      scanner.scan(fn.body);
      scanner.scanFunction(fn);
    }
    for (const code of moduleCode(module)) scanner.scan(code);
    // Never written, and nothing outside can: immutable in practice.
    this.slots.forEach((s, i) => {
      const info = this.infos[i]!;
      if (s.global.mutable && !info.imported && !info.exported && info.written === 0) {
        s.global.mutable = false;
      }
    });
  }

  /** Writes that never do anything useful go; true if another round may find more. */
  private removeUnneededWrites(): boolean {
    let more = false;
    const remove = new Set<number>();
    const consider = (i: number): void => {
      const info = this.infos[i]!;
      if (info.written === 0 || info.imported || info.exported) return;
      const onlyReadOnlyToWrite = info.read === info.readOnlyToWrite;
      if (info.read === 0 || !info.nonInitWritten || onlyReadOnlyToWrite) {
        remove.add(i);
        this.slots[i]!.global.mutable = false;
        info.written = 0;
        if (onlyReadOnlyToWrite) more = true;
      }
    };
    this.slots.forEach((_, i) => consider(i));
    if (remove.size === 0) return more;
    // A read that only fed a removed write goes with it, so the global it read may be next. 🔧 That
    // was left to the next round, the function passes between: a chain of 1,000 copies took 16 s
    // (the 4.3.0 review).
    const fedBy = this.readsFeedingWrites();
    for (const i of remove) {
      for (const read of fedBy.get(i) ?? []) {
        this.infos[read]!.read--;
        consider(read); // added to `remove`, it is reached by this same loop
      }
    }
    const changed = new Set<WasmFunction>();
    for (const fn of this.module.functions) {
      let removed = false;
      fn.body = mapExpression(fn.body, (e) => {
        if (e.kind !== ExpressionKind.GlobalSet || !remove.has(this.index(e.var))) return e;
        removed = true;
        return makeDrop(e.value);
      });
      if (removed) changed.add(fn);
    }
    this.reoptimize(changed);
    return more;
  }

  /** Per global written with values that do nothing but compute: the globals those values read. */
  private readsFeedingWrites(): Map<number, number[]> {
    const fedBy = new Map<number, number[]>();
    for (const fn of this.module.functions) {
      walkExpression(fn.body, (e) => {
        if (e.kind !== ExpressionKind.GlobalSet) return;
        const effects = deepEffects(e.value);
        if (effects.globalsRead.size === 0 || hasUnremovableSideEffects(effects)) return;
        const written = this.index(e.var);
        const reads = fedBy.get(written) ?? [];
        fedBy.set(written, reads);
        walkExpression(e.value, (x) => {
          if (x.kind !== ExpressionKind.GlobalGet) return;
          const read = this.index(x.var);
          if (read >= 0) reads.push(read);
        });
      });
    }
    return fedBy;
  }

  /** A read of a copy of an immutable global reads the original (upstream `preferEarlierImports`). */
  private preferEarlierImports(): void {
    const parentOf = new Map<number, number>();
    this.slots.forEach((s, i) => {
      if (s.global.mutable || s.imported) return;
      const get = only(s.global.init);
      if (get?.kind !== ExpressionKind.GlobalGet) return;
      const parent = this.index(get.var);
      // An earlier one, as validation asks. 🔧 In an invalid module two could be each other's copy,
      // and the search for the original never ended.
      if (parent >= 0 && parent < i && !this.slots[parent]!.global.mutable) parentOf.set(i, parent);
    });
    if (parentOf.size === 0) return;
    for (const [child] of parentOf) {
      let p = parentOf.get(child)!;
      while (parentOf.has(p)) p = parentOf.get(p)!;
      parentOf.set(child, p);
    }
    const typeKey = (i: number) => structuralJson(this.slots[i]!.global.type);
    const swap = (e: Expression): Expression => {
      if (e.kind !== ExpressionKind.GlobalGet) return e;
      const original = parentOf.get(this.index(e.var));
      if (original === undefined || typeKey(original) !== typeKey(this.index(e.var))) return e;
      const name = this.slots[original]!.global.name;
      return { ...e, var: name !== '' ? varName(name) : varIndex(original) } as GlobalGetExpr;
    };
    for (const fn of this.module.functions) fn.body = mapExpression(fn.body, swap);
    mapModuleCode(this.module, swap);
  }

  /**
   * A global's constant value goes into the initialisers after it that read it, and into segment
   * offsets: nothing can write a global while the module is instantiated.
   */
  private propagateConstantsToGlobals(): void {
    const constants = new Map<number, Expression>();
    const apply = (r: RegionExpr): RegionExpr =>
      mapExpression(r, (e) => {
        if (e.kind !== ExpressionKind.GlobalGet) return e;
        const c = constants.get(this.index(e.var));
        return c === undefined ? e : freshCopy(c);
      });
    this.slots.forEach((s, i) => {
      if (s.imported || s.global.init === undefined) return;
      s.global.init = apply(s.global.init);
      const c = only(s.global.init);
      if (isConstantExpression(c)) constants.set(i, c!);
    });
    for (const e of this.module.elements) if (e.offset !== undefined) e.offset = apply(e.offset);
    for (const d of this.module.dataSegments) {
      if (d.offset !== undefined) d.offset = apply(d.offset);
    }
  }

  /**
   * A read of an immutable global with a constant initialiser is the constant; a read after a
   * write of a constant on a straight run of code is that constant (upstream
   * `ConstantGlobalApplier`).
   */
  private propagateConstantsToCode(): void {
    const constant = new Map<number, Expression>();
    this.slots.forEach((s, i) => {
      const c = only(s.global.init);
      if (!s.global.mutable && !s.imported && isConstantExpression(c)) constant.set(i, c!);
    });
    const changed = new Set<WasmFunction>();
    for (const fn of this.module.functions) {
      const known = new Map<number, Expression>();
      const replace = new Map<Expression, Expression>();
      walkLinear(
        fn.body,
        (e) => {
          if (e.kind === ExpressionKind.GlobalSet) {
            const i = this.index(e.var);
            if (isConstantExpression(e.value)) known.set(i, e.value);
            else known.delete(i);
            return;
          }
          if (e.kind === ExpressionKind.GlobalGet) {
            const i = this.index(e.var);
            const c = constant.get(i) ?? known.get(i);
            if (c !== undefined) replace.set(e, freshCopy(c));
            return;
          }
          const effects = shallowEffects(e);
          if (effects.calls) known.clear();
          else {
            for (const k of effects.globalsWritten) {
              known.delete(
                k.startsWith('#') ? Number(k.slice(1)) : this.index({ kind: 'name', name: k }),
              );
            }
          }
        },
        () => known.clear(),
        true,
      );
      if (replace.size === 0) continue;
      fn.body = mapExpression(fn.body, (e) => replace.get(e) ?? e);
      changed.add(fn);
      for (const c of replace.values()) if (c.kind === ExpressionKind.RefFunc) this.declareFunc(c);
    }
    this.reoptimize(changed);
  }

  /**
   * A `ref.func` now in code needs its function declared by an element segment, which a global's
   * initialiser no longer does once the global goes: upstream's writer declares every such
   * function, ours adds `(elem declare func …)` for one no segment holds.
   */
  private declareFunc(ref: Extract<Expression, { kind: typeof ExpressionKind.RefFunc }>): void {
    const v = ref.func;
    const module = this.module;
    const funcs = [
      ...module.imports.flatMap((i) => (i.kind === ExternalKind.Func ? [i.func.name] : [])),
      ...module.functions.map((fn) => fn.name),
    ];
    const name = v.kind === 'name' ? v.name : funcs[v.value];
    if (name === undefined || name === '') return;
    if (module.elements.some((seg) => elemFuncNames(seg).includes(name))) return;
    module.elements.push(
      {
        name: '',
        kind: 'declared',
        tableVar: varIndex(0),
        elemType: { heapType: { kind: 'abstract', name: 'func' }, nullable: false },
        elemExprs: [makeRegion([{ ...freshCopy(ref), func: varName(name) }])],
      } as (typeof module.elements)[number],
    );
  }

  /** A global read once, in an initialiser, and never written, folds into it (upstream `foldSingleUses`). */
  private foldSingleUses(): void {
    for (const g of this.module.globals) {
      if (g.init === undefined) continue;
      g.init = mapExpression(g.init, (e) => {
        if (e.kind !== ExpressionKind.GlobalGet) return e;
        const i = this.index(e.var);
        const info = this.infos[i];
        const slot = this.slots[i];
        if (info === undefined || slot === undefined) return e;
        if (info.written !== 0 || info.read !== 1 || info.exported) return e;
        const init = only(slot.global.init);
        if (slot.imported || init === undefined) return e;
        info.read = 0;
        return freshCopy(init);
      });
    }
  }

  /** The function passes on each changed function (the optimizing variant). */
  private reoptimize(changed: ReadonlySet<WasmFunction>): void {
    if (this.optimize) optimizeFunctions(this.module, this.options, changed);
  }
}

/** Upstream's `simplify-globals`. */
export class SimplifyGlobalsPass implements Pass {
  readonly name: string = 'SimplifyGlobals';
  readonly description: string = 'Simplify globals: make, fold and remove what their uses allow';
  readonly requiresNonNullableLocalFixups = false;
  protected readonly optimize: boolean = false;

  run(module: WasmModule, options: PassOptions): void {
    new SimplifyGlobals(module, options, this.optimize).run();
  }
}

/** Upstream's `simplify-globals-optimizing`: the function passes again where it changed code. */
export class SimplifyGlobalsOptimizingPass extends SimplifyGlobalsPass {
  override readonly name: string = 'SimplifyGlobalsOptimizing';
  override readonly description: string =
    'Simplify globals, then optimize each function it changed';
  protected override readonly optimize: boolean = true;
}

registerPass(SimplifyGlobalsPass);
registerPass(SimplifyGlobalsOptimizingPass);
