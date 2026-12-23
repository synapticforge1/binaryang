// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/pass.h
// Copyright 2015 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/pass
 *
 * Pass infrastructure for the binaryen-ts optimizer.
 *
 * Optimization passes implement the {@link Pass} interface and are registered
 * with the {@link PassRunner} which schedules and applies them to a
 * {@link WasmModule}. This mirrors the pass infrastructure in the upstream
 * Binaryen C++ library (`WebAssembly/binaryen/src/pass.h`).
 *
 * **Hybrid note**: Individual passes may be implemented as:
 * - Pure TypeScript (run directly in Deno)
 * - TypeScript compiled to WASM via `wasic` (performance-critical paths)
 * - Delegated to the upstream `binaryen.js` WASM binary
 *
 * @example
 * ```ts
 * import { PassRunner } from "@jrmarcum/binaryang/passes";
 *
 * const runner = new PassRunner(module);
 * runner.add("DCE").add("InliningOptimizing").run();
 * ```
 *
 * @license Apache-2.0
 */

import { isStackExhausted, NESTING_TOO_DEEP } from '../core/error.ts';
import type { WasmFunction, WasmModule } from '../ir/module.ts';
import {
  dropWrittenTypeIndex,
  type Expression,
  ExpressionKind,
  makeRegion,
} from '../ir/expressions.ts';
import { None } from '../ir/types.ts';
import { mapExpression, stripCodeMetadata } from '../ir/walk.ts';
import {
  expressionShape,
  moduleShape,
  NestingLimitError,
  requireNestingWithinLimit,
} from '../ir/nesting.ts';
import { unshareInPlace } from '../ir/unshare.ts';
import { lowerBlockParams } from './lower-block-params.ts';
import { cutPhantoms, spillStackValues } from './spill-stack-values.ts';
import { handleNonDefaultableLocals } from './non-nullable-locals.ts';
import { CUSTOM_SECTION_NAME_CODE_METADATA, ExternalKind } from '../core/binary.ts';
import { FidelityTable } from '../ir/fidelity.ts';
import { makeModule, recGroups, requireIndex } from '../ir/ir.ts';
import { pushAll } from '../core/arrays.ts';

/**
 * Whether a node's written type index is only FORM (7c) — droppable because the
 * index the encoder derives names the SAME type.
 *
 * 🔧 For a `call_indirect` it is not always form. The encoder derives the FIRST
 * function type with the same params and results, and with GC types two such
 * types can be DIFFERENT types: `(rec (type $f1 (func)) (type (struct)))` and
 * `(rec (type (struct)) (type $f2 (func)))` are distinct, and a `call_indirect
 * (type $f2)` to an `$f1` function TRAPS. Dropping the index made it name `$f1`,
 * and the trap was gone (`spec/type-rec`, `spec/type-subtyping`, every level,
 * both routes). So the index goes only when both types stand alone in their rec
 * group and declare the same `sub` — which every type does in a module without
 * GC types, so nothing changes there.
 */
function writtenIndexIsForm(module: WasmModule): (e: Expression) => boolean {
  const types = module.types;
  const groupSize = new Map<number, number>();
  for (const g of recGroups(types)) {
    for (let i = g.start; i < g.start + Math.max(g.count, 1); i++) groupSize.set(i, g.count);
  }
  const alone = (i: number) => (groupSize.get(i) ?? 1) <= 1;
  const subOf = (i: number) => JSON.stringify(types[i]?.sub ?? null);
  return (e) => {
    if (e.kind !== ExpressionKind.CallIndirect || e.typeVar === undefined) return true;
    const written = requireIndex(e.typeVar, 'call_indirect type');
    const key = JSON.stringify([e.sig.params, e.sig.results]);
    const derived = types.findIndex((t) =>
      t.kind === 'func' && JSON.stringify([t.sig.params, t.sig.results]) === key
    );
    if (derived === written) return true;
    return derived >= 0 && alone(written) && alone(derived) && subOf(written) === subOf(derived);
  };
}

// ---------------------------------------------------------------------------
// Pass interface
// ---------------------------------------------------------------------------

/**
 * A single optimization pass that transforms a {@link WasmModule} in place.
 *
 * Each pass focuses on one transformation concern (dead code elimination,
 * inlining, constant folding, etc.). Passes may be chained and the order
 * matters — see {@link PassRunner} for scheduling.
 */
export interface Pass {
  /** Unique identifier for this pass (used for registration and `--print-all-passes`). */
  readonly name: string;

  /** Human-readable description shown in help output. */
  readonly description: string;

