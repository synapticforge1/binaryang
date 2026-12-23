// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module scripts/random/programs
 *
 * Random programs for the optimizer: one text module per seed, always the same one for the same
 * seed (`scripts/check-random.ts`, `tests/binaryen-ts/passes/optimize_random.test.ts`).
 *
 * Each seed picks which FEATURES its program mixes, so that some programs are ordinary structured
 * code and others are the shapes the release review of 4.3.0 found the optimizer wrong on
 * (2026-12-22): calls that throw inside a `try`, values left on the stack between statements by a
 * call with two results, branches to an `if`'s own label, tail calls, branches carrying values.
 *
 * Every program ends: each loop counts its rounds, and calls go only to functions defined before
 * their caller. Half the programs count in a global, half in the host (`tick`), which no pass may
 * remove. A program prints (`print`) as it goes. Some hold the parts of `more.ts` too: decimals,
 * wider memory, vectors, objects, calls through a table. A program may be invalid (stack code is written without tracking every value's type):
 * the runner skips those, and fails if too many are.
 */

import { decimals, indirect, memory, objects, type Part, SHARED, vectors } from './more.ts';

/** What a program may contain, beyond plain structured `i32` code. */
interface Features {
  /** `try_table` or `try`, `throw`, calls that throw. */
  tries: boolean;
  /** The legacy `try` … `catch`, for `try_table`: engines refuse a module that holds both. */
  legacy: boolean;
  /** Calls with two results, and values left on the stack between statements. */
  multi: boolean;
  /** Tail calls and helpers with parameters some caller does not need. */
  calls: boolean;
  /** `i64` locals. */
  wide: boolean;
  /** Loops count in the host, not in a global. */
  tick: boolean;
}

const CONSTS = ['0', '1', '2', '3', '4', '-1', '7', '8', '0xff', '0x7fffffff', '-2147483648', '31'];
const BINARY = [
  'add sub mul and or xor shl shr_s shr_u rotl rotr',
  'eq ne lt_s lt_u gt_s gt_u le_s le_u ge_s ge_u',
].join(' ').split(' ');
/** The function's `i32` locals: the first two are its parameters. */
const LOCALS = 5;

/** The program of `seed`, as text. */
export function randomProgram(seed: number): string {
  let s = (seed * 7919 + 1) >>> 0;
  /** A whole number below `n` (mulberry32: neighbouring seeds share nothing). */
  const R = (n: number): number => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const pick = <T>(a: readonly T[]): T => a[R(a.length)]!;
  const tries = R(3) === 0;
  const f: Features = {
    tries,
    legacy: tries && R(2) === 0,
    multi: R(3) === 0,
    calls: R(3) === 0,
    wide: R(4) === 0,
    tick: R(2) === 0,
  };
  const kinds = [decimals, memory, vectors, objects, indirect].filter(() => R(5) === 0);
  let made = 0;
  let labels: { name: string; value: boolean }[] = [];
  const label = () => `$b${made++}`;
  const voids = () => labels.filter((l) => !l.value).map((l) => l.name);
  const within = (name: string, value: boolean, body: () => string): string => {
    labels.push({ name, value });
    const out = body();
    labels.pop();
    return out;
  };
  const local = () => R(LOCALS);
  const leaf = (): string => {
    const k = R(6);
    if (k < 3) return `(local.get ${local()})`;
    if (k < 5) return `(i32.const ${pick(CONSTS)})`;
    return '(global.get $g)';
  };

  /** An `i32` value. */
  const expr = (d: number): string => {
    if (d <= 0 || R(3) === 0) return leaf();
    if (values.length > 0 && R(3) === 0) return pick(values)(d);
    const e = () => expr(d - 1);
    switch (R(f.wide ? 13 : 12)) {
      case 0:
      case 1:
      case 2:
        return `(i32.${pick(BINARY)} ${e()} ${e()})`;
      case 3:
        return `(i32.${pick(['div_s', 'div_u', 'rem_s', 'rem_u'])} ${e()} ${
          R(4) === 0 ? e() : `(i32.const ${pick(CONSTS)})`
        })`;
      case 4:
        return `(i32.eqz ${e()})`;
      case 5:
        return `(local.tee ${local()} ${e()})`;
      case 6:
        return `(select ${e()} ${e()} ${e()})`;
      case 7:
        return `(if (result i32) ${e()} (then ${stmts(d - 1, R(3))} ${e()}) (else ${
          stmts(d - 1, R(3))
        } ${e()}))`;
      case 8:
        return R(2) === 0 ? `(i32.load8_u (i32.and ${e()} (i32.const 15)))` : call(d);
      case 9:
        return call(d);
      case 10: {
        const b = label();
        return within(b, true, () => {
          const body = stmts(d - 1, R(4));
          const out = pick([
            '',
            `(drop (br_if ${b} ${e()} ${e()}))`,
            `(if ${e()} (then (br ${b} ${e()})))`,
            `(drop (br_if ${b} ${e()} ${e()})) ${stmts(d - 1, 1)}`,
          ]);
          return `(block ${b} (result i32) ${body} ${out} ${e()})`;
        });
      }
      case 11: {
        const [a, b] = [label(), label()];
        return within(
          a,
          true,
          () =>
            within(
              b,
              true,
              () =>
                `(block ${a} (result i32) (drop (block ${b} (result i32) (br_table ${b} ${a} ${
                  pick([a, b])
                } ${e()} ${e()}))) ${e()})`,
            ),
        );
      }
      default:
        return `(i32.wrap_i64 ${wide(d - 1)})`;
    }
  };

  const call = (d: number): string => {
    const e = () => expr(d - 1);
    if (f.tries && R(2) === 0) return `(call $throws7 ${e()})`;
    if (f.calls) {
      return pick([
        () => `(call $unused ${e()} ${e()} ${e()})`,
        () => `(call $tail ${e()})`,
        () => `(call $constant ${e()} (i32.const 9))`,
      ])();
    }
    return `(call $helper ${e()})`;
  };

  /** An `i64` value. */
  const wide = (d: number): string => {
    if (d <= 0 || R(3) === 0) {
      return pick(['(local.get $w0)', '(local.get $w1)', '(i64.const -1)', '(i64.const 5)']);
    }
    return pick([
      () => `(i64.${pick(['add', 'and', 'or', 'mul', 'shr_u'])} ${wide(d - 1)} ${wide(d - 1)})`,
      () => `(i64.extend_i32_${pick(['s', 'u'])} ${expr(d - 1)})`,
      () => `(i64.and ${wide(d - 1)} (i64.const 0xffffffff))`,
      () => `(local.tee ${pick(['$w0', '$w1'])} ${wide(d - 1)})`,
    ])();
  };

  /** Statements in stack order: values stand between them, under what follows. */
  const stacked = (d: number): string => {
    const e = () => expr(d - 1);
    const [a, b] = [local(), local()];
    return pick([
      () => `${e()} call $two local.set ${a} local.set ${b}`,
      () => `${e()} call $two local.set ${a} ${stmt(d - 1)} local.set ${b}`,
      () => `${e()} ${stmt(d - 1)} local.set ${a}`,
      () => `${e()} call $two i32.sub local.set ${a}`,
      () =>
        `${e()} call $two local.set ${a} local.set ${b} ${stmt(d - 1)} ` +
        `local.get ${b} local.get ${a} i32.sub local.set ${a}`,
      () => `${e()} call $two if (result i32) ${e()} else local.get ${a} end local.set ${a} drop`,
      () => `${e()} call $two if ${stmt(d - 1)} end local.set ${a}`,
      () => `${e()} call $two local.tee ${a} ${e()} select local.set ${b}`,
      () => `${e()} call $two call $pair local.set ${a}`,
      () => `${e()} call $two drop local.set ${a}`,
      () =>
        `(local.set ${a} (i32.add ${e()} (block (result i32) ${e()} call $two local.set ${b})))`,
      // A branch discards what stands on the stack; falling through would keep it.
      () => discarding(`${e()} call $two local.set ${a}`, d),
      () => discarding(`${e()} call $two`, d),
      ...(f.wide ? [() => `${wide(d - 1)} call $mixed local.set $w0 local.set ${a}`] : []),
    ])();
  };

  /** `left`, which leaves values, then a branch out of the block they stand in. */
  const discarding = (left: string, d: number): string => {
    const [b, c] = [label(), label()];
    const e = () => expr(d - 1);
    return pick([
      () => `(block ${b} ${left} (br ${b}))`,
      () => `(block ${b} (br_if ${b} ${e()}) ${left} ${stmt(d - 1)} (br ${b}))`,
      () => `(block ${b} (if ${e()} (then ${left} (br ${b}))) ${stmt(d - 1)})`,
      () => `(block ${b} (block ${c} (br_if ${c} ${e()}) ${left} (br ${b})) ${left} (br ${b}))`,
      () => `(block ${b} ${left} ${e()} (br_table ${b} ${b}))`,
      () =>
        `(local.set ${local()} (block ${b} (result i32) (br_if ${b} ${e()} ${e()}) drop ` +
        `${e()} call $two br ${b}))`,
      () =>
        `(local.set ${local()} (block ${b} (result i32) (if ${e()} (then ${e()} call $two br ${b})) ` +
        `${e()} call $two br ${b}))`,
      () => `(block ${b} ${left} (return ${e()}))`,
    ])();
  };

  const stmt = (d: number): string => {
    const e = () => expr(d - 1);
    if (f.multi && R(4) === 0) return stacked(d);
    if (f.wide && R(6) === 0) return `(local.set ${pick(['$w0', '$w1'])} ${wide(d)})`;
    if (f.tries && R(4) === 0) return throwing(d);
    if (statements.length > 0 && R(3) === 0) return pick(statements)(d);
    const out = voids();
    switch (R(16)) {
      case 0:
      case 1:
      case 2:
        return `(local.set ${local()} ${expr(d)})`;
      case 3:
        return `(global.set $g ${expr(d)})`;
      case 4:
        return out.length > 0 ? `(br_if ${pick(out)} ${e()})` : `(drop ${expr(d)})`;
      case 5: {
        if (d <= 0) return '(nop)';
        const b = label();
        return within(b, false, () => `(block ${b} ${stmts(d - 1, 1 + R(5))})`);
      }
      case 6: {
        if (d <= 0) return '(nop)';
        const b = label();
        const c = e();
        return within(b, false, () => {
          const other = R(2) === 0 ? '' : `(else ${stmts(d - 1, R(4))})`;
          return `(if ${b} ${c} (then ${stmts(d - 1, R(4))}) ${other})`;
        });
      }
      case 7:
        return d <= 0 ? '(nop)' : loop(d);
      case 8:
        return out.length > 0
          ? `(br_table ${Array.from({ length: 1 + R(5) }, () => pick(out)).join(' ')} ${e()})`
          : '(nop)';
      case 9:
        if (out.length > 0 && R(2) === 0) return `(br ${pick(out)})`;
        if (R(4) !== 0) return '(nop)';
        return f.calls && R(2) === 0 ? `(return_call $tail ${e()})` : `(return ${e()})`;
      case 10:
        return `(i32.store8 (i32.and ${e()} (i32.const 15)) ${e()})`;
      case 11:
        return `(local.set ${local()} (local.get ${local()}))`;
      case 12:
        return `(call $print ${expr(d)})`;
      case 13:
        return inOrder(d);
      case 14:
        return `(if ${e()} (then (local.set ${local()} ${e()})) (else (local.set ${local()} ${e()})))`;
      default:
        return f.calls ? pick(['(call $once)', '(call $once2)', `(drop ${call(d)})`]) : '(nop)';
    }
  };

  /**
   * A place read, then written, then the value read before used, or two traps of different kinds
   * one after the other: a pass that moves the first past the second changes the result.
   */
  const inOrder = (d: number): string => {
    const [a, b] = [local(), local()];
    const parts = [ORDINARY, ...mixed].filter((p) => p.reads.length > 0);
    const part = pick(parts);
    const first = R(4) === 0
      ? pick([`(i32.div_u (i32.const 9) ${leaf()})`, `(i32.load8_u ${leaf()})`])
      : pick(part.reads);
    const then = R(4) === 0 ? `(drop (i32.rem_s (i32.const 9) ${leaf()}))` : pick(part.writes)(d);
    return `(local.set ${a} ${first}) ${then} (local.set ${b} (i32.xor (local.get ${a}) ${leaf()}))`;
  };

  /** What every program has: a global, and a byte of memory. */
  const ORDINARY: Pick<Part, 'reads' | 'writes'> = {
    reads: ['(global.get $g)', '(i32.load8_u (i32.const 3))'],
    writes: [
      (d) => `(global.set $g ${expr(d - 1)})`,
      (d) => `(i32.store8 (i32.const 3) ${expr(d - 1)})`,
      (d) => `(call $print ${expr(d - 1)})`,
    ],
  };

  const loop = (d: number): string => {
    const [top, out] = [`$l${made++}`, label()];
    const over = f.tick
      ? '(call $tick)'
      : '(global.set $fuel (i32.add (global.get $fuel) (i32.const 1))) ' +
        '(i32.gt_u (global.get $fuel) (i32.const 20))';
    return within(
      out,
      false,
      () =>
        `(block ${out} (loop ${top} ${over} br_if ${out} ${stmts(d - 1, 1 + R(4))} ` +
        `(br_if ${top} ${expr(d - 1)}) ${R(2) === 0 ? '' : `(br ${top})`}))`,
    );
  };

  const throwing = (d: number): string => {
    if (d <= 0 || R(3) === 0) return `(call $throws ${expr(d - 1)})`;
    if (R(2) === 0) return writesAndThrows();
    const b = label();
    const body = () => within(b, false, () => stmts(d - 1, 1 + R(5)));
    if (f.legacy) {
      const all = () => `(catch_all ${body()})`;
      const one = () => `(catch $v (local.set ${local()}) ${body()})`;
      return `(try ${b} (do ${body()}) ${pick([all, one, () => one() + all()])()})`;
    }
    switch (R(3)) {
      case 0:
        return `(local.set ${local()} (block ${b}v (result i32) (block ${b} (try_table (catch $v ${b}v) ` +
          `${body()} (throw $v ${expr(d - 1)}))) (i32.const 0)))`;
      default:
        return `(block ${b} (try_table (catch_all ${b}) ${body()}))`;
    }
  };

  /**
   * Writes of locals and calls that may throw, one after another, and a handler that reads one
   * local: which writes it must see done, and which may move (`handlerLocals`, passes/cfg.ts).
   */
  const writesAndThrows = (): string => {
    const one = () =>
      pick([
        () => `(local.set ${local()} ${leaf()})`,
        () => `(local.set ${local()} (i32.add ${leaf()} ${leaf()}))`,
        () => `(local.set ${local()} (call $throws7 ${leaf()}))`,
        () => `(local.set ${local()} (local.tee ${local()} ${leaf()}))`,
        () => `(call $throws ${leaf()})`,
      ])();
    const run = Array.from({ length: 2 + R(5) }, one).join(' ');
    const look =
      `(global.set $g (i32.add (i32.mul (global.get $g) (i32.const 31)) (local.get ${local()})))`;
    if (f.legacy) return `(try (do ${run}) (catch_all ${look}))`;
    const [b, out] = [label(), label()];
    return `(block ${out} (block ${b} (try_table (catch_all ${b}) ${run}) (br ${out})) ${look})`;
  };

  const stmts = (d: number, n: number): string =>
    Array.from({ length: n }, () => stmt(d)).join(' ');

  const mixed: Part[] = kinds.map((make) => make({ R, pick, expr, stmt, label }));
  const values = mixed.flatMap((p) => p.values);
  const statements = mixed.flatMap((p) => p.statements);
  labels = [];
  const body = stmts(3, 2 + R(5));
  const sum = Array.from(
    { length: LOCALS },
    (_, i) => `(i32.mul (local.get ${i}) (i32.const ${2 * i + 1}))`,
  )
    .reduce((a, b) => `(i32.add ${a} ${b})`);
  const ends = mixed.reduce((all, p) => `(i32.xor ${all} ${p.end})`, '(i32.const 0)');
  const wides = f.wide
    ? '(i32.wrap_i64 (i64.xor (local.get $w0) (i64.shr_u (local.get $w1) (i64.const 7))))'
    : '(i32.const 0)';
  const wideLocals = f.wide ? '(local $w0 i64) (local $w1 i64)' : '';
  const bump = (n: number) => `(global.set $g (i32.add (global.get $g) (i32.const ${n})))`;
  return `(module
  (import "h" "tick" (func $tick (result i32)))
  (import "h" "print" (func $print (param i32)))
  (memory (export "m") 1 3)
  (global $g (export "g") (mut i32) (i32.const 0))
  (global $fuel (mut i32) (i32.const 0)) (global $o (mut i32) (i32.const 0)) (global $o2 (mut i32) (i32.const 0))
  ${f.tries ? '(tag $e (export "e")) (tag $v (export "v") (param i32))' : ''}
  ${mixed.length > 0 ? SHARED : ''}
  ${mixed.map((p) => p.fields).join('\n  ')}
  (func $two (param i32) (result i32 i32) ${bump(3)} (global.get $g) (local.get 0))
  (func $mixed (param i64) (result i32 i64) (global.get $g) (local.get 0))
  (func $pair (param i32 i32) (result i32) ${
    pick(['(local.get 0)', '(local.get 1)', '(i32.const 4)'])
  })
  (func $helper (param i32) (result i32) ${bump(1)} (i32.xor (local.get 0) (global.get $g)))
  (func $unused (param i32 i32 i32) (result i32) ${bump(2)} (i32.add (local.get 0) (local.get ${
    pick(['0', '2'])
  })))
  (func $constant (param i32 i32) (result i32) (i32.mul (local.get 0) (local.get 1)))
  (func $tail (param i32) (result i32) (return_call $unused (local.get 0) (global.get $g) (i32.const 6)))
  (func $once (if (global.get $o) (then (return))) (global.set $o (i32.const 1)) ${bump(5)})
  (func $once2 (if (global.get $o2) (then (return))) (global.set $o2 (i32.const 1)) (call $once))
  ${
    f.tries
      ? `(func $throws (param i32) (if (i32.and (local.get 0) (i32.const 1)) (then (throw $e))))
  (func $throws7 (param i32) (result i32) (if (i32.and (local.get 0) (i32.const 1)) (then (throw $v (local.get 0)))) (i32.const 7))`
      : ''
  }
  (func (export "f") (param i32 i32) (result i32) (local i32 i32 i32) ${wideLocals}
    ${mixed.map((p) => p.locals).join(' ')} (global.set $fuel (i32.const 0))
    ${mixed.map((p) => p.start).join(' ')}
    ${body}
    (i32.add (i32.add ${sum} ${wides}) ${ends})))`;
}
