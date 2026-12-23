// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module scripts/random/stack
 *
 * Random programs written instruction by instruction, as a stack machine takes them and as no
 * compiler here writes them: values left waiting under others, calls and blocks of two results
 * taken apart by different instructions, blocks with parameters, branches that carry what earlier
 * instructions left (`br_on_*` among them), and code after a branch, a `return`, a tail call, a throw
 * or a trap that never runs. programs.ts writes whole expressions, so it makes none of these; what
 * the release review of 4.3.0 found with such programs is pinned in `stack_code.test.ts` (2026-12-23).
 */

/** The program for `seed`: always the same one. A few are not valid modules and are skipped. */
export function stackProgram(seed: number): string {
  let state = (Math.imul(seed, 7919) >>> 0) % 2147483646 + 1;
  const R = (n: number): number => {
    state = (state * 48271) % 2147483647;
    return (state >>> 4) % n;
  };
  const pick = <T>(list: readonly T[]): T => list[R(list.length)]!;
  /** 0: no handlers; 1: `try_table`; 2: legacy `try` (one module may not hold both). */
  const handlers = R(3);
  let labels = 0;

  interface Label {
    readonly name: string;
    /** How many values a branch to it takes. */
    readonly arity: number;
    /** No branch goes there but the counted one: a program must end. */
    readonly loop?: true;
  }
  /** What code stands in: the labels it sees, and the `try`s a `delegate` may name. */
  interface Place {
    readonly depth: number;
    readonly scope: readonly Label[];
    readonly tries: readonly string[];
  }
  const within = (at: Place, label?: Label, tried?: string): Place => ({
    depth: at.depth + 1,
    scope: label === undefined ? at.scope : [...at.scope, label],
    tries: tried === undefined ? at.tries : [...at.tries, tried],
  });
  const i32s = (n: number): string => 'i32 '.repeat(n);
  const signature = (params: number, results: number): string =>
    (params > 0 ? `(param ${i32s(params)}) ` : '') +
    (results > 0 ? `(result ${i32s(results)})` : '');

  /** About `n` instructions at `at` that take the `start` values there and leave `want`. */
  const code = (n: number, at: Place, want: number, start = 0): string => {
    const out: string[] = [];
    let height = start;
    let dead = false;
    /** Writes `text`, which takes `takes` values and leaves `leaves`, if they are there. */
    const put = (text: string, takes: number, leaves: number): void => {
      if (!dead && height < takes) return;
      out.push(text);
      height = Math.max(0, height - takes) + leaves;
    };
    const leave = (text: string, takes: number): void => {
      if (!dead && height < takes) return;
      out.push(text);
      height = 0;
      dead = true;
    };
    const construct = (): void => {
      const results = R(3);
      const params = R(3) === 0 ? 1 + R(2) : 0;
      const name = `$l${labels++}`;
      const header = `${name} ${signature(params, results)}`;
      const label: Label = { name, arity: results };
      const body = (tried?: string): string =>
        code(1 + R(6), within(at, label, tried), results, params);
      switch (R(8)) {
        case 0:
        case 1:
          return put(`block ${header} ${body()} end`, params, results);
        case 2: {
          const again = within(at, { name, arity: params, loop: true });
          const first = code(1 + R(5), again, params, params);
          const count = 'global.get $fuel i32.const 1 i32.add global.set $fuel ' +
            `global.get $fuel i32.const 12 i32.lt_u br_if ${name}`;
          const last = code(1 + R(3), within(at), results, params);
          return put(`loop ${header} ${first} ${count} ${last} end`, params, results);
        }
        case 3: {
          const [then, other] = [body(), body()];
          return put(`if ${header} ${then} else ${other} end`, params + 1, results);
        }
        case 4:
        case 5:
          if (handlers === 2) return legacyTry(name, header, params, results, body);
          if (handlers === 1) {
            const outer = `$h${labels++}`;
            const tried = code(1 + R(6), within(at), results, params);
            return put(
              `block ${outer} ${signature(params, 1)} try_table ${signature(params, results)} ` +
                `(catch $v ${outer}) ${tried} end ${'drop '.repeat(results)} i32.const 3 end`,
              params,
              1,
            );
          }
          return;
        case 6:
          return branchOnReference();
        default:
          return put('call $two3', 0, 2);
      }
    };
    const legacyTry = (
      name: string,
      header: string,
      params: number,
      results: number,
      body: (tried?: string) => string,
    ): void => {
      if (R(3) === 0) {
        const to = at.tries.length > 0 && R(2) === 0
          ? pick(at.tries)
          : at.scope.length > 0
          ? pick(at.scope).name
          : '0';
        return put(`try ${header} ${body()} delegate ${to}`, params, results);
      }
      const tried = body(name);
      // The caught value is on the stack: taken, or added to by what follows.
      const caught = code(1 + R(4), within(at, { name, arity: results }), results, 1);
      const all = R(2) === 0
        ? 'catch_all ' + (R(3) === 0 ? `rethrow ${name}` : code(R(3), within(at), results))
        : '';
      put(`try ${header} ${tried} catch $v ${caught} ${all} end`, params, results);
    };
    /** A `br_on_*` that carries what was left under its reference. */
    const branchOnReference = (): void => {
      const carried = R(3);
      const to = `$c${labels++}`;
      const values = code(1 + R(5), within(at), carried);
      const from = pick([
        '(ref.i31 (i32.const 5))',
        'ref.null any',
        '(struct.new $s (i32.const 8))',
        '(global.get $any)',
      ]);
      const [type, rest] = pick([
        ['anyref', `br_on_cast ${to} anyref (ref i31)`],
        ['anyref', `br_on_cast_fail ${to} anyref (ref i31) i31.get_s drop ref.null any`],
        [
          '(ref any)',
          `br_on_non_null ${to} ${'drop '.repeat(carried)} ${'i32.const 4 '.repeat(carried)} ` +
          '(ref.i31 (i32.const 1))',
        ],
      ]);
      put(
        `block ${to} (result ${i32s(carried)} ${type}) ${values} ${from} ${rest} end ref.is_null`,
        0,
        carried + 1,
      );
    };

    for (let i = 0; i < n; i++) {
      const open = at.scope.filter((l) => l.loop !== true);
      const target = open.length > 0 ? pick(open) : undefined;
      switch (R(28)) {
        case 0:
        case 1:
          put(`i32.const ${R(5)}`, 0, 1);
          break;
        case 2:
        case 3:
          put(`local.get ${R(4)}`, 0, 1);
          break;
        case 4:
          put('call $calls', 1, 2);
          break;
        case 5:
          put(
            `${pick(['call $throws', 'call $traps', 'call $ok', 'call $ok'])} i32.const 4 i32.xor`,
            1,
            1,
          );
          break;
        case 6:
          put('select', 3, 1);
          break;
        case 7:
          put(pick(['i32.add', 'i32.sub', 'i32.xor', 'i32.lt_u']), 2, 1);
          break;
        case 8:
          put(`local.set ${R(4)}`, 1, 0);
          break;
        case 9:
          put(`local.tee ${R(4)}`, 1, 1);
          break;
        case 10:
          put('drop', 1, 0);
          break;
        case 11:
          put('global.set $g', 1, 0);
          break;
        case 12:
          put('i32.eqz', 1, 1);
          break;
        case 13:
          put(
            pick([
              'call $two',
              'i32.const 0 call_indirect (type $bin)',
              'ref.func $two call_ref $bin',
            ]),
            2,
            1,
          );
          break;
        case 14:
          put('call $print', 1, 0);
          break;
        case 15:
        case 16:
        case 17:
          if (at.depth < 3) construct();
          break;
        case 18:
          if (target === undefined) break;
          // In dead code it leaves its target's values, whether or not they were there.
          put(`br_if ${target.name}`, target.arity + 1, target.arity);
          break;
        case 19:
          if (target !== undefined && R(2) === 0) leave(`br ${target.name}`, target.arity);
          break;
        case 20: {
          if (target === undefined || R(3) > 0) break;
          const same = open.filter((l) => l.arity === target.arity);
          leave(
            `br_table ${pick(same).name} ${pick(same).name} ${target.name}`,
            target.arity + 1,
          );
          break;
        }
        case 21:
          if (R(3) === 0) leave(pick(['return', 'throw $v']), 1);
          break;
        case 22:
          if (R(3) !== 0) break;
          leave(
            pick([
              'return_call $two',
              'i32.const 0 return_call_indirect (type $bin)',
              'ref.func $two return_call_ref $bin',
            ]),
            2,
          );
          break;
        case 23:
          if (R(3) === 0) leave(pick(['return_call $throws', 'return_call $ok']), 1);
          break;
        case 24:
          if (R(3) === 0) leave('unreachable', 0);
          break;
        case 25:
          if (target === undefined) break;
          put(
            `${pick(['ref.null $bin', 'ref.func $two'])} br_on_null ${target.name} drop`,
            target.arity,
            target.arity,
          );
          break;
        case 26:
          put('call $eff', 0, 1);
          break;
        case 27:
          put('call $pair', 2, 2);
          break;
      }
    }
    while (height > want) put('drop', 1, 0);
    // After a transfer what is missing need not be there.
    while (height < want && !(dead && R(2) === 0)) put('i32.const 1', 0, 1);
    return out.join(' ');
  };

  return `(module
  (type $bin (func (param i32 i32) (result i32)))
  (type $s (struct (field i32)))
  (import "h" "print" (func $print (param i32)))
  (global $g (export "g") (mut i32) (i32.const 0)) (global $fuel (mut i32) (i32.const 0))
  (global $any (mut anyref) (ref.i31 (i32.const 9)))
  (table 1 funcref) (elem (i32.const 0) $two) (elem declare func $two)
  (tag $v (export "v") (param i32))
  (func $calls (param i32) (result i32 i32)
    (global.set $g (i32.add (global.get $g) (i32.const 1))) (i32.const 0) (local.get 0))
  (func $two (type $bin)
    (call $print (local.get 0)) (i32.sub (local.get 0) (local.get 1)))
  (func $two3 (result i32 i32) (call $print (i32.const 33)) i32.const 6 i32.const 2)
  (func $pair (param i32 i32) (result i32 i32) local.get 1 local.get 0)
  (func $eff (result i32) (global.set $g (i32.add (global.get $g) (i32.const 100))) (global.get $g))
  (func $throws (param i32) (result i32) (throw $v (i32.const 7)))
  (func $traps (param i32) (result i32) (unreachable))
  (func $ok (param i32) (result i32) (i32.const 2))
  (func (export "f") (param i32 i32) (result i32) (local i32 i32)
    (global.set $fuel (i32.const 0)) ${code(4 + R(16), { depth: 0, scope: [], tries: [] }, 1)}))`;
}
