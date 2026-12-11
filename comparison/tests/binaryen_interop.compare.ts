// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module comparison/tests/binaryen_interop
 *
 * (Was `tests/binaryen-ts/interop/binaryen_interop.test.ts` until 1.7.0, when
 * the bridge left the product for the comparison suite.)
 *
 * Tests for the Phase 0 binaryen.js in-process bridge.
 *
 * binaryen.js itself is not installed in CI (only comparison/package.json
 * installs it, and CI never runs this suite), so these tests pass a hand-written mock factory
 * via {@link BinaryenInterop.create}'s `binaryen` option. The mock satisfies
 * the same interface the real binaryen.js exposes, so all bridge-side logic
 * (parse → optimize → emit → dispose lifecycle, pass-list routing, level
 * shorthand parsing, options validation, error surfaces) is exercised.
 *
 * Two LIVE tests against the real binaryen follow the mocks. They are not
 * disabled — they run whenever the package resolves and skip when it does not.
 * They were env-gated once, which meant never, and they were failing.
 *
 * @license MIT
 */

import { test } from 'node:test';
import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import {
  BinaryenInterop,
  type BinaryenJsLib,
  type BinaryenWrappedModule,
} from '../interop/binaryen-js.ts';

// ---------------------------------------------------------------------------
// Mock binaryen.js
// ---------------------------------------------------------------------------

interface MockEvent {
  type:
    | 'parseText'
    | 'readBinary'
    | 'setOptimizeLevel'
    | 'setShrinkLevel'
    | 'optimize'
    | 'runPasses'
    | 'emitText'
    | 'emitBinary'
    | 'validate'
    | 'dispose';
  payload?: unknown;
}

interface MockLib extends BinaryenJsLib {
  events: MockEvent[];
  optimizeLevel: number;
  shrinkLevel: number;
}

function makeMockBinaryen(): MockLib {
  const events: MockEvent[] = [];
  const lib = {
    optimizeLevel: 0,
    shrinkLevel: 0,
    events,
    parseText(text: string): BinaryenWrappedModule {
      events.push({ type: 'parseText', payload: text });
      return makeMockModule(events);
    },
    readBinary(data: Uint8Array): BinaryenWrappedModule {
      events.push({ type: 'readBinary', payload: data });
      return makeMockModule(events);
    },
    setOptimizeLevel(level: number): void {
      events.push({ type: 'setOptimizeLevel', payload: level });
      lib.optimizeLevel = level;
    },
    setShrinkLevel(level: number): void {
      events.push({ type: 'setShrinkLevel', payload: level });
      lib.shrinkLevel = level;
    },
    getOptimizeLevel(): number {
      return lib.optimizeLevel;
    },
    getShrinkLevel(): number {
      return lib.shrinkLevel;
    },
  } as MockLib;
  return lib;
}

function makeMockModule(events: MockEvent[]): BinaryenWrappedModule {
  return {
    emitText(): string {
      events.push({ type: 'emitText' });
      return '(module (;optimized;))';
    },
    emitBinary(): Uint8Array {
      events.push({ type: 'emitBinary' });
      // 8-byte WASM header is enough to assert binary shape.
      return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    },
    optimize(): void {
      events.push({ type: 'optimize' });
    },
    runPasses(passes: string[]): void {
      events.push({ type: 'runPasses', payload: passes });
    },
    validate(): number {
      events.push({ type: 'validate' });
      return 1;
    },
    dispose(): void {
      events.push({ type: 'dispose' });
    },
  };
}

// ---------------------------------------------------------------------------
// create()
// ---------------------------------------------------------------------------

test('BinaryenInterop.create — accepts pre-loaded binaryen instance', async () => {
  const mock = makeMockBinaryen();
  const interop = await BinaryenInterop.create({ binaryen: mock });
  assertEquals(interop.binaryen, mock);
});

test('BinaryenInterop.create — rejects invalid pre-loaded binaryen', async () => {
  await assertRejects(
    () => BinaryenInterop.create({ binaryen: {} as unknown as BinaryenJsLib }),
    Error,
    'does not match the binaryen.js API',
  );
});

