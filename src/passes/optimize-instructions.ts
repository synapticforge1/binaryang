// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/OptimizeInstructions.cpp
// Copyright 2016 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/optimize-instructions
 *
 * OptimizeInstructions pass — peephole rewrites and algebraic simplifications.
 *
 * Two categories of transformations:
 *
 * **Algebraic identities** (applied when one operand is a constant):
 *   - `add(x, 0)` / `add(0, x)` → `x`
 *   - `sub(x, 0)` → `x`
 *   - `mul(x, 1)` / `mul(1, x)` → `x`
 *   - `mul(x, 0)` / `mul(0, x)` → `0` (only when the other operand is pure)
 *   - `and(x, -1)` / `and(-1, x)` → `x`
 *   - `and(x, 0)` / `and(0, x)` → `0` (pure operand only)
 *   - `or(x, 0)` / `or(0, x)` → `x`
 *   - `or(x, -1)` / `or(-1, x)` → `-1` (pure operand only)
 *   - `xor(x, 0)` / `xor(0, x)` → `x`
 *   - `shl/shr/rot(x, 0)` → `x`
 *   - `div(x, 1)` → `x`
 *   - `eq(x, 0)` → `eqz(x)` (i32 only)
 *
 * **Constant folding** (every operand a constant): every scalar unary and
 * binary operator, through the evaluator's numeric core (`interp/numeric.ts`,
 * open-work 23) — integer and float, division and conversions included. An
 * operation that traps is left to trap; one that gives an arithmetic NaN is
 * left to the engine (see `_folded`).
 *
 * **Shapes upstream's pass still found on our -Oz output** (open-work 2, step 3):
 *   - a store writes only its low bits: `i32.storeN(wrap x)` → `i64.storeN x`,
 *     `i64.storeN(extend x)` → `i32.storeN x`, a mask keeping those bits goes;
 *   - `i64.extend_i32_*(load)` → the extending `i64` load of the same sign;
 *   - a condition is true / false: `eqz(eqz x)` → `x`, `if (eqz c)` with an
 *     `else` swaps its arms, a `select` its operands when neither has an effect;
 *   - the constants an `add` / `sub` tree adds, gathered into one, through a
 *     `shl` / `mul` by a constant, spelled with the shorter constant.
 *
 * **Shapes upstream's pass still found on real compiler output** (open-work 30;
 * Zig's debug builds mask every comparison: `(i32.and (i32.lt_u a b) (i32.const 1))`):
 *   - `and(x, 2^n - 1)` → `x` when `x` has at most `n` low bits ({@link _maxBits});
 *   - `eqz(cmp a b)` → the inverse comparison, integers only (a float comparison
 *     with a NaN is false both ways);
 *   - a comparison of a local with itself is a constant.
 *
 * **Upstream's rules ported in open-work 31 step 24** (divergence OI1 lists what
 * is not): a condition read as true / false ({@link _optimizeBoolean}); a
 * constant moved to the right; an integer operator on a constant
 * ({@link _withConstant}: comparisons against 0, -1, 1 and the signed limits,
 * `x + c1 == c2`, a 0 / 1 value, powers of two, signed to unsigned, a mask
 * with no bits in common); `select` between 0 and 1 ({@link _optimizeSelect});
 * `and` / `or` of two like tests, `(0 - x) + y`, a shift count's mask
 * ({@link _optimizeInt}); `eqz` of a difference, `wrap` / `extend` and
 * reinterpret pairs; the bits each local can hold ({@link _scanLocals}). A
 * result known whatever the operand keeps the operand's effects
 * ({@link _dropThen}), and an `if` on such a block takes its statements out.
 *
 * NOT `load(add(p, c))` → `load offset=c p`: the add wraps at 32 bits and the
 * offset does not, so that needs to know low memory is unused (upstream's
 * `--low-memory-unused`), which nothing here does.
 *
 * Reference: `WebAssembly/binaryen/src/passes/OptimizeInstructions.cpp`
 *
 * @license Apache-2.0
 */

import {
  type BinaryExpr,
  BinaryOp,
  type Expression,
  ExpressionKind,
  type IfExpr,
  type Literal,
  makeBinary,
  makeBlock,
  makeConst,
  makeDrop,
  makeI32Const,
  makeI64Const,
  makeLoad,
  makeUnary,
  type SelectExpr,
  type StoreExpr,
  type UnaryExpr,
  UnaryOp,
} from '../ir/expressions.ts';
import type { WasmModule } from '../ir/module.ts';
import { type BlockResult, indexOf, sameVar } from '../ir/ir.ts';
import { deepEffects, hasSideEffects, hasTry, invalidates } from '../ir/effects.ts';
import { leavesStackAsItWas, stackUse } from '../ir/phantoms.ts';
import { ValType } from '../ir/types.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';
import { mapExpression, walkExpression } from '../ir/walk.ts';
import { deepFn } from '../ir/deep.ts';
import { anyOpcodeName, Opcode } from '../core/opcode.ts';
import { evalBinary, evalUnary, foldedLiteral } from '../interp/numeric.ts';

// ---------------------------------------------------------------------------
// Pass class
// ---------------------------------------------------------------------------

/** Peephole rewrites: algebraic identities and integer constant folding. */
export class OptimizeInstructionsPass implements Pass {
  readonly name = 'OptimizeInstructions';
  readonly description =
    'Algebraic identities (identity element removal, strength reduction) and integer constant folding.';
  readonly requiresNonNullableLocalFixups = true;

  run(module: WasmModule, _options: PassOptions): void {
    for (const fn of module.functions) {
      _localBits = _scanLocals(fn);
      _caught = hasTry(fn.body);
      try {
        fn.body = mapExpression(fn.body, _optimizeNode);
      } finally {
        _localBits = null;
        _caught = true;
      }
    }
    for (const global of module.globals) {
      if (global.init !== undefined) global.init = mapExpression(global.init, _optimizeNode);
    }
  }
}

registerPass(OptimizeInstructionsPass);

// ---------------------------------------------------------------------------
// Node-level optimizer (called bottom-up by mapExpression)
// ---------------------------------------------------------------------------

/**
 * Bottom-up algebraic-identity + constant-fold transform for a single
 * expression node.
 *
 * Exposed for callers that need to apply OptimizeInstructions semantics to a
 * single function body without running the whole module pass — e.g. the
 * `InliningOptimizing` pass cleans inlined call sites this way.
 */
export function optimizeNode(expr: Expression): Expression {
  return _optimizeNode(expr);
}

/**
 * One node, to a fixed point: a rewrite's result may match another rule (a
 * `select` of 0 and 1 becomes an `eqz`, which then inverts a comparison).
 */
function _optimizeNode(expr: Expression): Expression {
  let e = expr;
  for (let k = 0; k < 8; k++) {
    const r = _optimizeOnce(e);
    if (r === e) break;
    e = r;
  }
  return e;
}

function _optimizeOnce(expr: Expression): Expression {
  switch (expr.kind) {
    case ExpressionKind.Binary: {
      const r = _optimizeBinary(expr);
      return r.kind === ExpressionKind.Binary ? _optimizeAddedConstants(r) : r;
    }
    case ExpressionKind.Unary:
      return _optimizeUnary(expr);
    case ExpressionKind.Store:
      return _optimizeStore(expr);
    case ExpressionKind.If:
      return _optimizeIf(expr);
    case ExpressionKind.Break: {
      if (expr.condition === undefined) return expr;
      const condition = _optimizeBoolean(expr.condition);
      return condition === expr.condition ? expr : { ...expr, condition };
    }
    case ExpressionKind.Select:
      return _optimizeSelect(expr);
  }
  return expr;
}

