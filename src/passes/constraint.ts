// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/ir/constraint.h, src/ir/constraint.cpp, src/support/span.h (version_134)
// Copyright 2026 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/constraint
 *
 * Constraints on the values of locals, like `x >= 0`, `x < 42` and `x == y`, and inference from
 * them: whether `{ x == 10 }` proves `{ x >= 5 }` (open-work 31 step 31, ConstraintAnalysis).
 * Ported from binaryen 134's `ir/constraint`, function for function; the comments that explain
 * WHY are upstream's, shortened.
 *
 * This code follows the rules of logic (the excluded middle and so on). Floating-point values do
 * not (NaN), so the caller never asks about a float local: upstream analyses one only under
 * fast-math, which binaryang does not offer. A float constant is still PARSED (so an `and` of
 * a float comparison and an integer one parses as upstream's does), as an opaque literal that
 * proves nothing by value.
 *
 * Representation:
 *
 * - A literal ({@link Lit}) is an integer as its UNSIGNED bits in a bigint (upstream keeps a
 *   `uint64_t`), a float as its bits, or a null reference named by its HIERARCHY (`func`,
 *   `extern`, `any`, `exn`, shared or not; all nulls of one hierarchy are equal, as upstream's
 *   bottom-typed null literals are). Which hierarchy a reference type is in needs the module, so
 *   the parser asks a {@link ConstraintContext}.
 * - A term ({@link Term}) is a local index (a number) or a literal.
 * - Upstream's value types (copied on assignment) are classes here with explicit `clone()`.
 *
 * @license Apache-2.0
 */

import { Opcode } from '../core/opcode.ts';
import { type Expression, ExpressionKind } from '../ir/expressions.ts';
import { type ExprType, requireIndex } from '../ir/ir.ts';
import { ValType } from '../ir/types.ts';
import { visitChildren } from '../ir/walk.ts';

// ---------------------------------------------------------------------------
// Relational operators (upstream's Abstract::Op, relational part, in its order)
// ---------------------------------------------------------------------------

/** The relational operators, numbered in upstream's enum order (constraints sort by it). */
export const Op = {
  Eq: 0,
  Ne: 1,
  LtS: 2,
  LtU: 3,
  LeS: 4,
  LeU: 5,
  GtS: 6,
  GtU: 7,
  GeS: 8,
  GeU: 9,
} as const;
/** A relational operator. */
export type Op = typeof Op[keyof typeof Op];

const OP_NAMES = ['Eq', 'Ne', 'LtS', 'LtU', 'LeS', 'LeU', 'GtS', 'GtU', 'GeS', 'GeU'] as const;

/** Logical negation: `!(x < 10)` is `x >= 10`. */
export function negateRelational(op: Op): Op {
  switch (op) {
    case Op.Eq:
      return Op.Ne;
    case Op.Ne:
      return Op.Eq;
    case Op.LtS:
      return Op.GeS;
    case Op.LtU:
      return Op.GeU;
    case Op.LeS:
      return Op.GtS;
    case Op.LeU:
      return Op.GtU;
    case Op.GtS:
      return Op.LeS;
    case Op.GtU:
      return Op.LeU;
    case Op.GeS:
      return Op.LtS;
    case Op.GeU:
      return Op.LtU;
  }
}

/** Side flipping: `x < 10` is `10 > x`. */
export function flipRelational(op: Op): Op {
  switch (op) {
    case Op.Eq:
    case Op.Ne:
      return op;
    case Op.LtS:
      return Op.GtS;
    case Op.LtU:
      return Op.GtU;
    case Op.LeS:
      return Op.GeS;
    case Op.LeU:
      return Op.GeU;
    case Op.GtS:
      return Op.LtS;
    case Op.GtU:
      return Op.LtU;
    case Op.GeS:
      return Op.LeS;
    case Op.GeU:
      return Op.LeU;
  }
}

/** `==` and `!=`. */
export function isRelationalSymmetric(op: Op): boolean {
  return op === Op.Eq || op === Op.Ne;
}

/** The orderings. */
export function isRelationalAntisymmetric(op: Op): boolean {
  return !isRelationalSymmetric(op);
}

// ---------------------------------------------------------------------------
// Literals
// ---------------------------------------------------------------------------

/** A constant: an integer's unsigned bits, a float's bits, or a null of a hierarchy. */
export type Lit =
  | { readonly kind: 'i32' | 'i64'; readonly bits: bigint }
  | { readonly kind: 'f32' | 'f64'; readonly bits: bigint }
  | { readonly kind: 'null'; readonly hierarchy: string };

/** An integer literal kind. */
export type IntKind = 'i32' | 'i64';

const WIDTH = { i32: 32, i64: 64 } as const;

/** An integer literal from any integer value (wrapped to the width). */
export function intLit(kind: IntKind, value: number | bigint): Lit {
  return { kind, bits: BigInt.asUintN(WIDTH[kind], BigInt(value)) };
}

/** A null literal of a reference hierarchy. */
export function nullLit(hierarchy: string): Lit {
  return { kind: 'null', hierarchy };
}

function isIntLit(l: Lit): l is { kind: IntKind; bits: bigint } {
  return l.kind === 'i32' || l.kind === 'i64';
}

function signed(l: { kind: IntKind; bits: bigint }): bigint {
  return BigInt.asIntN(WIDTH[l.kind], l.bits);
}

/** Literal equality (upstream's `Literal::operator==`). */
export function litEquals(a: Lit, b: Lit): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'null') return a.hierarchy === (b as { hierarchy: string }).hierarchy;
  return a.bits === (b as { bits: bigint }).bits;
}

const KIND_ORDER = { i32: 0, i64: 1, f32: 2, f64: 3, null: 4 } as const;

/**
 * Literal order (upstream's `Literal::operator<`): by type, then the value read SIGNED (upstream
 * compares the `int32_t` / `int64_t` field). Upstream orders types by an id that differs between
 * runs for references; here the order is fixed, nulls of different hierarchies by name.
 */
export function litLess(a: Lit, b: Lit): boolean {
  if (a.kind !== b.kind) return KIND_ORDER[a.kind] < KIND_ORDER[b.kind];
  if (a.kind === 'null') return a.hierarchy < (b as { hierarchy: string }).hierarchy;
  if (isIntLit(a)) return signed(a) < signed(b as { kind: IntKind; bits: bigint });
  return BigInt.asIntN(64, a.bits) < BigInt.asIntN(64, (b as { bits: bigint }).bits);
}

function maxUnsigned(kind: IntKind): bigint {
  return (1n << BigInt(WIDTH[kind])) - 1n;
}
function maxSignedU(kind: IntKind): bigint {
  return (1n << BigInt(WIDTH[kind] - 1)) - 1n;
}

/** The largest signed value of an integer kind. */
export function signedMax(kind: IntKind): Lit {
  return { kind, bits: maxSignedU(kind) };
}
/** The smallest signed value of an integer kind. */
export function signedMin(kind: IntKind): Lit {
  return { kind, bits: maxSignedU(kind) + 1n };
}
/** The largest unsigned value of an integer kind. */
export function unsignedMax(kind: IntKind): Lit {
  return { kind, bits: maxUnsigned(kind) };
}

