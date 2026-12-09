// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: test/gtest/constraint.cpp (version_134)
// Copyright 2026 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0
//
// Upstream's unit tests of the constraint library, test for test (open-work 31 step 31, stage
// 1): `src/passes/constraint.ts`. A `Literal(int32_t(5))` is `i32(5)`, `Index(1)` is `1`.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import {
  AndedConstraintSet,
  BasicBlockConstraintMap,
  cons,
  type Constraint,
  type ConstraintContext,
  constraintEquals,
  floatLit,
  getProvenSpans,
  getSpans,
  intLit,
  type Lit,
  type LocalConstraint,
  MAX_CONSTRAINTS,
  nullLit,
  Op,
  ParsedAndedConstraints,
  parseLocalConstraint,
  Result,
  signedMax,
  signedMin,
  type Spans,
  unsignedMax,
  valueShape,
} from '../../../src/passes/constraint.ts';
import {
  BinaryOp,
  type Expression,
  makeBinary,
  makeBlock,
  makeCall,
  makeI32Const,
  makeI64Const,
  makeLocalGet,
  makeLocalTee,
  makeNop,
  makeRefEq,
  makeRefIsNull,
  makeRefNull,
  makeUnary,
  makeUnreachable,
  UnaryOp,
} from '../../../src/ir/expressions.ts';
import { varIndex } from '../../../src/ir/ir.ts';
import { isRef, ValType } from '../../../src/ir/types.ts';

const { Eq, Ne, LtS, LtU, LeS, LeU, GtS, GtU, GeS, GeU } = Op;
const { True, False, Unknown } = Result;
const i32 = (n: number | bigint): Lit => intLit('i32', n);
const i64 = (n: number | bigint): Lit => intLit('i64', n);
const C = cons;
/** Upstream's `AndedConstraintSet{a, b}`: the constraints ANDed one by one. */
const S = (...cs: Constraint[]): AndedConstraintSet => AndedConstraintSet.of(cs);
const empty = (): AndedConstraintSet => AndedConstraintSet.provesNothing();
const sameSet = (a: AndedConstraintSet, b: AndedConstraintSet): void => {
  expect(a.toString()).toBe(b.toString());
  expect(a.equals(b)).toBe(true);
};
/** A set holding exactly one constraint. */
const check = (s: AndedConstraintSet, c: Constraint): void => {
  expect(s.items.length).toBe(1);
  expect(constraintEquals(s.items[0]!, c)).toBe(true);
};
const sameLC = (a: LocalConstraint | undefined, b: LocalConstraint): void => {
  expect(a?.local).toBe(b.local);
  expect(constraintEquals(a!.constraint, b.constraint)).toBe(true);
};

const ANY_NULL = nullLit('any');
const ctx: ConstraintContext = { nullOf: (t) => (isRef(t) ? ANY_NULL : undefined) };
const parse = (e: Expression) => ParsedAndedConstraints.parse(e, ctx);
const get = (i: number, t: ValType = ValType.I32) => makeLocalGet(varIndex(i), t);
const call = (t: ValType = ValType.I32, operands: Expression[] = []) =>
  makeCall(varIndex(0), operands, t);
const ANYREF = ValType.AnyRef;

const MIN_I32 = 0x8000_0000n;
const MAX_I32 = 0x7fff_ffffn;
const MAX_U32 = 0xffff_ffffn;
const MIN_I64 = 1n << 63n;
const MAX_I64 = (1n << 63n) - 1n;
const MAX_U64 = (1n << 64n) - 1n;

describe('constraint: sets (upstream TestEq … TestDeredundancy)', () => {
  it('TestEq', () => {
    const c = C(Eq, i32(5));
    const s = new AndedConstraintSet();
    expect(s.provesEverything()).toBe(true);
    expect(s.proves(c)).toBe(True);
    s.setProvesNothing();
    expect(s.proves(c)).toBe(Unknown);
    s.approximateAnd(c);
    expect(s.items.length).toBe(1);
    expect(s.proves(c)).toBe(True);
    s.set(c);
    expect(s.proves(c)).toBe(True);
    expect(s.proves(C(Eq, i32(10)))).toBe(False);
    expect(s.proves(C(Ne, i32(15)))).toBe(True);
    expect(s.proves(C(Ne, i32(5)))).toBe(False);
    expect(s.proves(C(GtS, 1))).toBe(Unknown);
  });

  it('TestNe', () => {
    const s = new AndedConstraintSet();
    const c = C(Ne, i32(5));
    s.set(c);
    expect(s.proves(c)).toBe(True);
    expect(s.proves(C(Eq, i32(10)))).toBe(Unknown);
    expect(s.proves(C(Ne, i32(15)))).toBe(Unknown);
    expect(s.proves(C(Eq, i32(5)))).toBe(False);
  });

  it('TestMulti', () => {
    const s = new AndedConstraintSet();
    const c = C(Ne, i32(5));
    const d = C(Ne, i32(10));
    s.set(c);
    s.approximateAnd(d);
    expect(s.proves(c)).toBe(True);
    expect(s.proves(d)).toBe(True);
    expect(s.proves(C(Eq, i32(5)))).toBe(False);
    expect(s.proves(C(Eq, i32(10)))).toBe(False);
    expect(s.proves(C(Eq, i32(15)))).toBe(Unknown);
    expect(s.proves(C(Ne, i32(15)))).toBe(Unknown);
  });

  it('TestSets', () => {
    const c = C(Eq, i32(5));
    const s = new AndedConstraintSet();
    expect(s.proves(s)).toBe(True);
    s.set(c);
    expect(s.proves(s)).toBe(True);
    const t = new AndedConstraintSet();
    t.set(c);
    expect(s.proves(t)).toBe(True);
    t.set(C(Eq, i32(10)));
    expect(s.proves(t)).toBe(False);
    t.set(C(Ne, i32(10)));
    expect(s.proves(t)).toBe(True);
    expect(t.proves(s)).toBe(Unknown);
  });

  it('TestSetsUnknown', () => {
    const s = new AndedConstraintSet();
    s.set(C(Ne, i32(5)));
    s.approximateAnd(C(Ne, i32(10)));
    const t = new AndedConstraintSet();
    t.set(C(Ne, i32(20)));
    expect(s.proves(t)).toBe(Unknown);
    t.set(C(Eq, i32(10)));
    expect(s.proves(t)).toBe(False);
  });

  it('TestOrTrivial', () => {
    const s = new AndedConstraintSet();
    s.set(C(Eq, i32(5)));
    const e = empty();
    let t = s.clone();
    t.approximateOr(e);
    sameSet(t, e);
    t = e.clone();
    t.approximateOr(s);
    sameSet(t, e);
    t = s.clone();
    t.approximateOr(s);
    sameSet(t, s);
  });

  it('TestOrImplies', () => {
    const s = new AndedConstraintSet();
    s.set(C(Eq, i32(5)));
    const t = new AndedConstraintSet();
    t.set(C(Ne, i32(10)));
    let u = s.clone();
    u.approximateOr(t);
    sameSet(u, t);
    u = t.clone();
    u.approximateOr(s);
    sameSet(u, t);
  });

  it('TestMaxCapacity', () => {
    expect(MAX_CONSTRAINTS).toBe(3);
    const not10 = C(Ne, i32(10));
    const not20 = C(Ne, i32(20));
    const not30 = C(Ne, i32(30));
    const s = new AndedConstraintSet();
    s.set(not10);
    s.approximateAnd(not20);
    s.approximateAnd(not30);
    for (const c of [not10, not20, not30]) expect(s.proves(c)).toBe(True);
    const not40 = C(Ne, i32(40));
    s.approximateAnd(not40);
    for (const c of [not10, not20, not30]) expect(s.proves(c)).toBe(True);
    expect(s.proves(not40)).toBe(Unknown);
  });

  it('TestDeduplication', () => {
    const eq10 = C(Eq, i32(10));
    const s = new AndedConstraintSet();
    expect(s.items.length).toBe(0);
    s.set(eq10);
    expect(s.items.length).toBe(1);
    s.approximateAnd(eq10);
    expect(s.items.length).toBe(1);
  });

  it('TestDeredundancy', () => {
    const eq0 = C(Eq, i32(0));
    const ne1 = C(Ne, i32(1));
    const s = new AndedConstraintSet();
    s.set(eq0);
    s.approximateAnd(ne1);
    check(s, eq0);
    const t = new AndedConstraintSet();
    t.set(ne1);
    t.approximateAnd(eq0);
    check(t, eq0);
  });
});