// ---------------------------------------------------------------------------
// Conditions (open-work 2, step 3)
// ---------------------------------------------------------------------------

const _isEqz32 = (e: Expression): e is UnaryExpr =>
  e.kind === ExpressionKind.Unary && e.opcode === UnaryOp.EqzI32;

/**
 * A value read only as true / false (upstream `optimizeBoolean`): an `if`'s,
 * `br_if`'s or `select`'s condition. What only changes WHICH non-zero value
 * it is goes: `eqz(eqz x)` → `x`, `x != 0` → `x`, `0 - x` → `x`,
 * `x % 2^k` (signed) → `x & (2^k - 1)`; an `or`'s operands and a `select`'s
 * arms are read the same way.
 */
const _optimizeBoolean = deepFn<Expression, Expression>((c, of) => {
  if (c.type !== ValType.I32) return c;
  switch (c.kind) {
    case ExpressionKind.Unary:
      if (_isEqz32(c) && _isEqz32(c.value)) return of(c.value.value);
      return c;
    case ExpressionKind.Binary: {
      const k = _int(c.right);
      if (c.opcode === BinaryOp.NeI32 && k === 0n) return of(c.left);
      if (c.opcode === BinaryOp.SubI32 && _int(c.left) === 0n) return of(c.right);
      if (c.opcode === BinaryOp.OrI32) {
        const left = of(c.left);
        const right = of(c.right);
        return left === c.left && right === c.right ? c : makeBinary(BinaryOp.OrI32, left, right);
      }
      if (c.opcode === BinaryOp.RemSI32 && k !== undefined) {
        const mask = _remMask(k, _I32);
        if (mask !== undefined) return makeBinary(BinaryOp.AndI32, c.left, _I32.konst(mask));
      }
      return c;
    }
    case ExpressionKind.Select: {
      const val1 = of(c.val1);
      const val2 = of(c.val2);
      return val1 === c.val1 && val2 === c.val2 ? c : { ...c, val1, val2 };
    }
  }
  return c;
}, (c) => c);

/** `x % c` (signed) is `x & mask` as a truth value when `|c|` is a power of 2 or `c` the minimum. */
function _remMask(k: bigint, w: _Int): bigint | undefined {
  if (k === w.min) return w.max;
  const a = k < 0n ? -k : k;
  if (a !== 0n && (a & (a - 1n)) === 0n) return a - 1n;
  return undefined;
}

/** `if (eqz c) A else B` → `if c B else A`: one instruction fewer. */
function _optimizeIf(expr: IfExpr): Expression {
  const condition = _optimizeBoolean(expr.condition);
  // `if (block S… c)` → `(block S… (if c))`: what {@link _dropThen} kept
  // runs first either way, and a constant condition is left in sight.
  if (
    condition.kind === ExpressionKind.Block && condition.label === '' &&
    condition.children.length > 1 && !deepEffects(condition).pop
  ) {
    const stmts = condition.children.slice(0, -1);
    const last = condition.children[condition.children.length - 1]!;
    // 🔧 All of it goes into a block of the `if`'s type: a value it leaves for code after the `if`
    // (`call $two; if … end; drop`) would be left inside, or stand in for the `if`'s result.
    const use = stackUse([condition]);
    if (use !== undefined && (use.leaves !== 1 || !leavesStackAsItWas(stmts))) return expr;
    return makeBlock(
      [...stmts, _optimizeNode({ ...expr, condition: last })],
      null,
      expr.type as BlockResult,
    );
  }
  if (_isEqz32(condition) && expr.ifFalse !== null) {
    return { ...expr, condition: condition.value, ifTrue: expr.ifFalse, ifFalse: expr.ifTrue };
  }
  return condition === expr.condition ? expr : { ...expr, condition };
}

/**
 * A `select` (upstream `optimizeSelect`):
 * - a constant condition picks its arm, when the other has no effect;
 * - `select(1, 0, c)` → `c` (`eqz(eqz c)` when `c` is not 0 / 1), `select(0, 1, c)`
 *   → `eqz c`; an `i64` result is extended;
 * - an invertible comparison is inverted so a zero arm comes second;
 * - over 0 / 1 values, `select(y, 0, x)` → `y & x`, `select(1, y, x)` → `y | x`;
 * - `select(a, b, eqz c)` → `select(b, a, c)` when `a` and `b` may change places.
 */
function _optimizeSelect(expr: SelectExpr): Expression {
  const condition = _optimizeBoolean(expr.condition);
  let { val1, val2 } = expr;
  const k = _int(condition);
  if (k !== undefined) {
    if (k === 0n && _pure(val1)) return val2;
    if (k !== 0n && _pure(val2)) return val1;
  }
  const a = _int(val1);
  const b = _int(val2);
  if (
    a !== undefined && b !== undefined && a !== b && (a === 0n || a === 1n) &&
    (b === 0n || b === 1n)
  ) {
    let c = a === 1n ? condition : _optimizeNode(makeUnary(UnaryOp.EqzI32, condition));
    if (_maxBits(c) > 1) c = makeUnary(UnaryOp.EqzI32, makeUnary(UnaryOp.EqzI32, c));
    return val1.type === ValType.I64 ? makeUnary(UnaryOp.ExtendUI32, c) : c;
  }
  let cond = condition;
  if (cond.kind === ExpressionKind.Binary) {
    const inverse = _INVERSE.get(cond.opcode);
    if (
      inverse !== undefined &&
      ((a === 0n && b !== 0n) || (a === undefined && b !== undefined && b !== 0n))
    ) {
      // One arm is a constant, so the two may change places.
      cond = makeBinary(inverse, cond.left, cond.right);
      [val1, val2] = [val2, val1];
    }
  }
  if (
    expr.type === ValType.I32 && _maxBits(cond) <= 1 && _maxBits(val1) <= 1 &&
    _maxBits(val2) <= 1
  ) {
    if (_int(val2) === 0n) return makeBinary(BinaryOp.AndI32, val1, cond);
    if (_int(val1) === 1n) return makeBinary(BinaryOp.OrI32, val2, cond);
  }
  if (_isEqz32(cond) && _canReorder(val1, val2)) {
    return { ...expr, condition: cond.value, val1: val2, val2: val1 };
  }
  return cond === expr.condition && val1 === expr.val1
    ? expr
    : { ...expr, condition: cond, val1, val2 };
}

/**
 * `r` in place of an operation whose result is `r` whatever `x` is: `x`
 * itself when it has no effect, else `(block (drop x) r)` — but never around
 * a `pop`, which a block would cut off from its stack value, nor around a value left for one.
 */
function _dropThen(x: Expression, r: Expression): Expression | undefined {
  const fx = deepEffects(x);
  if (!hasSideEffects(fx)) return r;
  if (fx.pop || fx.branches || (stackUse([x])?.leaves ?? 1) !== 1) return undefined;
  return makeBlock([makeDrop(x), r], null, r.type as BlockResult);
}

/** Upstream's `pure`: no side effect, a trap included. */
function _pure(e: Expression): boolean {
  return !hasSideEffects(deepEffects(e));
}

/** Whether a `try` may catch what the code at hand throws; assumed outside the pass. */
let _caught = true;