function isSignedMax(l: Lit): boolean {
  return isIntLit(l) && l.bits === maxSignedU(l.kind);
}
function isUnsignedMax(l: Lit): boolean {
  return isIntLit(l) && l.bits === maxUnsigned(l.kind);
}

/** `l + n`, wrapping. */
function addInt(l: Lit, n: bigint): Lit {
  if (!isIntLit(l)) throw new Error('constraint: adding to a non-integer literal');
  return intLit(l.kind, l.bits + n);
}

const FLOAT_VIEW = new DataView(new ArrayBuffer(8));

/** A float literal from a number. */
export function floatLit(kind: 'f32' | 'f64', n: number): Lit {
  if (kind === 'f32') {
    FLOAT_VIEW.setFloat32(0, n, true);
    return { kind, bits: BigInt(FLOAT_VIEW.getUint32(0, true)) };
  }
  FLOAT_VIEW.setFloat64(0, n, true);
  return { kind, bits: FLOAT_VIEW.getBigUint64(0, true) };
}

function floatValue(l: { kind: 'f32' | 'f64'; bits: bigint }): number {
  if (l.kind === 'f32') {
    FLOAT_VIEW.setUint32(0, Number(l.bits), true);
    return FLOAT_VIEW.getFloat32(0, true);
  }
  FLOAT_VIEW.setBigUint64(0, l.bits, true);
  return FLOAT_VIEW.getFloat64(0, true);
}

/**
 * A relational operator on two literals (upstream's `Literal::eq`, `ltS`, …): integers of one
 * kind, floats by VALUE for `==` / `!=` (so 0.0 == -0.0), nulls by hierarchy; undefined for
 * anything else.
 */
function compareLits(op: Op, a: Lit, b: Lit): boolean | undefined {
  if (op === Op.Eq || op === Op.Ne) {
    let eq: boolean;
    if (a.kind === 'f32' || a.kind === 'f64') {
      if (a.kind !== b.kind) return undefined;
      eq = floatValue(a) === floatValue(b as typeof a);
    } else {
      eq = litEquals(a, b);
    }
    return op === Op.Eq ? eq : !eq;
  }
  if (!isIntLit(a) || !isIntLit(b) || a.kind !== b.kind) return undefined;
  const as = signed(a);
  const bs = signed(b);
  switch (op) {
    case Op.LtS:
      return as < bs;
    case Op.LeS:
      return as <= bs;
    case Op.GtS:
      return as > bs;
    case Op.GeS:
      return as >= bs;
    case Op.LtU:
      return a.bits < b.bits;
    case Op.LeU:
      return a.bits <= b.bits;
    case Op.GtU:
      return a.bits > b.bits;
    case Op.GeU:
      return a.bits >= b.bits;
  }
}

/** A literal for printing: `i32:5`, `i64:-1`, `null:func`. */
export function litToString(l: Lit): string {
  if (l.kind === 'null') return `null:${l.hierarchy}`;
  if (isIntLit(l)) return `${l.kind}:${signed(l)}`;
  return `${l.kind}:0x${l.bits.toString(16)}`;
}

// ---------------------------------------------------------------------------
// Terms and constraints
// ---------------------------------------------------------------------------

/** A term: a local index, or a literal. */
export type Term = number | Lit;

/** Whether a term is a local. */
export function isLocalTerm(t: Term): t is number {
  return typeof t === 'number';
}

/** Term equality. */
export function termEquals(a: Term, b: Term): boolean {
  if (typeof a === 'number' || typeof b === 'number') return a === b;
  return litEquals(a, b);
}

/** Term order: locals before literals (upstream's variant index), then by value. */
export function termLess(a: Term, b: Term): boolean {
  const ai = typeof a === 'number';
  const bi = typeof b === 'number';
  if (ai !== bi) return ai;
  if (ai) return (a as number) < (b as number);
  return litLess(a as Lit, b as Lit);
}

/** A constraint: an operation and a term, like "is equal to 17" or "is less than local 6". */
export interface Constraint {
  readonly op: Op;
  readonly term: Term;
}

/** Build a constraint. */
export function cons(op: Op, term: Term): Constraint {
  return { op, term };
}

/** Constraint equality. */
export function constraintEquals(a: Constraint, b: Constraint): boolean {
  return a.op === b.op && termEquals(a.term, b.term);
}

/** Constraint order: by operator, then by term. */
export function constraintLess(a: Constraint, b: Constraint): boolean {
  if (a.op !== b.op) return a.op < b.op;
  return termLess(a.term, b.term);
}

/** The negated constraint. */
export function negateConstraint(c: Constraint): Constraint {
  return { op: negateRelational(c.op), term: c.term };
}

/** A constraint for printing. */
export function constraintToString(c: Constraint): string {
  const term = typeof c.term === 'number' ? `$${c.term}` : litToString(c.term);
  return `${OP_NAMES[c.op]} ${term}`;
}

// ---------------------------------------------------------------------------
// Spans (upstream support/span.h): inclusive [min, max] over the unsigned values
// ---------------------------------------------------------------------------

/** An inclusive span of unsigned values; empty when `min > max`. */
export type Span = readonly [bigint, bigint];
/** A union of up to two disjoint spans (upstream's `SpansU2`). */
export type Spans = readonly Span[];

function spanEmpty(s: Span): boolean {
  return s[0] > s[1];
}
function spanIntersection(a: Span, b: Span): Span | undefined {
  if (spanEmpty(a) || spanEmpty(b)) return undefined;
  const lo = a[0] > b[0] ? a[0] : b[0];
  const hi = a[1] < b[1] ? a[1] : b[1];
  return lo > hi ? undefined : [lo, hi];
}
function spanContains(a: Span, b: Span): boolean {
  // intersection(b) == b, where empty equals empty.
  const i = spanIntersection(a, b);
  if (i === undefined) return spanEmpty(b);
  return !spanEmpty(b) && i[0] === b[0] && i[1] === b[1];
}

/** Whether any span of `a` overlaps any span of `b`. */
export function spansOverlap(a: Spans, b: Spans): boolean {
  for (const s of a) for (const o of b) if (spanIntersection(s, o) !== undefined) return true;
  return false;
}

/** Whether every span of `b` lies in one span of `a`. */
export function spansContain(a: Spans, b: Spans): boolean {
  for (const o of b) if (!a.some((s) => spanContains(s, o))) return false;
  return true;
}

/** The kind of a term's literal, for spans: an integer kind, another kind, or none (a local). */
type SpanType = IntKind | 'other' | undefined;