  /**
   * Whether this pass requires the non-nullable local fixup pass to run after it.
   * Mirrors `requiresNonNullableLocalFixups()` in Binaryen's `pass.h`.
   */
  readonly requiresNonNullableLocalFixups: boolean;

  /**
   * Apply the pass to the module.
   * Must not retain references into `module` after returning (tree ownership rules).
   *
   * @param module - The module to transform (modified in place).
   * @param options - Runner-level options (optimization level, etc.).
   */
  run(module: WasmModule, options: PassOptions): void;
}

// ---------------------------------------------------------------------------
// Pass options
// ---------------------------------------------------------------------------

/**
 * Options forwarded to every pass during a runner cycle.
 * Mirrors `PassOptions` in `WebAssembly/binaryen/src/pass.h`.
 */
export interface PassOptions {
  /**
   * Optimization level (0 = none, 1 = `-O1`, 2 = `-O2`, 3 = `-O3`, 4 = `-O4`).
   * Higher levels may enable more aggressive transformations.
   */
  optimizeLevel: 0 | 1 | 2 | 3 | 4;

  /**
   * Code-size shrink level (0 = none, 1 = `-Os`, 2 = `-Oz`).
   * Enables size-reducing passes at the cost of some speed.
   */
  shrinkLevel: 0 | 1 | 2;

  /**
   * Whether to preserve debug names in the output.
   * When `false`, passes may strip or rename local/function names.
   */
  debugInfo: boolean;

  /**
   * Whether to generate closed world assumptions.
   * When `true`, passes may assume all callers of internal functions are visible.
   */
  closedWorld: boolean;

  /**
   * Per-pass arguments forwarded from `--pass-arg` CLI flags.
   * Keys follow the upstream convention `passname@argname`; values are strings.
   * Passes look up their own arguments by key at runtime.
   */
  passArgs: Record<string, string>;

  /**
   * Maximum number of `if` arms partial inlining (Pattern B) will split out of
   * one function. Mirrors upstream `InliningOptions::partialInliningIfs`.
   *
   * **Default: 0** (partial inlining disabled). Upstream does not enable this
   * at any optimize-level profile either — it is opt-in via the
   * `wasm-opt -pii N` CLI flag. Setting `partialInliningIfs >= 1` enables both
   * Pattern A (early-return splits, where the value of this option is not
   * consulted as long as it is non-zero) and Pattern B (up to N `if` arms
   * split out).
   *
   * Why opt-in: split inlining trades code size for speed by turning a
   * call + branch on the cold path into a single branch, but adds a new
   * outlined function per split. Worth it for hot paths; pessimization for
   * cold code.
   */
  partialInliningIfs: number;

  /**
   * Passes not to run, by name (any spelling {@link createPass} takes): skipped wherever they are
   * queued, in a level's pipeline or by name. Upstream's `passesToSkip` (`wasm-opt --skip-pass`).
   * Default: none.
   */
  passesToSkip?: readonly string[];
}

/** Default pass options matching Binaryen's `-O2` preset. */
export const defaultPassOptions: PassOptions = {
  optimizeLevel: 2,
  shrinkLevel: 0,
  debugInfo: false,
  closedWorld: false,
  passArgs: {},
  partialInliningIfs: 0,
};

/** Pass options for size-optimized `-Oz` output (used by `wasic`). */
export const shrinkPassOptions: PassOptions = {
  optimizeLevel: 2,
  shrinkLevel: 2,
  debugInfo: false,
  closedWorld: false,
  passArgs: {},
  partialInliningIfs: 0,
};

// ---------------------------------------------------------------------------
// Pass registry
// ---------------------------------------------------------------------------

/**
 * Constructor signature for a {@link Pass} subclass — any zero-argument class
 * that produces a {@link Pass} instance. Used by {@link registerPass} to record
 * pass types in the global registry.
 */
export type PassCtor = new () => Pass;
const registry = new Map<string, PassCtor>();

/**
 * Registers a pass class under its `name`.
 * Throws if a pass with the same name is already registered.
 *
 * @param ctor - The pass constructor. The class must have a `name` property.
 */
export function registerPass(ctor: PassCtor): void {
  const instance = new ctor();
  if (registry.has(instance.name)) {
    throw new Error(`Pass "${instance.name}" is already registered`);
  }
  registry.set(instance.name, ctor);
}

/**
 * Returns the list of all registered pass names.
 * Equivalent to Binaryen's `--print-all-passes` output.
 */
export function listPasses(): string[] {
  return [...registry.keys()].sort();
}