/** Two operands evaluated in turn may be evaluated in the other order. */
function _canReorder(a: Expression, b: Expression): boolean {
  // 🔧 Each must push its one value and no other: `(select (call $two) x c)` leaves the call's first
  // under the `select`; with the arms swapped it came between them.
  if ((stackUse([a])?.leaves ?? 1) !== 1 || (stackUse([b])?.leaves ?? 1) !== 1) return false;
  return !invalidates(deepEffects(a), deepEffects(b), _caught);
}

/** An integer constant's value, signed; `undefined` for anything else. */
function _int(e: Expression): bigint | undefined {
  if (e.kind !== ExpressionKind.Const) return undefined;
  if (e.value.type === ValType.I32) return BigInt(e.value.value | 0);
  if (e.value.type === ValType.I64) return BigInt.asIntN(64, e.value.value);
  return undefined;
}

// ---------------------------------------------------------------------------
// Memory: fold a conversion into the access (open-work 2, step 3)
// ---------------------------------------------------------------------------

/** The bits a store writes, for the plain integer stores. */
const _STORE_BITS = new Map<Opcode, number>([
  [Opcode.I32Store, 32],
  [Opcode.I32Store8, 8],
  [Opcode.I32Store16, 16],
  [Opcode.I64Store, 64],
  [Opcode.I64Store8, 8],
  [Opcode.I64Store16, 16],
  [Opcode.I64Store32, 32],
]);
/** The same-width store for the other integer type. */
const _STORE_I32_TO_I64 = new Map<Opcode, Opcode>([
  [Opcode.I32Store, Opcode.I64Store32],
  [Opcode.I32Store8, Opcode.I64Store8],
  [Opcode.I32Store16, Opcode.I64Store16],
]);
const _STORE_I64_TO_I32 = new Map<Opcode, Opcode>([
  [Opcode.I64Store32, Opcode.I32Store],
  [Opcode.I64Store8, Opcode.I32Store8],
  [Opcode.I64Store16, Opcode.I32Store16],
]);

/**
 * A store writes only its low bits, so what changes only the others goes:
 * - `i32.storeN(p, i32.wrap_i64(x))` → `i64.storeN(p, x)`;
 * - `i64.storeN(p, i64.extend_i32_*(x))` → `i32.storeN(p, x)`, N ≤ 32;
 * - `storeN(p, and(x, m))` → `storeN(p, x)` when `m` keeps all N low bits.
 * The alignment carries over: the widths, so the limits, are the same.
 */
function _optimizeStore(expr: StoreExpr): Expression {
  let { opcode, value } = expr;
  for (;;) {
    const bits = _STORE_BITS.get(opcode);
    if (bits === undefined) break;
    if (value.kind === ExpressionKind.Unary) {
      const to64 = _STORE_I32_TO_I64.get(opcode);
      if (value.opcode === UnaryOp.WrapI64 && to64 !== undefined) {
        opcode = to64;
        value = value.value;
        continue;
      }
      const to32 = _STORE_I64_TO_I32.get(opcode);
      if (
        (value.opcode === UnaryOp.ExtendUI32 || value.opcode === UnaryOp.ExtendSI32) &&
        to32 !== undefined
      ) {
        opcode = to32;
        value = value.value;
        continue;
      }
    }
    if (value.kind === ExpressionKind.Binary && value.right.kind === ExpressionKind.Const) {
      const m = value.right.value;
      const keepsLow = (value.opcode === BinaryOp.AndI32 && m.type === ValType.I32 &&
        bits < 32 && ((m.value & ((1 << bits) - 1)) === (1 << bits) - 1)) ||
        (value.opcode === BinaryOp.AndI64 && m.type === ValType.I64 && bits < 64 &&
          BigInt.asUintN(bits, m.value) === (1n << BigInt(bits)) - 1n);
      if (keepsLow) {
        value = value.left;
        continue;
      }
    }
    break;
  }
  return opcode === expr.opcode && value === expr.value ? expr : { ...expr, opcode, value };
}

/**
 * `i64.extend_i32_u(i32.loadN_u p)` → `i64.loadN_u p` (and `_s` with `_s`): the
 * load extends straight to 64 bits. Not a `_u` extend of an `_s` load, or the
 * reverse: those extend twice, differently.
 */
const _EXTEND_LOAD = new Map<string, Opcode>([
  [`${UnaryOp.ExtendUI32}:${Opcode.I32Load}`, Opcode.I64Load32U],
  [`${UnaryOp.ExtendSI32}:${Opcode.I32Load}`, Opcode.I64Load32S],
  [`${UnaryOp.ExtendUI32}:${Opcode.I32Load8U}`, Opcode.I64Load8U],
  [`${UnaryOp.ExtendUI32}:${Opcode.I32Load16U}`, Opcode.I64Load16U],
  [`${UnaryOp.ExtendSI32}:${Opcode.I32Load8S}`, Opcode.I64Load8S],
  [`${UnaryOp.ExtendSI32}:${Opcode.I32Load16S}`, Opcode.I64Load16S],
]);

// ---------------------------------------------------------------------------
// Added constants (open-work 2, step 3)
// ---------------------------------------------------------------------------

/** Bytes of a signed LEB128 constant. */
function _slebBytes(v: bigint): number {
  let n = 1;
  while (v < -64n || v > 63n) {
    v >>= 7n;
    n++;
  }
  return n;
}

/**
 * The constants an `add` / `sub` tree adds, gathered into one — all wrapping,
 * so exact:
 * - `(x + c1) + c2` → `x + (c1 + c2)` (and every `sub` spelling of it);
 * - `(c1 - x) + c2` → `(c1 + c2) - x`;
 * - `((x + c1) << k) + c2` → `(x << k) + ((c1 << k) + c2)`, and `* m` alike.
 * The result is `x + c` or `x - (-c)`, whichever constant encodes shorter — on
 * a tie the form it was — and `x` when the sum is 0.
 */
function _optimizeAddedConstants(expr: BinaryExpr): Expression {
  const w = _ADD_WIDTH.get(expr.opcode);
  if (w === undefined) return expr;
  // `c + x` → `x + c`: a constant has no effect to reorder.
  if (
    expr.opcode === w.add && expr.left.kind === ExpressionKind.Const &&
    expr.right.kind !== ExpressionKind.Const
  ) {
    expr = makeBinary(w.add, expr.right, expr.left);
  }
  if (expr.right.kind !== ExpressionKind.Const) return expr;
  const { add, sub, shl, mul, wrap, konst } = w;
  const c0 = w.read(expr.right.value);
  let c = expr.opcode === sub ? -c0 : c0;
  let x = expr.left;
  let changed = false;
  for (;;) {
    if (x.kind !== ExpressionKind.Binary) break;
    if ((x.opcode === add || x.opcode === sub) && x.right.kind === ExpressionKind.Const) {
      const k = w.read(x.right.value);
      c += x.opcode === add ? k : -k;
      x = x.left;
      changed = true;
      continue;
    }
    if (x.opcode === sub && x.left.kind === ExpressionKind.Const) {
      // (c1 - y) + c → (c1 + c) - y
      const r = makeBinary(sub, konst(wrap(w.read(x.left.value) + c)), x.right);
      return r;
    }
    if (
      (x.opcode === shl || x.opcode === mul) && x.right.kind === ExpressionKind.Const &&
      x.left.kind === ExpressionKind.Binary && x.left.right.kind === ExpressionKind.Const &&
      (x.left.opcode === add || x.left.opcode === sub)
    ) {
      const k = w.read(x.right.value);
      const inner = w.read(x.left.right.value) * (x.left.opcode === add ? 1n : -1n);
      c += x.opcode === shl ? inner << (k & w.mask) : inner * k;
      x = makeBinary(x.opcode, x.left.left, x.right);
      changed = true;
      continue;
    }
    break;
  }
  if (!changed) {
    // Only the choice of spelling is left to make: `x + c0` is `x - (-c0)`,
    // and `x - c0` is `x + (-c0)`.
    const alt = wrap(-c0);
    if (_slebBytes(alt) < _slebBytes(wrap(c0))) {
      return makeBinary(expr.opcode === add ? sub : add, x, konst(alt));
    }
    return expr;
  }
  c = wrap(c);
  if (c === 0n) return x;
  const neg = wrap(-c);
  return _slebBytes(neg) < _slebBytes(c)
    ? makeBinary(sub, x, konst(neg))
    : makeBinary(add, x, konst(c));
}

