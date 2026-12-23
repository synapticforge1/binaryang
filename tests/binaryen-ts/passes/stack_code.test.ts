// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// Code only a stack machine writes: values left under others, calls of two results, and code after a
// branch, a `return` or a trap, which never runs. The release review of 4.3.0 and its random programs
// (scripts/random/stack.ts, 2026-12-23) found each of these optimized into a module that is invalid,
// refused or does something else. Dead code is cut before the first pass now, and a branch's values
// are named (passes/spill-stack-values.ts).

import { describe, it } from 'node:test';
import { assert, assertEquals, assertThrows } from '@std/assert';

import { behaviour, LEVELS, optimizeAs, PASSES } from '../../../scripts/random/compare.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { cutDeadCodeIn, MAX_BRANCH_VALUES } from '../../../src/passes/spill-stack-values.ts';
import { NestingLimitError } from '../../../src/ir/nesting.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';

const PROGRAMS: Readonly<Record<string, string>> = {
  'CodeFolding: a folded block inside an operand of a fold keeps its call':
    '(global $g (export "g") (mut i32) (i32.const 0))(func $p (param i32)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) (local.set 2 (block $b0 (result i32) (if (local.get 1) (then (call $p (i32.const 3)) (br $b0 (i32.const 1)))) (call $p (block $b1 (result i32) (if (local.get 0) (then (global.set $g (i32.const 1)) (br $b1 (i32.const 1)))) (i32.const 1))) (i32.const 1))) (i32.const 0))',
  'CodeFolding: a folded block inside a folded block keeps its statement':
    '(global $g (export "g") (mut i32) (i32.const 0)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) (block $d (result i32) (local.set 2 (block $c (result i32) (if (local.get 0) (then (br $c (i32.const 5)))) (global.set $g (i32.const 3)) (i32.const 5))) (if (local.get 1) (then (br $d (i32.const 7)))) (i32.const 7)))',
  'Inlining after a branch':
    '(global $g (export "g") (mut i32) (i32.const 0))(tag $v (export "v") (param i32)) (func $calls (param i32) (result i32 i32) (global.set $g (i32.add (global.get $g) (i32.const 1))) (i32.const 0) (local.get 0))(func $two (param i32 i32) (result i32) (i32.const 0)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) (i32.const 2) call $calls local.set 2 (block $l0 br $l0 throw $v br_if $l0 call $two drop) call $calls local.get 3 local.get 1 throw $v)',
  'code after a return':
    '(global $g (export "g") (mut i32) (i32.const 0)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) (block $l0 (result i32) local.get 0 return global.set $g br_if $l0 (i32.const 1) drop) local.set 3 (i32.const 1))',
  'MergeBlocks after a throw':
    '(global $g (export "g") (mut i32) (i32.const 0))(tag $v (export "v")) (func $calls (param i32) (result i32 i32) (global.set $g (i32.add (global.get $g) (i32.const 1))) (i32.const 0) (local.get 0)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) (i32.const 3) call $calls local.tee 2 drop if (result i32) (block (result i32) throw $v select) drop (i32.const 0) else (i32.const 1) end drop (i32.const 1))',
  'Flatten: an `if` after a return':
    '(global $g (export "g") (mut i32) (i32.const 0)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) (i32.const 9) return if end)',
  'Flatten: a `br_if` whose value its condition left under itself':
    '(global $g (export "g") (mut i32) (i32.const 0)) (func $calls (param i32) (result i32 i32) (global.set $g (i32.add (global.get $g) (i32.const 1))) (i32.const 0) (local.get 0)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) (block $l0 (result i32) (i32.const 1) call $calls br_if $l0) )',
  'Flatten: a `select` after a trap':
    '(global $g (export "g") (mut i32) (i32.const 0)) (func $calls (param i32) (result i32 i32) (global.set $g (i32.add (global.get $g) (i32.const 1))) (i32.const 0) (local.get 0)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) unreachable (i32.const 1) call $calls local.tee 2 select)',
  'code after a tail call':
    '(global $g (export "g") (mut i32) (i32.const 0)) (func $two (param i32 i32) (result i32) (i32.const 5)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) (local.get 0) (local.get 1) return_call $two global.set $g)',
  'RemoveUnusedBrs: a `return` of the last of two results':
    '(global $g (export "g") (mut i32) (i32.const 0)) (func $calls (param i32) (result i32 i32) (i32.const 0) (local.get 0)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) (i32.const 4) call $calls return)',
  'RemoveUnusedBrs: a `br_if` whose value a statement stands on':
    '(tag $v (param i32)) (func $throws (param i32) (result i32) (i32.const 0)) (func (export "f") (param i32) (result i32) (local i32 i32) i32.const 1 block $l0 (result i32) local.get 1 try catch $v drop i32.const 2 drop end i32.const 1 br_if $l0 end i32.const 3 local.get 2 i32.const 2 call $throws i32.const 4 i32.xor drop drop drop drop)',
  'RemoveUnusedBrs: a dropped `br_if` whose value its condition left':
    '(import "h" "print" (func $print (param i32))) (global $g (mut i32) (i32.const 0)) (func $calls (param i32) (result i32 i32) (i32.const 0) (local.get 0)) (func $ok (param i32) (result i32) (i32.const 2)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) i32.const 3 call $calls if $l0 (result i32) block (result i32) try_table end i32.const 3 end call $calls br_if $l0 drop i32.const 1 else block (result i32) try_table block (result i32) i32.const 1 call $ok i32.const 4 i32.xor local.get 1 call $print end drop end i32.const 3 end end call $print local.tee 3 global.set $g local.get 2 i32.const 0 local.get 2 global.set $g drop)',
  'Inlining: an argument whose own argument leaves a value':
    '(func $calls (param i32) (result i32 i32) (i32.const 0) (local.get 0)) (func $two (param i32 i32) (result i32) (i32.const 0)) (func (export "f") (result i32) (local i32) local.get 0 call $calls call $calls call $two i32.sub)',
  'Inlining: a call that takes one of two results':
    '(func $calls (param i32) (result i32 i32) (i32.const 0) (local.get 0)) (func $throws (param i32) (result i32) (i32.const 0)) (func $ok (param i32) (result i32) (i32.const 2)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) i32.const 1 call $calls call $throws i32.const 4 i32.xor call $ok i32.const 4 i32.xor drop)',
  'the binary reader: a `try … delegate` of two results gives both to what follows':
    '(import "h" "print" (func $print (param i32))) (func (export "f") (param i32 i32) (result i32) i32.const 0 try (result i32 i32) i32.const 1 i32.const 1 delegate 0 i32.add call $print)',
  'Vacuum: a dropped value over another one':
    '(func (export "f") (param i32 i32) (result i32) local.get 0 block (result i32 i32) i32.const 1 i32.const 1 end i32.eqz drop drop drop i32.const 1)',
  'the spill: what a `br_on_non_null` carries is not its own value':
    '(global $any (mut anyref) (ref.null any)) (func (export "f") (param i32 i32) (result i32) block $c (result i32 i32 (ref any)) i32.const 3 i32.const 1 global.get $any br_on_non_null $c drop drop i32.const 4 i32.const 4 (ref.i31 (i32.const 1)) end drop drop)',
  'the parameter lowering: an `if` with a parameter that never runs':
    '(func (export "f") (param i32 i32) (result i32) unreachable if (param i32) (result i32) drop i32.const 1 else end)',
  'Flatten: a block that ends in a tail call':
    '(func $two (param i32 i32) (result i32) i32.const 6) (func $ok (result i32) (i32.const 2)) (func (export "f") (param i32 i32) (result i32) block (result i32 i32) return_call $ok i32.const 3 end call $two)',
  'Precompute: a `select` whose unused operand leaves the used one':
    '(func $pair (param i32 i32) (result i32 i32) local.get 1 local.get 0) (global $g (mut i32) (i32.const 0)) (func (export "f") (param i32 i32) (result i32) i32.const 1 i32.const 3 local.get 1 call $pair i32.const 2 select global.set $g)',
  'Inlining: a call whose argument went with the block that left it':
    '(func $two (param i32 i32) (result i32) i32.const 6) (func $ok (result i32) (i32.const 2)) (func (export "f") (param i32 i32) (result i32) block (result i32 i32) i32.const 1 i32.const 2 unreachable i32.const 1 end call $two)',
  'Inlining: the same, the block one operand deeper':
    '(global $fuel (mut i32) (i32.const 0)) (func $pair (param i32 i32) (result i32 i32) local.get 1 local.get 0) (func $eff (result i32) (i32.const 0)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) (global.set $fuel (i32.const 0)) call $eff local.get 3 local.set 3 i32.const 4 loop $l0 (result i32 i32) global.get $fuel i32.const 1 i32.add global.set $fuel global.get $fuel i32.const 12 i32.lt_u br_if $l0 block $c2 (result i32 i32 anyref) local.get 1 unreachable i32.lt_u i32.const 1 (ref.i31 (i32.const 5)) br_on_cast $c2 anyref (ref i31) end ref.is_null call $pair drop end i32.sub select i32.const 2 i32.const 0 drop drop)',
  'DeadArgumentElimination: a tail call with an argument kept for its effect':
    '(type $bin (func (result i32))) (func $print) (elem func $two) (func $two (type $bin) (i32.const 0)) (func $eff (result i32) (i32.const 0)) (func $throws (param i32) (result i32) (i32.const 0)) (func (export "f") (result i32) (local i32) call $eff local.get 0 ref.func $two call_ref $bin call $print i32.const 1 block $c1 (result i32 anyref) call $eff return_call $throws i32.const 4 local.get 0 (ref.i31) br_on_cast_fail $c1 anyref (ref i31) drop ref.null any end unreachable block (result i32) block $c4 (result (ref any)) (ref.i31 (i32.const 5)) br_on_non_null $c4 (ref.i31 (i32.const 1)) end ref.is_null end ref.func $two return_call_ref $bin i32.const 1)',
  'DeadArgumentElimination ends: an argument that can neither go nor move':
    '(func $c (param i32 i32) (result i32) (local.get 1)) (func (export "f") (param i32 i32) (result i32) (call $c (i32.const 0) (ref.is_null (block $x (result (ref any)) (br_on_non_null $x (ref.null any)) (ref.i31 (i32.const 1))))))',
  'RemoveUnusedBrs: a `br_table` whose index leaves a value under itself':
    '(type $bin (func (param i32 i32) (result i32))) (func $print (param i32)) (global $g (mut i32) (i32.const 0)) (elem func $two) (tag $v (param i32)) (func $calls (param i32) (result i32 i32) (i32.const 0) (local.get 0)) (func $two (type $bin) (i32.const 0)) (func $eff (result i32) (i32.const 0)) (func (export "f") (param i32) (result i32) (local i32 i32) try $l0 (result i32) i32.const 1 catch $v br $l0 call $calls local.get 1 drop drop end i32.const 3 local.tee 2 block $l1 block $l2 i32.const 1 call $calls br_table $l1 $l2 ref.func $two call_ref $bin drop end end call $eff try (result i32) i32.const 1 catch $v local.get 2 local.set 2 call $print i32.const 1 catch_all i32.const 0 end global.set $g drop drop)',
  'ConstraintAnalysis: an operand that leaves a value and never returns':
    '(global $fuel (mut i32) (i32.const 0)) (global $any (mut anyref) (ref.i31 (i32.const 9))) (func $eff (result i32) (i32.const 0)) (func $traps (param i32) (result i32) (unreachable)) (func (export "f") (param i32 i32) (result i32) (local i32 i32) (global.set $fuel (i32.const 0)) local.get 2 i32.const 1 block $c1 (result i32 anyref) local.get 2 call $traps i32.const 4 i32.xor (global.get $any) br_on_cast_fail $c1 anyref (ref i31) i31.get_s drop ref.null any end ref.is_null i32.eqz loop $l2 (result i32) call $eff i32.const 0 local.tee 0 drop drop global.get $fuel i32.const 1 i32.add global.set $fuel global.get $fuel i32.const 12 i32.lt_u br_if $l2 i32.const 1 end select local.set 0 drop local.get 1 local.tee 2 i32.const 3 drop drop)',
  'the spill: a computation on the stack, after an operand that no longer is':
    '(global $fuel (mut i32) (i32.const 0)) (func $calls (param i32) (result i32 i32) (i32.const 0) (local.get 0)) (func $pair (param i32 i32) (result i32 i32) local.get 1 local.get 0) (func (export "f") (param i32 i32) (result i32) (local i32 i32) (global.set $fuel (i32.const 0)) local.get 2 loop $l0 (result i32) local.get 3 drop global.get $fuel i32.const 1 i32.add global.set $fuel global.get $fuel i32.const 12 i32.lt_u br_if $l0 i32.const 1 end try $l3 (param i32) (result i32 i32) i32.const 1 delegate 0 i32.xor call $pair call $calls drop loop $l4 (result i32 i32) global.get $fuel i32.const 1 i32.add global.set $fuel global.get $fuel i32.const 12 i32.lt_u br_if $l4 i32.const 1 i32.const 1 end i32.const 1 call $pair call $calls local.get 3 call $pair drop drop drop drop drop drop)',
};
const SEQUENCES = [
  'Inlining,Flatten',
  'Inlining,Vacuum,SimplifyLocals',
  'Inlining,MergeBlocks,SimplifyLocals,CodeFolding',
  'Flatten,SimplifyLocalsNoTeeNoStructure,LocalCSE',
];