/**
 * Creates a pass instance by name.
 *
 * Lookup is exact first, then case-insensitive — so the upstream-style CLI flags
 * (`--asyncify`, `--flatten`, `--dce`) resolve to the registry's canonical
 * PascalCase names (`Asyncify`, `Flatten`, `DCE`). No two registered passes
 * differ only by case, so the fallback is unambiguous.
 *
 * Throws if the name is unknown.
 */
export function createPass(name: string): Pass {
  const pass = createRegisteredPass(name);
  // `createPass(name).run(module, options)` is a public entry of its own: a module built through
  // the API never passed the reader's or the parser's check, and a pass recurses once per level.
  // A pass run by a {@link PassRunner} is already checked there (and after each pass), so the
  // runner's module is skipped, not measured again for every pass (C-H4).
  const run = pass.run.bind(pass);
  Object.defineProperty(pass, 'run', {
    value: (module: WasmModule, options: PassOptions): void => {
      if (!underRunner.has(module)) requireNestingWithinLimit(module, `pass ${pass.name}`);
      run(module, options);
    },
    writable: true,
    configurable: true,
  });
  return pass;
}

/**
 * What a runner checks and unshares of a module {@link optimizeFunctions} made: its functions. The
 * rest was checked by the runner whose pass asked, and no function pass changes it.
 */
const changedPart = new WeakMap<WasmModule, WasmModule>();

/** Modules a {@link PassRunner} is running now: their passes were checked at the runner's entry. */
const underRunner = new WeakSet<WasmModule>();

/**
 * Upstream's names for passes registered here under another: `dae` is upstream's name for
 * dead-argument-elimination (`wasm-opt --dae`), `dae-optimizing` its optimizing form. Keys are
 * spelled as {@link resolvePassName} normalises: lower case, no `-` or `_`.
 */
const PASS_ALIASES: ReadonlyMap<string, string> = new Map([
  ['dae', 'DeadArgumentElimination'],
  ['daeoptimizing', 'DeadArgumentEliminationOptimizing'],
  ['rse', 'RedundantSetElimination'],
]);

/**
 * The registered name `name` stands for: itself, its kebab-case or other spelling
 * (`coalesce-locals` for `CoalesceLocals`), or one of upstream's other names (`dae`).
 *
 * @throws Error naming the registered passes, when `name` is none of them.
 */
export function resolvePassName(name: string): string {
  if (registry.has(name)) return name;
  const norm = (n: string): string => n.toLowerCase().replace(/[-_]/g, '');
  const want = norm(name);
  const alias = PASS_ALIASES.get(want);
  if (alias !== undefined) return alias;
  for (const key of registry.keys()) if (norm(key) === want) return key;
  throw new Error(`Unknown pass: "${name}". Registered passes: ${listPasses().join(', ')}.`);
}

function createRegisteredPass(name: string): Pass {
  let ctor = registry.get(name);
  if (!ctor) ctor = registry.get(resolvePassName(name));
  if (!ctor) {
    // Registry names are PascalCase (`CoalesceLocals`); upstream binaryen — which
    // `compat/binaryen` emulates — names the same passes in kebab-case
    // (`coalesce-locals`). A caller following binaryen's own documentation writes
    // the kebab form, so `resolvePassName` normalises separators as well as case.
    // Reported by wasmtk 2026-08-27, who could not bisect a miscompile because
    // every pass name they tried was rejected.
    throw new Error(`Unknown pass: "${name}".`);
  }
  return new ctor();
}

// ---------------------------------------------------------------------------
// PassRunner
// ---------------------------------------------------------------------------

/**
 * Schedules and applies a sequence of passes to a module.
 *
 * Passes are applied in the order they are added.
 * After each pass, if {@link Pass.requiresNonNullableLocalFixups} is `true`,
 * the non-nullable local fixup runs over every function
 * (`handleNonDefaultableLocals`, `non-nullable-locals.ts`). 🔧 Until 2026-09-14
 * this sentence was the only place the fixup existed: every pass declared
 * `false`, nothing read the flag, and Flatten left modules V8 refused.
 *
 * @example
 * ```ts
 * const runner = new PassRunner(module, { optimizeLevel: 3, shrinkLevel: 0 });
 * runner.addDefaultOptimizationPasses();
 * runner.run();
 * ```
 */
export class PassRunner {
  private readonly _module: WasmModule;
  private readonly _options: PassOptions;
  private readonly _queue: Pass[] = [];
  /** A queued pass's own options, when they are not the runner's (a pipeline's levels). */
  private readonly _levels = new Map<Pass, PassOptions>();