function checkOr(a: AndedConstraintSet, b: AndedConstraintSet, result: AndedConstraintSet): void {
  let ored = a.clone();
  ored.approximateOr(b);
  sameSet(ored, result);
  ored = b.clone();
  ored.approximateOr(a);
  sameSet(ored, result);
}

function checkAnd(a: AndedConstraintSet, b: AndedConstraintSet, result: AndedConstraintSet): void {
  let anded = a.clone();
  for (const c of b.items) anded.approximateAnd(c);
  sameSet(anded, result);
  anded = b.clone();
  for (const c of a.items) anded.approximateAnd(c);
  sameSet(anded, result);
}

describe('constraint: OR and AND (upstream TestOr* / TestAnd*)', () => {
  it('TestOrInequality', () => {
    const eq5 = S(C(Eq, i32(5)));
    const ge0 = S(C(GeU, i32(0)));
    checkOr(eq5, ge0, ge0);
    const gts5 = S(C(GtS, i32(5)));
    const ges5 = S(C(GeS, i32(5)));
    checkOr(eq5, gts5, ges5);
    checkOr(eq5, ges5, ges5);
    const ges6 = S(C(GeS, i32(6)));
    checkOr(eq5, ges6, ges5);
    const ges7 = S(C(GeS, i32(7)));
    checkOr(eq5, ges7, empty());
    const ored1 = gts5.clone();
    ored1.approximateOr(ges6);
    sameSet(ored1, gts5);
    const ored2 = ges6.clone();
    ored2.approximateOr(gts5);
    sameSet(ored2, ges6);
    checkOr(gts5, ges5, ges5);
    const eqMax = S(C(Eq, signedMax('i32')));
    const gesMin = S(C(GeS, signedMin('i32')));
    checkOr(eqMax, gesMin, gesMin);
    const gtsMax = S(C(GtS, signedMax('i32')));
    checkOr(gtsMax, gesMin, gesMin);
  });

  for (
    const [name, gt, ge, le] of [['TestOrLoop', GtS, GeS, LeS], [
      'TestOrLoopUnsigned',
      GtU,
      GeU,
      LeU,
    ]] as const
  ) {
    it(name, () => {
      const left = S(C(Eq, i32(5)));
      const right = S(C(gt, i32(5)), C(le, i32(42)));
      checkOr(left, right, S(C(ge, i32(5)), C(le, i32(42))));
      checkOr(S(C(Eq, i32(7))), right, right);
      checkOr(S(C(Eq, i32(99))), right, S(C(gt, i32(5))));
      const rightOnly42 = S(C(le, i32(42)));
      checkOr(S(C(Eq, i32(4))), right, rightOnly42);
      checkOr(left, S(C(gt, i32(6)), C(le, i32(42))), rightOnly42);
      const leftNe = S(C(Ne, i32(5)));
      checkOr(leftNe, right, leftNe);
      if (gt === GtS) {
        checkOr(left, S(C(GtU, i32(5)), C(LeS, i32(42))), S(C(GeU, i32(5)), C(LeS, i32(42))));
        checkOr(left, S(C(GtS, i32(5)), C(LeU, i32(42))), S(C(GeS, i32(5)), C(LeU, i32(42))));
      }
      checkOr(
        left,
        S(C(gt, i32(5)), C(le, i32(42)), C(Ne, i32(21))),
        S(C(ge, i32(5)), C(le, i32(42)), C(Ne, i32(21))),
      );
    });
  }

  it('TestAndInequality', () => {
    const eq5 = S(C(Eq, i32(5)));
    checkAnd(eq5, S(C(GeS, i32(0))), eq5);
    checkAnd(eq5, S(C(GeS, i32(5))), eq5);
    checkAnd(eq5, S(C(GeS, i32(6))), new AndedConstraintSet());
  });

  it('TestAndLoop', () => {
    const le5 = S(C(LeS, i32(5)));
    const lt5 = S(C(LtS, i32(5)));
    checkAnd(le5, lt5, lt5);
    const le5U = S(C(LeU, i32(5)));
    const lt5U = S(C(LtU, i32(5)));
    checkAnd(le5U, lt5U, lt5U);
    checkAnd(le5, lt5U, S(le5.items[0]!, lt5U.items[0]!));
    const lt6 = S(C(LtS, i32(6)));
    const anded1 = le5.clone();
    anded1.approximateAnd(lt6.items[0]!);
    sameSet(anded1, le5);
    const anded2 = lt6.clone();
    anded2.approximateAnd(le5.items[0]!);
    sameSet(anded2, lt6);
    const ley = S(C(LeS, 1));
    const lty = S(C(LtS, 1));
    checkAnd(ley, lty, lty);
    const ne42 = C(Ne, i32(42));
    checkAnd(S(ley.items[0]!, ne42), lty, S(lty.items[0]!, ne42));
    checkAnd(ley, S(lty.items[0]!, ne42), S(lty.items[0]!, ne42));
  });
});

