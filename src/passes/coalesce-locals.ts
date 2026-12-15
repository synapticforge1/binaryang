// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/CoalesceLocals.cpp, src/cfg/liveness-traversal.h
// Copyright 2016, 2017 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/coalesce-locals
 *
 * CoalesceLocals pass — reduces the number of distinct local variable slots.
 *
 * **Implementation: CFG-based liveness + greedy graph colouring.**
 *
 * For each function, the pass:
 *
 * 1. Builds a control-flow graph over the function body (handling `block`,
 *    `if`, `loop`, `br` / `br_if` / `br_table`, `return`, `unreachable`,
 *    `throw` / `try` / `try_table`).
 * 2. Runs backward-flow liveness to compute, per basic block, the set of
 *    locals live on entry (`start`) and on exit (`end`). This is a standard
 *    monotonically-growing fixed-point.
 * 3. Determines which `local.set` / `local.tee` instructions are *effective*
 *    (their value can be read by a later use) and which `local.get`s end a
 *    live range — both fall out of the backward scan over each block's
 *    actions starting from the block's `end`.
 * 4. Builds an interference graph by walking each block forward, numbering the
 *    value each local holds: at each effective set, every live local holding a
 *    different value interferes with it. A COPY (`local.set x (local.get y)` or
 *    `local.set x (local.tee y …)`) gives x y's number, a constant its
 *    literal's, and a variable starts as its type's zero.
 *    Params interfere with each other pairwise; zero-initialised locals that
 *    are live at function entry interfere with every param.
 * 5. Greedily colours the interference graph, as upstream's `pickIndices`:
 *    copies weigh pairs of locals (2 each, a back edge's 1 more), the
 *    variables go most-copied first, and each takes the fitting slot — a
 *    PARAM's included — it shares the most copy weight with; done in the
 *    natural order and the reverse, the one removing more copies wins.
 * 6. Rewrites the body: renames local indices through the mapping, replaces
 *    ineffective `local.set` with `drop`, replaces ineffective `local.tee`
 *    with the bare value, and drops a copy onto its own slot. The
 *    `fn.locals` array is rebuilt to match the new slot count.
 *
 * Because liveness is computed across CFG edges, values that flow around
 * loop back-edges are kept live across the back-edge — so two locals whose
 * values are simultaneously live on different iterations are correctly
 * treated as interfering. This closes the residual gap from the previous
 * ordinal-based segment model.
 *
 * Reference: `WebAssembly/binaryen/src/passes/CoalesceLocals.cpp`,
 * `WebAssembly/binaryen/src/cfg/liveness-traversal.h`
 *
 * @license MIT
 */

import {
  asRegion,
  type Expression,
  ExpressionKind,
  type LocalTeeExpr,
  makeDrop,
  makeNop,
} from '../ir/expressions.ts';
import type { WasmFunction, WasmModule } from '../ir/module.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';
import { mapExpression, walkExpression } from '../ir/walk.ts';
import { buildCFG, type CFG, computeLiveness, type LivenessAction } from './cfg.ts';
import {
  type Const,
  constF32,
  constF64,
  constI32,
  constI64,
  constV128,
  requireIndex,
  type ValueType,
  varIndex,
} from '../ir/ir.ts';
import { Type } from '../core/types.ts';

// ---------------------------------------------------------------------------
// Pass class
// ---------------------------------------------------------------------------

/**
 * Eliminates dead local writes and merges non-interfering locals into shared
 * slots using a CFG-based liveness analysis.
 */
export class CoalesceLocalsPass implements Pass {
  readonly name = 'CoalesceLocals';
  readonly description =
    'Eliminates dead local writes and merges non-interfering locals into shared slots.';
  readonly requiresNonNullableLocalFixups = true;

  run(module: WasmModule, _options: PassOptions): void {
    for (const fn of module.functions) {
      _coalesceFunction(fn);
    }
  }
}

registerPass(CoalesceLocalsPass);

// ---------------------------------------------------------------------------
// Per-function implementation
// ---------------------------------------------------------------------------

/**
 * The most REFERENCED locals (parameters included) a function may have for this pass to colour
 * it; a function with more is left as it is, which is always correct for an optimization.
 * Colouring costs the square of that count (one interference bit per pair, each local checked
 * against each slot's members), and the count is the input's: one 35-byte function declaring the
 * reader's maximum of 1,000,000 locals ran this pass for hours and gigabytes (security review
 * round 2, 2026-11-13). Measured 2026-11-13 at this budget: see `coalesce_budget.test.ts`.
 * Upstream colours any count. Locals NOTHING references cost nothing here at any count: they
 * interfere with nothing, so each goes straight to the lowest slot of its type — the slot the
 * colouring itself chose for them.
 */
export const COALESCE_MAX_REFERENCED_LOCALS = 20_000;

/**
 * The most entries the blocks' live-in and live-out sets may hold together (blocks × live locals;
 * the live sets are one Set of numbers per block, some 40 bytes an entry): 2^23. A function with
 * 10,000 locals each read in one of 10,000 loops took 40 s and gigabytes. A function that passes
 * it is left as it is (still correct). Upstream has no such bound.
 */
export const COALESCE_MAX_LIVENESS_CELLS = 1 << 23;

function _coalesceFunction(fn: WasmFunction): void {
  const numLocals = fn.locals.length;
  if (numLocals === 0) return;
  const numParams = fn.sig.params.length;

  // 1. CFG + liveness ------------------------------------------------------
  const cfg = buildCFG(fn.body, fn.bodyFrameLabel);
  if (!computeLiveness(cfg, COALESCE_MAX_LIVENESS_CELLS)) return;

  // The locals anything references: the params, every local an action reads or writes, and
  // any live at entry. Only these can interfere; the matrix is over them alone.
  const compact = new Int32Array(numLocals).fill(-1);
  let referenced = 0;
  const reference = (x: number) => {
    if (x >= 0 && x < numLocals && compact[x] === -1) compact[x] = referenced++;
  };
  for (let i = 0; i < numParams; i++) reference(i);
  for (const x of cfg.entry.start) reference(x);
  for (const b of cfg.blocks) for (const a of b.actions) reference(a.index);
  if (referenced > COALESCE_MAX_REFERENCED_LOCALS) return;

  // 2. Per-block effective-set / ends-live-range maps ----------------------
  // For each LocalSet/LocalTee origin, was its result ever used?
  // For each LocalGet origin, was it the last use within its block?
  const effectiveSet = new Set<Expression>();
  const endsLiveRange = new Set<Expression>();
  for (const b of cfg.blocks) {
    _classifyActions(b.actions, b.end, effectiveSet, endsLiveRange);
  }

  // 3. Interference matrix -------------------------------------------------
  // Upper-triangular: interferes(low, high) only, over the referenced locals.
  const interferes = new _InterferenceMatrix(compact, referenced);

  // Params interfere with each other so they can never be merged.
  for (let i = 0; i < numParams; i++) {
    for (let j = i + 1; j < numParams; j++) interferes.set(i, j);
  }
  // Locals live at function entry but not in the param range are reading the
  // wasm-spec zero-init value before any set. They interfere with all params
  // because their "value" is conceptually a set at function start.
  for (const x of cfg.entry.start) {
    if (x >= numParams) {
      for (let p = 0; p < numParams; p++) interferes.set(p, x);
    }
  }

  // Per-block forward scan to record interference at each effective set. One value numbering
  // for the whole function, as upstream's: a constant has one number in every block.
  const numbering = new _ValueNumbering();
  for (const b of cfg.blocks) {
    const initial = b === cfg.entry
      ? (x: number) => x < numParams ? numbering.unique() : numbering.ofZero(fn.locals[x]!.type)
      : () => numbering.unique();
    _markBlockInterference(b, initial, numbering, effectiveSet, endsLiveRange, interferes);
  }

  // 4. Slot assignment: upstream's `pickIndices` ---------------------------
  // The locals the body never names at all: no slot, so their declaration goes — what upstream's
  // ReorderLocals does for a local with no uses. 🔧 Open-work 31 step 30: such a local took the
  // lowest slot of its type, or a new slot when its type had none, and stayed declared (176
  // corpus modules; a pass after the last CoalesceLocals removed its last use). A local named
  // only in code the CFG does not reach is still named, and keeps a slot below.
  const named = new Uint8Array(numLocals);
  walkExpression(fn.body, (e) => {
    if (
      e.kind === ExpressionKind.LocalGet || e.kind === ExpressionKind.LocalSet ||
      e.kind === ExpressionKind.LocalTee
    ) {
      const x = requireIndex(e.var, 'local index');
      if (x >= 0 && x < numLocals) named[x] = 1;
    }
  });

  // Copies weigh each pair of locals (upstream's `copies` / `totalCopies`): placing the two in one
  // slot turns the copy into a copy onto itself, which the rewrite removes.
  const copies = _copyWeights(cfg);

  /**
   * Upstream's `pickIndicesFromOrder`: the params keep their slots; each variable, in `order`,
   * takes the fitting slot whose members it shares the most copy weight with (the first, on a
   * tie; a PARAM's slot included — 🔧 open-work 2, step 1), else a new slot. `removed` is
   * upstream's count of the copies that removes.
   */
  const pickSlots = (order: readonly number[]) => {
    const mapping = new Array<number>(numLocals).fill(-1);
    for (let i = 0; i < numParams; i++) mapping[i] = i;
    // Slot → its type (its first member's), and the REFERENCED locals assigned to it: an
    // unreferenced member interferes with nothing, so it is never checked against.
    const slotType: unknown[] = [];
    const slotMembers: number[][] = [];
    /** The lowest slot of each type: where a local that interferes with nothing goes. */
    const lowestOfType = new Map<unknown, number>();
    const openSlot = (slot: number, type: unknown) => {
      slotType[slot] = type;
      slotMembers[slot] = [];
      if (!lowestOfType.has(type)) lowestOfType.set(type, slot);
    };
    for (let i = 0; i < numParams; i++) {
      openSlot(i, fn.locals[i]!.type);
      slotMembers[i]!.push(i);
    }
    let nextSlot = numParams;
    let removed = 0;
    const slotCopies = new Map<number, number>();
    for (const local of order) {
      const type = fn.locals[local]!.type;
      if (compact[local] === -1) {
        // Referenced by nothing, so no copies: the lowest slot of its type, as the search below
        // would find; a new slot when there is none.
        let slot = lowestOfType.get(type);
        if (slot === undefined) {
          slot = nextSlot++;
          openSlot(slot, type);
        }
        mapping[local] = slot;
        continue;
      }
      // Each placed slot's copy weight with this local, as upstream's one-byte `newCopies` sums
      // it (so wrapping at 256).
      slotCopies.clear();
      for (const [partner, weight] of copies.partners(local)) {
        const slot = mapping[partner]!;
        if (slot >= 0) slotCopies.set(slot, ((slotCopies.get(slot) ?? 0) + weight) & 0xff);
      }
      let found = -1;
      let foundCopies = 0;
      for (let slot = 0; slot < nextSlot; slot++) {
        if (slotType[slot] !== type) continue;
        if (slotMembers[slot]!.some((m) => interferes.get(m, local))) continue;
        const c = slotCopies.get(slot) ?? 0;
        if (found === -1 || c > foundCopies) {
          found = slot;
          foundCopies = c;
        }
      }
      if (found === -1) {
        found = nextSlot++;
        openSlot(found, type);
        // Upstream's own count here reads the NEW SLOT's number as a local's
        // (`getCopies(found, actual)`); kept, as it decides between the two orders.
        removed += copies.get(found, local);
      } else {
        removed += foundCopies;
      }
      mapping[local] = found;
      slotMembers[found]!.push(local);
    }
    return { mapping, nextSlot, removed };
  };

  // Upstream's `pickIndices`: the variables by total copy weight, most first, a tie in the
  // natural order; then the same in the reverse order; the one removing more copies wins, then
  // the one with fewer slots. (A local the body never names is in neither: it has no slot.)
  const vars: number[] = [];
  for (let local = numParams; local < numLocals; local++) if (named[local] === 1) vars.push(local);
  const byWeight = (base: number[]) => base.sort((x, y) => copies.total(y) - copies.total(x));
  const natural = pickSlots(byWeight([...vars]));
  const reverse = pickSlots(byWeight(vars.reverse()));
  const picked = reverse.removed > natural.removed ||
      (reverse.removed === natural.removed && reverse.nextSlot < natural.nextSlot)
    ? reverse
    : natural;
  const { mapping, nextSlot } = picked;

  // 5. Rewrite the body ----------------------------------------------------
  const mappingChanged = mapping.some((v, i) => v !== i);
  const hasIneffective = _hasAnyIneffective(cfg, effectiveSet);

  if (mappingChanged || hasIneffective) {
    fn.body = asRegion(_rewriteBody(fn.body, mapping, effectiveSet));
  }

  // 6. Rebuild fn.locals ---------------------------------------------------
  if (mappingChanged) {
    const newLocals = new Array(nextSlot);
    for (let i = 0; i < numParams; i++) newLocals[i] = fn.locals[i];
    for (let i = numParams; i < numLocals; i++) {
      // A variable sharing a PARAM's slot, or one with none (never named), declares nothing.
      if (mapping[i]! >= numParams) newLocals[mapping[i]!] = fn.locals[i]!;
    }
    // Every slot from numParams to nextSlot-1 was allocated by the loop above,
    // so a gap is an invariant violation in the colouring. Filling it with an
    // arbitrary other local's type (the old `fn.locals[numParams] ?? fn.locals[0]`)
    // would hand the slot the WRONG TYPE and encode a different program —
    // exactly the guessed-default shape the robustness contract forbids. A
    // "can't happen" that silently miscompiles when it does happen is worse
    // than a throw.
    for (let i = numParams; i < nextSlot; i++) {
      if (!newLocals[i]) {
        throw new Error(
          `CoalesceLocals: slot ${i} of ${nextSlot} was never assigned a local in ` +
            `function ${fn.name} — interference colouring left a gap`,
        );
      }
    }
    fn.locals = newLocals;
  }
}

// ---------------------------------------------------------------------------
// Backward classification: effective sets + ends-live-range gets
// ---------------------------------------------------------------------------

function _classifyActions(
  actions: LivenessAction[],
  liveAtEnd: ReadonlySet<number>,
  effectiveSet: Set<Expression>,
  endsLiveRange: Set<Expression>,
): void {
  const live = new Set(liveAtEnd);
  for (let i = actions.length - 1; i >= 0; i--) {
    const a = actions[i]!; // bounded by the loop header
    if (a.kind === 'get') {
      if (!live.has(a.index)) {
        endsLiveRange.add(a.origin);
        live.add(a.index);
      }
    } else {
      // set / tee
      if (live.has(a.index)) {
        effectiveSet.add(a.origin);
        live.delete(a.index);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Forward interference marking for one block
// ---------------------------------------------------------------------------

/**
 * Locals interfere where their live ranges overlap AND they may hold different values — upstream's
 * `calculateInterferences`. Each local carries a value number through the block: a set of a
 * `local.get` or a `local.tee` (a COPY) takes its source's number, a constant its literal's, any
 * other value a new one; an effective set interferes with every live local whose number differs.
 * A local's number at the block's start is `initial`'s (lazily, as only the locals the block
 * touches matter): at the entry a param's is unique and a variable's is its type's zero, elsewhere
 * each is unique ("might have a different value at the start"). 🔧 Open-work 31: only a set of a
 * bare `local.get` counted, so `local.set $a (local.tee $t …)` — Flatten's copy once
 * SimplifyLocalsNoStructure sinks its value — kept two locals for one value (six -O4 +1,684).
 */
function _markBlockInterference(
  block: { actions: LivenessAction[]; start: ReadonlySet<number> },
  initial: (local: number) => number,
  numbering: _ValueNumbering,
  effectiveSet: ReadonlySet<Expression>,
  endsLiveRange: ReadonlySet<Expression>,
  interferes: _InterferenceMatrix,
): void {
  const values = new Map<number, number>();
  const numberOf = (x: number): number => {
    let v = values.get(x);
    if (v === undefined) values.set(x, v = initial(x));
    return v;
  };
  const live = new Set(block.start);
  for (const a of block.actions) {
    if (a.kind === 'get') {
      if (endsLiveRange.has(a.origin)) live.delete(a.index);
      continue;
    }
    // set / tee: the value it writes, numbered even when nothing reads it (a copy of it may be).
    const value = _setValue(a.origin);
    const number = value.kind === ExpressionKind.LocalGet || value.kind === ExpressionKind.LocalTee
      ? numberOf(requireIndex(value.var, 'local index'))
      : numbering.of(value);
    values.set(a.index, number);
    if (!effectiveSet.has(a.origin)) continue;
    for (const other of live) {
      if (other !== a.index && numberOf(other) !== number) interferes.set(other, a.index);
    }
    live.add(a.index);
  }
}

/** The value a `local.set` / `local.tee` action's origin writes. */
function _setValue(set: Expression): Expression {
  if (set.kind !== ExpressionKind.LocalSet && set.kind !== ExpressionKind.LocalTee) {
    throw new Error(`CoalesceLocals: a set action's origin is a ${set.kind}`);
  }
  return set.value;
}

/**
 * Upstream's `ValueNumbering` (`src/ir/numbering.h`): a constant's number is its literal's, so two
 * locals given the same constant hold one value; anything else gets a number of its own. Numeric
 * constants only: a reference constant (`ref.null`, `ref.func`, `ref.i31`) and a reference
 * local's default get their own numbers here, which can only keep apart what upstream merges.
 */
class _ValueNumbering {
  #next = 0;
  readonly #literals = new Map<string, number>();
  unique(): number {
    return this.#next++;
  }
  #ofKey(key: string): number {
    let v = this.#literals.get(key);
    if (v === undefined) this.#literals.set(key, v = this.#next++);
    return v;
  }
  of(e: Expression): number {
    return e.kind === ExpressionKind.Const ? this.#ofKey(_literalKey(e.value)) : this.unique();
  }
  /** A variable's value at the function's entry: its type's zero. */
  ofZero(type: ValueType): number {
    const zero = _ZEROS.get(type);
    return zero === undefined ? this.unique() : this.#ofKey(_literalKey(zero));
  }
}

const _ZEROS = new Map<unknown, Const>([
  [Type.I32, constI32(0)],
  [Type.I64, constI64(0n)],
  [Type.F32, constF32(0)],
  [Type.F64, constF64(0n)],
  [Type.V128, constV128(new Uint8Array(16))],
]);

/** A numeric literal as a key: its type and its bits. */
function _literalKey(c: Const): string {
  switch (c.type) {
    case Type.I32:
      return `i32 ${c.value | 0}`;
    case Type.I64:
      return `i64 ${BigInt.asIntN(64, c.value)}`;
    case Type.F32:
      return `f32 ${c.bits >>> 0}`;
    case Type.F64:
      return `f64 ${BigInt.asUintN(64, c.bits)}`;
    case Type.V128:
      return `v128 ${c.bytes.join(',')}`;
  }
}

/**
 * The local a copy reads, or -1 — upstream's `getCopy`: a `local.set` / `local.tee` whose value is
 * a `local.get`, or an `if` with an arm that is one (the `then` arm first).
 */
function _copySource(set: Expression): number {
  if (set.kind !== ExpressionKind.LocalSet && set.kind !== ExpressionKind.LocalTee) return -1;
  const v = set.value;
  if (v.kind === ExpressionKind.LocalGet) return requireIndex(v.var, 'local index');
  if (v.kind === ExpressionKind.If) {
    for (const arm of [v.ifTrue, v.ifFalse]) {
      const only = arm?.children.length === 1 ? arm.children[0]! : undefined;
      if (only?.kind === ExpressionKind.LocalGet) return requireIndex(only.var, 'local index');
    }
  }
  return -1;
}

/**
 * The copy weight of each pair of locals and each local's total — upstream's liveness walk's
 * `addCopy`: every copy the CFG reaches weighs 2 (a pair's weight capped at 255), and one in a
 * block that only jumps back to a loop's top 1 more ("a copy on a backedge can be especially
 * costly", `increaseBackEdgePriorities`). Sparse: a function may declare a million locals that
 * nothing copies.
 */
function _copyWeights(cfg: CFG): {
  get(x: number, y: number): number;
  total(x: number): number;
  partners(x: number): Iterable<[number, number]>;
} {
  const pairs = new Map<number, Map<number, number>>();
  const totals = new Map<number, number>();
  const NONE = new Map<number, number>();
  const add = (x: number, y: number) => {
    let row = pairs.get(x);
    if (row === undefined) pairs.set(x, row = new Map());
    const weight = Math.min(row.get(y) ?? 0, 254) + 1;
    row.set(y, weight);
    pairs.get(y)?.set(x, weight) ?? pairs.set(y, new Map([[x, weight]]));
    totals.set(x, (totals.get(x) ?? 0) + 1);
    totals.set(y, (totals.get(y) ?? 0) + 1);
  };
  const addCopies = (actions: readonly LivenessAction[], times: number) => {
    for (const a of actions) {
      if (a.kind !== 'set') continue;
      const source = _copySource(a.origin);
      if (source < 0) continue;
      for (let k = 0; k < times; k++) add(a.index, source);
    }
  };
  for (const b of cfg.blocks) addCopies(b.actions, 2);
  for (const top of cfg.loopTops) {
    // The first edge enters the loop; the others are back edges. Only an unconditional one.
    for (let k = 1; k < top.in.length; k++) {
      const arriving = top.in[k]!;
      if (arriving.out.length === 1) addCopies(arriving.actions, 1);
    }
  }
  return {
    get: (x, y) => pairs.get(x)?.get(y) ?? 0,
    total: (x) => totals.get(x) ?? 0,
    partners: (x) => pairs.get(x) ?? NONE,
  };
}

// ---------------------------------------------------------------------------
// Upper-triangular interference matrix
// ---------------------------------------------------------------------------

/**
 * Over the REFERENCED locals only, by their compact number (`compact[local]`, -1 for a local
 * nothing references, which interferes with nothing), one BIT per pair: at the budget's 20,000,
 * 25 MB (a byte per pair over every declared local was 5 × 10^11 bytes at 1,000,000).
 */
class _InterferenceMatrix {
  private readonly n: number;
  private readonly bits: Uint8Array;
  private readonly compact: Int32Array;
  constructor(compact: Int32Array, n: number) {
    this.compact = compact;
    this.n = n;
    const pairs = Math.max(0, (n * (n - 1)) / 2);
    this.bits = new Uint8Array(Math.ceil(pairs / 8));
  }
  /** The pair's bit, or -1 when either local is out of range or referenced by nothing. */
  private bitOf(a: number, b: number): number {
    if (a === b || a < 0 || b < 0 || a >= this.compact.length || b >= this.compact.length) {
      return -1;
    }
    const x = this.compact[a]!, y = this.compact[b]!;
    if (x < 0 || y < 0) return -1;
    const low = x < y ? x : y;
    const high = x < y ? y : x;
    // pair (i, j), i < j → i * n - i*(i+1)/2 + (j - i - 1)
    return low * this.n - (low * (low + 1)) / 2 + (high - low - 1);
  }
  set(a: number, b: number): void {
    const i = this.bitOf(a, b);
    if (i >= 0) this.bits[i >>> 3]! |= 1 << (i & 7);
  }
  get(a: number, b: number): boolean {
    const i = this.bitOf(a, b);
    return i >= 0 && (this.bits[i >>> 3]! & (1 << (i & 7))) !== 0;
  }
}

// ---------------------------------------------------------------------------
// Body rewrite — rename indices + replace ineffective sets/tees
// ---------------------------------------------------------------------------

function _hasAnyIneffective(cfg: CFG, effectiveSet: ReadonlySet<Expression>): boolean {
  for (const b of cfg.blocks) {
    for (const a of b.actions) {
      if (a.kind === 'set' && !effectiveSet.has(a.origin)) return true;
    }
  }
  return false;
}

/** Symbol marker stamped on each ineffective `LocalSet` / `LocalTee` so the
 *  rewrite phase below can identify them after `mapExpression`'s bottom-up walk
 *  has spread-copied their parents. See `_rewriteBody`. */
const _INEFFECTIVE = Symbol('binaryen-ts:CoalesceLocals:ineffective');

function _markIneffective(e: Expression): void {
  (e as unknown as { [k: symbol]: unknown })[_INEFFECTIVE] = true;
}

function _isIneffective(e: Expression): boolean {
  return (e as unknown as { [k: symbol]: unknown })[_INEFFECTIVE] === true;
}

function _rewriteBody(
  expr: Expression,
  mapping: number[],
  effectiveSet: ReadonlySet<Expression>,
): Expression {
  // PRE-PASS: mark each ineffective `LocalSet` / `LocalTee` on the ORIGINAL
  // node with a `Symbol` property.
  //
  // Why we can't just check `effectiveSet.has(e)` in the rewrite callback:
  // `mapExpression` is bottom-up and `_mapChildren` UNCONDITIONALLY spreads
  // (`{ ...expr, value: mapped }`) — so by the time the callback sees a parent
  // `LocalSet`, any descendant `LocalGet` that got renamed has already caused
  // every ancestor on the path to be rebuilt as a fresh object. The `e` the
  // callback receives is therefore a brand-new spread copy with a different
  // identity from the one `cfg.blocks[*].actions[*].origin` recorded, so
  // `effectiveSet.has(e)` was guaranteed to return `false` — and every set
  // came out as a drop. (Including loop-carried writes: `_fib`'s accumulator
  // updates were all turned into drops, so the function always returned 0.)
  //
  // Object spread copies own-enumerable properties INCLUDING symbol-keyed ones,
  // so a marker stamped on the original here survives every rebuild on the way
  // up — the rewrite callback can read it from the spread copy.
  walkExpression(expr, (e) => {
    if (e.kind === ExpressionKind.LocalSet || e.kind === ExpressionKind.LocalTee) {
      if (!effectiveSet.has(e)) _markIneffective(e);
    }
  });

  /** Whether `value` (already renamed) reads the very slot being written. */
  const readsSlot = (value: Expression, slot: number) =>
    value.kind === ExpressionKind.LocalGet && requireIndex(value.var, 'local index') === slot;
  /** A tee of `slot` (already renamed): writing its value to `slot` again does nothing more. */
  const teesSlot = (value: Expression, slot: number): value is LocalTeeExpr =>
    value.kind === ExpressionKind.LocalTee && requireIndex(value.var, 'local index') === slot;

  return mapExpression(expr, (e) => {
    if (e.kind === ExpressionKind.LocalSet) {
      // `e.value` here is already the post-rewrite (renamed) value subtree.
      if (_isIneffective(e)) return makeDrop(e.value);
      const cur = requireIndex(e.var, 'local index');
      const slot = mapping[cur] ?? cur;
      // A copy onto ITSELF once coalesced does nothing (upstream drops it too).
      if (readsSlot(e.value, slot)) return makeNop();
      // A set of a tee of its own slot (a copy through a tee, coalesced): the set of the value,
      // as upstream's `set->value = subSet->value`.
      if (teesSlot(e.value, slot)) return { ...e, var: varIndex(slot), value: e.value.value };
      if (slot !== cur) return { ...e, var: varIndex(slot) };
      return e;
    }
    if (e.kind === ExpressionKind.LocalTee) {
      // Tee both writes and pushes the value. If the write is ineffective,
      // the tee degrades to just the (already-rewritten) value.
      if (_isIneffective(e)) return e.value;
      const cur = requireIndex(e.var, 'local index');
      const slot = mapping[cur] ?? cur;
      // A tee of the slot it writes is just that read.
      if (readsSlot(e.value, slot)) return e.value;
      // A tee of a tee of the same slot: the inner one alone.
      if (teesSlot(e.value, slot)) return e.value;
      if (slot !== cur) return { ...e, var: varIndex(slot) };
      return e;
    }
    if (e.kind === ExpressionKind.LocalGet) {
      const cur = requireIndex(e.var, 'local index');
      const slot = mapping[cur];
      if (slot !== undefined && slot !== cur) return { ...e, var: varIndex(slot) };
    }
    return e;
  });
}