test('BinaryenInterop.create — surfaces import failure with hint', async () => {
  await assertRejects(
    () =>
      BinaryenInterop.create({
        binaryenJsPath: './this-path-definitely-does-not-exist.js',
      }),
    Error,
    'failed to import binaryen.js',
  );
});

// ---------------------------------------------------------------------------
// optimizeWat — pass-list and level routing
// ---------------------------------------------------------------------------

test('optimizeWat — runs default pipeline when no passes given', async () => {
  const mock = makeMockBinaryen();
  const interop = await BinaryenInterop.create({ binaryen: mock });
  const out = interop.optimizeWat('(module)');
  // Default is optimizeLevel=2, shrinkLevel=0, then ref.optimize() then emitText.
  assertEquals(out, '(module (;optimized;))');
  const types = mock.events.map((e) => e.type);
  assertEquals(types, [
    'parseText',
    'setOptimizeLevel',
    'setShrinkLevel',
    'optimize',
    'emitText',
    'dispose',
  ]);
  assertEquals(mock.optimizeLevel, 2);
  assertEquals(mock.shrinkLevel, 0);
});

test('optimizeWat — explicit pass list bypasses default optimize()', async () => {
  const mock = makeMockBinaryen();
  const interop = await BinaryenInterop.create({ binaryen: mock });
  interop.optimizeWat('(module)', { passes: ['vacuum', 'dce'] });
  const types = mock.events.map((e) => e.type);
  assert(types.includes('runPasses'));
  assertEquals(types.includes('optimize'), false);
  // The passes payload survived the call.
  const runPassesEvent = mock.events.find((e) => e.type === 'runPasses');
  assertEquals(runPassesEvent?.payload, ['vacuum', 'dce']);
});

test("optimizeWat — '-Oz' shorthand maps to optimizeLevel=2, shrinkLevel=2", async () => {
  const mock = makeMockBinaryen();
  const interop = await BinaryenInterop.create({ binaryen: mock });
  interop.optimizeWat('(module)', '-Oz');
  assertEquals(mock.optimizeLevel, 2);
  assertEquals(mock.shrinkLevel, 2);
});

test("optimizeWat — '-Os' shorthand maps to optimizeLevel=2, shrinkLevel=1", async () => {
  const mock = makeMockBinaryen();
  const interop = await BinaryenInterop.create({ binaryen: mock });
  interop.optimizeWat('(module)', '-Os');
  assertEquals(mock.optimizeLevel, 2);
  assertEquals(mock.shrinkLevel, 1);
});

test("optimizeWat — '-O3' shorthand maps to optimizeLevel=3, shrinkLevel=0", async () => {
  const mock = makeMockBinaryen();
  const interop = await BinaryenInterop.create({ binaryen: mock });
  interop.optimizeWat('(module)', '-O3');
  assertEquals(mock.optimizeLevel, 3);
  assertEquals(mock.shrinkLevel, 0);
});

test('optimizeWat — unknown shorthand throws', async () => {
  const mock = makeMockBinaryen();
  const interop = await BinaryenInterop.create({ binaryen: mock });
  assertThrows(
    () => interop.optimizeWat('(module)', '-Owat'),
    Error,
    'Unknown optimization shorthand',
  );
});

test('optimizeWat — dispose runs even when emitText throws', async () => {
  const mock = makeMockBinaryen();
  // Substitute the next parseText result with a module whose emitText throws.
  const original = mock.parseText;
  mock.parseText = (text: string) => {
    const ref = original.call(mock, text);
    return {
      ...ref,
      emitText: () => {
        throw new Error('boom');
      },
    };
  };
  const interop = await BinaryenInterop.create({ binaryen: mock });
  assertThrows(() => interop.optimizeWat('(module)'), Error, 'boom');
  assertEquals(mock.events.some((e) => e.type === 'dispose'), true);
});

// ---------------------------------------------------------------------------
// optimizeBinary
// ---------------------------------------------------------------------------