describe('stack code does after every pass what it did before', () => {
  for (const [what, fields] of Object.entries(PROGRAMS)) {
    it(what, () => {
      const { binary, errors } = wat2wasm(`(module ${fields})`);
      assertEquals(errors, []);
      const want = behaviour(binary);
      for (const mode of [...Object.keys(LEVELS), ...PASSES, ...SEQUENCES]) {
        let bytes: Uint8Array;
        try {
          bytes = optimizeAs(binary, mode);
        } catch (e) {
          // Flatten says which instructions it does not take; anything else is a bug.
          if (/^flatten: \w+ is not supported/.test((e as Error).message)) continue;
          throw new Error(`${mode}: ${(e as Error).message}`, { cause: e });
        }
        assertEquals(behaviour(bytes), want, mode);
      }
    });
  }
});

describe('DeadArgumentElimination', () => {
  // The old loop ended too, after 10,000 rounds: 19 s here, the same result. So the time is held.
  it('ends at once on an argument that can neither go nor move', () => {
    const { binary } = wat2wasm(
      `(module ${
        PROGRAMS['DeadArgumentElimination ends: an argument that can neither go nor move']
      })`,
    );
    const cpu = () => process.cpuUsage().user / 1000;
    const before = cpu();
    optimizeAs(binary, 'DeadArgumentElimination');
    assert(cpu() - before < 4000, `${cpu() - before} ms`);
  });
});