interface _Width {
  add: BinaryOp;
  sub: BinaryOp;
  shl: BinaryOp;
  mul: BinaryOp;
  mask: bigint;
  read(l: Literal): bigint;
  wrap(v: bigint): bigint;
  konst(v: bigint): Expression;
}
const _W32: _Width = {
  add: BinaryOp.AddI32,
  sub: BinaryOp.SubI32,
  shl: BinaryOp.ShlI32,
  mul: BinaryOp.MulI32,
  mask: 31n,
  read: (l) => BigInt(l.type === ValType.I32 ? l.value : 0),
  wrap: (v) => BigInt.asIntN(32, v),
  konst: (v) => makeI32Const(Number(BigInt.asIntN(32, v))),
};
const _W64: _Width = {
  add: BinaryOp.AddI64,
  sub: BinaryOp.SubI64,
  shl: BinaryOp.ShlI64,
  mul: BinaryOp.MulI64,
  mask: 63n,
  read: (l) => (l.type === ValType.I64 ? l.value : 0n),
  wrap: (v) => BigInt.asIntN(64, v),
  konst: (v) => makeI64Const(BigInt.asIntN(64, v)),
};
const _ADD_WIDTH = new Map<BinaryOp, _Width>([
  [BinaryOp.AddI32, _W32],
  [BinaryOp.SubI32, _W32],
  [BinaryOp.AddI64, _W64],
  [BinaryOp.SubI64, _W64],
]);

// ---------------------------------------------------------------------------
// The bits a value can have (open-work 30)
// ---------------------------------------------------------------------------

/** Every comparison: its result is 0 or 1. */
const _COMPARISONS = new Set<BinaryOp>([
  BinaryOp.EqI32,
  BinaryOp.NeI32,
  BinaryOp.LtSI32,
  BinaryOp.LtUI32,
  BinaryOp.LeSI32,
  BinaryOp.LeUI32,
  BinaryOp.GtSI32,
  BinaryOp.GtUI32,
  BinaryOp.GeSI32,
  BinaryOp.GeUI32,
  BinaryOp.EqI64,
  BinaryOp.NeI64,
  BinaryOp.LtSI64,
  BinaryOp.LtUI64,
  BinaryOp.LeSI64,
  BinaryOp.LeUI64,
  BinaryOp.GtSI64,
  BinaryOp.GtUI64,
  BinaryOp.GeSI64,
  BinaryOp.GeUI64,
  BinaryOp.EqF32,
  BinaryOp.NeF32,
  BinaryOp.LtF32,
  BinaryOp.LeF32,
  BinaryOp.GtF32,
  BinaryOp.GeF32,
  BinaryOp.EqF64,
  BinaryOp.NeF64,
  BinaryOp.LtF64,
  BinaryOp.LeF64,
  BinaryOp.GtF64,
  BinaryOp.GeF64,
]);

/** An INTEGER comparison and its inverse: `eqz(a < b)` is `a >= b` exactly. */
const _INVERSE = new Map<BinaryOp, BinaryOp>();
for (
  const [a, b] of [
    [BinaryOp.EqI32, BinaryOp.NeI32],
    [BinaryOp.LtSI32, BinaryOp.GeSI32],
    [BinaryOp.LtUI32, BinaryOp.GeUI32],
    [BinaryOp.GtSI32, BinaryOp.LeSI32],
    [BinaryOp.GtUI32, BinaryOp.LeUI32],
    [BinaryOp.EqI64, BinaryOp.NeI64],
    [BinaryOp.LtSI64, BinaryOp.GeSI64],
    [BinaryOp.LtUI64, BinaryOp.GeUI64],
    [BinaryOp.GtSI64, BinaryOp.LeSI64],
    [BinaryOp.GtUI64, BinaryOp.LeUI64],
  ] as const
) {
  _INVERSE.set(a, b);
  _INVERSE.set(b, a);
}

/** The integer comparisons that hold for equal operands (`x <= x`), and those that do not. */
const _REFLEXIVE_TRUE = new Set<BinaryOp>([
  BinaryOp.EqI32,
  BinaryOp.LeSI32,
  BinaryOp.LeUI32,
  BinaryOp.GeSI32,
  BinaryOp.GeUI32,
  BinaryOp.EqI64,
  BinaryOp.LeSI64,
  BinaryOp.LeUI64,
  BinaryOp.GeSI64,
  BinaryOp.GeUI64,
]);
const _REFLEXIVE_FALSE = new Set<BinaryOp>([
  BinaryOp.NeI32,
  BinaryOp.LtSI32,
  BinaryOp.LtUI32,
  BinaryOp.GtSI32,
  BinaryOp.GtUI32,
  BinaryOp.NeI64,
  BinaryOp.LtSI64,
  BinaryOp.LtUI64,
  BinaryOp.GtSI64,
  BinaryOp.GtUI64,
]);

