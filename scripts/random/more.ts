// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module scripts/random/more
 *
 * The rest of the instruction set for `programs.ts`: decimals, memory beyond a byte, vectors,
 * garbage-collected objects and calls through a table. Each part gives `i32` values and statements
 * that `programs.ts` mixes with its own, the locals they use, and a value that shows at the end
 * what those locals hold.
 *
 * Two engines, and one engine's two compilers, may give a NaN different bits: the specification
 * lets them. So the bits of a decimal are only ever taken through `$canon`, which gives every NaN
 * the same ones, and no sign is copied from a decimal that may be a NaN.
 */

/** What `programs.ts` lends: its random choices, and its `i32` values and statements. */
export interface Tools {
  R: (n: number) => number;
  pick: <T>(a: readonly T[]) => T;
  /** An `i32` value, at most `d` deep. */
  expr: (d: number) => string;
  /** Statements that leave nothing, at most `d` deep. */
  stmt: (d: number) => string;
  /** A label no other part of the program uses. */
  label: () => string;
}

export interface Part {
  /** `i32` values. */
  readonly values: readonly ((d: number) => string)[];
  readonly statements: readonly ((d: number) => string)[];
  /** `i32` reads of one place and statements that write it: their order shows (`inOrder`). */
  readonly reads: readonly string[];
  readonly writes: readonly ((d: number) => string)[];
  /** Fields of the module. */
  readonly fields: string;
  readonly locals: string;
  /** Statements before the function's body. */
  readonly start: string;
  /** An `i32` that depends on the part's locals. */
  readonly end: string;
}

/** The low half and the high half of an `i64`, mixed. */
const mix = (i64: string) => `(call $mix ${i64})`;
const MIX = '(func $mix (param i64) (result i32) (i32.wrap_i64 (i64.xor (local.get 0) ' +
  '(i64.shr_u (local.get 0) (i64.const 29)))))';

const DECIMALS = ['0', '-0', '1', '-1.5', '0.1', '1e308', '0x1p-1074', 'inf', '-inf', 'nan', '7'];

/** `f64` and `f32`. */
export function decimals({ R, pick, expr }: Tools): Part {
  const f64 = (d: number): string => {
    if (d <= 0 || R(3) === 0) {
      return pick(['(local.get $d0)', '(local.get $d1)', `(f64.const ${pick(DECIMALS)})`]);
    }
    const x = () => f64(d - 1);
    return pick([
      () => `(f64.${pick(['add', 'sub', 'mul', 'div', 'min', 'max'])} ${x()} ${x()})`,
      () => `(f64.${pick(['neg', 'abs', 'sqrt', 'ceil', 'floor', 'trunc', 'nearest'])} ${x()})`,
      () => `(f64.convert_i32_${pick(['s', 'u'])} ${expr(d - 1)})`,
      () => `(f64.copysign ${x()} (f64.convert_i32_s ${expr(d - 1)}))`,
      () => `(f64.promote_f32 ${f32(d - 1)})`,
      () => `(local.tee ${pick(['$d0', '$d1'])} ${x()})`,
      () => `(select ${x()} ${x()} ${expr(d - 1)})`,
      () => `(if (result f64) ${expr(d - 1)} (then ${x()}) (else ${x()}))`,
    ])();
  };
  const f32 = (d: number): string => {
    if (d <= 0 || R(3) === 0) {
      return pick(['(local.get $s0)', `(f32.const ${pick(['0.1', '-0', '3', 'nan'])})`]);
    }
    return pick([
      () => `(f32.demote_f64 ${f64(d - 1)})`,
      () => `(f32.${pick(['add', 'sub', 'mul', 'div'])} ${f32(d - 1)} ${f32(d - 1)})`,
      () => `(f32.convert_i32_s ${expr(d - 1)})`,
      () => `(local.tee $s0 ${f32(d - 1)})`,
    ])();
  };
  return {
    values: [
      (d) => `(f64.${pick(['lt', 'gt', 'le', 'ge', 'eq', 'ne'])} ${f64(d - 1)} ${f64(d - 1)})`,
      (d) => `(f32.${pick(['lt', 'ge', 'eq', 'ne'])} ${f32(d - 1)} ${f32(d - 1)})`,
      (d) => `(i32.trunc_sat_f64_${pick(['s', 'u'])} ${f64(d - 1)})`,
      (d) => `(i32.trunc_f64_s ${f64(d - 1)})`,
      (d) => mix(`(call $canon ${f64(d - 1)})`),
    ],
    statements: [
      (d) => `(local.set ${pick(['$d0', '$d1'])} ${f64(d)})`,
      (d) => `(local.set $s0 ${f32(d)})`,
      (d) =>
        `(i64.store offset=32 (i32.and ${expr(d - 1)} (i32.const 63)) (call $canon ${f64(d - 1)}))`,
    ],
    reads: ['(i32.trunc_f64_s (local.get $d1))'],
    writes: [(d) => `(local.set $d1 ${f64(d)})`],
    fields: '(func $canon (param f64) (result i64) (select (i64.const 0x7ff8000000000000) ' +
      '(i64.reinterpret_f64 (local.get 0)) (f64.ne (local.get 0) (local.get 0))))',
    locals: '(local $d0 f64) (local $d1 f64) (local $s0 f32)',
    start: '(local.set $d0 (f64.convert_i32_s (local.get 0)))',
    end: `(i32.add ${mix('(call $canon (local.get $d0))')} (i32.xor ${
      mix('(call $canon (local.get $d1))')
    } ${mix('(call $canon (f64.promote_f32 (local.get $s0)))')}))`,
  };
}

