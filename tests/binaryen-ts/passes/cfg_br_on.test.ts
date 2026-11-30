// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// The control-flow graph (`src/passes/cfg.ts`) models a `br_on_*` as the
// conditional branch it is. It modelled it as straight-line code, with NO edge
// to its target, until 2026-11-30: a value set before a `br_on_*` and read only
// where it branches to looked unreachable from that set, and the passes built
// on the graph (PrecomputePropagate, CoalesceLocals, SimplifyLocals) rewrote
// the read. Found through open-work 52's landing blocks, which branch to a
// block whose end nothing else reaches; the modules below need no block
// parameters to show it.

import { describe, it } from 'node:test';
import { assert, assertEquals } from '@std/assert';

import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { hasErrors } from '../../../src/core/error.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { PassRunner } from '../../../src/passes/index.ts';

const run = (bytes: Uint8Array, args: number[]): string[] => {
  const f = new WebAssembly.Instance(new WebAssembly.Module(bytes as BufferSource)).exports[
    'f'
  ] as (n: number) => number;
  return args.map((a) => String(f(a)));
};

// Each: the merge after `$b` is reached ONLY through the `br_on_*`; the value
// read there was set just before it, and the fallthrough sets another.
const CASES: { name: string; wat: string }[] = [
  {
    name: 'br_on_null',
    wat: `(module
      (func (export "f") (param i32) (result i32) (local $x i32)
        (block $b
          (local.set $x (i32.const 2))
          (drop (br_on_null $b
            (if (result i31ref) (local.get 0)
              (then (ref.i31 (i32.const 0))) (else (ref.null i31)))))
          (local.set $x (i32.const 5))
          (return (local.get $x)))
        (local.get $x)))`,
  },
  {
    name: 'br_on_non_null',
    wat: `(module
      (func (export "f") (param i32) (result i32) (local $x i32)
        (drop (block $b (result (ref i31))
          (local.set $x (i32.const 2))
          (br_on_non_null $b
            (if (result i31ref) (local.get 0)
              (then (ref.null i31)) (else (ref.i31 (i32.const 0)))))
          (local.set $x (i32.const 5))
          (return (local.get $x))))
        (local.get $x)))`,
  },
  {
    name: 'br_on_cast',
    wat: `(module
      (func (export "f") (param i32) (result i32) (local $x i32)
        (drop (block $b (result (ref i31))
          (local.set $x (i32.const 2))
          (drop (br_on_cast $b anyref (ref i31)
            (if (result anyref) (local.get 0)
              (then (ref.null any)) (else (ref.i31 (i32.const 0))))))
          (local.set $x (i32.const 5))
          (return (local.get $x))))
        (local.get $x)))`,
  },
];

describe('cfg: a br_on_* is an edge to its target', () => {
  for (const { name, wat } of CASES) {
    for (const level of [1, 2, 3] as const) {
      it(`${name} at -O${level}`, () => {
        const r = wat2wasm(wat, { textForm: false });
        assert(!hasErrors(r.errors), JSON.stringify(r.errors));
        const want = run(r.binary, [0, 1]);
        assertEquals(new Set(want).size, 2, 'the fixture discriminates: both paths are taken');
        const m = readForPasses(r.binary);
        new PassRunner(m, { optimizeLevel: level, shrinkLevel: 0 })
          .addDefaultOptimizationPasses().run();
        assertEquals(run(writeWasm(m), [0, 1]), want);
      });
    }
  }
});