describe('constraint: BasicBlockConstraintMap (upstream TestBasicBlockConstraintMap* …)', () => {
  it('TestBasicBlockConstraintMap', () => {
    const map = new BasicBlockConstraintMap();
    expect(map.unreachable).toBe(true);
    map.setReachable();
    expect(map.unreachable).toBe(false);
  });

  it('TestBasicBlockConstraintMap_Set', () => {
    const map = new BasicBlockConstraintMap();
    map.setReachable();
    map.set(0, C(Eq, i32(0)));
    check(map.get(0), C(Eq, i32(0)));
    map.set(0, C(Eq, i32(1)));
    check(map.get(0), C(Eq, i32(1)));
    map.setValue(0, valueShape(makeI32Const(2), ctx));
    check(map.get(0), C(Eq, i32(2)));
    map.setValue(0, valueShape(makeNop(), ctx));
    expect(map.get(0).provesNothing()).toBe(true);
  });

  it('TestBasicBlockConstraintMap_SetContradictionImmediate', () => {
    const map = new BasicBlockConstraintMap();
    map.setReachable();
    map.set(0, C(Eq, i32(0)));
    map.set(1, S(C(LtU, 0), C(GtS, i32(5))));
    expect(map.unreachable).toBe(true);
  });

  it('TestBasicBlockConstraintMap_SetContradictionMultiple', () => {
    const map = new BasicBlockConstraintMap();
    map.setReachable();
    map.set(0, C(Eq, i32(0)));
    map.set(1, S(C(Eq, 0), C(Ne, i32(0)), C(LtS, i32(10))));
    expect(map.unreachable).toBe(true);
  });

  it('TestBasicBlockConstraintMap_ApproximateAndUnreachable', () => {
    const map = new BasicBlockConstraintMap();
    map.approximateAnd(0, C(Eq, i32(1)));
    expect(map.unreachable).toBe(true);
    map.setReachable();
    map.set(0, C(Eq, i32(0)));
    map.approximateAnd(0, C(Ne, i32(0)));
    expect(map.unreachable).toBe(true);
    map.approximateAnd(0, C(LtS, i32(10)));
    expect(map.unreachable).toBe(true);
  });

  it('TestIncrement', () => {
    const map = new BasicBlockConstraintMap();
    map.setReachable();
    const add = valueShape(makeBinary(BinaryOp.AddI32, get(0), makeI32Const(1)), ctx);
    expect(add.kind).toBe('increment');

    map.set(0, C(Eq, i32(0)));
    map.setValue(1, add);
    check(map.get(0), C(Eq, i32(0)));
    check(map.get(1), C(Eq, i32(1)));
    map.setValue(0, add);
    check(map.get(0), C(Eq, i32(1)));

    map.set(0, C(GeS, i32(5)));
    map.setValue(0, add);
    expect(map.get(0).items.length).toBe(0);

    const lts100 = C(LtS, i32(100));
    const les100 = C(LeS, i32(100));
    map.set(0, S(C(GeS, i32(5)), lts100));
    map.setValue(0, add);
    sameSet(map.get(0), S(C(GtS, i32(5)), les100));

    map.set(0, C(GeU, i32(5)));
    map.setValue(0, add);
    expect(map.get(0).items.length).toBe(0);

    map.set(0, S(C(GeU, i32(5)), C(LtU, i32(100))));
    map.setValue(0, add);
    sameSet(map.get(0), S(C(GtU, i32(5)), C(LeU, i32(100))));

    map.set(0, C(LtS, i32(5)));
    map.setValue(0, add);
    check(map.get(0), C(LeS, i32(5)));

    const gtu0 = C(GtU, i32(0));
    map.set(0, C(LtU, i32(5)));
    map.setValue(0, add);
    sameSet(map.get(0), S(C(LeU, i32(5)), gtu0));

    map.set(0, C(LeS, i32(5)));
    map.setValue(0, add);
    check(map.get(0), C(LeS, i32(6)));

    map.set(0, C(LeU, i32(5)));
    map.setValue(0, add);
    sameSet(map.get(0), S(C(LeU, i32(6)), gtu0));

    map.set(0, C(LeS, signedMax('i32')));
    map.setValue(0, add);
    expect(map.get(0).provesNothing()).toBe(true);

    map.set(0, C(LeU, unsignedMax('i32')));
    map.setValue(0, add);
    expect(map.get(0).provesNothing()).toBe(true);

    map.set(0, C(LeU, signedMax('i32')));
    map.setValue(0, add);
    sameSet(map.get(0), S(C(LeU, i32(MAX_I32 + 1n)), gtu0));

    map.set(0, C(GeS, i32(10)));
    map.approximateAnd(0, C(LtS, i32(20)));
    map.setValue(0, add);
    sameSet(map.get(0), S(C(GtS, i32(10)), C(LeS, i32(20))));

    map.set(0, C(GeS, i32(10)));
    map.approximateAnd(0, C(LeS, signedMax('i32')));
    map.setValue(0, add);
    expect(map.get(0).items.length).toBe(0);

    map.set(0, C(GeU, i32(10)));
    map.approximateAnd(0, C(LeU, unsignedMax('i32')));
    map.setValue(0, add);
    expect(map.get(0).items.length).toBe(0);

    map.set(0, C(GeS, i64(10)));
    map.approximateAnd(0, C(LeS, signedMax('i64')));
    map.setValue(0, add);
    expect(map.get(0).items.length).toBe(0);

    map.set(0, C(GeU, i64(10)));
    map.approximateAnd(0, C(LeU, unsignedMax('i64')));
    map.setValue(0, add);
    expect(map.get(0).items.length).toBe(0);

    map.set(0, S(C(GeS, i32(5)), lts100));
    map.approximateAnd(0, C(Eq, 2));
    map.setValue(0, add);
    sameSet(map.get(0), S(C(GtS, i32(5)), les100));
  });

  it('TestEqConstraints', () => {
    const map = new BasicBlockConstraintMap();
    map.setReachable();
    map.set(0, C(Eq, i32(42)));
    map.approximateAnd(0, C(LtS, 1));
    check(map.get(1), C(GtS, i32(42)));
  });

  it('TestSelfConstraints', () => {
    const map = new BasicBlockConstraintMap();
    map.setReachable();
    for (const op of [Eq, LeS, LeU, GeS, GeU]) {
      expect(map.proves({ local: 0, constraint: C(op, 0) })).toBe(True);
    }
    for (const op of [Ne, LtS, LtU, GtS, GtU]) {
      expect(map.proves({ local: 0, constraint: C(op, 0) })).toBe(False);
    }
    map.approximateAnd(0, C(Eq, 0));
    expect(map.unreachable).toBe(false);
    expect(map.get(0).provesNothing()).toBe(true);
    map.approximateAnd(0, C(LeS, 0));
    expect(map.unreachable).toBe(false);
    expect(map.get(0).provesNothing()).toBe(true);
  });

  it('ComplexOrRegression', () => {
    const left = new BasicBlockConstraintMap();
    left.setReachable();
    left.set(0, C(Eq, i32(0)));
    const right = new BasicBlockConstraintMap();
    right.setReachable();
    right.set(0, S(C(LeS, i32(100)), C(GtS, 1)));
    right.approximateOr(left);
    check(right.get(0), C(LeS, i32(100)));
    expect(right.get(1).items.length).toBe(0);
  });
});

