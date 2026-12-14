// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// MemoryPacking, open-work 31 step 49: upstream's segment splitting, where the image packing
// refuses (here: a passive segment, or an instruction that names a segment).
//
//   - A passive segment nothing initializes from goes; its `data.drop`s are `nop`s.
//   - A passive segment is split around a long run of zeros: its `memory.init` becomes
//     `memory.init`s of the pieces and a `memory.fill` of the zeros, its `data.drop` drops of the
//     pieces, and a `memory.init` that would now start with a fill checks a drop-state global, so
//     an init after a drop still traps, out of bounds as before.
//   - A `data.drop` of an active segment is a `nop`.
//
// Our trap rules (owner, 2026-12-14: "we want to see the trap"), against upstream's: a segment a
// `memory.init` may trap on stays whole — one with a destination not a constant, or past the
// memory's initial size, or one of an active segment — so the trap and its kind are the original's.
//   - Active segments a later one overwrites lose the overwritten bytes.
//
// Each case RUNS the module before and after the pass alone and compares what `f` returns (or
// traps with) and the memory it leaves.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { wasm2wat } from '../../../src/tools/wasm2wat.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { wasmValidate } from '../../../src/tools/wasm-validate.ts';
import { allFeatures } from '../../../src/core/feature.ts';

function pack(wat: string) {
  const before = wat2wasm(wat, { textForm: false, features: allFeatures() }).binary;
  const m = readForPasses(before);
  new PassRunner(m, {}).add('MemoryPacking').run();
  const out = writeWasm(m);
  expect(wasmValidate(out, { features: allFeatures() }).errors.map((e) => e.message)).toEqual([]);
  return { before, after: out, text: wasm2wat(out).text, m };
}

/** What `f(x)` returns or traps with, and a hash of the memory after it. */
async function observe(bin: Uint8Array, x: number): Promise<string> {
  const { instance } = await WebAssembly.instantiate(bin as BufferSource, {});
  const ex = instance.exports as Record<string, unknown>;
  let r: string;
  try {
    r = String((ex['f'] as (x: number) => unknown)(x));
  } catch (e) {
    r = `trap: ${(e as Error).message}`;
  }
  const mem = new Uint8Array((ex['m'] as WebAssembly.Memory).buffer);
  let h = 0;
  for (let i = 0; i < mem.length; i++) h = (h * 31 + mem[i]! * (i + 1)) >>> 0;
  return `${x} -> ${r}, memory ${h}`;
}

async function same(before: Uint8Array, after: Uint8Array, inputs: number[]) {
  for (const x of inputs) expect(await observe(after, x)).toBe(await observe(before, x));
}

const count = (text: string, s: string) => text.split(s).length - 1;
const zeros = (n: number) => '\\00'.repeat(n);

describe('passive segments', () => {
  it('one nothing initializes from goes, and its data.drop is a nop', async () => {
    const { before, after, text, m } = pack(`(module (memory (export "m") 1)
      (data $used "used")
      (data $unused "unused")
      (func (export "f") (param i32) (result i32)
        (memory.init $used (i32.const 0) (i32.const 0) (i32.const 4))
        (data.drop $unused)
        (i32.load8_u (i32.const 1))))`);
    expect(m.dataSegments.length).toBe(1);
    expect(count(text, 'data.drop')).toBe(0);
    await same(before, after, [0]);
  });

  it('a long run of zeros is filled, not copied, and the pieces are dropped', async () => {
    const { before, after, text, m } = pack(`(module (memory (export "m") 1)
      (data $p "abc${zeros(60)}def")
      (func (export "f") (param i32) (result i32)
        (memory.init $p (i32.const 100) (i32.const 0) (i32.const 66))
        (data.drop $p)
        (i32.load8_u (i32.add (local.get 0) (i32.const 164)))))`);
    expect(m.dataSegments.length).toBe(2);
    expect(count(text, 'memory.fill')).toBe(1);
    expect(count(text, 'data.drop')).toBe(2);
    await same(before, after, [0, 1, 2]);
  });

  it('NOT a segment a memory.init may trap on: a destination not constant, or past the end', async () => {
    for (const dest of ['(local.get 0)', '(i32.const 65500)']) {
      const { before, after, text, m } = pack(`(module (memory (export "m") 1)
        (data $p "abc${zeros(60)}def")
        (func (export "f") (param i32) (result i32)
          (memory.init $p ${dest} (i32.const 0) (i32.const 66))
          (i32.load8_u (i32.const 1))))`);
      expect(m.dataSegments.length).toBe(1);
      expect(count(text, 'memory.fill')).toBe(0);
      await same(before, after, [0, 100, 65536 - 66, 65536 - 65]);
    }
  });

  it('an init that starts in zeros still traps after the segment is dropped', async () => {
    const { before, after, text } = pack(`(module (memory (export "m") 1)
      (data $p "${zeros(60)}xyz")
      (func (export "f") (param i32) (result i32)
        (if (local.get 0) (then (data.drop $p)))
        (memory.init $p (i32.const 8) (i32.const 0) (i32.const 63))
        (i32.load8_u (i32.const 70))))`);
    expect(text).toContain('global.get');
    await same(before, after, [0, 1]);
  });
});

describe('active segments', () => {
  it('its data.drop is a nop; its memory.init stays, and traps as it did', async () => {
    const { before, after, text } = pack(`(module (memory (export "m") 1)
      (data (i32.const 16) "active")
      (data $p "passive")
      (func (export "f") (param i32) (result i32)
        (data.drop 0)
        (memory.init 0 (i32.const 0) (i32.const 0) (local.get 0))
        (memory.init $p (i32.const 32) (i32.const 0) (i32.const 7))
        (i32.load8_u (i32.const 17))))`);
    expect(count(text, 'data.drop')).toBe(0);
    expect(count(text, 'memory.init')).toBe(2);
    await same(before, after, [0, 1]);
  });

  it('what a later segment overwrites is zeroed, then dropped', async () => {
    const { before, after, m } = pack(`(module (memory (export "m") 1)
      (data (i32.const 0) "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
      (data (i32.const 4) "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
      (data $p "p")
      (func (export "f") (param i32) (result i32)
        (memory.init $p (i32.const 100) (i32.const 0) (i32.const 1))
        (i32.load8_u (local.get 0))))`);
    const sizes = m.dataSegments.map((d) => d.data.length);
    expect(sizes).toEqual([4, 36, 1]);
    await same(before, after, [0, 3, 4, 39, 40]);
  });
});