  /**
   * Creates a runner bound to a specific module.
   *
   * @param module - The module to optimize. The runner mutates this module
   *   in place — clone it first if you need to keep the original.
   * @param options - Runner options merged on top of {@link defaultPassOptions}.
   */
  constructor(module: WasmModule, options: Partial<PassOptions> = {}) {
    this._module = module;
    this._options = { ...defaultPassOptions, ...options };
  }

  /**
   * Enqueues a pass by name.
   *
   * @param name - The registered pass name.
   * @returns `this` for chaining.
   */
  add(name: string): this {
    this._queue.push(createPass(name));
    return this;
  }

  /**
   * Enqueues a pass instance directly (useful for unregistered or custom passes).
   *
   * @returns `this` for chaining.
   */
  addPass(pass: Pass): this {
    this._queue.push(pass);
    return this;
  }

  /**
   * Adds the standard optimization passes for the configured {@link PassOptions.optimizeLevel}.
   * Mirrors `PassRunner::addDefaultOptimizationPasses` in Binaryen.
   *
   * @param levels - The levels to run these passes at, when not the runner's own.
   * @returns `this` for chaining.
   */
  addDefaultOptimizationPasses(
    levels?: Pick<PassOptions, 'optimizeLevel' | 'shrinkLevel'>,
  ): this {
    // Levels of their own: upstream's `wasm-opt -O3 --vacuum -Oz` runs each level's pipeline at
    // that level (`optimization-options.h`), whatever the runner's levels are.
    const opts = levels === undefined ? this._options : { ...this._options, ...levels };
    for (const pass of _defaultPasses(getDefaultOptimizationPasses(opts))) {
      if (levels !== undefined) this._levels.set(pass, opts);
      this._queue.push(pass);
    }
    return this;
  }

  /**
   * Adds the function passes of the runner's levels, in order (upstream
   * `addDefaultFunctionOptimizationPasses`): what an "optimizing" pass re-runs on what it changed.
   *
   * @returns `this` for chaining.
   */
  addDefaultFunctionOptimizationPasses(): this {
    for (const pass of _defaultPasses(functionPasses(this._options))) this._queue.push(pass);
    return this;
  }

  /**
   * Runs all enqueued passes in order, then clears the queue.
   *
   * A module nested too deeply for a recursive pass runs out of JavaScript
   * stack; that is reported as what it is — a limit of the optimizer — not as
   * a bare RangeError from inside some pass (open-work 13).
   */
  run(): void {
    // The one nesting limit (ir/nesting.ts), checked before any pass recurses into the tree. Then
    // each REUSED object gets one per use, in place (ir/unshare.ts): the passes rewrite what they
    // reach once per path, so a reused `local.get`, `Var` or `locals` list came out wrong
    // (security review round 3, class 1, eighth and ninth retests).
    const part = changedPart.get(this._module) ?? this._module;
    const shape = moduleShape(part);
    if (shape.problem !== undefined) throw new NestingLimitError('optimizer', shape.problem);
    unshareInPlace(part);
    const reentrant = underRunner.has(this._module);
    underRunner.add(this._module);
    try {
      this.runQueue();
    } catch (e) {
      if (isStackExhausted(e)) throw new Error(`optimizer: ${NESTING_TOO_DEEP}`, { cause: e });
      throw e;
    } finally {
      if (!reentrant) underRunner.delete(this._module);
    }
  }