describe('constraint: spans (upstream GetSpans, GetSpansType, …)', () => {
  const sp = (...s: [bigint, bigint][]): Spans => s;
  it('GetSpans', () => {
    for (const op of [Eq, LtS, GeU]) expect(getSpans(C(op, 0))).toBe(undefined);
    const cases: [Constraint, Spans][] = [
      [C(Ne, i32(0)), sp([1n, MAX_U32])],
      [C(Ne, i32(5)), sp([0n, 4n], [6n, MAX_U32])],
      [C(Ne, i32(MAX_U32)), sp([0n, MAX_U32 - 1n])],
      [C(Ne, i64(0)), sp([1n, MAX_U64])],
      [C(Ne, i64(5)), sp([0n, 4n], [6n, MAX_U64])],
      [C(Ne, i64(MAX_U64)), sp([0n, MAX_U64 - 1n])],
      [C(Eq, i32(0)), sp([0n, 0n])],
      [C(Eq, i32(42)), sp([42n, 42n])],
      [C(Eq, i32(MAX_I32)), sp([MAX_I32, MAX_I32])],
      [C(Eq, i32(-1)), sp([MAX_U32, MAX_U32])],
      [C(Eq, i32(-42)), sp([MAX_U32 - 41n, MAX_U32 - 41n])],
      [C(Eq, i32(MIN_I32)), sp([MIN_I32, MIN_I32])],
      [C(Eq, i64(MAX_I32 + 1n)), sp([MAX_I32 + 1n, MAX_I32 + 1n])],
      [C(Eq, i64(MAX_I64)), sp([MAX_I64, MAX_I64])],
      [C(Eq, i64(-1)), sp([MAX_U64, MAX_U64])],
      [C(Eq, i64(MIN_I64)), sp([MIN_I64, MIN_I64])],
      [C(LtS, i32(10)), sp([0n, 9n], [MIN_I32, MAX_U32])],
      [C(LtS, i32(0)), sp([MIN_I32, MAX_U32])],
      [C(LtS, i32(-5)), sp([MIN_I32, MAX_U32 - 5n])],
      [C(LtS, i32(MAX_I32)), sp([0n, MAX_I32 - 1n], [MIN_I32, MAX_U32])],
      [C(LtS, i32(MIN_I32)), sp()],
      [C(LtS, i64(100)), sp([0n, 99n], [MIN_I64, MAX_U64])],
      [C(LtS, i64(-5)), sp([MIN_I64, MAX_U64 - 5n])],
      [C(LtS, i64(MIN_I64)), sp()],
      [C(LtU, i32(10)), sp([0n, 9n])],
      [C(LtU, i32(1)), sp([0n, 0n])],
      [C(LtU, i32(MAX_U32)), sp([0n, MAX_U32 - 1n])],
      [C(LtU, i32(0)), sp()],
      [C(LtU, i64(MAX_U64)), sp([0n, MAX_U64 - 1n])],
      [C(LtU, i64(0)), sp()],
      [C(LeS, i32(10)), sp([0n, 10n], [MIN_I32, MAX_U32])],
      [C(LeS, i32(0)), sp([0n, 0n], [MIN_I32, MAX_U32])],
      [C(LeS, i32(-5)), sp([MIN_I32, MAX_U32 - 4n])],
      [C(LeS, i32(MIN_I32)), sp([MIN_I32, MIN_I32])],
      [C(LeS, i32(MAX_I32)), sp([0n, MAX_U32])],
      [C(LeS, i64(MIN_I64)), sp([MIN_I64, MIN_I64])],
      [C(LeS, i64(MAX_I64)), sp([0n, MAX_U64])],
      [C(LeU, i32(0)), sp([0n, 0n])],
      [C(LeU, i32(MAX_U32)), sp([0n, MAX_U32])],
      [C(LeU, i64(10)), sp([0n, 10n])],
      [C(GtS, i32(10)), sp([11n, MAX_I32])],
      [C(GtS, i32(0)), sp([1n, MAX_I32])],
      [C(GtS, i32(-5)), sp([0n, MAX_I32], [MAX_U32 - 3n, MAX_U32])],
      [C(GtS, i32(-1)), sp([0n, MAX_I32])],
      [C(GtS, i32(MIN_I32)), sp([0n, MAX_I32], [MIN_I32 + 1n, MAX_U32])],
      [C(GtS, i32(MAX_I32 - 1n)), sp([MAX_I32, MAX_I32])],
      [C(GtS, i32(MAX_I32)), sp()],
      [C(GtS, i64(-5)), sp([0n, MAX_I64], [MAX_U64 - 3n, MAX_U64])],
      [C(GtS, i64(MIN_I64)), sp([0n, MAX_I64], [MIN_I64 + 1n, MAX_U64])],
      [C(GtS, i64(MAX_I64)), sp()],
      [C(GtU, i32(0)), sp([1n, MAX_U32])],
      [C(GtU, i32(MAX_U32 - 1n)), sp([MAX_U32, MAX_U32])],
      [C(GtU, i32(MAX_U32)), sp()],
      [C(GtU, i64(MAX_U64)), sp()],
      [C(GeS, i32(10)), sp([10n, MAX_I32])],
      [C(GeS, i32(-5)), sp([0n, MAX_I32], [MAX_U32 - 4n, MAX_U32])],
      [C(GeS, i32(-1)), sp([0n, MAX_I32], [MAX_U32, MAX_U32])],
      [C(GeS, i32(MIN_I32)), sp([0n, MAX_U32])],
      [C(GeS, i32(MAX_I32)), sp([MAX_I32, MAX_I32])],
      [C(GeS, i64(MIN_I64)), sp([0n, MAX_U64])],
      [C(GeU, i32(0)), sp([0n, MAX_U32])],
      [C(GeU, i32(MAX_U32)), sp([MAX_U32, MAX_U32])],
      [C(GeU, i64(10)), sp([10n, MAX_U64])],
    ];
    for (const [c, spans] of cases) expect(getSpans(c)).toEqual(spans);
  });

  it('GetSpansType', () => {
    for (const op of [Eq, Ne, GeU, GeS, LeU, LeS]) {
      expect(getSpans(C(op, 0), 'i32')).toBe(undefined);
      expect(getSpans(C(op, 0), 'i64')).toBe(undefined);
    }
    expect(getProvenSpans(C(LtS, 0), 'i32')).toEqual(sp([0n, MAX_I32 - 1n], [MIN_I32, MAX_U32]));
    expect(getProvenSpans(C(LtS, 1), 'i64')).toEqual(sp([0n, MAX_I64 - 1n], [MIN_I64, MAX_U64]));
    expect(getProvenSpans(C(LtU, 2), 'i32')).toEqual(sp([0n, MAX_U32 - 1n]));
    expect(getProvenSpans(C(LtU, 0), 'i64')).toEqual(sp([0n, MAX_U64 - 1n]));
    expect(getProvenSpans(C(GtS, 1), 'i32')).toEqual(sp([0n, MAX_I32], [MIN_I32 + 1n, MAX_U32]));
    expect(getProvenSpans(C(GtS, 2), 'i64')).toEqual(sp([0n, MAX_I64], [MIN_I64 + 1n, MAX_U64]));
    expect(getProvenSpans(C(GtU, 0), 'i32')).toEqual(sp([1n, MAX_U32]));
    expect(getProvenSpans(C(GtU, 1), 'i64')).toEqual(sp([1n, MAX_U64]));
    for (const op of [LtS, LtU, GtS, GtU]) expect(getSpans(C(op, 0), 'i32')).toBe(undefined);
    expect(getProvenSpans(C(Eq, i32(42)))).toEqual(sp([42n, 42n]));
  });

  it('SpanOptimizations', () => {
    const lts200 = C(LtS, i32(200));
    expect(S(C(LtS, i32(100))).proves(lts200)).toBe(True);
    expect(S(C(LtU, i32(100))).proves(lts200)).toBe(True);
    expect(S(C(LtU, i32(500))).proves(lts200)).toBe(Unknown);
  });

  it('EmptySpanContradiction', () => {
    const gtsMax32 = C(GtS, signedMax('i32'));
    const ltsMin32 = C(LtS, signedMin('i32'));
    const ltuZero32 = C(LtU, i32(0));
    const gtuMax32 = C(GtU, unsignedMax('i32'));
    const impossible64 = [
      C(GtS, signedMax('i64')),
      C(LtS, signedMin('i64')),
      C(LtU, i64(0)),
      C(GtU, unsignedMax('i64')),
    ];
    const eq5 = C(Eq, i32(5));
    const ge0 = C(GeS, i32(0));
    const eq100_64 = C(Eq, i64(100));
    expect(S(gtsMax32).proves(eq5)).toBe(True);
    expect(S(ltsMin32).proves(ge0)).toBe(True);
    expect(S(ltuZero32).proves(eq5)).toBe(True);
    expect(S(gtuMax32).proves(ge0)).toBe(True);
    for (const c of impossible64) expect(S(c).proves(eq100_64)).toBe(True);
    expect(S(gtsMax32).proves(ltsMin32)).toBe(True);
    expect(S(ltuZero32).proves(gtuMax32)).toBe(True);
    for (const c of [gtsMax32, ltsMin32, ltuZero32, gtuMax32]) expect(S(eq5).proves(c)).toBe(False);
    for (const c of impossible64) expect(S(eq100_64).proves(c)).toBe(False);
    const s = S(gtsMax32);
    expect(s.proves(eq5)).toBe(True);
    expect(s.proves(ge0)).toBe(True);
    const s2 = new AndedConstraintSet();
    s2.set(eq5);
    s2.approximateAnd(ltuZero32);
    expect(s2.provesEverything()).toBe(true);
    checkOr(S(C(Eq, i32(42))), S(gtsMax32), S(C(Eq, i32(42))));
  });

  it('GetSpanFloat and GetSpanGC', () => {
    expect(getSpans(C(Eq, floatLit('f32', 2.5)))).toBe(undefined);
    expect(getSpans(C(Eq, nullLit('any')))).toBe(undefined);
  });
});