/** One integer width's operators, so a rule is written once for `i32` and `i64`. */
interface _Int {
  bits: 32 | 64;
  type: ValType;
  add: BinaryOp;
  sub: BinaryOp;
  mul: BinaryOp;
  divS: BinaryOp;
  divU: BinaryOp;
  remS: BinaryOp;
  remU: BinaryOp;
  and: BinaryOp;
  or: BinaryOp;
  xor: BinaryOp;
  shl: BinaryOp;
  shrS: BinaryOp;
  shrU: BinaryOp;
  rotl: BinaryOp;
  rotr: BinaryOp;
  eq: BinaryOp;
  ne: BinaryOp;
  ltS: BinaryOp;
  ltU: BinaryOp;
  leS: BinaryOp;
  leU: BinaryOp;
  gtS: BinaryOp;
  gtU: BinaryOp;
  geS: BinaryOp;
  geU: BinaryOp;
  eqz: UnaryOp;
  min: bigint;
  max: bigint;
  konst(v: bigint): Expression;
}
const _I32: _Int = {
  bits: 32,
  type: ValType.I32,
  add: BinaryOp.AddI32,
  sub: BinaryOp.SubI32,
  mul: BinaryOp.MulI32,
  divS: BinaryOp.DivSI32,
  divU: BinaryOp.DivUI32,
  remS: BinaryOp.RemSI32,
  remU: BinaryOp.RemUI32,
  and: BinaryOp.AndI32,
  or: BinaryOp.OrI32,
  xor: BinaryOp.XorI32,
  shl: BinaryOp.ShlI32,
  shrS: BinaryOp.ShrSI32,
  shrU: BinaryOp.ShrUI32,
  rotl: BinaryOp.RotlI32,
  rotr: BinaryOp.RotrI32,
  eq: BinaryOp.EqI32,
  ne: BinaryOp.NeI32,
  ltS: BinaryOp.LtSI32,
  ltU: BinaryOp.LtUI32,
  leS: BinaryOp.LeSI32,
  leU: BinaryOp.LeUI32,
  gtS: BinaryOp.GtSI32,
  gtU: BinaryOp.GtUI32,
  geS: BinaryOp.GeSI32,
  geU: BinaryOp.GeUI32,
  eqz: UnaryOp.EqzI32,
  min: -(2n ** 31n),
  max: 2n ** 31n - 1n,
  konst: (v) => makeI32Const(Number(BigInt.asIntN(32, v))),
};
const _I64: _Int = {
  bits: 64,
  type: ValType.I64,
  add: BinaryOp.AddI64,
  sub: BinaryOp.SubI64,
  mul: BinaryOp.MulI64,
  divS: BinaryOp.DivSI64,
  divU: BinaryOp.DivUI64,
  remS: BinaryOp.RemSI64,
  remU: BinaryOp.RemUI64,
  and: BinaryOp.AndI64,
  or: BinaryOp.OrI64,
  xor: BinaryOp.XorI64,
  shl: BinaryOp.ShlI64,
  shrS: BinaryOp.ShrSI64,
  shrU: BinaryOp.ShrUI64,
  rotl: BinaryOp.RotlI64,
  rotr: BinaryOp.RotrI64,
  eq: BinaryOp.EqI64,
  ne: BinaryOp.NeI64,
  ltS: BinaryOp.LtSI64,
  ltU: BinaryOp.LtUI64,
  leS: BinaryOp.LeSI64,
  leU: BinaryOp.LeUI64,
  gtS: BinaryOp.GtSI64,
  gtU: BinaryOp.GtUI64,
  geS: BinaryOp.GeSI64,
  geU: BinaryOp.GeUI64,
  eqz: UnaryOp.EqzI64,
  min: -(2n ** 63n),
  max: 2n ** 63n - 1n,
  konst: (v) => makeI64Const(BigInt.asIntN(64, v)),
};
/** Every integer binary operator's width. */
const _INT_OF = new Map<BinaryOp, _Int>();
for (const w of [_I32, _I64]) {
  for (
    const op of [
      w.add,
      w.sub,
      w.mul,
      w.divS,
      w.divU,
      w.remS,
      w.remU,
      w.and,
      w.or,
      w.xor,
      w.shl,
      w.shrS,
      w.shrU,
      w.rotl,
      w.rotr,
      w.eq,
      w.ne,
      w.ltS,
      w.ltU,
      w.leS,
      w.leU,
      w.gtS,
      w.gtU,
      w.geS,
      w.geU,
    ]
  ) _INT_OF.set(op, w);
}

/** The bits each local can hold, from every write to it (upstream's `LocalScanner`); null outside the pass. */
let _localBits: number[] | null = null;

/**
 * At most how many bits each local holds: a parameter all of its width, any
 * other local the widest value written to it (it starts at 0). A read inside a
 * written value counts as its full width, so one walk is enough.
 */
function _scanLocals(fn: WasmModule['functions'][number]): number[] {
  const params = fn.sig.params.length;
  const bits = fn.locals.map((l, i): number => {
    const w = l.type === ValType.I64 ? 64 : 32;
    return i < params ? w : 0;
  });
  _localBits = null;
  walkExpression(fn.body, (e) => {
    if (e.kind !== ExpressionKind.LocalSet && e.kind !== ExpressionKind.LocalTee) return;
    const i = indexOf(e.var);
    if (i === undefined || i < params || i >= bits.length) return;
    const t = fn.locals[i]!.type;
    if (t !== ValType.I32 && t !== ValType.I64) return;
    bits[i] = Math.min(t === ValType.I64 ? 64 : 32, Math.max(bits[i]!, _maxBits(e.value)));
  });
  return bits;
}

/** An unsigned value's bit length. */
function _bitLength(v: bigint): number {
  let n = 0;
  while (v > 0n) {
    v >>= 1n;
    n++;
  }
  return n;
}

/**
 * At most how many low bits an integer value can have set: its width when
 * nothing is known. Upstream's `Bits::getMaxBits`.
 */
const _maxBits = deepFn<Expression, number>((e, of) => {
  // 🔧 Several values (a multi-value call, whose last a `local.set` takes) say nothing of the
  // width: 32 taken for an `i64` let `x & 0xffffffff` go.
  const w = Array.isArray(e.type) || e.type === ValType.I64 ? 64 : 32;
  switch (e.kind) {
    case ExpressionKind.Const: {
      const k = _int(e);
      return k === undefined ? w : _bitLength(BigInt.asUintN(w, k));
    }
    case ExpressionKind.LocalGet: {
      const i = indexOf(e.var);
      return i === undefined ? w : Math.min(w, _localBits?.[i] ?? w);
    }
    case ExpressionKind.LocalTee:
      return Math.min(w, of(e.value));
    case ExpressionKind.Unary:
      switch (e.opcode) {
        case UnaryOp.EqzI32:
        case UnaryOp.EqzI64:
          return 1;
        case UnaryOp.ClzI32:
        case UnaryOp.CtzI32:
        case UnaryOp.PopcntI32:
          return 6;
        case UnaryOp.ClzI64:
        case UnaryOp.CtzI64:
        case UnaryOp.PopcntI64:
          return 7;
        case UnaryOp.WrapI64:
          return Math.min(32, of(e.value));
        case UnaryOp.ExtendUI32:
          return of(e.value);
        case UnaryOp.ExtendSI32: {
          const b = of(e.value);
          return b === 32 ? 64 : b;
        }
      }
      return w;
    case ExpressionKind.Binary: {
      if (_COMPARISONS.has(e.opcode)) return 1;
      const t = _INT_OF.get(e.opcode);
      if (t === undefined) return w;
      const op = e.opcode;
      const k = _int(e.right);
      const kBits = k === undefined ? w : _bitLength(BigInt.asUintN(w, k));
      if (op === t.add) return Math.min(w, Math.max(of(e.left), of(e.right)) + 1);
      if (op === t.mul) return Math.min(w, of(e.left) + of(e.right));
      if (op === t.and) return Math.min(of(e.left), of(e.right));
      if (op === t.or || op === t.xor) return Math.max(of(e.left), of(e.right));
      if (op === t.divU) {
        const l = of(e.left);
        return k === undefined ? l : Math.min(l, Math.max(0, l - kBits + 1));
      }
      if (op === t.divS) {
        const l = of(e.left);
        if (k === undefined || l === w || k < 0n) return w;
        return Math.min(l, Math.max(0, l - kBits + 1));
      }
      if (op === t.remU || op === t.remS) {
        if (k === undefined) return w;
        const l = of(e.left);
        if (op === t.remS && (l === w || k < 0n)) return w;
        const u = BigInt.asUintN(w, k);
        return Math.min(l, u <= 1n ? 0 : _bitLength(u - 1n));
      }
      if (k === undefined) return w;
      const shifts = Number(BigInt.asUintN(w, k) & BigInt(w - 1));
      if (op === t.shl) return Math.min(w, of(e.left) + shifts);
      if (op === t.shrU || op === t.shrS) {
        const l = of(e.left);
        if (op === t.shrS && l === w) return w;
        return Math.max(0, l - Math.min(shifts, l));
      }
      return w;
    }
    case ExpressionKind.Load:
      switch (e.opcode) {
        case Opcode.I32Load8U:
        case Opcode.I64Load8U:
          return 8;
        case Opcode.I32Load16U:
        case Opcode.I64Load16U:
          return 16;
        case Opcode.I64Load32U:
          return 32;
      }
      return w;
  }
  return w;
}, () => 0);

