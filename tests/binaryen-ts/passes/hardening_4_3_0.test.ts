// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// The hardening findings of the release review of 4.3.0 (2026-12-23), in the optimizer: work or
// memory that grew with the square of a module's size, a flat module refused as too deeply nested,
// a `delegate` refused, and a search that never ended on an invalid module. Each case failed, or
// ran past its bound, before its fix.

import { describe, it } from 'node:test';
import { assert, assertEquals } from '@std/assert';
import process from 'node:process';
import { Worker } from 'node:worker_threads';

import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { buildCFG } from '../../../src/passes/cfg.ts';
import { BasicBlockConstraintMap, cons, intLit, Op } from '../../../src/passes/constraint.ts';
import { optimizeAs } from '../../../scripts/random/compare.ts';
import { refusedFor } from '../../engine_limits.ts';

const rep = (n: number, f: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => f(i)).join('\n');
const binary = (wat: string) => wat2wasm(wat, { textForm: false }).binary;
const run = (bytes: Uint8Array, name: string, args: readonly number[]): unknown => {
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes as BufferSource));
  return (exports[name] as (...a: number[]) => unknown)(...args);
};

/** CPU time, not the clock: a bound on work holds beside a busy gate (inlining_many_functions). */
const cpuMs = () => {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
};

type Growth = readonly [
  what: string,
  mode: string,
  wat: string,
  /** Milliseconds of CPU: many times what it takes now, and well under what it took. */
  most: number,
  args: readonly number[],
];

const GROWTH: readonly Growth[] = [
  [
    // 35.8 s before, 1.0 now: every function was optimized again each round.
    'a chain of 1,000 functions that lose their parameters one by one',
    'Oz',
    `(module ${
      rep(1000, (i) =>
        `(func $f${i} (param i32 i32) (result i32) ${
          i > 0 ? `(call $f${i - 1} (local.get 0) (local.get 1))` : '(local.get 0)'
        })`)
    } (func (export "g") (result i32) (call $f999 (i32.const 1) (i32.const 2))))`,
    15_000,
    [],
  ],
  [
    // 60 s and more before, 0.02 now: one global of the chain a round, the function passes between.
    'a chain of 1,000 globals that only feed each other',
    'SimplifyGlobalsOptimizing',
    `(module ${rep(1001, (i) => `(global $g${i} (mut i32) (i32.const 0))`)}
      (func (export "g") (param i32) (global.set $g0 (local.get 0))
      ${rep(1000, (i) => `(global.set $g${i + 1} (global.get $g${i}))`)}))`,
    10_000,
    [1],
  ],
  [
    // 27 s before, 0.1 now: every function was done again for each call of the longest chain.
    'a chain of 4,000 functions over a run-once one',
    'OnceReduction',
    `(module (global $g (mut i32) (i32.const 0))
      (func $o (if (global.get $g) (then (return))) (global.set $g (i32.const 1)))
      ${rep(4000, (i) => `(func $f${i} (call ${i > 0 ? `$f${i - 1}` : '$o'}) (call $o))`)}
      (func (export "g") (call $f9)))`,
    8000,
    [],
  ],
  [
    // 20 s before, 0.3 now: the statements after an \`if\` were read for each \`if\`.
    'a set of its own before each of 8,000 ifs that read it',
    'CodePushing',
    `(module (func (export "g") (param i32) (result i32) (local ${'i32 '.repeat(8001)})
      ${
      rep(8000, (i) =>
        `(local.set ${i + 2} (i32.const ${i}))
        (if (local.get 0) (then (local.set 1 (local.get ${i + 2}))))`)
    } (local.get 1)))`,
    8000,
    [1],
  ],
  [
    // 9.2 s before, 1.1 now: every set was looked at again at each branch.
    '8,000 sets before 8,000 branches they all pass',
    'CodePushing',
    `(module (func (export "g") (param i32) (result i32) (local ${'i32 '.repeat(8000)})
      (block $out ${rep(8000, (i) => `(local.set ${i + 1} (i32.const ${i}))`)}
      ${rep(8000, () => '(br_if $out (local.get 0))')}
      ${rep(8000, (i) => `(drop (local.get ${i + 1}))`)} (return (local.get 8000)))
      (i32.const -1)))`,
    5000,
    [0],
  ],
  [
    // 5.9 s before, 0.07 now: after each block lifted, the walk began again.
    '8,000 block operands of one instruction',
    'MergeBlocks',
    `(module (type $a (array i32)) (global $g (mut i32) (i32.const 0))
      (func (export "g") (result i32) (drop (array.new_fixed $a 8000
      ${rep(8000, (i) => `(block (result i32) (global.set $g (i32.const ${i})) (i32.const ${i}))`)}
      )) (global.get $g)))`,
    6000,
    [],
  ],
];