function spansInternal(c: Constraint, type: SpanType, exact: boolean): Spans | undefined {
  const cc = typeof c.term === 'number' ? undefined : c.term;
  if (cc !== undefined) type = isIntLit(cc) ? cc.kind : 'other';
  if (type === 'other') return undefined; // references etc. do not convert to spans
  const maxU = type === 'i32' ? maxUnsigned('i32') : maxUnsigned('i64');
  const maxS = type === 'i32' ? maxSignedU('i32') : maxSignedU('i64');
  const minS = maxS + 1n;

  if (cc === undefined) {
    // Not a constant: nothing exact, but a strict inequality proves the bound is not the extreme.
    if (exact || type === undefined) return undefined;
    switch (c.op) {
      case Op.LtS:
        return [[0n, maxS - 1n], [maxS + 1n, maxU]];
      case Op.LtU:
        return [[0n, maxU - 1n]];
      case Op.GtS:
        return [[0n, minS - 1n], [minS + 1n, maxU]];
      case Op.GtU:
        return [[1n, maxU]];
      default:
        return undefined;
    }
  }

  const x = (cc as { bits: bigint }).bits;
  switch (c.op) {
    case Op.Eq:
      return [[x, x]];
    case Op.Ne:
      if (x === 0n) return [[1n, maxU]];
      if (x === maxU) return [[0n, maxU - 1n]];
      return [[0n, x - 1n], [x + 1n, maxU]];
    case Op.LtS:
      if (x === minS) return [];
      if (x > maxS) return [[maxS + 1n, x - 1n]];
      if (x === 0n) return [[maxS + 1n, maxU]];
      return [[0n, x - 1n], [maxS + 1n, maxU]];
    case Op.LtU:
      if (x === 0n) return [];
      return [[0n, x - 1n]];
    case Op.LeS:
      if (x > maxS) return [[maxS + 1n, x]];
      if (x === maxS) return [[0n, maxU]];
      return [[0n, x], [maxS + 1n, maxU]];
    case Op.LeU:
      return [[0n, x]];
    case Op.GtS:
      if (x === maxS) return [];
      if (x <= maxS) return [[x + 1n, maxS]];
      if (x === maxU) return [[0n, maxS]];
      return [[0n, maxS], [x + 1n, maxU]];
    case Op.GtU:
      if (x === maxU) return [];
      return [[x + 1n, maxU]];
    case Op.GeS:
      if (x === minS) return [[0n, maxU]];
      if (x <= maxS) return [[x, maxS]];
      return [[0n, maxS], [x, maxU]];
    case Op.GeU:
      return [[x, maxU]];
  }
}

/** The exact spans of a constraint, if it has them ("<=_u 100" is [0, 100]). */
export function getSpans(c: Constraint, type?: IntKind): Spans | undefined {
  return spansInternal(c, type, true);
}

/** Spans the constraint is proven to lie in (a superset; `x <_u $y` proves `x != MAX`). */
export function getProvenSpans(c: Constraint, type?: IntKind): Spans | undefined {
  return spansInternal(c, type, false);
}

// ---------------------------------------------------------------------------
// Proving
// ---------------------------------------------------------------------------

/** What one thing proves about another. */
export const Result = { True: 0, False: 1, Unknown: 2 } as const;
/** A {@link Result} value. */
export type Result = typeof Result[keyof typeof Result];

const trueFalse = (b: boolean): Result => (b ? Result.True : Result.False);

/** Whether `a op A` proves `a op' B`, for constants A and B. */
function provesConstantPair(aOp: Op, aC: Lit, bOp: Op, bC: Lit, recursing = false): Result {
  if (aOp === Op.Eq) {
    const v = compareLits(bOp, aC, bC);
    if (v !== undefined) return trueFalse(v);
  }
  // a != A =?=> a == B: false if A = B. a != A =?=> a != B: true if A = B.
  if (aOp === Op.Ne && (bOp === Op.Eq || bOp === Op.Ne) && compareLits(Op.Eq, aC, bC) === true) {
    return bOp === Op.Eq ? Result.False : Result.True;
  }
  // y => !x proves x => y false.
  if (!recursing && provesConstantPair(bOp, bC, aOp, aC, true) === Result.False) {
    return Result.False;
  }
  return Result.Unknown;
}

/** Whether `a aOp T` proves `a bOp T`, for one term T (the trivial cases handled before). */
function provesTermEqualPair(aOp: Op, bOp: Op): Result {
  switch (aOp) {
    case Op.Eq:
      if (bOp === Op.LeU || bOp === Op.LeS || bOp === Op.GeU || bOp === Op.GeS) return Result.True;
      if (bOp === Op.LtU || bOp === Op.LtS || bOp === Op.GtU || bOp === Op.GtS) {
        return Result.False;
      }
      break;
    case Op.LtS:
      if (bOp === Op.LeS || bOp === Op.Ne) return Result.True;
      if (bOp === Op.Eq || bOp === Op.GtS) return Result.False;
      break;
    case Op.GtS:
      if (bOp === Op.GeS || bOp === Op.Ne) return Result.True;
      if (bOp === Op.Eq || bOp === Op.LtS) return Result.False;
      break;
    case Op.LtU:
      if (bOp === Op.LeU || bOp === Op.Ne) return Result.True;
      if (bOp === Op.Eq || bOp === Op.GtU) return Result.False;
      break;
    case Op.GtU:
      if (bOp === Op.GeU || bOp === Op.Ne) return Result.True;
      if (bOp === Op.Eq || bOp === Op.LtU) return Result.False;
      break;
    default:
      break;
  }
  return Result.Unknown;
}

/** Whether constraint `a` proves `b` (upstream's `provesPair`). */
export function provesPair(a: Constraint, b: Constraint): Result {
  if (constraintEquals(a, b)) return Result.True;
  if (constraintEquals(a, negateConstraint(b))) return Result.False;

  const aC = typeof a.term === 'number' ? undefined : a.term;
  const bC = typeof b.term === 'number' ? undefined : b.term;
  if (aC !== undefined && bC !== undefined) {
    const r = provesConstantPair(a.op, aC, b.op, bC);
    if (r !== Result.Unknown) return r;
  }

  // With spans (one side a constant, for the type): a => proven(a) => exact(b) => b proves b;
  // proven(a) and proven(b) disjoint proves b false.
  const typed = aC ?? bC;
  if (typed !== undefined) {
    // A reference or float constant gives no spans (no integer type).
    const aProven = isIntLit(typed) ? getProvenSpans(a, typed.kind) : undefined;
    const type = isIntLit(typed) ? typed.kind : undefined;
    if (aProven !== undefined) {
      const bSpans = getSpans(b, type);
      const bProven = getProvenSpans(b, type);
      if (bSpans !== undefined && spansContain(bSpans, aProven)) return Result.True;
      if (bProven !== undefined && !spansOverlap(bProven, aProven)) return Result.False;
    }
  }

  if (termEquals(a.term, b.term)) return provesTermEqualPair(a.op, b.op);
  return Result.Unknown;
}

// ---------------------------------------------------------------------------
// AndedConstraintSet
// ---------------------------------------------------------------------------

/** At most this many constraints in a set: brute-force solving stays cheap. */
export const MAX_CONSTRAINTS = 3;

/**
 * Constraints all true at once (`x > 0 && x < 10`), kept sorted. The DEFAULT is a contradiction:
 * code not yet reached proves everything. An empty set proves nothing.
 */
export class AndedConstraintSet {
  /** The constraints, sorted. */
  items: Constraint[] = [];
  /** A contradiction (unreachable): proves everything. */
  isContradiction = true;