/** Loads and stores of every width, the bulk operations, and data segments. */
export function memory({ R, pick, expr }: Tools): Part {
  // Now and then an address past the end: which trap comes first, and what was done before it.
  const at = (d: number) =>
    R(25) === 0 ? expr(d - 1) : `(i32.and ${expr(d - 1)} (i32.const ${pick(['255', '124', '7'])}))`;
  const offset = () => pick(['', '', 'offset=1', 'offset=64']);
  return {
    values: [
      (d) =>
        `(i32.${pick(['load', 'load8_s', 'load8_u', 'load16_s', 'load16_u'])} ${offset()} ${
          at(d)
        })`,
      (d) => mix(`(i64.${pick(['load', 'load32_s', 'load32_u', 'load8_s'])} ${offset()} ${at(d)})`),
      () => '(memory.size)',
      (d) => `(i32.${pick(['extend8_s', 'extend16_s'])} (i32.load16_u ${at(d)}))`,
      (d) => `(i32.shr_s (i32.shl (i32.load8_u ${at(d)}) (i32.const 24)) (i32.const 24))`,
    ],
    statements: [
      (d) => `(i32.${pick(['store', 'store8', 'store16'])} ${offset()} ${at(d)} ${expr(d - 1)})`,
      (d) =>
        `(i64.${pick(['store', 'store32'])} ${offset()} ${at(d)} (i64.extend_i32_s ${
          expr(d - 1)
        }))`,
      (d) => `(memory.fill ${at(d)} ${expr(d - 1)} (i32.and ${expr(d - 1)} (i32.const 31)))`,
      (d) =>
        `(memory.copy ${at(d)} ${at(d)} (i32.const ${pick(['0', '1', '4', '8', '13', '16'])}))`,
      (d) => `(memory.init $passive ${at(d)} (i32.const 1) (i32.const 2))`,
      () => '(data.drop $passive)',
      () => '(drop (memory.grow (i32.const 1)))',
    ],
    reads: ['(i32.load (i32.const 40))', '(i32.load8_u offset=2 (i32.const 40))'],
    writes: [
      (d) => `(i32.store (i32.const 40) ${expr(d - 1)})`,
      (d) => `(memory.fill (i32.const 38) ${expr(d - 1)} (i32.const 5))`,
      (d) => `(memory.copy (i32.const 40) ${at(d)} (i32.const 4))`,
    ],
    fields: `(data (i32.const 40) "ab${'\\00'.repeat(20)}cd\\ff")
  (data $passive "\\00\\01\\02\\80\\00")`,
    locals: '',
    start: '',
    end: '(memory.size)',
  };
}

