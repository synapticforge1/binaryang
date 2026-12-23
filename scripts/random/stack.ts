// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module scripts/random/stack
 *
 * Random programs written instruction by instruction, as a stack machine takes them and as no
 * compiler here writes them: values left waiting under others, calls of two results taken apart by
 * different instructions, and code after a branch, a `return`, a throw or a trap that never runs.
 * programs.ts writes whole expressions, so it makes none of these; the release review of 4.3.0
 * found five optimizer bugs with programs like these (2026-12-23).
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

  /** The labels in scope and how many values a branch to each takes. A loop's is left out: no end. */
  type Scope = readonly (readonly [name: string, arity: number])[];

  /** About `n` instructions that leave `want` values, `depth` constructs deep. */
  const code = (n: number, depth: number, scope: Scope, want: number): string => {
    const out: string[] = [];
    let height = 0;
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
    const inner = (arity: number, label: string): string =>
      code(1 + R(6), depth + 1, label === '' ? scope : [...scope, [label, arity]], arity);
    const construct = (): void => {
      const arity = R(2);
      const label = `$l${labels++}`;
      const result = arity === 1 ? '(result i32)' : '';
      switch (R(5)) {
        case 0:
        case 1:
          return put(`block ${label} ${result} ${inner(arity, label)} end`, 0, arity);
        case 2:
          return put(`loop ${label} ${result} ${inner(arity, '')} end`, 0, arity);
        case 3: {
          const [then, other] = [inner(arity, label), inner(arity, label)];
          return put(`if ${label} ${result} ${then} else ${other} end`, 1, arity);
        }
        default:
          if (handlers === 2) {
            const [body, caught] = [inner(arity, label), code(2, depth + 1, scope, arity)];
            // The caught value is on the stack: dropped, or added to by what follows.
            return put(`try ${label} ${result} ${body} catch $v drop ${caught} end`, 0, arity);
          }
          if (handlers === 1) {
            const body = inner(0, '');
            return put(
              `block ${label} (result i32) try_table (catch $v ${label}) ${body} end i32.const 3 end`,
              0,
              1,
            );
          }
      }
    };
    for (let i = 0; i < n; i++) {
      const target = scope.length > 0 ? pick(scope) : undefined;
      switch (R(22)) {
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
          put('call $two', 2, 1);
          break;
        case 14:
          put('call $print', 1, 0);
          break;
        case 15:
        case 16:
          if (depth < 3) construct();
          break;
        case 17:
          if (target === undefined) break;
          // In dead code it leaves its target's values, whether or not they were there.
          put(`br_if ${target[0]}`, target[1] + 1, target[1]);
          break;
        case 18:
          if (target !== undefined && R(2) === 0) leave(`br ${target[0]}`, target[1]);
          break;
        case 19: {
          const same = scope.filter(([, arity]) => arity === target?.[1]);
          if (target === undefined || R(3) > 0) break;
          leave(`br_table ${pick(same)[0]} ${pick(same)[0]} ${target[0]}`, target[1] + 1);
          break;
        }
        case 20:
          if (R(3) === 0) leave(pick(['return', 'throw $v']), 1);
          break;
        case 21:
          if (R(3) === 0) R(2) === 0 ? leave('return_call $two', 2) : leave('unreachable', 0);
          break;
      }
    }
    while (height > want) put('drop', 1, 0);
    // After a transfer what is missing need not be there.
    while (height < want && !(dead && R(2) === 0)) put('i32.const 1', 0, 1);
    return out.join(' ');
  };

  return `(module
  (import "h" "print" (func $print (param i32)))
  (global $g (export "g") (mut i32) (i32.const 0)) (global $fuel (mut i32) (i32.const 0))
  (tag $v (export "v") (param i32))
  (func $calls (param i32) (result i32 i32)
    (global.set $g (i32.add (global.get $g) (i32.const 1))) (i32.const 0) (local.get 0))
  (func $two (param i32 i32) (result i32)
    (call $print (local.get 0)) (i32.sub (local.get 0) (local.get 1)))
  (func $throws (param i32) (result i32) (throw $v (i32.const 7)))
  (func $traps (param i32) (result i32) (unreachable))
  (func $ok (param i32) (result i32) (i32.const 2))
  (func (export "f") (param i32 i32) (result i32) (local i32 i32)
    (global.set $fuel (i32.const 0)) ${code(4 + R(16), 0, [], 1)}))`;
}