describe('constraint: signed and unsigned (upstream SignedUnsigned* …)', () => {
  const pairs = (kind: 'i32' | 'i64') => {
    const L = (n: number) => intLit(kind, n);
    return {
      eq5: C(Eq, L(5)),
      lts10: C(LtS, L(10)),
      ltu10: C(LtU, L(10)),
      ltsM10: C(LtS, L(-10)),
      ltuM10: C(LtU, L(-10)),
      gts10: C(GtS, L(10)),
      gtu10: C(GtU, L(10)),
      gtsM10: C(GtS, L(-10)),
      gtuM10: C(GtU, L(-10)),
    };
  };

  it('SignedUnsigned', () => {
    const p = pairs('i32');
    expect(S(p.eq5).proves(p.lts10)).toBe(True);
    expect(S(p.eq5).proves(p.ltu10)).toBe(True);
    expect(S(p.eq5).proves(p.ltsM10)).toBe(False);
    expect(S(p.eq5).proves(p.ltuM10)).toBe(True);
  });

  it('SignedUnsignedLessMix', () => {
    const p = pairs('i32');
    expect(S(p.lts10).proves(p.ltu10)).toBe(Unknown);
    expect(S(p.ltu10).proves(p.lts10)).toBe(True);
    expect(S(p.ltsM10).proves(p.ltuM10)).toBe(True);
    expect(S(p.ltuM10).proves(p.ltsM10)).toBe(Unknown);
    expect(S(p.ltsM10).proves(p.ltu10)).toBe(False);
    expect(S(p.lts10).proves(p.ltuM10)).toBe(Unknown);
    expect(S(p.ltuM10).proves(p.lts10)).toBe(Unknown);
    expect(S(p.ltu10).proves(p.ltsM10)).toBe(False);
  });

  it('SignedUnsignedMoreMix', () => {
    const p = pairs('i32');
    expect(S(p.gts10).proves(p.gtu10)).toBe(True);
    expect(S(p.gtu10).proves(p.gts10)).toBe(Unknown);
    expect(S(p.gtuM10).proves(p.gtsM10)).toBe(True);
    expect(S(p.gtsM10).proves(p.gtuM10)).toBe(Unknown);
    expect(S(p.gtu10).proves(p.gtsM10)).toBe(Unknown);
    expect(S(p.gtsM10).proves(p.gtu10)).toBe(Unknown);
    expect(S(p.gts10).proves(p.gtuM10)).toBe(False);
    expect(S(p.gtuM10).proves(p.gts10)).toBe(False);
  });

  it('SignedUnsignedLessAndMoreMix', () => {
    const p = pairs('i32');
    expect(S(p.lts10).proves(p.gtu10)).toBe(Unknown);
    expect(S(p.ltu10).proves(p.gts10)).toBe(False);
    expect(S(p.gts10).proves(p.ltu10)).toBe(False);
    expect(S(p.gtu10).proves(p.lts10)).toBe(Unknown);
    expect(S(p.ltsM10).proves(p.gtuM10)).toBe(False);
    expect(S(p.gtuM10).proves(p.ltsM10)).toBe(False);
    expect(S(p.ltsM10).proves(p.gtsM10)).toBe(False);
    expect(S(p.gtsM10).proves(p.ltsM10)).toBe(False);
    expect(S(p.ltuM10).proves(p.gtsM10)).toBe(Unknown);
    expect(S(p.gtsM10).proves(p.ltuM10)).toBe(Unknown);
    expect(S(p.ltuM10).proves(p.gtuM10)).toBe(False);
    expect(S(p.gtuM10).proves(p.ltuM10)).toBe(False);
    expect(S(p.ltsM10).proves(p.gtu10)).toBe(True);
    expect(S(p.gtu10).proves(p.ltsM10)).toBe(Unknown);
    expect(S(p.gtuM10).proves(p.lts10)).toBe(True);
    expect(S(p.lts10).proves(p.gtuM10)).toBe(Unknown);
    expect(S(p.ltu10).proves(p.gtsM10)).toBe(True);
    expect(S(p.gtsM10).proves(p.ltu10)).toBe(Unknown);
    expect(S(p.gts10).proves(p.ltuM10)).toBe(True);
    expect(S(p.ltuM10).proves(p.gts10)).toBe(Unknown);
  });

  it('SignedUnsigned64', () => {
    const p = pairs('i64');
    expect(S(p.eq5).proves(p.lts10)).toBe(True);
    expect(S(p.eq5).proves(p.ltu10)).toBe(True);
    expect(S(p.eq5).proves(p.ltsM10)).toBe(False);
    expect(S(p.eq5).proves(p.ltuM10)).toBe(True);
    expect(S(p.lts10).proves(p.ltu10)).toBe(Unknown);
    expect(S(p.ltu10).proves(p.lts10)).toBe(True);
    expect(S(p.ltsM10).proves(p.ltuM10)).toBe(True);
    expect(S(p.ltuM10).proves(p.ltsM10)).toBe(Unknown);
    expect(S(p.ltsM10).proves(p.ltu10)).toBe(False);
    expect(S(p.lts10).proves(p.ltuM10)).toBe(Unknown);
    expect(S(p.gts10).proves(p.gtu10)).toBe(True);
    expect(S(p.gtu10).proves(p.gts10)).toBe(Unknown);
    expect(S(p.gtuM10).proves(p.gtsM10)).toBe(True);
    expect(S(p.gtsM10).proves(p.gtuM10)).toBe(Unknown);
    expect(S(p.ltsM10).proves(p.gtu10)).toBe(True);
    expect(S(p.gtuM10).proves(p.lts10)).toBe(True);
    expect(S(p.ltu10).proves(p.gtsM10)).toBe(True);
    expect(S(p.gts10).proves(p.ltuM10)).toBe(True);
  });

  it('ProvenanceInference', () => {
    expect(S(C(LtS, 0)).proves(C(Eq, signedMax('i32')))).toBe(False);
    expect(S(C(LtS, 0)).proves(C(GtS, i32(MAX_I32 - 1n)))).toBe(False);
    expect(S(C(GtS, 0)).proves(C(Eq, signedMin('i32')))).toBe(False);
    expect(S(C(GtS, 0)).proves(C(LeS, signedMin('i32')))).toBe(False);
    expect(S(C(LtU, 0)).proves(C(Eq, unsignedMax('i32')))).toBe(False);
    expect(S(C(GtU, 0)).proves(C(Eq, i32(0)))).toBe(False);
    expect(S(C(GtU, 0)).proves(C(LeU, i32(0)))).toBe(False);
  });

  it('FloatNegativeZero', () => {
    const f = (n: number) => floatLit('f64', n);
    const s = new AndedConstraintSet();
    s.set(C(Eq, f(0)));
    expect(s.proves(C(Eq, f(-0)))).toBe(True);
    expect(s.proves(C(Ne, f(-0)))).toBe(False);
    expect(s.proves(C(Eq, f(1)))).toBe(False);
    expect(s.proves(C(Ne, f(1)))).toBe(True);
    const sNeg = new AndedConstraintSet();
    sNeg.set(C(Eq, f(-0)));
    expect(sNeg.proves(C(Eq, f(0)))).toBe(True);
    expect(sNeg.proves(C(Ne, f(0)))).toBe(False);
    const sNe = new AndedConstraintSet();
    sNe.set(C(Ne, f(0)));
    expect(sNe.proves(C(Eq, f(-0)))).toBe(False);
    expect(sNe.proves(C(Ne, f(-0)))).toBe(True);
    const s32 = new AndedConstraintSet();
    s32.set(C(Eq, floatLit('f32', 0)));
    expect(s32.proves(C(Eq, floatLit('f32', -0)))).toBe(True);
    expect(s32.proves(C(Ne, floatLit('f32', -0)))).toBe(False);
  });

  it('EqualTermPairs', () => {
    const ops = { Eq, Ne, LtS, LeS, GtS, GeS, LtU, LeU, GtU, GeU };
    const t = (op: Op) => C(op, 1);
    // [a, b, result]: does `x a $1` prove `x b $1`? (upstream's table, rows 1–10)
    const table: [Op, Op, Result][] = [
      [Eq, LeS, True],
      [Eq, LeU, True],
      [Eq, GeS, True],
      [Eq, GeU, True],
      [Eq, LtS, False],
      [Eq, LtU, False],
      [Eq, GtS, False],
      [Eq, GtU, False],
      [Eq, Eq, True],
      [Eq, Ne, False],
      [LtS, LeS, True],
      [LtS, Ne, True],
      [LtS, Eq, False],
      [LtS, GtS, False],
      [LtS, GeS, False],
      [LtS, LtS, True],
      [LtS, LtU, Unknown],
      [LtS, LeU, Unknown],
      [LtS, GtU, Unknown],
      [LtS, GeU, Unknown],
      [LeS, GtS, False],
      [LeS, LeS, True],
      [LeS, LtS, Unknown],
      [LeS, GeS, Unknown],
      [LeS, Eq, Unknown],
      [LeS, Ne, Unknown],
      [LeS, LtU, Unknown],
      [LeS, LeU, Unknown],
      [LeS, GtU, Unknown],
      [LeS, GeU, Unknown],
      [GtS, GeS, True],
      [GtS, Ne, True],
      [GtS, Eq, False],
      [GtS, LtS, False],
      [GtS, LeS, False],
      [GtS, GtS, True],
      [GtS, LtU, Unknown],
      [GtS, LeU, Unknown],
      [GtS, GtU, Unknown],
      [GtS, GeU, Unknown],
      [GeS, LtS, False],
      [GeS, GeS, True],
      [GeS, GtS, Unknown],
      [GeS, LeS, Unknown],
      [GeS, Eq, Unknown],
      [GeS, Ne, Unknown],
      [GeS, LtU, Unknown],
      [GeS, LeU, Unknown],
      [GeS, GtU, Unknown],
      [GeS, GeU, Unknown],
      [LtU, LeU, True],
      [LtU, Ne, True],
      [LtU, Eq, False],
      [LtU, GtU, False],
      [LtU, GeU, False],
      [LtU, LtU, True],
      [LtU, LtS, Unknown],
      [LtU, LeS, Unknown],
      [LtU, GtS, Unknown],
      [LtU, GeS, Unknown],
      [LeU, GtU, False],
      [LeU, LeU, True],
      [LeU, LtU, Unknown],
      [LeU, GeU, Unknown],
      [LeU, Eq, Unknown],
      [LeU, Ne, Unknown],
      [LeU, LtS, Unknown],
      [LeU, LeS, Unknown],
      [LeU, GtS, Unknown],
      [LeU, GeS, Unknown],
      [GtU, GeU, True],
      [GtU, Ne, True],
      [GtU, Eq, False],
      [GtU, LtU, False],
      [GtU, LeU, False],
      [GtU, GtU, True],
      [GtU, LtS, Unknown],
      [GtU, LeS, Unknown],
      [GtU, GtS, Unknown],
      [GtU, GeS, Unknown],
      [GeU, LtU, False],
      [GeU, GeU, True],
      [GeU, GtU, Unknown],
      [GeU, LeU, Unknown],
      [GeU, Eq, Unknown],
      [GeU, Ne, Unknown],
      [GeU, LtS, Unknown],
      [GeU, LeS, Unknown],
      [GeU, GtS, Unknown],
      [GeU, GeS, Unknown],
      [Ne, Ne, True],
      [Ne, Eq, False],
      [Ne, LtS, Unknown],
      [Ne, LeS, Unknown],
      [Ne, GtS, Unknown],
      [Ne, GeS, Unknown],
      [Ne, LtU, Unknown],
      [Ne, LeU, Unknown],
      [Ne, GtU, Unknown],
      [Ne, GeU, Unknown],
    ];
    for (const [a, b, r] of table) {
      const label = `${Object.keys(ops)[a]} => ${Object.keys(ops)[b]}`;
      expect([label, S(t(a)).proves(t(b))]).toEqual([label, r]);
    }
    // 11. Different terms prove nothing.
    for (
      const [a, b] of [[Eq, Eq], [Eq, LeS], [Eq, LtS], [LtS, LeS], [GtS, GeS], [LtU, LeU], [
        GtU,
        GeU,
      ]] as const
    ) {
      expect(S(C(a, 1)).proves(C(b, 2))).toBe(Unknown);
    }
    // 12. ANDing: redundant constraints are ignored, contradictions are found.
    for (const [a, b] of [[Eq, LeS], [LtS, Ne], [GtS, Ne], [LtU, Ne], [GtU, Ne]] as const) {
      const s = S(t(a));
      s.approximateAnd(t(b));
      check(s, t(a));
    }
    for (const [a, b] of [[Eq, LtS], [LtS, Eq], [GtS, Eq], [LtU, Eq], [GtU, Eq]] as const) {
      const s = S(t(a));
      s.approximateAnd(t(b));
      expect(s.provesEverything()).toBe(true);
    }
  });
});