test('optimizeBinary — round-trips through readBinary + optimize + emitBinary', async () => {
  const mock = makeMockBinaryen();
  const interop = await BinaryenInterop.create({ binaryen: mock });
  const input = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const out = interop.optimizeBinary(input);
  // Mock returns the same 8-byte header.
  assertEquals(out, input);
  const types = mock.events.map((e) => e.type);
  assertEquals(types, [
    'readBinary',
    'setOptimizeLevel',
    'setShrinkLevel',
    'optimize',
    'emitBinary',
    'dispose',
  ]);
});

test('optimizeBinary — honors explicit passes', async () => {
  const mock = makeMockBinaryen();
  const interop = await BinaryenInterop.create({ binaryen: mock });
  interop.optimizeBinary(new Uint8Array([0]), { passes: ['dce'] });
  const types = mock.events.map((e) => e.type);
  assert(types.includes('runPasses'));
  assertEquals(types.includes('optimize'), false);
});

// ---------------------------------------------------------------------------
// Live integration — against the real npm:binaryen
//
// 🔧 This was gated on `BINARYEN_LIVE=1` and therefore never ran. Enabled, it
// FAILED: the fixture was written in LINEAR form, and the lockfile then pinned
// binaryen **116**, whose OLD s-expression parser reads folded form only —
// `parseText` hits `[parse exception: expected list]`, Emscripten calls
// `Fatal:` and aborts the process with exit(1), which Deno's exit sanitizer
// reported (when Deno ran this suite, until 2026-10-28), and the set exit code then
// failed the NEXT live test for free.
//
// The pin is **132** now (comparison/package.json; the `wasm-opt` on PATH, and the vendored upstream),
// whose new parser reads both forms — so this fixture would pass either way.
// It stays FOLDED deliberately: what is under test is `BinaryenInterop`, not
// which WAT dialect a given binaryen build accepts, and folded is the form
// every version takes.
//
// It runs whenever binaryen can be loaded, and skips when it cannot — the
// same rule the corpus round-trip uses, and for the same reason: a permanently
// skipped test is a test nobody runs.
// ---------------------------------------------------------------------------

/**
 * The binaryen this test loads: comparison/package.json's `binaryen`, pinned to **132**
 * (with 116 beside it as `binaryen-116`, for the scripts).
 *
 * It was `npm:binaryen@132` until 2026-10-28, spelled with its version because an unversioned
 * `npm:binaryen` is how this test came to run against 116 while every other tool here was 132.
 * Bun and Node resolve no `npm:` specifier, so the version now lives in the package's manifest
 * and lockfile: one fact in one place. One constant, used for the availability probe and both
 * live cases.
 */
const BINARYEN = 'binaryen';

/** Whether binaryen resolves here (`bun install` in comparison/ puts it there). */
async function binaryenAvailable(): Promise<boolean> {
  try {
    await import(BINARYEN);
    return true;
  } catch {
    return false;
  }
}
const noBinaryen = !(await binaryenAvailable());

test('BinaryenInterop.create — live npm:binaryen end-to-end', { skip: noBinaryen }, async () => {
  const interop = await BinaryenInterop.create({ binaryenJsPath: BINARYEN });
  // FOLDED: every binaryen parser takes it. See the note above.
  const watIn = '(module (func (export "f") (result i32) (i32.const 42)))';
  const watOut = interop.optimizeWat(watIn, '-Oz');
  assert(watOut.length > 0);
  assert(watOut.includes('i32.const'), watOut);
  // It really went through binaryen: the output is binaryen's own printing,
  // which names the type and hoists the export.
  assert(watOut.includes('(type'), watOut);
});

test(
  'BinaryenInterop — a binary round-trips through live binaryen',
  { skip: noBinaryen },
  async () => {
    const interop = await BinaryenInterop.create({ binaryenJsPath: BINARYEN });
    // `(module (func (export "f") (result i32) (i32.const 42)))`, assembled.
    const wat = '(module (func (export "f") (result i32) (i32.const 42)))';
    const bytes = interop.optimizeBinary(
      interop.binaryen.parseText(wat).emitBinary(),
      { optimizeLevel: 2 },
    );
    assert(bytes.length > 8, 'got bytes back');
    assertEquals([...bytes.subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d], 'still a wasm binary');
    assert(WebAssembly.validate(bytes as BufferSource), 'and it validates');
  },
);