/** `v128`, in whole numbers. */
export function vectors({ R, pick, expr }: Tools): Part {
  const v128 = (d: number): string => {
    if (d <= 0 || R(3) === 0) {
      return pick(['(local.get $v0)', '(local.get $v1)', '(v128.const i32x4 1 -2 3 0x7fffffff)']);
    }
    const v = () => v128(d - 1);
    return pick([
      () => `(i32x4.${pick(['add', 'sub', 'mul', 'min_s', 'max_u', 'eq', 'lt_s'])} ${v()} ${v()})`,
      () =>
        `(i8x16.${
          pick(['add', 'sub_sat_u', 'avgr_u', 'swizzle', 'narrow_i16x8_s'])
        } ${v()} ${v()})`,
      () => `(i64x2.${pick(['add', 'mul', 'extmul_low_i32x4_s'])} ${v()} ${v()})`,
      () => `(v128.${pick(['and', 'or', 'xor', 'andnot'])} ${v()} ${v()})`,
      () => `(v128.bitselect ${v()} ${v()} ${v()})`,
      () => `(v128.not ${v()})`,
      () => `(i8x16.shuffle 0 17 2 19 4 21 6 23 8 25 10 27 12 29 14 31 ${v()} ${v()})`,
      () => `(i16x8.${pick(['shl', 'shr_s', 'shr_u'])} ${v()} ${expr(d - 1)})`,
      () => `(${pick(['i32x4.splat', 'i8x16.splat'])} ${expr(d - 1)})`,
      () => `(i32x4.replace_lane ${R(4)} ${v()} ${expr(d - 1)})`,
      () => `(v128.load (i32.and ${expr(d - 1)} (i32.const 127)))`,
      () => `(local.tee ${pick(['$v0', '$v1'])} ${v()})`,
      () => `(select ${v()} ${v()} ${expr(d - 1)})`,
    ])();
  };
  return {
    values: [
      (d) => `(i32x4.extract_lane ${R(4)} ${v128(d - 1)})`,
      (d) => `(i8x16.extract_lane_${pick(['s', 'u'])} ${R(16)} ${v128(d - 1)})`,
      (d) => `(${pick(['v128.any_true', 'i32x4.all_true', 'i8x16.bitmask'])} ${v128(d - 1)})`,
    ],
    statements: [
      (d) => `(local.set ${pick(['$v0', '$v1'])} ${v128(d)})`,
      (d) => `(v128.store (i32.and ${expr(d - 1)} (i32.const 127)) ${v128(d - 1)})`,
    ],
    reads: ['(i32x4.extract_lane 1 (v128.load (i32.const 64)))'],
    writes: [(d) => `(v128.store (i32.const 64) ${v128(d - 1)})`],
    fields: '',
    locals: '(local $v0 v128) (local $v1 v128)',
    start: '(local.set $v0 (i32x4.splat (local.get 1)))',
    end: mix(
      '(i64.xor (i64x2.extract_lane 0 (local.get $v0)) (i64.add ' +
        '(i64x2.extract_lane 1 (local.get $v0)) (i64x2.extract_lane 1 (local.get $v1))))',
    ),
  };
}