describe('optimizer: work grows with the module, not with its square', () => {
  for (const [what, mode, wat, most, args] of GROWTH) {
    it(`${mode}: ${what}`, () => {
      const before = binary(wat);
      const t = cpuMs();
      const after = optimizeAs(before, mode);
      const took = cpuMs() - t;
      assertEquals(run(after, 'g', args), run(before, 'g', args));
      assert(took < most, `${took | 0} ms of CPU, over ${most}`);
    });
  }

  // V8 caps the thread's heap; Bun takes no such limit, and checks the result. 330 MB was too little before, for what 100 MB now holds: the
  // effects of every set were kept to the end of the function.
  it('O4: 4,000 statements in one function, in 200 MB', async () => {
    const wat = `(module (func (export "g") (param i32) (result i32) (local i32) ${
      rep(4000, () => '(local.set 1 (i32.add (local.get 1) (local.get 0)))')
    } (local.get 1)))`;
    const compare = new URL('../../../scripts/random/compare.ts', import.meta.url).href;
    const worker = new Worker(
      `const { parentPort, workerData } = require('node:worker_threads');
      import(workerData.compare).then(({ optimizeAs }) =>
        parentPort.postMessage(optimizeAs(workerData.bytes, 'O4')));`,
      {
        eval: true,
        workerData: { compare, bytes: binary(wat) },
        resourceLimits: { maxOldGenerationSizeMb: 200 },
      },
    );
    const after = await new Promise<Uint8Array>((done, failed) => {
      worker.once('message', done).once('error', failed);
    });
    await worker.terminate();
    assertEquals(run(after, 'g', [3]), 12_000);
  });

  it('a throwing call has one edge to the catches of its try, however many', () => {
    const m = readForPasses(binary(`(module ${rep(50, (i) => `(tag $t${i})`)} (func $f)
      (func (export "g") (try (do ${rep(100, () => '(call $f)')})
      ${rep(50, (i) => `(catch $t${i})`)})))`));
    const cfg = buildCFG(m.functions[1]!.body);
    const edges = cfg.blocks.reduce((n, b) => n + b.out.length, 0);
    // One for each call to go on and one to throw, and a few for each catch: 5,000 and more before.
    assert(edges < 500, `${edges} edges`);
    assertEquals(cfg.handlers.size, 50);
  });

  // Each kind of place a block's equal endings go to, and of thing they hold: a fold there ended
  // the walk, so a function took one walk for each block, and stopped at 1,000 (up to 16 s).
  const BLOCKS = 1500;
  const calls = '(call $f (i32.const 1)) (call $f (i32.const 2))';
  const holdsAnIf = `(if (local.get 0) (then ${calls}) (else (call $f (i32.const 3))))`;
  const blocks = (tail: string) =>
    rep(BLOCKS, (i) => `(block $b${i} (if (local.get 0) (then ${tail} (br $b${i}))) ${tail})`);
  const value = '(if (result i32) (local.get 0) (then (call $f (i32.const 3)) (i32.const 1)) ' +
    '(else (i32.const 3)))';
  const values = rep(
    BLOCKS,
    (i) =>
      `(call $f (block $v${i} (result i32) (if (local.get 0) (then (br $v${i} ${value})))
      (call $f (i32.const 0)) ${value}))`,
  );
  const places: readonly (readonly [string, string])[] = [
    ['in the function', blocks(calls)],
    ['in a block', `(block $o ${blocks(calls)} (br_if $o (local.get 0)) (call $f (i32.const 0)))`],
    [
      'in a loop',
      `(block $x (loop $top ${blocks(calls)} (br_if $x (i32.const 1)) (br $top)))`,
    ],
    ['with an `if` in each ending', blocks(holdsAnIf)],
    ['with an `if` in each value', values],
  ];
  for (const [where, body] of places) {
    it(`CodeFolding folds each of ${BLOCKS} blocks ${where}`, () => {
      const before = binary(`(module (global $n (mut i32) (i32.const 0))
        (func $f (param i32) (global.set $n (i32.add (global.get $n) (local.get 0))))
        (func (export "g") (param i32) (result i32) ${body} (global.get $n)))`);
      const t = cpuMs();
      const after = optimizeAs(before, 'CodeFolding');
      const took = cpuMs() - t;
      assert(after.length < before.length * 0.8, `${before.length} bytes -> ${after.length}`);
      // Nothing left for a second run: it stopped after 1,000.
      assertEquals(optimizeAs(after, 'CodeFolding').length, after.length);
      for (const a of [0, 1]) assertEquals(run(after, 'g', [a]), run(before, 'g', [a]));
      assert(took < 3000, `${took | 0} ms of CPU`);
    });
  }

  it('CodeFolding takes 140,000 equal statements out of both arms of an `if`', () => {
    // Refused as "nests deeper than this tool can follow": they were passed as arguments.
    const arm = 'nop '.repeat(140_000);
    const m = readForPasses(binary(`(module (func (export "g") (param i32) (result i32) (local i32)
      (if (local.get 0) (then (local.set 1 (i32.const 5)) ${arm}) (else ${arm})) (local.get 1)))`));
    new PassRunner(m, {}).add('CodeFolding').run();
    const after = writeWasm(m);
    assert(after.length < 150_000, `${after.length} bytes`);
    assertEquals(run(after, 'g', [1]), 5);
  });
});

