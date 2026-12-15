// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// -Oz in rounds (owner, 2026-12-11: "run 3 times minimum"), each round after the first on the
// last one's bytes read back; and why reading back mattered: equal code compared by its JSON in
// field-creation order, so a node a pass built (`makeLocalGet`: `kind, type, var`) and the same
// node from the reader (`kind, var, loc, type`) were not seen as equal (`ir/structural-json.ts`).

import { assert, assertEquals, assertNotEquals } from '@std/assert';
import { test } from 'node:test';

import { structuralJson } from '../../../src/ir/structural-json.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import {
  optimizeRoundsInPlace,
  optimizeToConvergence,
  PassRunner,
} from '../../../src/passes/index.ts';
import { Module } from '../../../src/api/index.ts';
import * as binaryen from '../../../src/compat/binaryen-compat.ts';
import { readFileSync } from 'node:fs';
import { OZ_ROUNDS } from '../../../src/passes/converge.ts';
import { wasmOpt } from '../../../src/tools/wasm-opt.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { formatErrors, hasErrors } from '../../../src/core/error.ts';
import { ExpressionKind } from '../../../src/ir/expressions.ts';
import { walkExpression } from '../../../src/ir/walk.ts';

const OZ = { optimizeLevel: 2, shrinkLevel: 2 } as const;

function bytesOf(wat: string): Uint8Array {
  const r = wat2wasm(wat);
  assert(!hasErrors(r.errors), formatErrors(r.errors));
  return r.binary;
}

test('structuralJson: one string whatever the field order; arrays keep theirs', () => {
  assertEquals(
    structuralJson({ a: 1, b: { c: 2, d: 3 } }),
    structuralJson({ b: { d: 3, c: 2 }, a: 1 }),
  );
  assertEquals(structuralJson({ v: 5n }), '{"v":"5n"}');
  assertNotEquals(structuralJson([1, 2]), structuralJson([2, 1]));
  assertNotEquals(structuralJson({ a: 1 }), structuralJson({ a: 2 }));
});

test('CodeFolding: equal tails fold whatever order their nodes were built in', () => {
  const mod = readForPasses(bytesOf(`(module
    (global $g (mut i32) (i32.const 0))
    (func (export "f") (param i32 i32)
      (if (local.get 0)
        (then (global.set $g (i32.const 1)) (global.set $g (local.get 1)))
        (else (global.set $g (i32.const 2)) (global.set $g (local.get 1))))))`));
  // The then arm's last local.get rebuilt with its fields in the reverse order.
  let rebuilt = 0;
  walkExpression(mod.functions[0]!.body, (e) => {
    if (e.kind !== ExpressionKind.If) return;
    const arm =
      (e as unknown as { ifTrue: { children: { value: Record<string, unknown> }[] } }).ifTrue;
    const set = arm.children.at(-1)!;
    set.value = Object.fromEntries(Object.entries(set.value).reverse());
    rebuilt++;
  });
  assertEquals(rebuilt, 1);
  new PassRunner(mod, OZ).add('CodeFolding').run();
  let sets = 0;
  walkExpression(mod.functions[0]!.body, (e) => {
    if (e.kind === ExpressionKind.GlobalSet) sets++;
  });
  assertEquals(sets, 3, 'the shared global.set is written once, after the if');
});

const WAT = `(module
  (memory 1)
  (func (export "f") (param i32) (result i32)
    (local i32)
    (local.set 1 (i32.load offset=8 (local.get 0)))
    (if (i32.ne (i32.load (local.get 1)) (i32.load offset=8 (local.get 0)))
      (then (drop (i32.load offset=8 (local.get 0)))
            (i32.store (local.get 0) (i32.const 7))))
    (i32.add (local.get 1) (i32.load (local.get 0)))))`;

test('converge: minRounds runs that many rounds unless the bytes repeat', () => {
  const { report, module } = optimizeToConvergence(
    readForPasses(bytesOf(WAT)),
    OZ,
    (r) => r.addDefaultOptimizationPasses(),
    { minRounds: OZ_ROUNDS, threshold: 1 },
  );
  // A threshold no gain reaches stops it at minRounds, or sooner at a fixed point.
  assert(
    report.sizes.length >= OZ_ROUNDS || report.stoppedBy === 'fixed-point',
    `${report.sizes.length} rounds, ${report.stoppedBy}`,
  );
  assert(WebAssembly.validate(writeWasm(module) as BufferSource));
});

test('wasm-opt -Oz: the rounds, never larger than one round, and the same behaviour', async () => {
  const input = bytesOf(WAT);
  const once = readForPasses(input);
  new PassRunner(once, OZ).addDefaultOptimizationPasses().run();
  const oneRound = writeWasm(once);
  const oz = await wasmOpt(input, { optimizeLevel: 2, shrinkLevel: 2 });
  assert(oz instanceof Uint8Array);
  const rounds = optimizeToConvergence(
    readForPasses(input),
    OZ,
    (r) => r.addDefaultOptimizationPasses(),
    { minRounds: OZ_ROUNDS, maxRounds: OZ_ROUNDS },
  ).bytes;
  assertEquals(oz, rounds);
  assert(oz.length <= oneRound.length, `${oz.length} > ${oneRound.length}`);
  const run = (b: Uint8Array) => {
    const mem = new WebAssembly.Instance(new WebAssembly.Module(b as BufferSource)).exports;
    return (mem['f'] as (x: number) => number)(16);
  };
  assertEquals(run(oz), run(input));
});

// The in-place `optimize()` methods run -Oz in rounds too (owner, 2026-12-11: "yes, 3 rounds"),
// on the module itself: a caller holds `ir`, or expression handles into it. On a module where
// the second round still finds code to remove (a corpus module: zig-debug took 30 s). 🔧 Open-work
// 31 step 56: 15_IdiomaticCatch_Stress reached its fixed point in one round; 1_channels (287 → 252
// bytes in round 2) is the smallest of the 20 corpus modules that still gain.
test('Module.optimize / binaryen.js-style optimize(): -Oz in OZ_ROUNDS rounds, in place', async () => {
  const input = bytesOf(
    readFileSync(
      new URL('../../wabt-ts/wasmtk/1_channels.wat', import.meta.url),
      'utf8',
    ),
  );
  const rounds = (n: number) => {
    const m = readForPasses(input);
    optimizeRoundsInPlace(m, OZ, (r) => r.addDefaultOptimizationPasses(), n);
    return writeWasm(m);
  };
  const three = rounds(OZ_ROUNDS);
  assert(three.length < rounds(1).length, 'the module no longer gains from a second round');

  const ir = readForPasses(input);
  const api = await new Module(ir).optimize('-Oz');
  assertEquals(api, three);
  assertEquals(writeWasm(ir), three); // in place: the caller's `ir` is the optimized module

  const before = [binaryen.getShrinkLevel(), binaryen.getOptimizeLevel()] as const;
  try {
    binaryen.setShrinkLevel(2);
    binaryen.setOptimizeLevel(2);
    const mod = binaryen.readBinary(input);
    mod.optimize();
    assertEquals(mod.emitBinary(), three);
  } finally {
    binaryen.setShrinkLevel(before[0]);
    binaryen.setOptimizeLevel(before[1]);
  }
});