describe('constraint: parsing IR (upstream Parse*)', () => {
  const lc = (local: number, op: Op, term: number | Lit): LocalConstraint => ({
    local,
    constraint: C(op, term),
  });
  const one = (e: Expression, expected: LocalConstraint): void => {
    const p = parse(e);
    expect(p.hasUnknown).toBe(false);
    expect(p.items.length).toBe(1);
    sameLC(p.items[0], expected);
  };
  const unknown = (e: Expression): void => {
    const p = parse(e);
    expect(p.items.length).toBe(0);
    expect(p.hasUnknown).toBe(true);
  };
  const eqz = (e: Expression) => makeUnary(UnaryOp.EqzI32, e);

  it('ParseUnaryEqZ', () => {
    one(eqz(get(0)), lc(0, Eq, i32(0)));
    one(makeUnary(UnaryOp.EqzI64, get(1, ValType.I64)), lc(1, Eq, i64(0)));
    one(eqz(eqz(get(0))), lc(0, Ne, i32(0)));
    one(eqz(makeUnary(UnaryOp.EqzI64, get(1, ValType.I64))), lc(1, Ne, i64(0)));
    unknown(eqz(call()));
    unknown(eqz(eqz(call())));
    unknown(makeUnary(UnaryOp.ClzI32, get(0)));
    one(eqz(makeRefIsNull(get(0, ANYREF))), lc(0, Ne, ANY_NULL));
    one(eqz(makeBinary(BinaryOp.EqI32, get(0), makeI32Const(10))), lc(0, Ne, i32(10)));
    one(eqz(makeBinary(BinaryOp.LtSI32, get(0), makeI32Const(10))), lc(0, GeS, i32(10)));
    one(eqz(eqz(eqz(get(0)))), lc(0, Eq, i32(0)));
  });

  it('ParseRefIsNull', () => {
    one(makeRefIsNull(get(0, ANYREF)), lc(0, Eq, ANY_NULL));
    unknown(makeRefIsNull(call(ANYREF)));
    unknown(makeRefIsNull(makeRefNull(ANYREF)));
  });

  it('ParseBinary', () => {
    one(makeBinary(BinaryOp.EqI32, get(0), makeI32Const(42)), lc(0, Eq, i32(42)));
    one(makeBinary(BinaryOp.NeI32, get(0), get(1)), lc(0, Ne, 1));
    const all: [BinaryOp, Op][] = [
      [BinaryOp.EqI32, Eq],
      [BinaryOp.NeI32, Ne],
      [BinaryOp.LtSI32, LtS],
      [BinaryOp.LtUI32, LtU],
      [BinaryOp.LeSI32, LeS],
      [BinaryOp.LeUI32, LeU],
      [BinaryOp.GtSI32, GtS],
      [BinaryOp.GtUI32, GtU],
      [BinaryOp.GeSI32, GeS],
      [BinaryOp.GeUI32, GeU],
    ];
    for (const [wasmOp, op] of all) {
      one(makeBinary(wasmOp, get(0), makeI32Const(5)), lc(0, op, i32(5)));
    }
    one(makeBinary(BinaryOp.LtSI64, get(0, ValType.I64), makeI64Const(100n)), lc(0, LtS, i64(100)));
    unknown(makeBinary(BinaryOp.EqI32, get(0), call()));
    unknown(makeBinary(BinaryOp.EqI32, makeI32Const(1), makeI32Const(2)));
    unknown(makeBinary(BinaryOp.EqI32, makeI32Const(1), get(0)));
    for (
      const op of [
        BinaryOp.AddI32,
        BinaryOp.SubI32,
        BinaryOp.MulI32,
        BinaryOp.OrI32,
        BinaryOp.XorI32,
      ]
    ) {
      unknown(makeBinary(op, get(0), makeI32Const(1)));
    }
  });

  it('ParseRefEq', () => {
    one(makeRefEq(get(0, ANYREF), get(1, ANYREF)), lc(0, Eq, 1));
    one(makeRefEq(get(0, ANYREF), makeRefNull(ANYREF)), lc(0, Eq, ANY_NULL));
    unknown(makeRefEq(makeRefNull(ANYREF), get(0, ANYREF)));
    unknown(makeRefEq(get(0, ANYREF), call(ANYREF)));
  });

  it('ParseAnd', () => {
    const and = (a: Expression, b: Expression) => makeBinary(BinaryOp.AndI32, a, b);
    const eqc = (i: number, n: number) => makeBinary(BinaryOp.EqI32, get(i), makeI32Const(n));
    let p = parse(and(eqc(0, 1), eqc(1, 2)));
    expect(p.hasUnknown).toBe(false);
    expect(p.items.length).toBe(2);
    sameLC(p.items[0], lc(0, Eq, i32(1)));
    sameLC(p.items[1], lc(1, Eq, i32(2)));
    for (
      const [e, expected] of [
        [and(eqc(0, 10), call()), lc(0, Eq, i32(10))],
        [and(call(), eqc(0, 10)), lc(0, Eq, i32(10))],
        [and(eqc(0, 1), makeBinary(BinaryOp.AddI32, get(1), makeI32Const(2))), lc(0, Eq, i32(1))],
        [and(eqc(0, 1), makeUnary(UnaryOp.ClzI32, get(1))), lc(0, Eq, i32(1))],
        [and(eqc(0, 1), eqz(call())), lc(0, Eq, i32(1))],
      ] as const
    ) {
      p = parse(e);
      expect(p.hasUnknown).toBe(true);
      expect(p.items.length).toBe(1);
      sameLC(p.items[0], expected);
    }
    unknown(and(call(), call()));
  });

  it('ParseOtherUnknowns', () => {
    for (const e of [call(), makeI32Const(42), get(0), makeNop(), makeBlock([])]) unknown(e);
    const c = ParsedAndedConstraints.parseCondition(get(0), ctx);
    expect(c.hasUnknown).toBe(false);
    expect(c.items.length).toBe(1);
    sameLC(c.items[0], lc(0, Ne, i32(0)));
  });

  it('ParseProvenBounds', () => {
    const proven = (e: Expression, expected: LocalConstraint, negates = false): void => {
      const p = parse(e);
      expect(p.hasUnknown).toBe(true);
      expect(p.items.length).toBe(1);
      sameLC(p.items[0], expected);
      if (negates) {
        p.negate();
        expect(p.items.length).toBe(0);
      }
    };
    const t32 = ValType.I32;
    const t64 = ValType.I64;
    const leftCases: [BinaryOp, ValType, Op, Lit][] = [
      [BinaryOp.LtSI32, t32, LtS, signedMax('i32')],
      [BinaryOp.GtSI32, t32, GtS, signedMin('i32')],
      [BinaryOp.LtUI32, t32, LtU, unsignedMax('i32')],
      [BinaryOp.GtUI32, t32, GtU, i32(0)],
      [BinaryOp.LtSI64, t64, LtS, signedMax('i64')],
      [BinaryOp.GtSI64, t64, GtS, signedMin('i64')],
      [BinaryOp.LtUI64, t64, LtU, unsignedMax('i64')],
      [BinaryOp.GtUI64, t64, GtU, i64(0)],
    ];
    for (const [wasmOp, type, op, lit] of leftCases) {
      const e = makeBinary(wasmOp, get(0, type), call(type));
      expect(parseLocalConstraint(e, ctx)).toBe(undefined);
      proven(e, lc(0, op, lit), true);
    }
    const rightCases: [BinaryOp, ValType, Op, Lit][] = [
      [BinaryOp.GtSI32, t32, LtS, signedMax('i32')],
      [BinaryOp.LtSI32, t32, GtS, signedMin('i32')],
      [BinaryOp.GtUI32, t32, LtU, unsignedMax('i32')],
      [BinaryOp.LtUI32, t32, GtU, i32(0)],
      [BinaryOp.GtSI64, t64, LtS, signedMax('i64')],
      [BinaryOp.LtSI64, t64, GtS, signedMin('i64')],
      [BinaryOp.GtUI64, t64, LtU, unsignedMax('i64')],
      [BinaryOp.LtUI64, t64, GtU, i64(0)],
    ];
    for (const [wasmOp, type, op, lit] of rightCases) {
      const e = makeBinary(wasmOp, call(type), get(1, type));
      expect(parseLocalConstraint(e, ctx)).toBe(undefined);
      proven(e, lc(1, op, lit));
    }
    for (
      const op of [
        BinaryOp.EqI32,
        BinaryOp.NeI32,
        BinaryOp.LeSI32,
        BinaryOp.GeSI32,
        BinaryOp.LeUI32,
        BinaryOp.GeUI32,
      ]
    ) {
      unknown(makeBinary(op, get(0), call()));
      unknown(makeBinary(op, call(), get(0)));
    }
    for (
      const [op, type] of [
        [BinaryOp.LtF32, ValType.F32],
        [BinaryOp.GtF32, ValType.F32],
        [BinaryOp.LtF64, ValType.F64],
        [BinaryOp.GtF64, ValType.F64],
      ] as const
    ) {
      unknown(makeBinary(op, get(0, type), call(type)));
    }
    const maxI32 = signedMax('i32');
    // 5. A tee on either side.
    proven(
      makeBinary(BinaryOp.LtSI32, makeLocalTee(varIndex(0), call(), t32), call()),
      lc(0, LtS, maxI32),
    );
    proven(
      makeBinary(BinaryOp.GtSI32, call(), makeLocalTee(varIndex(0), call(), t32)),
      lc(0, LtS, maxI32),
    );
    // 6. A tee of an unrelated local inside the other operand is no interference.
    const teeIn = (i: number) => call(t32, [makeLocalTee(varIndex(i), call(), t32)]);
    proven(makeBinary(BinaryOp.LtSI32, get(0), teeIn(1)), lc(0, LtS, maxI32));
    proven(makeBinary(BinaryOp.GtSI32, teeIn(1), get(0)), lc(0, LtS, maxI32));
    // 7. Writing the compared local after reading it is.
    expect(parse(makeBinary(BinaryOp.LtSI32, get(0), teeIn(0))).items.length).toBe(0);
    expect(
      parse(makeBinary(BinaryOp.LtSI32, makeLocalTee(varIndex(0), call(), t32), teeIn(0))).items
        .length,
    ).toBe(0);
    proven(makeBinary(BinaryOp.GtSI32, teeIn(0), get(0)), lc(0, LtS, maxI32));
    // 8. With AND: the proven bound blocks negation.
    const p = parse(
      makeBinary(
        BinaryOp.AndI32,
        makeBinary(BinaryOp.GeSI32, get(0), makeI32Const(0)),
        makeBinary(BinaryOp.LtSI32, get(0), call()),
      ),
    );
    expect(p.hasUnknown).toBe(true);
    expect(p.items.length).toBe(2);
    sameLC(p.items[0], lc(0, GeS, i32(0)));
    sameLC(p.items[1], lc(0, LtS, maxI32));
    p.negate();
    expect(p.items.length).toBe(0);
    // 9. eqz of a one-way bound is not negated.
    unknown(eqz(makeBinary(BinaryOp.LtSI32, get(0), call())));
    // 10. An unreachable operand gives nothing.
    unknown(makeBinary(BinaryOp.LtSI32, get(0), makeUnreachable()));
    unknown(makeBinary(BinaryOp.LtSI32, makeUnreachable(), get(0)));
  });
});