  /** A set of the given constraints, ANDed one by one. */
  static of(constraints: readonly Constraint[]): AndedConstraintSet {
    const s = new AndedConstraintSet();
    s.isContradiction = false;
    for (const c of constraints) s.approximateAnd(c);
    return s;
  }

  /** A set that proves nothing. */
  static provesNothing(): AndedConstraintSet {
    const s = new AndedConstraintSet();
    s.isContradiction = false;
    return s;
  }

  /** A copy (upstream copies the value). */
  clone(): AndedConstraintSet {
    const s = new AndedConstraintSet();
    s.items = this.items.slice();
    s.isContradiction = this.isContradiction;
    return s;
  }

  /** Proves everything: a contradiction. */
  provesEverything(): boolean {
    return this.isContradiction;
  }
  /** Become a contradiction. */
  setProvesEverything(): void {
    this.items = [];
    this.isContradiction = true;
  }
  /** Proves nothing: no constraints. */
  provesNothing(): boolean {
    return this.items.length === 0 && !this.isContradiction;
  }
  /** Become the set that proves nothing. */
  setProvesNothing(): void {
    this.items = [];
    this.isContradiction = false;
  }

  /** Equality (same flag and the same sorted constraints). */
  equals(other: AndedConstraintSet): boolean {
    return this.isContradiction === other.isContradiction &&
      this.items.length === other.items.length &&
      this.items.every((c, i) => constraintEquals(c, other.items[i]!));
  }

  /** Whether this set proves a constraint (or a whole set) true, false, or neither. */
  proves(condition: Constraint | AndedConstraintSet): Result {
    if (this.provesEverything()) return Result.True;
    if (condition instanceof AndedConstraintSet) {
      if (condition.provesEverything()) return Result.False;
      let unknown = false;
      for (const c of condition.items) {
        const r = this.proves(c);
        if (r === Result.False) return Result.False;
        if (r === Result.Unknown) unknown = true;
      }
      return unknown ? Result.Unknown : Result.True;
    }
    for (const c of this.items) {
      const r = provesPair(c, condition);
      if (r !== Result.Unknown) return r;
    }
    return Result.Unknown;
  }

  /** AND a constraint in; past {@link MAX_CONSTRAINTS} one is dropped (proving less, never wrong). */
  approximateAnd(c: Constraint): void {
    if (this.provesEverything()) return;
    if (isImmediateContradiction(c)) {
      this.setProvesEverything();
      return;
    }
    const r = this.proves(c);
    if (r === Result.True) return;
    if (r === Result.False) {
      this.setProvesEverything();
      return;
    }
    for (let i = 0; i < this.items.length; i++) {
      const fused = fusedApproximateAndPair(this.items[i]!, c);
      if (fused !== undefined) {
        this.items[i] = fused;
        this.sort();
        return;
      }
    }
    if (this.items.length < MAX_CONSTRAINTS) {
      // Insert at the upper bound, keeping the order.
      let at = 0;
      while (at < this.items.length && !constraintLess(c, this.items[at]!)) at++;
      this.items.splice(at, 0, c);
    }
  }

  /**
   * OR another set in, approximately: `(X || Y) => result`. Returns whether this changed.
   * `{ x == 5 } || { x == 10 }` may become `{ x >= 5 && x <= 10 }`, or anything weaker.
   */
  approximateOr(other: AndedConstraintSet): boolean {
    if (other.provesEverything()) return false;
    if (this.provesEverything()) {
      this.assign(other);
      return true;
    }
    if (other.proves(this) === Result.True) return false;
    if (this.proves(other) === Result.True) {
      this.assign(other);
      return true;
    }
    const result = detailedApproximateOr(this, other);
    const changed = !result.equals(this);
    this.assign(result);
    return changed;
  }

  /** Replace all state with one constraint. */
  set(c: Constraint): void {
    this.setProvesNothing();
    this.items.push(c);
  }

  /** The literal this set says the value equals, if any. */
  getLiteral(): Lit | undefined {
    for (const c of this.items) {
      if (c.op === Op.Eq && typeof c.term !== 'number') return c.term;
    }
    return undefined;
  }

  /** For printing and tests. */
  toString(): string {
    if (this.provesEverything()) return 'contradiction';
    return `{${this.items.map(constraintToString).join(', ')}}`;
  }

  private assign(other: AndedConstraintSet): void {
    this.items = other.items.slice();
    this.isContradiction = other.isContradiction;
  }

  private sort(): void {
    this.items.sort((a, b) => (constraintLess(a, b) ? -1 : constraintLess(b, a) ? 1 : 0));
  }
}

/** Fuse two ANDed constraints on one term into one, if a rule knows how. */
function fusedApproximateAndTermEqualPair(aOp: Op, bOp: Op, term: Term): Constraint | undefined {
  // x < C && x <= C  ===  x < C
  if (aOp === Op.LtS && bOp === Op.LeS) return cons(Op.LtS, term);
  if (aOp === Op.LtU && bOp === Op.LeU) return cons(Op.LtU, term);
  return undefined;
}

function fusedApproximateAndPair(
  a: Constraint,
  b: Constraint,
  recursing = false,
): Constraint | undefined {
  if (provesPair(a, b) === Result.True) return a;
  if (termEquals(a.term, b.term)) {
    const r = fusedApproximateAndTermEqualPair(a.op, b.op, a.term);
    if (r !== undefined) return r;
  }
  if (!recursing) return fusedApproximateAndPair(b, a, true);
  return undefined;
}

function isImmediateContradiction(c: Constraint): boolean {
  if (typeof c.term === 'number' || !isIntLit(c.term)) return false;
  const x = c.term.bits;
  const kind = c.term.kind;
  switch (c.op) {
    case Op.LtS:
      return x === maxSignedU(kind) + 1n; // less than the lowest
    case Op.LtU:
      return x === 0n;
    case Op.GtS:
      return x === maxSignedU(kind); // greater than the highest
    case Op.GtU:
      return x === maxUnsigned(kind);
    default:
      return false;
  }
}

/** OR two constraints on one term into one, if a rule knows how. */
function approximateOrTermEqualPair(aOp: Op, bOp: Op, term: Term): Constraint | undefined {
  // x == C || x > C  ===  x >= C
  if (aOp === Op.Eq && bOp === Op.GtS) return cons(Op.GeS, term);
  if (aOp === Op.Eq && bOp === Op.GtU) return cons(Op.GeU, term);
  // x > C || x >= C  ===  x >= C
  if (aOp === Op.GtS && bOp === Op.GeS) return cons(Op.GeS, term);
  if (aOp === Op.GtU && bOp === Op.GeU) return cons(Op.GeU, term);
  return undefined;
}

/** OR a constraint on C with one on C+1. */
function approximateOrAdjacentConstantPair(aOp: Op, aC: Lit, bOp: Op): Constraint | undefined {
  // x == C || x >= C+1  ===  x >= C; x > C || x >= C+1  ===  x > C (C+1 not overflowing)
  if (aOp === Op.Eq && bOp === Op.GeS && !isSignedMax(aC)) return cons(Op.GeS, aC);
  if (aOp === Op.Eq && bOp === Op.GeU && !isUnsignedMax(aC)) return cons(Op.GeU, aC);
  if (aOp === Op.GtS && bOp === Op.GeS && !isSignedMax(aC)) return cons(Op.GtS, aC);
  if (aOp === Op.GtU && bOp === Op.GeU && !isUnsignedMax(aC)) return cons(Op.GtU, aC);
  return undefined;
}