/** Structs, arrays, casts and the branches on them. */
export function objects({ R, pick, expr, stmt, label }: Tools): Part {
  const object = (d: number): string => {
    if (d <= 0 || R(3) === 0) {
      return pick([
        '(local.get $o0)',
        '(local.get $o0)',
        '(local.get $o1)',
        R(4) === 0 ? '(ref.null $S)' : '(local.get $o0)',
      ]);
    }
    const [o, e] = [() => object(d - 1), () => expr(d - 1)];
    return pick([
      () => `(struct.new $S ${e()} ${o()})`,
      () => `(struct.new $T ${e()} ${o()} ${e()})`,
      () => `(struct.new_default $S)`,
      () => `(struct.get $S $next ${o()})`,
      () => `(select (result (ref null $S)) ${o()} ${o()} ${e()})`,
      () => `(if (result (ref null $S)) ${e()} (then ${o()}) (else ${o()}))`,
      () => `(local.tee ${pick(['$o0', '$o1'])} ${o()})`,
      () => `(ref.cast (ref null $S) ${o()})`,
      () => R(4) === 0 ? `(ref.cast (ref $T) ${o()})` : o(),
    ])();
  };
  const array = (d: number): string => {
    if (d <= 0 || R(2) === 0) return '(local.get $a0)';
    return pick([
      () =>
        `(array.new $A ${expr(d - 1)} (i32.add (i32.const 1) (i32.and ${
          expr(d - 1)
        } (i32.const 7))))`,
      () => `(array.new_fixed $A 3 ${expr(d - 1)} ${expr(d - 1)} ${expr(d - 1)})`,
      () => `(local.tee $a0 ${array(d - 1)})`,
    ])();
  };
  const index = (d: number) => `(i32.and ${expr(d - 1)} (i32.const ${pick(['0', '1', '3'])}))`;
  return {
    values: [
      (d) => `(struct.get $S $x ${object(d - 1)})`,
      (d) => `(ref.is_null ${object(d - 1)})`,
      (d) => `(ref.eq ${object(d - 1)} ${object(d - 1)})`,
      (d) => `(ref.test (ref $T) ${object(d - 1)})`,
      (d) => `(array.get $A ${array(d - 1)} ${index(d)})`,
      (d) => `(array.len ${array(d - 1)})`,
      (d) => `(i31.get_${pick(['s', 'u'])} (ref.i31 ${expr(d - 1)}))`,
      (d) => {
        const b = label();
        return `(block ${b} (result i32) (drop (br_on_null ${b} ${expr(d - 1)} ${
          object(d - 1)
        })) ` +
          '(drop) (i32.const 6))';
      },
      (d) => {
        const b = label();
        return `(struct.get $T $y (block ${b} (result (ref $T)) (drop (br_on_cast ${b} ` +
          `(ref null $S) (ref $T) ${object(d - 1)})) (struct.new $T ${expr(d - 1)} (ref.null $S) ` +
          `${expr(d - 1)})))`;
      },
    ],
    statements: [
      (d) => `(local.set ${pick(['$o0', '$o1'])} ${object(d)})`,
      (d) => `(struct.set $S $x ${object(d - 1)} ${expr(d - 1)})`,
      (d) => `(struct.set $S $next ${object(d - 1)} ${object(d - 1)})`,
      (d) => `(array.set $A ${array(d - 1)} ${index(d)} ${expr(d - 1)})`,
      (d) => `(local.set $a0 ${array(d)})`,
      (d) =>
        `(if (ref.is_null (local.get $o1)) (then ${
          stmt(d - 1)
        }) (else (struct.set $S $x (local.get $o1) ${expr(d - 1)})))`,
    ],
    reads: [
      '(struct.get $S $x (local.get $o0))',
      '(array.get $A (local.get $a0) (i32.const 0))',
      '(call $see (struct.get $S $next (local.get $o0)))',
    ],
    writes: [
      (d) => `(struct.set $S $x (local.get $o0) ${expr(d - 1)})`,
      (d) => `(array.set $A (local.get $a0) (i32.const 0) ${expr(d - 1)})`,
      (d) => `(struct.set $S $next (local.get $o0) ${object(d - 1)})`,
      (d) => `(array.fill $A (local.get $a0) (i32.const 0) ${expr(d - 1)} (i32.const 1))`,
    ],
    fields: `(rec (type $S (sub (struct (field $x (mut i32)) (field $next (mut (ref null $S))))))
  (type $T (sub $S (struct (field $x (mut i32)) (field $next (mut (ref null $S))) (field $y (mut i32))))))
  (type $A (array (mut i32)))
  (func $see (param (ref null $S)) (result i32) (if (result i32) (ref.is_null (local.get 0)) (then (i32.const 77)) (else (struct.get $S $x (local.get 0)))))`,
    locals: '(local $o0 (ref null $S)) (local $o1 (ref null $S)) (local $a0 (ref null $A))',
    start: '(local.set $o0 (struct.new $S (local.get 0) (ref.null $S))) ' +
      '(local.set $a0 (array.new $A (local.get 1) (i32.const 5)))',
    end: '(i32.add (call $see (local.get $o0)) (i32.xor (call $see (local.get $o1)) ' +
      '(array.get $A (local.get $a0) (i32.const 0))))',
  };
}

/** Calls through a table, one of its slots empty and one of another type. */
export function indirect({ pick, expr }: Tools): Part {
  return {
    values: [
      (d) =>
        `(call_indirect (type $one) ${expr(d - 1)} ${
          pick([() =>
            `(i32.and ${expr(d - 1)} (i32.const 1))`, () =>
            `(i32.const ${pick(['0', '1', '2', '3'])})`])()
        })`,
    ],
    statements: [
      (d) => `(table.set (i32.const 1) (table.get (i32.and ${expr(d - 1)} (i32.const 1))))`,
    ],
    reads: ['(call_indirect (type $one) (i32.const 5) (i32.const 1))'],
    writes: [() => '(table.set (i32.const 1) (table.get (i32.const 0)))'],
    fields: `(type $one (func (param i32) (result i32)))
  (table 4 funcref) (elem (i32.const 0) $helper $negate $mix)
  (func $negate (param i32) (result i32) (i32.sub (i32.const 0) (local.get 0)))`,
    locals: '',
    start: '',
    end: '(i32.const 0)',
  };
}

/** The parts' shared function. */
export const SHARED: string = MIX;