describe('optimizer: what no input may do', () => {
  it('CodeFolding keeps a flat function within the nesting limit', () => {
    // 500 pairs of equal tails: each pair folded puts the function in one more block.
    const wat = `(module (global $n (mut i32) (i32.const 0))
      (func $f (param i32) (global.set $n (i32.add (global.get $n) (local.get 0))))
      (func (export "n") (result i32) (global.get $n))
      (func (export "g") (param i32) ${
      rep(1000, (i) =>
        `(if (i32.eq (local.get 0) (i32.const ${i})) (then ${
          rep(4, () =>
            `(call $f (i32.const ${i >> 1}))`)
        } (return)))`)
    }))`;
    const before = binary(wat);
    const after = optimizeAs(before, 'CodeFolding');
    assert(after.length < before.length);
    const total = (bytes: Uint8Array, a: number) => {
      const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes as BufferSource));
      (exports['g'] as (a: number) => void)(a);
      return (exports['n'] as () => number)();
    };
    for (const a of [0, 1, 2, 501, 998, 999, 1000]) assertEquals(total(after, a), total(before, a));
  });

  it("a delegate in a catch, to that catch's own try, goes past it", () => {
    // Refused: "delegate to "$t" does not leave its try".
    const bytes = binary(`(module (tag $e) (tag $x)
      (func $thr (param i32) (if (local.get 0) (then (throw $e))))
      (func (export "g") (param i32) (result i32) (local $r i32)
        (try (do
          (try $t (do (local.set $r (i32.const 1)) (throw $x))
            (catch $x
              (local.set $r (i32.const 2))
              (try (do (call $thr (local.get 0)) (local.set $r (i32.const 3))) (delegate $t)))
            (catch $e (local.set $r (i32.const 90)))))
          (catch $e (local.set $r (i32.add (local.get $r) (i32.const 40)))))
        (local.get $r)))`);
    for (const mode of ['ConstraintAnalysis', 'O1', 'O2', 'O3', 'O4', 'Os', 'Oz']) {
      const after = optimizeAs(bytes, mode);
      if (refusedFor(after, 'delegate')) continue; // JavaScriptCore's own limit
      assertEquals([run(after, 'g', [0]), run(after, 'g', [1])], [3, 42], mode);
    }
  });

  it('globals that are copies of each other, in an invalid module: the search ends', () => {
    for (const init of ['0', '1']) {
      const m = readForPasses(
        wat2wasm(
          `(module (global i32 (global.get ${init})) (global i32 (global.get 0))
          (func (export "g") (result i32) (global.get 0)))`,
          { validate: false } as never,
        ).binary,
      );
      new PassRunner(m, {}).add('SimplifyGlobalsOptimizing').run();
    }
  });
});

describe('constraint maps: copies share what neither has changed', () => {
  const five = cons(Op.Eq, intLit('i32', 5));
  const map = () => {
    const m = new BasicBlockConstraintMap();
    m.setReachable();
    return m;
  };

  it('a change to a copy does not reach the original', () => {
    const a = map();
    a.set(0, five);
    a.set(1, cons(Op.LtS, 2)); // $1 < $2, noted on both
    const before = a.toString();
    const b = a.clone();
    b.approximateAnd(1, cons(Op.GtS, intLit('i32', 1)));
    b.setProvesNothing(2); // wipes what names it, on $1
    b.set(0, cons(Op.Eq, intLit('i32', 6)));
    assertEquals(a.toString(), before);
    const c = a.clone();
    assert(c.approximateOr(b));
    assertEquals(a.toString(), before);
  });

  it('a constraint the set had no room for is not held', () => {
    const a = map();
    for (let k = 1; k <= 200; k++) a.approximateAnd(0, cons(Op.LtS, k));
    // Three on $0, and each other local's own.
    assert(a.size < 200 * 3, String(a.size));
  });
});