  private runQueue(): void {
    // Block parameters exist only for fidelity; no pass here was written for
    // them (S6 decision 7b(i)). Lower them before the first pass sees the tree
    // — and before the spill below: the lowering leaves each entry value where
    // the stack had it, read from its local at the start of the region, and a
    // later `pop` takes it; the spill is what makes that connection explicit.
    lowerBlockParams(this._module);
    const optimized = this._queue.length > 0;
    // A value the wabt-ts reader left on the operand stack is reachable only
    // THROUGH the stack, and a pass that introduces a block boundary between it
    // and the `pop` that takes it makes the module invalid (R11'; it did, at -O3,
    // through `Inlining`). Make every such value explicit before the first pass
    // sees the tree — only when a pass will run, so a plain read-and-write stays
    // byte-exact. binaryen-ts's decoder does the same thing while decoding, so a
    // tree that came from it has nothing here to find.
    if (optimized) spillStackValues(this._module);
    // As-written type indices are FORM (S6 decision 7c) — which of several
    // identical types a `call_indirect` named, and whether a block header was
    // written as an index. A pass may retype either, leaving the index naming
    // something else, so the form goes before the first pass runs. With no pass
    // queued this is still a plain read-and-write, which keeps it.
    if (optimized) {
      const form = writtenIndexIsForm(this._module);
      for (const fn of this._module.functions) {
        fn.body = mapExpression(fn.body, (e) => form(e) ? dropWrittenTypeIndex(e) : e);
        // Code-metadata annotations describe instructions a pass may move or
        // delete: binaryen-ts strips them in optimization runs (owner,
        // 2026-09-16). Under the same condition as the form above.
        fn.body = stripCodeMetadata(fn.body);
      }
    }
    // `--skip-pass`: by registered name, so any spelling of it skips the pass.
    const skip = new Set((this._options.passesToSkip ?? []).map(resolvePassName));
    for (const pass of this._queue) {
      if (skip.has(pass.name)) continue;
      pass.run(this._module, this._levels.get(pass) ?? this._options);
      cutPhantoms(this._module);
      if (pass.requiresNonNullableLocalFixups) {
        for (const fn of this._module.functions) handleNonDefaultableLocals(fn);
      }
      // A pass can nest a module deeper than it was given (Inlining puts a callee's body inside the
      // call site's blocks, once per level of a chain of single-caller functions): the NEXT pass
      // and the writers recurse once per level, so the limit is checked again here, after each
      // pass, and refused in its words — not left to the host's stack, which ended a run on V8
      // and not on Bun (C-H2). Depth, cycles and sharing only: the held data's walk (the
      // entry's) costs a full pass of its own.
      const part = changedPart.get(this._module) ?? this._module;
      const grown = expressionShape([part]).problem;
      if (grown !== undefined) throw new NestingLimitError(`optimizer (after ${pass.name})`, grown);
    }
    this._queue.length = 0;
    this._levels.clear();
    // Names follow `-g` once a pass has run, as upstream: there is no original
    // left to be faithful to (N1, cmem/names.md). With no pass run this is still
    // a plain read-and-write, which keeps them — the owner's rule, over
    // upstream `wasm-opt`, which strips them even then.
    if (optimized && !this._options.debugInfo) this._module.hasNameSection = false;
    // Upstream's writer optimizes its stack code at these levels (`wasm-stack-opts.cpp`); ours
    // does when the module says so (open-work 31, `stack-ir.ts`): untargeted blocks from -O2,
    // Local2Stack from -O3 or -Os (`optimization-options.h`, `StackIROptimizer::run`).
    if (optimized) {
      this._module.optimizeStack = this._options.optimizeLevel >= 3 ||
        this._options.shrinkLevel >= 1;
      this._module.optimizeStackBlocks = this._options.optimizeLevel >= 2 ||
        this._options.shrinkLevel >= 1;
    }
    // The as-written metadata describes an original the passes have replaced
    // (M8b5; `fidelity.ts`): the side table's node handles and the section
    // offsets would point at code that is not there any more.
    if (optimized) {
      this._module.fidelity = new FidelityTable();
      this._module.sectionMeta = [];
      // A name section the READER could not fully apply is kept RAW, at its
      // place, so `wasm-strip` and a plain round trip can give the bytes back
      // (R8). Once a pass has run those bytes name code that is gone: the
      // indices inside them were renumbered, removed or merged. The names the
      // module still has are in the IR and are written from there under `-g`, so
      // the raw copy is stale whether or not `-g` was asked for, and it goes.
      // 🔧 It did not, and route B's optimized output carried it: 211 of 286
      // modules that keep one, 13,720 bytes, 13,670 of them one DWARF module —
      // stale debug info, not just size. binaryen-ts's decoder never had the
      // problem because it re-generates rather than keeping bytes (R8'), so this
      // only appears on the reader route and would have shipped with stage 3
      // (One front end, found measuring stage 2 item 2, 2026-09-20).
      //
      // A raw `metadata.code.*` section is stale the same way: its entries are
      // byte offsets into function bodies the passes rewrote. Code metadata is
      // stripped in optimization runs (owner, 2026-09-16) — as annotations
      // above, and as the sections the reader keeps raw here (W8).
      this._module.customSections = this._module.customSections.filter((c) =>
        (c.name !== 'name' || c.data === null) &&
        !c.name.startsWith(CUSTOM_SECTION_NAME_CODE_METADATA)
      );
    }
  }

  /** The current pass queue (read-only). */
  get queue(): readonly Pass[] {
    return this._queue;
  }
}

/**
 * The function passes of `options`' levels on the functions in `changed` alone, after `first`
 * (upstream's optimizing passes run a nested runner per changed function).
 *
 * The passes see the module with its other functions as imports: a call still finds its callee's
 * signature, and nothing walks a body that did not change. 🔧 They saw copies of all of them, once
 * per round of the pass asking: a chain of 1,000 functions took 35 s at -Oz (the 4.3.0 review).
 */
