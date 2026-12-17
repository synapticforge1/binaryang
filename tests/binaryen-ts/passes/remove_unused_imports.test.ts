// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// RemoveUnusedModuleElements, open-work 31 step 26: an imported function nothing references goes,
// as upstream's pass removes it; every kind of reference keeps one. Each module RUNS before and
// after the pass alone, with an import object that supplies every original import.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { wasm2wat } from '../../../src/tools/wasm2wat.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { wasmValidate } from '../../../src/tools/wasm-validate.ts';
import { allFeatures } from '../../../src/core/feature.ts';

function rume(wat: string) {
  const before = wat2wasm(wat, { textForm: false }).binary;
  const m = readForPasses(before);
  new PassRunner(m, {}).add('RemoveUnusedModuleElements').run();
  const out = writeWasm(m);
  expect(wasmValidate(out, { features: allFeatures() }).errors.map((e) => e.message)).toEqual([]);
  return { before, after: out, text: wasm2wat(out).text };
}

/** Runs `f` with imports that log their calls; the log and the result. */
async function run(bytes: Uint8Array): Promise<string> {
  const log: string[] = [];
  const env = {
    unused: () => log.push('unused'),
    called: (x: number) => {
      log.push(`called ${x}`);
      return x * 2;
    },
    tabled: (x: number) => {
      log.push(`tabled ${x}`);
      return x + 100;
    },
    started: () => log.push('started'),
    exported: () => 7,
  };
  const { instance } = await WebAssembly.instantiate(bytes as BufferSource, { env });
  const f = (instance.exports as Record<string, unknown>)['f'] as (x: number) => number;
  return `${f(3)} ${log.join(',')}`;
}

describe('an imported function nothing references', () => {
  it('goes; the imports a call, a table, the start function and an export reach stay', async () => {
    const { before, after, text } = rume(`(module
      (import "env" "unused" (func $unused))
      (import "env" "called" (func $called (param i32) (result i32)))
      (import "env" "tabled" (func $tabled (param i32) (result i32)))
      (import "env" "started" (func $started))
      (import "env" "exported" (func $exported (result i32)))
      (type $t (func (param i32) (result i32)))
      (table 1 funcref) (elem (i32.const 0) $tabled)
      (start $started)
      (export "g" (func $exported))
      (func (export "f") (param i32) (result i32)
        (i32.add (call $called (local.get 0)) (call_indirect (type $t) (local.get 0) (i32.const 0)))))`);
    expect(text).not.toContain('"unused"');
    for (const name of ['called', 'tabled', 'started', 'exported']) {
      expect(text).toContain(`"${name}"`);
    }
    expect(await run(after)).toBe(await run(before));
  });

  it('NOT one a ref.func names', async () => {
    const { before, after, text } = rume(`(module
      (import "env" "called" (func $called (param i32) (result i32)))
      (type $t (func (param i32) (result i32)))
      (elem declare func $called)
      (func (export "f") (param i32) (result i32)
        (call_ref $t (local.get 0) (ref.func $called))))`);
    expect(text).toContain('"called"');
    expect(await run(after)).toBe(await run(before));
  });
});