/** `and(x, m)` → `x` when `m` is a low mask (`2^n - 1`) and `x` fits in `n` bits. */
function _maskKeepsAll(x: Expression, m: number): boolean {
  if ((m & (m + 1)) !== 0) return false;
  return _maxBits(x) <= 32 - Math.clz32(m);
}

// ---------------------------------------------------------------------------
// Binary optimizations
// ---------------------------------------------------------------------------

function _optimizeBinary(
  expr: Extract<Expression, { kind: typeof ExpressionKind.Binary }>,
): Expression {
  const { opcode, left, right } = expr;

  // Constant folding: both operands are literal constants
  if (left.kind === ExpressionKind.Const && right.kind === ExpressionKind.Const) {
    const folded = _foldBinary(opcode, left.value, right.value);
    if (folded !== null) return folded;
  }

  // An integer comparison of a local with itself (reading a local has no effect).
  if (
    left.kind === ExpressionKind.LocalGet && right.kind === ExpressionKind.LocalGet &&
    sameVar(left.var, right.var)
  ) {
    if (_REFLEXIVE_TRUE.has(opcode)) return makeI32Const(1);
    if (_REFLEXIVE_FALSE.has(opcode)) return makeI32Const(0);
    const t = _INT_OF.get(opcode);
    if (t !== undefined && (opcode === t.and || opcode === t.or)) return left;
    if (t !== undefined && (opcode === t.sub || opcode === t.xor)) return t.konst(0n);
  }

  const t = _INT_OF.get(opcode);
  if (t !== undefined) {
    const r = _optimizeInt(expr, t);
    if (r !== expr) return r;
  }

  // Algebraic identities with a constant on the right
  if (right.kind === ExpressionKind.Const) {
    const r = _simplifyRHS(opcode, left, right.value);
    if (r !== null) return r;
  }

  // Algebraic identities with a constant on the left (commutative ops)
  if (left.kind === ExpressionKind.Const) {
    const r = _simplifyLHS(opcode, left.value, right);
    if (r !== null) return r;
  }

  return expr;
}

/** An integer operator with its operands swapped: itself when it commutes, the mirror comparison. */
const _REVERSED = new Map<BinaryOp, BinaryOp>();
for (const w of [_I32, _I64]) {
  for (const op of [w.add, w.mul, w.and, w.or, w.xor, w.eq, w.ne]) _REVERSED.set(op, op);
  for (const [a, b] of [[w.ltS, w.gtS], [w.ltU, w.gtU], [w.leS, w.geS], [w.leU, w.geU]] as const) {
    _REVERSED.set(a, b);
    _REVERSED.set(b, a);
  }
}

/** A signed operator's unsigned twin, for operands that cannot be negative. */
const _UNSIGNED = new Map<BinaryOp, BinaryOp>();
for (const w of [_I32, _I64]) {
  for (
    const [s, u] of [
      [w.divS, w.divU],
      [w.remS, w.remU],
      [w.shrS, w.shrU],
      [w.ltS, w.ltU],
      [w.leS, w.leU],
      [w.gtS, w.gtU],
      [w.geS, w.geU],
    ] as const
  ) _UNSIGNED.set(s, u);
}

/**
 * Upstream `visitBinary`'s integer rules (open-work 31): a constant goes to
 * the right; what an operator on a constant decides ({@link _withConstant});
 * `(0 - x) + y` → `y - x`; `eqz x & eqz y` → `eqz (x | y)`; a comparison with
 * the same constant on both sides of an `and` / `or` taken once
 * (`x != 0 | y != 0` → `(x | y) != 0`); a shift count's mask dropped.
 */
function _optimizeInt(expr: BinaryExpr, t: _Int): Expression {
  const { opcode: op, left: x, right: y } = expr;
  if (x.kind === ExpressionKind.Const && y.kind !== ExpressionKind.Const) {
    // A constant has no effect, so the two may always change places.
    const rev = _REVERSED.get(op);
    if (rev !== undefined) return makeBinary(rev, y, x);
  }
  const k = _int(y);
  if (k !== undefined) return _withConstant(expr, t, k);
  if (op === t.add) {
    if (
      x.kind === ExpressionKind.Binary && x.opcode === t.sub && _int(x.left) === 0n &&
      _canReorder(x.right, y)
    ) return makeBinary(t.sub, y, x.right);
    if (y.kind === ExpressionKind.Binary && y.opcode === t.sub && _int(y.left) === 0n) {
      return makeBinary(t.sub, x, y.right);
    }
  }
  if ((op === BinaryOp.AndI32 || op === BinaryOp.OrI32)) {
    if (
      op === BinaryOp.AndI32 && x.kind === ExpressionKind.Unary &&
      y.kind === ExpressionKind.Unary && x.opcode === y.opcode &&
      (x.opcode === UnaryOp.EqzI32 || x.opcode === UnaryOp.EqzI64)
    ) {
      const w = x.opcode === UnaryOp.EqzI32 ? _I32 : _I64;
      return makeUnary(x.opcode, makeBinary(w.or, x.value, y.value));
    }
    if (
      x.kind === ExpressionKind.Binary && y.kind === ExpressionKind.Binary &&
      x.opcode === y.opcode
    ) {
      const w = _INT_OF.get(x.opcode);
      const kx = _int(x.right);
      if (w !== undefined && kx !== undefined && kx === _int(y.right)) {
        const f = x.opcode;
        // F(x) op F(y) == F(x op' y): `op'` the same bitwise operator, or the other one.
        let inner: BinaryOp | undefined;
        if (op === BinaryOp.AndI32) {
          if (f === w.geS && kx === 0n) inner = w.or;
          else if ((f === w.ltS && kx === 0n) || (f === w.eq && kx === -1n)) inner = w.and;
        } else {
          if ((f === w.ne && kx === 0n) || (f === w.ltS && kx === 0n)) inner = w.or;
          else if ((f === w.geS && kx === 0n) || (f === w.ne && kx === -1n)) inner = w.and;
        }
        if (inner !== undefined) return makeBinary(f, makeBinary(inner, x.left, y.left), x.right);
      }
    }
  }
  if (
    (op === t.shl || op === t.shrS || op === t.shrU || op === t.rotl || op === t.rotr) &&
    y.kind === ExpressionKind.Binary && y.opcode === t.and
  ) {
    // `x << (y & 31)` → `x << y`: the shift masks its count itself.
    const m = _int(y.right);
    const all = BigInt(t.bits - 1);
    if (m !== undefined && (BigInt.asUintN(t.bits, m) & all) === all) {
      return makeBinary(op, x, y.left);
    }
  }
  return expr;
}

