// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// An instruction that never runs, since one of its operands does not return, keeps what the
// operands before that one do: a call, a throw. An operand that is not there stood as an
// `unreachable` in front of them when the throw was not itself an operand but inside one
// (ir/phantoms.ts; random programs, 2026-12-23; new since 4.2.0).

import { describe, it } from 'node:test';
import { assertEquals } from '@std/assert';

import { behaviour, LEVELS, optimizeAs, PASSES } from '../../../scripts/random/compare.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';

// `$calls` returns two values and counts; `$throws` is inlined, so its throw becomes an operand.
const program = (body: string) =>
  wat2wasm(`(module (global $g (export "g") (mut i32) (i32.const 0))
    (global $fuel (mut i32) (i32.const 0)) (global $read (mut i32) (i32.const 0))
    (tag $v (export "v") (param i32))
    (func $calls (param i32) (result i32 i32)
      (global.set $g (i32.add (global.get $g) (i32.const 1))) (i32.const 0) (local.get 0))
    (func $throws (param i32) (result i32) (throw $v (i32.const 7)))
    (func $traps (param i32) (result i32) (unreachable))
    (func (export "f") (param i32 i32) (result i32) (local i32 i32)
      (global.set $fuel (i32.const 0)) ${body} (i32.const 0)))`).binary;

const never = (what: string) => `(i32.xor (call ${what} (i32.const 0)) (i32.const 4))`;
const BODIES: Readonly<Record<string, string>> = {
  'the program found': `(local.get 2) call $calls local.tee 3 ${never('$throws')} select
    local.set 3 (local.get 3) call $calls local.set 2 local.set 3`,
  'a throw in the condition': `(local.get 0) call $calls ${never('$throws')} select drop`,
  'a trap in the condition': `(local.get 0) call $calls ${never('$traps')} select drop`,
  'a throw in the second operand': `(local.get 0) call $calls ${
    never('$throws')
  } i32.add drop drop`,
  'a throw two operands down': `(local.get 0) call $calls (i32.sub ${
    never('$throws')
  } (i32.const 1)) select drop`,
  'no call before it': `(i32.const 1) (i32.const 2) ${never('$throws')} select drop`,
  'values of its own before the call': `(local.get 0) (local.get 0) call $calls ${
    never('$throws')
  } select i32.add drop`,
};

describe('operands before one that never returns run', () => {
  for (const [what, body] of Object.entries(BODIES)) {
    it(what, () => {
      const before = program(body);
      const want = behaviour(before);
      const pairs = ['Inlining,Vacuum,SimplifyGlobalsOptimizing', 'Inlining,Vacuum,SimplifyLocals'];
      for (const mode of [...Object.keys(LEVELS), ...PASSES, ...pairs]) {
        if (mode === 'Flatten') continue;
        assertEquals(behaviour(optimizeAs(before, mode)), want, mode);
        // And read back: the reader makes the phantoms itself.
        assertEquals(behaviour(optimizeAs(optimizeAs(before, 'Inlining'), mode)), want, mode);
      }
    });
  }
});