export function optimizeFunctions(
  module: WasmModule,
  options: PassOptions,
  changed: ReadonlySet<WasmFunction>,
  first: readonly string[] = [],
): void {
  if (changed.size === 0) return;
  const others = module.functions.filter((f) => !changed.has(f)).map((f) => ({
    kind: ExternalKind.Func as typeof ExternalKind.Func,
    module: '',
    field: '',
    func: { ...f, body: makeRegion([], None) },
  }));
  const view: WasmModule = {
    ...module,
    imports: [...module.imports, ...others],
    functions: module.functions.filter((f) => changed.has(f)),
  };
  changedPart.set(view, { ...makeModule(), functions: view.functions });
  const runner = new PassRunner(view, options);
  for (const name of first) runner.add(name);
  runner.addDefaultFunctionOptimizationPasses().run();
}

// ---------------------------------------------------------------------------
// Default pass sequences
// ---------------------------------------------------------------------------

/**
 * Returns the ordered list of pass names for the standard optimization pipeline.
 * Mirrors Binaryen's default optimization pass selection logic.
 *
 * @internal
 */
/**
 * A default pipeline's passes, created. -O4's Flatten leaves a function it cannot flatten
 * unflattened (`flatten.ts`), where upstream's crashes; set by property, as importing FlattenPass
 * here would be an import cycle. 🔧 SimplifyGlobalsOptimizing's re-run added its passes by name,
 * so its Flatten refused `br_on` at -O4 (step 50's gate, custom-descriptors).
 */
function _defaultPasses(names: readonly string[]): Pass[] {
  return names.map((name) => {
    const pass = createPass(name);
    if (name === 'Flatten') (pass as { skipUnsupported?: boolean }).skipUnsupported = true;
    return pass;
  });
}

/** The function passes of `-O2` and above, in order. */
const functionPasses = (opts: PassOptions): string[] => [
  // Each value of a reused local in its own local, first, as upstream places
  // ssa-nomerge (-O3 / -Os / -Oz): CoalesceLocals then assigns them afresh, and
  // equal panic tails that read different locals fold (open-work 31, step 16:
  // six -Oz −175, corpus −28; before the first CoalesceLocals only, −108 / +6;
  // with a CoalesceLocals right after it, +10 / +1,860). Its price is optimizer
  // time — PrecomputePropagate works over the extra locals until they coalesce —
  // and the owner's targets are output size and run speed (unchanged, measured).
  ...(opts.optimizeLevel >= 3 || opts.shrinkLevel >= 1 ? ['SSANoMerge'] : []),
  // -O4 only, where upstream places it: "if we are willing to work very very hard, flatten the IR
  // and do opts that depend on flat IR" — LocalCSE after Flatten, once SimplifyLocals (no tees, no
  // block results) has dropped the redundant locals Flatten adds. Upstream's own -O4 extra.
  ...(opts.optimizeLevel >= 4 ? ['Flatten', 'SimplifyLocalsNoTeeNoStructure', 'LocalCSE'] : []),
  'DCE',
  'PickLoadSigns',
  'Vacuum',
  'RemoveUnusedBrs',
  'RemoveUnusedNames',
  'OptimizeInstructions',
  // Constants flow through locals, then what they make known is computed, and
  // a computed constant written to a local flows on — until nothing changes
  // (open-work 23, E2: two fixed rounds; open-work 31, step 8: to the fixed
  // point, as upstream's precompute-propagate loops).
  'PrecomputePropagate',
  'OptimizeInstructions',
  // A local.set moved past a conditional branch, or into the if arm that reads it: after
  // precompute, from -O2 or -Oz, as upstream (open-work 63, step 64).
  ...(opts.optimizeLevel >= 2 || opts.shrinkLevel >= 2 ? ['CodePushing'] : []),
  // Sets sunk into their reads, with no block or `if` results yet, before CoalesceLocals — where
  // upstream places simplify-locals-nostructure (open-work 31, step 54, the owner's call: faithful;
  // six -Oz +11, corpus -Oz −516). Upstream follows it with vacuum, reorder-locals and
  // remove-unused-brs; here those cost six -Oz +245, so they are left out.
  'SimplifyLocalsNoStructure',
  // A read of a copy reads the original where it still holds the value, so
  // CoalesceLocals can drop the copy — before it, at -O3 / -Oz, as upstream
  // places merge-locals (open-work 31, step 15: six -Oz −121, corpus −628;
  // again before the second CoalesceLocals, 0).
  ...(opts.optimizeLevel >= 3 || opts.shrinkLevel >= 2 ? ['MergeLocals'] : []),
  'CoalesceLocals',
  'ReorderLocals',
  'SimplifyLocals',
  'LocalCSE',
  // Again, as upstream schedules it after simplify-locals: the reads and
  // writes SimplifyLocals removed leave locals to merge and drop (open-work
  // 2, step 4a: corpus -Oz −2.9 KB; moving it here instead of running it
  // twice keeps only −2.3 KB).
  'CoalesceLocals',
  'ReorderLocals',
  // And again: SimplifyLocals sank constants into their uses, so a tree of
  // constants, or an `if` on one, is there to fold only now (open-work 31,
  // step 8; the next -Oz run used to find them).
  'PrecomputePropagate',
  // What both arms of an `if` end with, written once — after the locals
  // settle, as upstream places code-folding (open-work 2, step 6c).
  'CodeFolding',
  // A block a statement evaluates first gives its leading children to the statement's list —
  // an inlined callee's wrapper, mostly — where upstream places merge-blocks, before
  // remove-unused-brs (open-work 31, step 37).
  'MergeBlocks',
  // And the branches folding leaves: a terminating tail becomes `br
  // $folding-inner`, so `if (c) (then (call $panic …) (unreachable))` is now
  // `if (c) (then (br …))`, a `br_if`. Upstream runs remove-unused-brs after
  // code-folding too (open-work 31).
  'RemoveUnusedBrs',
  // The labels its threading left unnamed, so Vacuum can splice their blocks
  // (upstream: remove-unused-names after this remove-unused-brs).
  'RemoveUnusedNames',
  // And again, for the blocks remove-unused-brs left, as upstream.
  'MergeBlocks',
  // What the conditions branched on prove about locals, folded — where upstream places
  // constraint-analysis, after the branches settle (open-work 31, step 31).
  ...(opts.optimizeLevel >= 3 || opts.shrinkLevel >= 1 ? ['ConstraintAnalysis'] : []),
  // A set of the value its local already holds, removed — where upstream places rse: "after all
  // coalesce-locals, and before a final vacuum" (it lengthens live ranges; open-work 31, step 57).
  'RedundantSetElimination',
  'Vacuum',
];