/** Upstream's rules for an integer operator with a constant `k` on the right. */
function _withConstant(expr: BinaryExpr, t: _Int, k: bigint): Expression {
  const { opcode: op, left: x, right: c } = expr;
  const w = t.bits;
  const u = BigInt.asUintN(w, k);
  const i32 = (v: number) => makeI32Const(v);
  /** The result is `r` whatever `x` is: `x` kept for its effects (upstream `getDroppedChildrenAndAppend`). */
  const always = (r: Expression): Expression | undefined => _dropThen(x, r);
  if (op === t.eq || op === t.ne) {
    if (x.kind === ExpressionKind.Binary && (x.opcode === t.add || x.opcode === t.sub)) {
      const k2 = _int(x.right);
      // `x + k2 == k` → `x == k - k2`; `x - y == 0` → `x == y`.
      if (k2 !== undefined) {
        return makeBinary(op, x.left, t.konst(x.opcode === t.add ? k - k2 : k + k2));
      }
      if (x.opcode === t.sub && k === 0n) return makeBinary(op, x.left, x.right);
    }
  }
  if (
    (op === t.gtU || op === t.leU) && k === 0n && x.kind === ExpressionKind.Binary &&
    x.opcode === t.sub
  ) return makeBinary(op === t.gtU ? t.ne : t.eq, x.left, x.right);
  // Unsigned against 0 and -1, and the comparisons that prefer 0.
  if (k === 0n) {
    if (op === t.ltU) return always(i32(0)) ?? expr;
    if (op === t.geU) return always(i32(1)) ?? expr;
    if (op === t.leU) return makeBinary(t.eq, x, c);
    if (op === t.gtU) return makeBinary(t.ne, x, c);
  }
  if (k === -1n) {
    if (op === t.leU) return always(i32(1)) ?? expr;
    if (op === t.gtU) return always(i32(0)) ?? expr;
    if (op === t.ltU) return makeBinary(t.ne, x, c);
    if (op === t.geU) return makeBinary(t.eq, x, c);
    if (op === t.gtS) return makeBinary(t.geS, x, t.konst(0n));
    if (op === t.leS) return makeBinary(t.ltS, x, t.konst(0n));
  }
  if (k === 1n) {
    if (op === t.ltS) return makeBinary(t.leS, x, t.konst(0n));
    if (op === t.geS) return makeBinary(t.gtS, x, t.konst(0n));
    if (op === t.ltU) return makeBinary(t.eq, x, t.konst(0n));
    if (op === t.geU) return makeBinary(t.ne, x, t.konst(0n));
  }
  if (k === t.min) {
    if (op === t.ltS) return always(i32(0)) ?? expr;
    if (op === t.geS) return always(i32(1)) ?? expr;
    if (op === t.leS) return makeBinary(t.eq, x, c);
    if (op === t.gtS) return makeBinary(t.ne, x, c);
  }
  if (k === t.max) {
    if (op === t.leS) return always(i32(1)) ?? expr;
    if (op === t.gtS) return always(i32(0)) ?? expr;
    if (op === t.ltS) return makeBinary(t.ne, x, c);
    if (op === t.geS) return makeBinary(t.eq, x, c);
  }
  const b = _maxBits(x);
  if (b <= 1) {
    // A value that is 0 or 1.
    if ((op === t.eq && k === 1n) || (op === t.ne && k === 0n)) {
      return t === _I32 ? x : makeUnary(UnaryOp.WrapI64, x);
    }
    if (op === t.and && k === 1n) return x;
    if (op === t.ne && k === 1n) return makeUnary(t.eqz, x);
    if (op === t.xor && k === 1n) {
      return t === _I32
        ? makeUnary(UnaryOp.EqzI32, x)
        : makeUnary(UnaryOp.ExtendUI32, makeUnary(UnaryOp.EqzI64, x));
    }
    if (op === t.or && k === 1n) return always(c) ?? expr;
  }
  if (op === t.remS && (k === 1n || k === -1n)) return always(t.konst(0n)) ?? expr;
  if (
    op === t.ne && k === 0n && x.kind === ExpressionKind.Binary && x.opcode === t.remS
  ) {
    const k2 = _int(x.right);
    const mask = k2 === undefined ? undefined : _remMask(k2, t);
    if (mask !== undefined) return makeBinary(op, makeBinary(t.and, x.left, t.konst(mask)), c);
  }
  const unsigned = _UNSIGNED.get(op);
  if (unsigned !== undefined && k >= 0n && b <= w - 1) return makeBinary(unsigned, x, c);
  if (u !== 0n && (u & (u - 1n)) === 0n) {
    const shifts = BigInt(_bitLength(u) - 1);
    if (op === t.mul) return makeBinary(t.shl, x, t.konst(shifts));
    if (op === t.remU) return makeBinary(t.and, x, t.konst(u - 1n));
    if (op === t.divU && u !== 1n) return makeBinary(t.shrU, x, t.konst(shifts));
  }
  if (op === t.and) {
    if (b < w && (u & ((1n << BigInt(b)) - 1n)) === 0n) {
      const r = always(t.konst(0n));
      if (r !== undefined) return r;
    }
    if ((u & (u + 1n)) === 0n && b <= _bitLength(u)) return x;
  }
  if (op === t.shl || op === t.shrS || op === t.shrU || op === t.rotl || op === t.rotr) {
    const m = u & BigInt(w - 1);
    if (m !== u) return makeBinary(op, x, t.konst(m));
  }
  return expr;
}

/** True if `expr` has no observable side effects and can be dropped safely. */
const _isPure = deepFn<Expression, boolean>((expr, of) => {
  switch (expr.kind) {
    case ExpressionKind.Const:
    case ExpressionKind.Nop:
    case ExpressionKind.LocalGet:
    case ExpressionKind.GlobalGet:
      return true;
    case ExpressionKind.Binary: {
      const opcode = expr.opcode;
      // Integer division and remainder can trap on zero
      if (
        opcode === BinaryOp.DivSI32 || opcode === BinaryOp.DivUI32 ||
        opcode === BinaryOp.RemSI32 || opcode === BinaryOp.RemUI32 ||
        opcode === BinaryOp.DivSI64 || opcode === BinaryOp.DivUI64 ||
        opcode === BinaryOp.RemSI64 || opcode === BinaryOp.RemUI64
      ) return false;
      return of(expr.left) && of(expr.right);
    }
    case ExpressionKind.Unary: {
      // Non-saturating float-to-int truncations can trap
      // The operator is an opcode; dispatch below is on its NAME.
      const opcode = anyOpcodeName(expr.opcode);
      if (opcode.includes('trunc') && !opcode.includes('sat')) return false;
      return of(expr.value);
    }
    default:
      return false;
  }
}, () => true);

function _simplifyRHS(
  opcode: BinaryOp,
  left: Expression,
  rhs: Literal,
): Expression | null {
  if (rhs.type === ValType.I32) {
    const v = rhs.value;
    switch (opcode) {
      case BinaryOp.AddI32:
        if (v === 0) return left;
        break;
      case BinaryOp.SubI32:
        if (v === 0) return left;
        break;
      case BinaryOp.MulI32:
        if (v === 1) return left;
        if (v === 0 && _isPure(left)) return makeI32Const(0);
        break;
      case BinaryOp.DivSI32:
      case BinaryOp.DivUI32:
        if (v === 1) return left;
        break;
      case BinaryOp.AndI32:
        if (v === -1) return left;
        if (v === 0 && _isPure(left)) return makeI32Const(0);
        if (_maskKeepsAll(left, v)) return left;
        break;
      case BinaryOp.OrI32:
        if (v === 0) return left;
        if (v === -1 && _isPure(left)) return makeI32Const(-1);
        break;
      case BinaryOp.XorI32:
        if (v === 0) return left;
        break;
      case BinaryOp.ShlI32:
      case BinaryOp.ShrSI32:
      case BinaryOp.ShrUI32:
      case BinaryOp.RotlI32:
      case BinaryOp.RotrI32:
        if ((v & 31) === 0) return left;
        break;
      case BinaryOp.EqI32:
        if (v === 0) return makeUnary(UnaryOp.EqzI32, left);
        break;
    }
  }

  if (rhs.type === ValType.I64) {
    const v = rhs.value;
    switch (opcode) {
      case BinaryOp.AddI64:
        if (v === 0n) return left;
        break;
      case BinaryOp.SubI64:
        if (v === 0n) return left;
        break;
      case BinaryOp.MulI64:
        if (v === 1n) return left;
        if (v === 0n && _isPure(left)) return makeI64Const(0n);
        break;
      case BinaryOp.DivSI64:
      case BinaryOp.DivUI64:
        if (v === 1n) return left;
        break;
      case BinaryOp.AndI64:
        if (v === -1n) return left;
        if (v === 0n && _isPure(left)) return makeI64Const(0n);
        break;
      case BinaryOp.OrI64:
        if (v === 0n) return left;
        if (v === -1n && _isPure(left)) return makeI64Const(-1n);
        break;
      case BinaryOp.XorI64:
        if (v === 0n) return left;
        break;
      case BinaryOp.ShlI64:
      case BinaryOp.ShrSI64:
      case BinaryOp.ShrUI64:
      case BinaryOp.RotlI64:
      case BinaryOp.RotrI64:
        if ((v & 63n) === 0n) return left;
        break;
      case BinaryOp.EqI64:
        if (v === 0n) return makeUnary(UnaryOp.EqzI64, left);
        break;
    }
  }

  return null;
}