function approximateOrPair(
  a: Constraint,
  b: Constraint,
  recursing = false,
): Constraint | undefined {
  if (termEquals(a.term, b.term)) {
    const r = approximateOrTermEqualPair(a.op, b.op, a.term);
    if (r !== undefined) return r;
  }
  if (typeof a.term !== 'number' && typeof b.term !== 'number') {
    const ac = a.term;
    const bc = b.term;
    if (isIntLit(ac) && ac.kind === bc.kind && litEquals(addInt(ac, 1n), bc)) {
      const r = approximateOrAdjacentConstantPair(a.op, ac, b.op);
      if (r !== undefined) return r;
    }
  }
  // If a proves b, the OR is b.
  if (provesPair(a, b) === Result.True) return b;
  if (!recursing) return approximateOrPair(b, a, true);
  return undefined;
}

/** `(A & B) | (C & D)` as `(A|C) & (A|D) & (B|C) & (B|D)`, each pair approximated. */
function detailedApproximateOr(a: AndedConstraintSet, b: AndedConstraintSet): AndedConstraintSet {
  const result = AndedConstraintSet.provesNothing();
  for (const ac of a.items) {
    for (const bc of b.items) {
      const combined = approximateOrPair(ac, bc);
      if (combined !== undefined) result.approximateAnd(combined);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Parsing IR into constraints on locals
// ---------------------------------------------------------------------------

/** A local and a constraint on it. */
export interface LocalConstraint {
  readonly local: number;
  readonly constraint: Constraint;
}

/** Negate a local constraint. */
export function negateLocalConstraint(lc: LocalConstraint): LocalConstraint {
  return { local: lc.local, constraint: negateConstraint(lc.constraint) };
}

/** Reverse a local constraint whose term is another local: `x < y` becomes `y > x`. */
export function flipLocalConstraint(lc: LocalConstraint): LocalConstraint {
  const other = lc.constraint.term;
  if (typeof other !== 'number') throw new Error('constraint: flipping a constraint on a constant');
  return { local: other, constraint: cons(flipRelational(lc.constraint.op), lc.local) };
}

/** What the parser needs from the module: the hierarchy a reference type's null belongs to. */
export interface ConstraintContext {
  /** The null literal of a nullable reference type, or undefined for a non-reference type. */
  nullOf(type: ExprType): Lit | undefined;
  /**
   * Whether a node has a `local.set` / `local.tee` at or below it, as worked out so far, for one
   * function while its tree does not change: {@link nestedSets} skips a subtree with none. Absent,
   * every search walks its whole tree.
   */
  readonly setsBelow?: WeakMap<Expression, boolean>;
}

/** The literal a single constant expression evaluates to (upstream `isSingleConstantExpression`). */
export function constantLiteral(e: Expression, ctx: ConstraintContext): Lit | undefined {
  if (e.kind === ExpressionKind.Const) {
    const v = e.value;
    switch (v.type) {
      case ValType.I32:
        return intLit('i32', v.value);
      case ValType.I64:
        return intLit('i64', v.value);
      case ValType.F32:
        return { kind: 'f32', bits: BigInt(v.bits >>> 0) };
      case ValType.F64:
        return { kind: 'f64', bits: BigInt.asUintN(64, v.bits) };
      default:
        return undefined; // v128: not a constant this analysis tracks
    }
  }
  if (e.kind === ExpressionKind.RefNull && e.type !== undefined) return ctx.nullOf(e.type);
  return undefined;
}

/** The zero of a value type: 0 for an integer, null for a nullable reference. */
export function zeroOf(type: ExprType | undefined, ctx: ConstraintContext): Lit | undefined {
  if (type === ValType.I32) return intLit('i32', 0);
  if (type === ValType.I64) return intLit('i64', 0);
  if (type === ValType.F32) return { kind: 'f32', bits: 0n };
  if (type === ValType.F64) return { kind: 'f64', bits: 0n };
  if (type === undefined) return undefined;
  return ctx.nullOf(type);
}

/** One local operation, in execution order, for the interference check. */
interface LocalOp {
  readonly index: number;
  readonly write: boolean;
  /** A `local.tee` also reads (it yields the value). */
  readonly tee: boolean;
}

/** The local an expression yields the value of: a get, or a reachable tee. */
function getLocal(e: Expression): number | undefined {
  if (e.kind === ExpressionKind.LocalGet) return requireIndex(e.var, 'constraint');
  if (e.kind === ExpressionKind.LocalTee) {
    if (e.type === 'unreachable') return undefined;
    return requireIndex(e.var, 'constraint');
  }
  return undefined;
}

/** Whether `root` has a local write at or below it; each node worked out once into `memo`. */
function _holdsSet(root: Expression, memo: WeakMap<Expression, boolean>): boolean {
  const known = memo.get(root);
  if (known !== undefined) return known;
  const stack: { e: Expression; done: boolean }[] = [{ e: root, done: false }];
  while (stack.length > 0) {
    const top = stack.pop()!;
    if (top.done) {
      let holds = top.e.kind === ExpressionKind.LocalSet || top.e.kind === ExpressionKind.LocalTee;
      visitChildren(top.e, (c) => {
        holds ||= memo.get(c)!;
      });
      memo.set(top.e, holds);
      continue;
    }
    if (memo.has(top.e)) continue;
    stack.push({ e: top.e, done: true });
    visitChildren(top.e, (c) => {
      if (!memo.has(c)) stack.push({ e: c, done: false });
    });
  }
  return memo.get(root)!;
}

/**
 * Every `local.set` / `local.tee` in a tree, children before parents (upstream's FindAll). With
 * `memo`, a subtree with none is skipped: each `br_on` of a chain n deep searched the whole chain
 * beneath it, n² (open-work 60, A1 -Oz); upstream's FindAll walks it too.
 */
function nestedSets(root: Expression, out: LocalOp[], memo?: WeakMap<Expression, boolean>): void {
  if (memo !== undefined && !_holdsSet(root, memo)) return;
  const stack: { e: Expression; done: boolean }[] = [{ e: root, done: false }];
  while (stack.length > 0) {
    const top = stack.pop()!;
    if (top.done) {
      const e = top.e;
      if (e.kind === ExpressionKind.LocalSet || e.kind === ExpressionKind.LocalTee) {
        out.push({
          index: requireIndex(e.var, 'constraint'),
          write: true,
          tee: e.kind === ExpressionKind.LocalTee,
        });
      }
      continue;
    }
    stack.push({ e: top.e, done: true });
    const kids: Expression[] = [];
    visitChildren(top.e, (k) => {
      // `_holdsSet(root)` worked out every node below it.
      if (memo === undefined || memo.get(k)!) kids.push(k);
    });
    for (let i = kids.length - 1; i >= 0; i--) stack.push({ e: kids[i]!, done: false });
  }
}

/** The local operations of the trees parsed, in execution order (upstream LocalOperations). */
class LocalOperations {
  readonly ops: LocalOp[] = [];
  private readonly memo: WeakMap<Expression, boolean> | undefined;

  constructor(memo?: WeakMap<Expression, boolean>) {
    this.memo = memo;
  }

  parse(e: Expression): void {
    if (e.kind === ExpressionKind.LocalGet) {
      this.ops.push({ index: requireIndex(e.var, 'constraint'), write: false, tee: false });
      return;
    }
    if (e.kind === ExpressionKind.LocalTee) {
      nestedSets(e.value, this.ops, this.memo);
      if (e.type !== 'unreachable') {
        this.ops.push({ index: requireIndex(e.var, 'constraint'), write: true, tee: true });
      }
      return;
    }
    nestedSets(e, this.ops, this.memo);
  }

  /** A read of a local before a write of it: what was parsed may not be what runs. */
  hasLocalInterference(): boolean {
    if (this.ops.length <= 1) return false;
    const read = new Set<number>();
    for (const op of this.ops) {
      if (!op.write) {
        read.add(op.index);
        continue;
      }
      if (read.has(op.index)) return true;
      if (op.tee) read.add(op.index);
    }
    return false;
  }
}

/** Exact: input <=> constraint. Proven: input => constraint only. */
type Kind = 'exact' | 'proven';
interface Parsed {
  readonly constraint: LocalConstraint;
  readonly kind: Kind;
}

const EQZ: ReadonlySet<number> = new Set([Opcode.I32Eqz, Opcode.I64Eqz]);

/** The binary opcode of a relational operator on a type (upstream `Abstract::getBinary`). */
function relationalOpcode(type: ExprType | undefined, op: Op): number | undefined {
  switch (type) {
    case ValType.I32:
      return [
        Opcode.I32Eq,
        Opcode.I32Ne,
        Opcode.I32LtS,
        Opcode.I32LtU,
        Opcode.I32LeS,
        Opcode.I32LeU,
        Opcode.I32GtS,
        Opcode.I32GtU,
        Opcode.I32GeS,
        Opcode.I32GeU,
      ][op];
    case ValType.I64:
      return [
        Opcode.I64Eq,
        Opcode.I64Ne,
        Opcode.I64LtS,
        Opcode.I64LtU,
        Opcode.I64LeS,
        Opcode.I64LeU,
        Opcode.I64GtS,
        Opcode.I64GtU,
        Opcode.I64GeS,
        Opcode.I64GeU,
      ][op];
    case ValType.F32:
      return [
        Opcode.F32Eq,
        Opcode.F32Ne,
        Opcode.F32Lt,
        undefined,
        Opcode.F32Le,
        undefined,
        Opcode.F32Gt,
        undefined,
        Opcode.F32Ge,
        undefined,
      ][op];
    case ValType.F64:
      return [
        Opcode.F64Eq,
        Opcode.F64Ne,
        Opcode.F64Lt,
        undefined,
        Opcode.F64Le,
        undefined,
        Opcode.F64Gt,
        undefined,
        Opcode.F64Ge,
        undefined,
      ][op];
    default:
      return undefined;
  }
}

const RELATIONAL_OPS: readonly Op[] = [
  Op.Eq,
  Op.Ne,
  Op.LtS,
  Op.LtU,
  Op.LeS,
  Op.LeU,
  Op.GtS,
  Op.GtU,
  Op.GeS,
  Op.GeU,
];

function isIntegerType(t: ExprType | undefined): t is typeof ValType.I32 | typeof ValType.I64 {
  return t === ValType.I32 || t === ValType.I64;
}

/** What `e` compares with zero or null, if it is an `eqz` or a `ref.is_null`. */
function _tested(e: Expression): Expression | undefined {
  if (e.kind === ExpressionKind.Unary) return EQZ.has(e.opcode) ? e.value : undefined;
  return e.kind === ExpressionKind.RefIsNull ? e.value : undefined;
}

function parseInternal(
  e: Expression,
  ops: LocalOperations,
  allowed: Kind,
  ctx: ConstraintContext,
): Parsed | undefined {
  // A chain of `eqz` / `ref.is_null`: what the innermost one tests, negated once per outer one.
  if (_tested(e) !== undefined) {
    let value = e;
    let tests = 0;
    for (let next = _tested(value); next !== undefined; next = _tested(value)) {
      value = next;
      tests++;
    }
    // Only an exact constraint can be negated.
    let constraint = parseInternal(value, ops, 'exact', ctx)?.constraint;
    if (constraint === undefined) {
      const local = getLocal(value);
      const zero = local === undefined ? undefined : zeroOf(value.type, ctx);
      if (local === undefined || zero === undefined) return undefined;
      ops.parse(value);
      constraint = { local, constraint: cons(Op.Eq, zero) };
      tests--;
    }
    for (; tests > 0; tests--) constraint = negateLocalConstraint(constraint);
    return { constraint, kind: 'exact' };
  }

  const parseBinaryArguments = (
    op: Op,
    left: Expression,
    right: Expression,
  ): Parsed | undefined => {
    const leftLocal = getLocal(left);
    const rightLocal = getLocal(right);
    let result: Parsed | undefined;
    if (leftLocal !== undefined) {
      if (rightLocal !== undefined) {
        result = {
          constraint: { local: leftLocal, constraint: cons(op, rightLocal) },
          kind: 'exact',
        };
      } else {
        const lit = constantLiteral(right, ctx);
        if (lit !== undefined) {
          result = { constraint: { local: leftLocal, constraint: cons(op, lit) }, kind: 'exact' };
        }
      }
    }
    if (
      result === undefined && allowed === 'proven' &&
      (leftLocal !== undefined || rightLocal !== undefined) && isIntegerType(left.type) &&
      left.type === right.type &&
      (op === Op.LtS || op === Op.LtU || op === Op.GtS || op === Op.GtU)
    ) {
      // A strict inequality against anything proves a one-way bound: x <_s e => x <_s MAX.
      const local = leftLocal ?? rightLocal!;
      const boundOp = leftLocal !== undefined ? op : flipRelational(op);
      const kind: IntKind = left.type === ValType.I32 ? 'i32' : 'i64';
      const bound = boundOp === Op.LtS
        ? signedMax(kind)
        : boundOp === Op.GtS
        ? signedMin(kind)
        : boundOp === Op.LtU
        ? unsignedMax(kind)
        : intLit(kind, 0);
      result = { constraint: { local, constraint: cons(boundOp, bound) }, kind: 'proven' };
    }
    if (result !== undefined) {
      ops.parse(left);
      ops.parse(right);
    }
    return result;
  };

  if (e.kind === ExpressionKind.Binary) {
    for (const op of RELATIONAL_OPS) {
      if (relationalOpcode(e.left.type, op) === e.opcode) {
        return parseBinaryArguments(op, e.left, e.right);
      }
    }
    return undefined;
  }
  if (e.kind === ExpressionKind.RefEq) return parseBinaryArguments(Op.Eq, e.left, e.right);
  return undefined;
}

/** Parse one exact constraint on a local: `(i32.eq (local.get $r) (i32.const 10))` is `$r == 10`. */
export function parseLocalConstraint(
  e: Expression,
  ctx: ConstraintContext,
): LocalConstraint | undefined {
  const ops = new LocalOperations(ctx.setsBelow);
  const r = parseInternal(e, ops, 'exact', ctx);
  if (r === undefined || ops.hasLocalInterference()) return undefined;
  return r.constraint;
}

/**
 * Constraints ANDed together, parsed from IR: `(i32.and A B)` is `[A, B]`. `hasUnknown` marks a
 * list that is not an exact form of its input (a part not parsed, or only a one-way bound): the
 * listed constraints hold when the input is true, but the list cannot be negated.
 */
export class ParsedAndedConstraints {
  items: LocalConstraint[] = [];
  hasUnknown = false;

  /** Parse an expression. */
  static parse(root: Expression, ctx: ConstraintContext): ParsedAndedConstraints {
    const ret = new ParsedAndedConstraints();
    const ops = new LocalOperations(ctx.setsBelow);
    const work: Expression[] = [root];
    while (work.length > 0) {
      const e = work.pop()!;
      if (
        e.kind === ExpressionKind.Binary &&
        (e.opcode === Opcode.I32And || e.opcode === Opcode.I64And)
      ) {
        // Both sides must be true; push in reverse, to parse in execution order.
        work.push(e.right);
        work.push(e.left);
        continue;
      }
      const parsed = parseInternal(e, ops, 'proven', ctx);
      if (parsed !== undefined) {
        ret.items.push(parsed.constraint);
        if (parsed.kind === 'proven') ret.hasUnknown = true;
        continue;
      }
      ops.parse(e);
      ret.hasUnknown = true;
    }
    if (ops.hasLocalInterference()) return new ParsedAndedConstraints();
    return ret;
  }

  /** Parse a condition, where a bare local means "not zero / not null". */
  static parseCondition(e: Expression, ctx: ConstraintContext): ParsedAndedConstraints {
    const local = getLocal(e);
    if (local !== undefined) {
      const ret = new ParsedAndedConstraints();
      const zero = zeroOf(e.type, ctx);
      if (zero !== undefined) ret.items.push({ local, constraint: cons(Op.Ne, zero) });
      return ret;
    }
    return ParsedAndedConstraints.parse(e, ctx);
  }

  /**
   * Negate the list: `!(A & B & C)` is `!A | !B | !C`, representable only when all talk about
   * one local (then ORed into one set); otherwise the list empties (proves nothing).
   */
  negate(): void {
    if (this.items.length === 0) return;
    if (this.hasUnknown) {
      this.items = [];
      return;
    }
    const local = this.items[0]!.local;
    if (this.items.some((lc) => lc.local !== local)) {
      this.items = [];
      return;
    }
    this.items = this.items.map(negateLocalConstraint);
    if (this.items.length === 1) return;
    const anded = new AndedConstraintSet();
    anded.set(this.items[0]!.constraint);
    for (let i = 1; i < this.items.length; i++) {
      anded.approximateOr(AndedConstraintSet.of([this.items[i]!.constraint]));
      if (anded.provesNothing()) {
        this.items = [];
        return;
      }
    }
    this.items = anded.items.map((c) => ({ local, constraint: c }));
  }
}

// ---------------------------------------------------------------------------
// BasicBlockConstraintMap
// ---------------------------------------------------------------------------

/** How `set(index, value)` reads a value: a constant, a local, or `local + 1`. */
export type ValueShape =
  | { readonly kind: 'const'; readonly lit: Lit }
  | { readonly kind: 'local'; readonly index: number }
  | { readonly kind: 'increment'; readonly index: number }
  | { readonly kind: 'other' };

/** Read a value expression's shape for {@link BasicBlockConstraintMap.setValue}. */
export function valueShape(value: Expression, ctx: ConstraintContext): ValueShape {
  const lit = constantLiteral(value, ctx);
  if (lit !== undefined) return { kind: 'const', lit };
  if (value.kind === ExpressionKind.LocalGet || value.kind === ExpressionKind.LocalTee) {
    return { kind: 'local', index: requireIndex(value.var, 'constraint') };
  }
  // x = y + 1 (an integer add of a local.get and the constant 1; upstream's matcher does not
  // reorder the operands).
  if (
    value.kind === ExpressionKind.Binary &&
    (value.opcode === Opcode.I32Add || value.opcode === Opcode.I64Add) &&
    value.left.kind === ExpressionKind.LocalGet && value.right.kind === ExpressionKind.Const
  ) {
    const c = value.right.value;
    const one = c.type === ValType.I32 ? c.value === 1 : c.type === ValType.I64 && c.value === 1n;
    if (one) return { kind: 'increment', index: requireIndex(value.left.var, 'constraint') };
  }
  return { kind: 'other' };
}

/**
 * The constraints on each local at one point of a function (upstream BasicBlockConstraintMap).
 * Unreachable: no map. A local that proves nothing is absent. A constraint between two locals
 * (`x == y`) appears on BOTH, so a local's constraints are all in one place; `refs` notes, for
 * each local, the locals whose constraints name it, so a write to it can wipe them.
 *
 * Copies share the sets in `map`, so none is changed in place: a changed one is a new one. 🔧 Each
 * block of a function had its own copy of every local's set: 2,000 locals over 2,000 blocks took
 * 5 GB (the 4.3.0 review).
 */
export class BasicBlockConstraintMap {
  /** Blocks begin unreachable. */
  unreachable = true;
  map = new Map<number, AndedConstraintSet>();
  refs = new Map<number, Set<number>>();

  /** How many entries the maps hold. */
  get size(): number {
    let size = this.map.size;
    for (const s of this.refs.values()) size += s.size;
    return size;
  }

  /** A copy, changed apart from this one. */
  clone(): BasicBlockConstraintMap {
    const m = new BasicBlockConstraintMap();
    m.unreachable = this.unreachable;
    m.map = new Map(this.map);
    for (const [k, v] of this.refs) m.refs.set(k, new Set(v));
    return m;
  }

  /** Mark reachable (the map must be empty). */
  setReachable(): void {
    this.unreachable = false;
  }

  /** Replace a local's constraints with one constraint, or a set of them. */
  set(index: number, c: Constraint | AndedConstraintSet): void {
    if (this.unreachable) throw new Error('constraint: set in unreachable code');
    const constraints = c instanceof AndedConstraintSet ? c : AndedConstraintSet.of([c]);
    this.eraseStaleRefs(index);
    this.map.delete(index);
    if (!constraints.provesNothing()) {
      for (const k of constraints.items) this.approximateAnd(index, k);
    }
  }

  /** Set a local to a value: a constant, another local, an increment of one, or unknown. */
  setValue(index: number, value: ValueShape): void {
    switch (value.kind) {
      case 'const':
        this.set(index, cons(Op.Eq, value.lit));
        return;
      case 'local':
        this.set(index, cons(Op.Eq, value.index));
        return;
      case 'increment':
        this.set(index, this.incremented(value.index));
        return;
      case 'other':
        this.setProvesNothing(index);
        return;
    }
  }

  /** The constraints on `y + 1`, from y's. */
  private incremented(y: number): AndedConstraintSet {
    const old = this.get(y);
    const next = old.clone();
    let hasUnsignedUpperBound = false;
    let kind: IntKind = 'i32';
    const kept: Constraint[] = [];
    for (const c of next.items) {
      const n = c.term;
      if (typeof n === 'number' || !isIntLit(n)) continue; // not a constant: drop it
      kind = n.kind;
      switch (c.op) {
        case Op.Eq: // x == N, x++  =>  x == N+1
          kept.push(cons(Op.Eq, addInt(n, 1n)));
          break;
        case Op.GeS: // x >= N, x++  =>  x > N, if x cannot be MAX
          if (old.proves(cons(Op.LtS, signedMax(n.kind))) !== Result.True) break;
          kept.push(cons(Op.GtS, n));
          break;
        case Op.GeU:
          if (old.proves(cons(Op.LtU, unsignedMax(n.kind))) !== Result.True) break;
          kept.push(cons(Op.GtU, n));
          break;
        case Op.LtS: // x < N, x++  =>  x <= N
          kept.push(cons(Op.LeS, n));
          break;
        case Op.LtU:
          kept.push(cons(Op.LeU, n));
          hasUnsignedUpperBound = true;
          break;
        case Op.LeS: // x <= N, x++  =>  x <= N+1, if N+1 does not overflow
          if (isSignedMax(n)) break;
          kept.push(cons(Op.LeS, addInt(n, 1n)));
          break;
        case Op.LeU:
          if (isUnsignedMax(n)) break;
          kept.push(cons(Op.LeU, addInt(n, 1n)));
          hasUnsignedUpperBound = true;
          break;
        default:
          break; // not recognized: dropped
      }
    }
    next.items = kept;
    // Bounded from above, so no overflow: x > 0. (`set` re-ANDs the items, which sorts them.)
    if (hasUnsignedUpperBound) next.approximateAnd(cons(Op.GtU, intLit(kind, 0)));
    return next;
  }

  /** Forget a local's constraints. */
  setProvesNothing(index: number): void {
    if (this.unreachable) throw new Error('constraint: set in unreachable code');
    this.eraseStaleRefs(index);
    this.map.delete(index);
  }

  /** A local's constraints (a set that proves nothing when absent). */
  get(index: number): AndedConstraintSet {
    if (this.unreachable) throw new Error('constraint: get in unreachable code');
    return this.map.get(index)?.clone() ?? AndedConstraintSet.provesNothing();
  }

  /**
   * OR another block's map in (a merge). A local in only one map is absent from the result.
   * Returns whether this changed.
   */
  approximateOr(other: BasicBlockConstraintMap): boolean {
    if (other.unreachable) return false;
    if (this.unreachable) {
      const copy = other.clone();
      this.unreachable = false;
      this.map = copy.map;
      this.refs = copy.refs;
      return true;
    }
    let changed = false;
    const oldSize = this.map.size;
    for (const [index, mine] of this.map) {
      const theirs = other.map.get(index);
      if (theirs === mine) continue;
      if (theirs === undefined) {
        this.map.delete(index);
        continue;
      }
      const either = mine.clone();
      if (!either.approximateOr(theirs)) continue;
      changed = true;
      if (either.provesNothing()) this.map.delete(index);
      else {
        this.map.set(index, either);
        for (const c of either.items) this.noteRefs(index, c);
      }
    }
    if (this.map.size !== oldSize) changed = true;
    if (this.map.size === 0) this.refs.clear();
    return changed;
  }

  /** AND a constraint into a local's. */
  approximateAnd(index: number, c: Constraint): void {
    this.approximateAndInternal(index, c, false, false);
  }

  /** Whether a condition on a local holds, given everything known. */
  proves(condition: LocalConstraint): Result {
    let c = condition.constraint;
    if (typeof c.term === 'number') {
      if (c.term === condition.local) {
        // A local against itself (x > x is false) needs no map.
        return provesPair(cons(Op.Eq, condition.local), c);
      }
      const lit = this.map.get(c.term)?.getLiteral();
      if (lit !== undefined) c = cons(c.op, lit);
    }
    return this.map.get(condition.local)?.proves(c) ?? Result.Unknown;
  }

  /** Equality of state (for tests and fixpoint checks). */
  equals(other: BasicBlockConstraintMap): boolean {
    if (this.unreachable !== other.unreachable || this.map.size !== other.map.size) return false;
    for (const [k, v] of this.map) {
      const o = other.map.get(k);
      if (o === undefined || !o.equals(v)) return false;
    }
    return true;
  }

  /** For printing and tests. */
  toString(): string {
    if (this.unreachable) return 'unreachable';
    const keys = [...this.map.keys()].sort((a, b) => a - b);
    return `{${keys.map((k) => `$${k}: ${this.map.get(k)!.toString()}`).join(', ')}}`;
  }

  private approximateAndInternal(
    index: number,
    c: Constraint,
    flip: boolean,
    isCopy: boolean,
  ): void {
    if (this.unreachable) return;
    let actual = c;
    if (flip) {
      const flipped = flipLocalConstraint({ local: index, constraint: c });
      index = flipped.local;
      actual = flipped.constraint;
    }
    if (typeof actual.term === 'number') {
      // Never constrain a local by itself (copies and flips can produce x == x).
      if (actual.term === index) return;
      // y < x with x == 42 known: apply y < 42.
      const lit = this.map.get(actual.term)?.getLiteral();
      if (lit !== undefined) actual = cons(actual.op, lit);
    }
    const set = this.get(index);
    set.approximateAnd(actual);
    this.map.set(index, set);
    if (set.provesEverything()) {
      // A contradiction: this code is unreachable.
      this.unreachable = true;
      this.map.clear();
      this.refs.clear();
      return;
    }
    // Only of a constraint the set kept: past MAX_CONSTRAINTS it keeps none.
    if (set.items.some((k) => k.term === actual.term)) this.noteRefs(index, actual);
    if (!flip && typeof actual.term === 'number') {
      this.approximateAndInternal(index, actual, true, isCopy);
      if (this.unreachable) return;
    }
    // "== x": equal to local x, so x's constraints are ours too (unless this is such a copy).
    if (!isCopy && typeof actual.term === 'number' && actual.op === Op.Eq) {
      for (const otherC of this.get(actual.term).items) {
        this.approximateAndInternal(index, otherC, false, true);
        if (this.unreachable) return;
      }
    }
  }

  private noteRefs(index: number, c: Constraint): void {
    if (typeof c.term !== 'number') return;
    let s = this.refs.get(c.term);
    if (s === undefined) {
      s = new Set();
      this.refs.set(c.term, s);
    }
    s.add(index);
  }

  private eraseStaleRefs(index: number): void {
    const refIndexes = this.refs.get(index);
    if (refIndexes === undefined) return;
    this.refs.delete(index);
    for (const refIndex of [...refIndexes].sort((a, b) => a - b)) {
      const old = this.map.get(refIndex);
      if (old === undefined || !old.items.some((k) => k.term === index)) continue;
      const set = old.clone();
      set.items = set.items.filter((k) => k.term !== index);
      if (set.items.length === 0) this.map.delete(refIndex);
      else this.map.set(refIndex, set);
    }
  }
}