describe('a module the optimizer makes smaller', () => {
  // 1,030,000 parameters are within the limit of the 65 KB read, and over that of the 16 KB written.
  it('is written, though over the limit on locals for its new size', () => {
    const type = `(type $t (func (param ${'i32 '.repeat(1000)}) (result i32)))`;
    const funcs = Array.from(
      { length: 1030 },
      (_, k) => `(func (export "f${k}") (type $t) ${'nop '.repeat(40)} i32.const ${k})`,
    );
    const { binary, errors } = wat2wasm(`(module ${type} ${funcs.join('')})`);
    assertEquals(errors, []);
    const smaller = optimizeAs(binary, 'Vacuum');
    assert(smaller.length < binary.length / 2);
    assert(WebAssembly.validate(smaller as BufferSource));
  });
});

describe('the values a branch carries', () => {
  // `br_if`s to a block of 1,000 results, whose values stand on the stack: two bytes ask for 1,000.
  const branches = (n: number) => {
    const type = `(type $r (func (result ${'i32 '.repeat(1000)})))`;
    const { binary } = wat2wasm(`(module ${type} (func (export "f") (param i32 i32) (result i32)
      block $l (type $r) ${'i32.const 0 '.repeat(999)} i32.const 7
      ${'local.get 0 br_if $l '.repeat(n)} end ${'drop '.repeat(999)}))`);
    return binary;
  };
  it('are named past 100,000 of them', () => {
    const binary = branches(110);
    for (const mode of ['O1', 'RemoveUnusedBrs']) {
      assertEquals(behaviour(optimizeAs(binary, mode)), behaviour(binary), mode);
    }
  });
  it('are refused past the limit, not left out', () => {
    const over = branches(MAX_BRANCH_VALUES / 1000 + 10);
    assertThrows(() => optimizeAs(over, 'Vacuum'), NestingLimitError, 'branches carry more than');
  });
});

describe('dead code a pass makes is cut before the next round', () => {
  // MergeBlocks takes the block's `return` into the list: the `br` and the set after it are dead.
  const { binary } = wat2wasm(`(module (global $g (export "g") (mut i32) (i32.const 0))
    (func (export "f") (param i32 i32) (result i32)
      (block $out (block (global.set $g (i32.const 1)) (return (local.get 1))) (br $out))
      (local.get 0)))`);
  const deadAfter = (...passes: string[]): boolean => {
    const m = readForPasses(binary);
    const runner = new PassRunner(m, { optimizeLevel: 3 });
    for (const p of passes) runner.add(p);
    runner.run();
    assertEquals(behaviour(writeWasm(m)), behaviour(binary), passes.join());
    return cutDeadCodeIn(m);
  };
  it('MergeBlocks leaves some: the fixture discriminates', () => {
    assertEquals(deadAfter('MergeBlocks'), true);
  });
  it('Vacuum removes it, as upstream', () => {
    assertEquals(deadAfter('MergeBlocks', 'Vacuum'), false);
  });
  it('and none is left when Inlining ends', () => {
    assertEquals(deadAfter('MergeBlocks', 'Inlining'), false);
  });
});