function _simplifyLHS(
  opcode: BinaryOp,
  lhs: Literal,
  right: Expression,
): Expression | null {
  if (lhs.type === ValType.I32) {
    const v = lhs.value;
    switch (opcode) {
      case BinaryOp.AddI32:
        if (v === 0) return right;
        break;
      case BinaryOp.MulI32:
        if (v === 1) return right;
        if (v === 0 && _isPure(right)) return makeI32Const(0);
        break;
      case BinaryOp.AndI32:
        if (v === -1) return right;
        if (v === 0 && _isPure(right)) return makeI32Const(0);
        if (_maskKeepsAll(right, v)) return right;
        break;
      case BinaryOp.OrI32:
        if (v === 0) return right;
        if (v === -1 && _isPure(right)) return makeI32Const(-1);
        break;
      case BinaryOp.XorI32:
        if (v === 0) return right;
        break;
    }
  }

  if (lhs.type === ValType.I64) {
    const v = lhs.value;
    switch (opcode) {
      case BinaryOp.AddI64:
        if (v === 0n) return right;
        break;
      case BinaryOp.MulI64:
        if (v === 1n) return right;
        if (v === 0n && _isPure(right)) return makeI64Const(0n);
        break;
      case BinaryOp.AndI64:
        if (v === -1n) return right;
        if (v === 0n && _isPure(right)) return makeI64Const(0n);
        break;
      case BinaryOp.OrI64:
        if (v === 0n) return right;
        if (v === -1n && _isPure(right)) return makeI64Const(-1n);
        break;
      case BinaryOp.XorI64:
        if (v === 0n) return right;
        break;
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Unary optimizations
// ---------------------------------------------------------------------------

/** Each reinterpret and the one that undoes it. */
const _REINTERPRET = new Map<UnaryOp, UnaryOp>([
  [UnaryOp.ReinterpretI32, UnaryOp.ReinterpretF32],
  [UnaryOp.ReinterpretF32, UnaryOp.ReinterpretI32],
  [UnaryOp.ReinterpretI64, UnaryOp.ReinterpretF64],
  [UnaryOp.ReinterpretF64, UnaryOp.ReinterpretI64],
]);

function _optimizeUnary(
  expr: Extract<Expression, { kind: typeof ExpressionKind.Unary }>,
): Expression {
  if (expr.value.kind === ExpressionKind.Const) {
    const folded = _foldUnary(expr.opcode, expr.value.value);
    if (folded !== null) return folded;
  }
  const v = expr.value;
  if (expr.opcode === UnaryOp.EqzI32 || expr.opcode === UnaryOp.EqzI64) {
    const t = expr.opcode === UnaryOp.EqzI32 ? _I32 : _I64;
    if (v.kind === ExpressionKind.Binary) {
      // `eqz(x - y)` → `x == y`; `eqz(x + k)` → `x == -k`.
      if (v.opcode === t.sub) return makeBinary(t.eq, v.left, v.right);
      const k = _int(v.right);
      if (v.opcode === t.add && k !== undefined) return makeBinary(t.eq, v.left, t.konst(-k));
      // `eqz(x % 2^k)` (signed) → `eqz(x & (2^k - 1))`.
      const mask = v.opcode === t.remS && k !== undefined ? _remMask(k, t) : undefined;
      if (mask !== undefined) {
        return makeUnary(expr.opcode, makeBinary(t.and, v.left, t.konst(mask)));
      }
    }
    // `i32.eqz(i32.wrap_i64 x)` → `i64.eqz x` when `x` has no bits above 32.
    if (
      expr.opcode === UnaryOp.EqzI32 && v.kind === ExpressionKind.Unary &&
      v.opcode === UnaryOp.WrapI64 && _maxBits(v.value) <= 32
    ) return makeUnary(UnaryOp.EqzI64, v.value);
  }
  if (v.kind === ExpressionKind.Unary) {
    // `wrap(extend x)` → `x`; `extend(wrap x)` → `x` when the bits it drops are 0.
    if (
      expr.opcode === UnaryOp.WrapI64 &&
      (v.opcode === UnaryOp.ExtendUI32 || v.opcode === UnaryOp.ExtendSI32)
    ) return v.value;
    if (v.opcode === UnaryOp.WrapI64) {
      const b = _maxBits(v.value);
      if (
        (expr.opcode === UnaryOp.ExtendSI32 && b <= 31) ||
        (expr.opcode === UnaryOp.ExtendUI32 && b <= 32)
      ) return v.value;
    }
    // A reinterpret undone.
    if (_REINTERPRET.get(expr.opcode) === v.opcode) return v.value;
  }
  // `eqz(a < b)` → `a >= b`: the same operands in the same order, one instruction fewer.
  if (expr.opcode === UnaryOp.EqzI32 && expr.value.kind === ExpressionKind.Binary) {
    const inverse = _INVERSE.get(expr.value.opcode);
    if (inverse !== undefined) return makeBinary(inverse, expr.value.left, expr.value.right);
  }
  if (expr.value.kind === ExpressionKind.Load) {
    const load = expr.value;
    const to = _EXTEND_LOAD.get(`${expr.opcode}:${load.opcode}`);
    if (to !== undefined) return makeLoad(to, load.offset, load.align, load.address, load.memidx);
  }
  return expr;
}

// ---------------------------------------------------------------------------
// Constant folding — through the evaluator (open-work 23, E1)
// ---------------------------------------------------------------------------
//
// One semantics: the folds below are `interp/numeric.ts`'s, as the
// interpreter's and Precompute's will be. Until E1 this pass had its own
// integer-only switch, which had been wrong three times (`extend8_s` above 2^53,
// `reinterpret` building an i32 holding a float, a signalling NaN's payload).
//
// WHETHER to fold is `foldedLiteral`'s rule, shared with Precompute: never a
// trap, and a NaN only from an operator exact on the bits.

function _foldBinary(opcode: BinaryOp, lhs: Literal, rhs: Literal): Expression | null {
  const lit = foldedLiteral(opcode, evalBinary(opcode, lhs, rhs));
  return lit === null ? null : makeConst(lit);
}

function _foldUnary(opcode: UnaryOp, val: Literal): Expression | null {
  const lit = foldedLiteral(opcode, evalUnary(opcode, val));
  return lit === null ? null : makeConst(lit);
}