function getDefaultOptimizationPasses(opts: PassOptions): string[] {
  const passes: string[] = [];

  // Identical functions merged, first of the global pre-passes as upstream ("fast, and saves
  // work later"), and again after inlining (open-work 31, step 34).
  passes.push('DuplicateFunctionElimination');

  // RemoveUnusedModuleElements where upstream schedules it: once BEFORE the
  // function passes from -O2 ("a global cleanup before anything heavy",
  // addDefaultGlobalOptimizationPrePasses) and once at the END at every level
  // (addDefaultGlobalOptimizationPostPasses). 🔧 It ran at -Os / -Oz only, so
  // -O1 / -O2 kept every dead function and -O3 removed them only through an
  // Inlining side effect (divergence I1, retired 2026-09-14: corpus -O1 / -O2
  // −39% bytes, -O3 −13%, -Os / -Oz unchanged; `dead_function_removal.test.ts`).
  if (opts.optimizeLevel >= 2) passes.push('RemoveUnusedModuleElements');
  // Calls to run-once functions that certainly ran already, removed: upstream's pre-passes from
  // -O2, after remove-unused-module-elements (and memory-packing, which runs last here; open-work
  // 63, step 63).
  if (opts.optimizeLevel >= 2) passes.push('OnceReduction');
  // Before the function passes, which then fold in the constants it turns
  // parameters into (open-work 2, step 4b; corpus -Oz −5.3 KB). Upstream runs
  // it after them and re-optimizes what changed: measured, −5.4 KB for four
  // more passes; both places, −5.6 KB. Since step 65 (open-work 63) it is upstream's
  // dae-optimizing in this slot; measured against upstream's slot and both: corpus −69 bytes,
  // six -Oz −14, six -O2 +1 (owner accepted 2026-12-16); upstream's slot, six -O2 +106.
  if (opts.optimizeLevel >= 2) passes.push('DeadArgumentEliminationOptimizing');

  if (opts.optimizeLevel === 1) {
    // Upstream's function passes at -O1, in its order (binaryen 134, `wasm-opt -O1 --debug`;
    // open-work 31 step 67): what level 1 leaves out of the -O2 list (pick-load-signs,
    // code-pushing, local-cse, code-folding, rse) left out, plain precompute. Our -O2 list with
    // upstream's level-1 conditions: six -O1 +350 over this. Not ported: optimize-noreturn.
    // Then DuplicateFunctionElimination and DuplicateImportElimination, as upstream's post
    // passes run them at every level (open-work 63, step 61).
    passes.push(
      'DCE',
      'RemoveUnusedNames',
      'RemoveUnusedBrs',
      'RemoveUnusedNames',
      'OptimizeInstructions',
      'Precompute',
      'SimplifyLocalsNoStructure',
      'Vacuum',
      'ReorderLocals',
      'RemoveUnusedBrs',
      'CoalesceLocals',
      'SimplifyLocals',
      'Vacuum',
      'ReorderLocals',
      'CoalesceLocals',
      'ReorderLocals',
      'Vacuum',
      'MergeBlocks',
      'RemoveUnusedBrs',
      'RemoveUnusedNames',
      'MergeBlocks',
      'Precompute',
      'OptimizeInstructions',
      'Vacuum',
      'DuplicateFunctionElimination',
      'DuplicateImportElimination',
    );
  }
  if (opts.optimizeLevel >= 2) {
    pushAll(passes, functionPasses(opts));
    // Inlining where upstream schedules it — after the function passes, at
    // every level from -O2 (`inlining-optimizing` in the post passes) — and
    // the function passes AGAIN after it, as `addUsefulPassesAfterInlining`
    // does: an inlined call leaves its arguments copied into locals, constant
    // operands to fold, a wrapper block to remove (open-work 2, step 5).
    // `isInlineable` decides what -O3 adds over -O2 / -Os / -Oz.
    // DAE again, before Inlining, as upstream's `dae-optimizing` sits: the
    // first round turned reads of immutable constant globals into constants
    // (Precompute, open-work 2 step 6d), so a parameter every caller now
    // passes the same constant becomes a local — measured on the corpus.
    // Three rounds: a function the round before shrank is now small enough to
    // inline, and its callers' constant arguments are DAE's again — what the
    // next -Oz run used to find (open-work 31, step 8: corpus -Oz −3.8 KB for
    // three rounds over one; a fourth, −71 bytes, not kept). Upstream's
    // inlining-optimizing iterates the same way.
    for (let round = 0; round < 3; round++) {
      // Directize before each Inlining (open-work 31, step 36): a `call_indirect` of a known slot
      // becomes a direct call, which this round can inline. Upstream runs it once, last.
      passes.push('DeadArgumentElimination', 'Directize', 'Inlining');
      pushAll(passes, functionPasses(opts));
      passes.push('Vacuum');
    }
    // Functions that differ only in constants, merged — at -Oz, after inlining
    // reduced the functions, as upstream's global post passes place it
    // (open-work 30, step 4).
    // "Optimizations show more functions as duplicate": upstream's post passes, before
    // merge-similar-functions.
    // Then DuplicateImportElimination, as upstream's post passes (open-work 63, step 61).
    passes.push('DuplicateFunctionElimination', 'DuplicateImportElimination');
    if (opts.shrinkLevel >= 2) passes.push('MergeSimilarFunctions');
  }
  if (opts.shrinkLevel >= 1) {
    passes.push('Vacuum');
  }
  // Upstream's post passes, after merge-similar-functions (open-work 31 step 50): the optimizing
  // form from -O2 or -Oz, the plain one below.
  if (opts.optimizeLevel >= 1) {
    passes.push(
      opts.optimizeLevel >= 2 || opts.shrinkLevel >= 2
        ? 'SimplifyGlobalsOptimizing'
        : 'SimplifyGlobals',
    );
  }
  // And last, where upstream's post passes place it, at every level.
  if (opts.optimizeLevel >= 1) passes.push('Directize');
  if (opts.optimizeLevel >= 1) passes.push('RemoveUnusedModuleElements');
  // The most-used globals first, after the dead ones are gone: from -O2 or -Os, after
  // remove-unused-module-elements, as upstream's post passes (open-work 63, step 62).
  if (opts.optimizeLevel >= 2 || opts.shrinkLevel >= 1) passes.push('ReorderGlobals');
  // The data segments as the fewest bytes that build the same image, in the
  // post passes at every level as upstream runs memory-packing (open-work 2,
  // step 6e).
  if (opts.optimizeLevel >= 1) passes.push('MemoryPacking');
  // Last: the types nothing refers to once the module's other elements have
  // gone — which upstream's writer leaves out by construction (open-work 6).
  if (opts.optimizeLevel >= 1) passes.push('RemoveUnusedTypes');

  return passes;
}
