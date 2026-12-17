// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// -O1 runs upstream's function passes at level 1, in upstream's order (open-work 31, step 67).
// Our -O1 ran only DCE, PickLoadSigns, Vacuum and ReorderLocals of them: the six at -O1 were
// 11.8% over upstream's -O1. The list is binaryen 134's, read from `wasm-opt -O1 --debug`; not
// ported: optimize-noreturn.

import { assertEquals } from '@std/assert';
import { test } from 'node:test';

import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';

const UPSTREAM_O1_FUNCTION_PASSES = [
  'DCE',
  'RemoveUnusedNames',
  'RemoveUnusedBrs',
  'RemoveUnusedNames',
  'OptimizeInstructions',
  'Precompute',
  'SimplifyLocalsNoStructure',
  'Vacuum',
  'ReorderLocals',
  'RemoveUnusedBrs',
  'CoalesceLocals',
  'SimplifyLocals',
  'Vacuum',
  'ReorderLocals',
  'CoalesceLocals',
  'ReorderLocals',
  'Vacuum',
  'MergeBlocks',
  'RemoveUnusedBrs',
  'RemoveUnusedNames',
  'MergeBlocks',
  'Precompute',
  'OptimizeInstructions',
  'Vacuum',
];

const queue = (optimizeLevel: 1 | 2, shrinkLevel: 0 | 1 | 2) =>
  new PassRunner(readForPasses(wat2wasm('(module)').binary), { optimizeLevel, shrinkLevel })
    .addDefaultOptimizationPasses().queue.map((p) => p.name);

test('-O1: upstream’s function passes at level 1, in order, between the global passes', () => {
  assertEquals(queue(1, 0), [
    'DuplicateFunctionElimination',
    ...UPSTREAM_O1_FUNCTION_PASSES,
    'DuplicateFunctionElimination',
    'DuplicateImportElimination',
    'SimplifyGlobals',
    'Directize',
    'RemoveUnusedModuleElements',
    'MemoryPacking',
    'RemoveUnusedTypes',
  ]);
});

test('-O1: what level 1 leaves out of -O2 is not run', () => {
  const o1 = queue(1, 0);
  for (
    const name of [
      'PickLoadSigns',
      'CodePushing',
      'LocalCSE',
      'CodeFolding',
      'RedundantSetElimination',
      'PrecomputePropagate',
    ]
  ) {
    assertEquals(o1.includes(name), false, name);
  }
});

test('-O1: a local copied, then a constant folded, comes out smaller and still runs', async () => {
  const wat = `(module
    (func (export "f") (param i32) (result i32) (local i32) (local i32)
      (local.set 1 (local.get 0))
      (local.set 2 (i32.add (i32.const 2) (i32.const 3)))
      (i32.add (local.get 1) (local.get 2))))`;
  const before = wat2wasm(wat).binary;
  const mod = readForPasses(before);
  new PassRunner(mod, { optimizeLevel: 1, shrinkLevel: 0 }).addDefaultOptimizationPasses().run();
  const after = writeWasm(mod);
  assertEquals(after.length < before.length, true, `${after.length} < ${before.length}`);
  const { instance } = await WebAssembly.instantiate(after as BufferSource);
  assertEquals((instance.exports['f'] as (x: number) => number)(10), 15);
});
