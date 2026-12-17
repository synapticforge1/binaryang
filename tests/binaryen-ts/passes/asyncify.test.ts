// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module binaryen-ts/tests/passes/asyncify_test
 *
 * Stage 1 tests for the Asyncify pass: option parsing and the runtime-support
 * synthesis (the 2 globals + 5 exported control functions). These pin the ABI
 * shape that TinyGo depends on, cross-checked against `wasm-opt --asyncify`
 * (Binaryen v130): the globals `__asyncify_state` / `__asyncify_data`, the
 * State values 0/1/2, the data-struct offsets 0/4, the `gt_u` stack-overflow
 * check, and the export names/order.
 *
 * @license MIT
 */

import { assert, assertEquals, assertThrows } from '@std/assert';

import {
  BinaryOp,
  ExpressionKind,
  type GlobalSetExpr,
  type IfExpr,
  makeRegion,
} from '../../../src/ir/expressions.ts';
import {
  limitsOf,
  noAsWrittenMetadata,
  type WasmFunction,
  type WasmModule,
} from '../../../src/ir/module.ts';
import { ValType } from '../../../src/ir/types.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import {
  analyzeModule,
  ASYNCIFY_DATA,
  ASYNCIFY_GET_STATE,
  ASYNCIFY_START_REWIND,
  ASYNCIFY_START_UNWIND,
  ASYNCIFY_STATE,
  ASYNCIFY_STOP_REWIND,
  ASYNCIFY_STOP_UNWIND,
  AsyncifyPass,
  parseAsyncifyOptions,
  resolveAsyncifyImports,
  State,
} from '../../../src/passes/asyncify.ts';
import { readWat } from '../../../src/tools/read-wat.ts';
import type { PassOptions } from '../../../src/passes/pass.ts';
import { type Var, varIndex, varName } from '../../../src/ir/ir.ts';
import { region, soleInstr } from '../region_helpers.ts';
import { walkExpression } from '../../../src/ir/walk.ts';
import { ExternalKind } from '../../../src/core/binary.ts';
import { test } from 'node:test';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A minimal module: memory + an import + one exported function that calls it. */
function moduleWithImport(): WasmModule {
  return {
    functions: [{
      name: '$foo',
      sig: { params: [ValType.I32], results: [ValType.I32] },
      locals: [{ type: ValType.I32 }],
      // A function body is a region (it was an unnamed block here, behind an `as any`, until
      // 2026-10-13); the region takes the block's contents.
      body: makeRegion([
        { kind: ExpressionKind.Call, type: 'none', func: varName('$sleep'), operands: [] },
        { kind: ExpressionKind.LocalGet, type: ValType.I32, var: varIndex(0) },
      ], ValType.I32),
    }],
    globals: [],
    memories: [{ name: '$mem', limits: limitsOf(1) }],
    tables: [],
    tags: [],
    elements: [],
    dataSegments: [],
    imports: [{
      module: 'env',
      field: 'sleep',
      kind: ExternalKind.Func,
      func: { name: '$sleep', sig: { params: [], results: [] }, locals: [], body: makeRegion([]) },
    }],
    exports: [{ name: 'foo', var: varName('$foo'), kind: ExternalKind.Func }],
    types: [],
    hasDataCountSection: false,
    hasNameSection: false,
    name: '',
    ...noAsWrittenMetadata(),
  };
}

function funcByName(m: WasmModule, name: string): WasmFunction | undefined {
  return m.functions.find((f) => f.name === name);
}

// ---------------------------------------------------------------------------
// Option parsing
// ---------------------------------------------------------------------------

test('parseAsyncifyOptions — reads the upstream flag surface', () => {
  const opts = parseAsyncifyOptions({
    'asyncify-imports': 'env.sleep,wasi_snapshot_preview1.*',
    'asyncify-ignore-indirect': '',
    'asyncify-onlylist': 'a,b, c',
    'asyncify-memory': 'mymem',
  });
  assertEquals(opts.imports, ['env.sleep', 'wasi_snapshot_preview1.*']);
  assert(opts.ignoreIndirect);
  assert(!opts.ignoreImports);
  assertEquals(opts.onlyList, ['a', 'b', 'c']);
  assertEquals(opts.memory, 'mymem');
});

test('parseAsyncifyOptions — accepts the Asyncify@ prefixed form', () => {
  const opts = parseAsyncifyOptions({ 'Asyncify@asyncify-ignore-imports': '' });
  assert(opts.ignoreImports);
});

test('parseAsyncifyOptions — accepts legacy blacklist/whitelist/relocatable aliases', () => {
  const opts = parseAsyncifyOptions({
    'asyncify-blacklist': '$x',
    'asyncify-relocatable': '',
  });
  assertEquals(opts.removeList, ['$x']);
  assert(opts.importGlobals);
  assertEquals(parseAsyncifyOptions({ 'asyncify-whitelist': '$y' }).onlyList, ['$y']);
});

test('parseAsyncifyOptions — splits list payloads on newlines as well as commas', () => {
  const opts = parseAsyncifyOptions({ 'asyncify-onlylist': '$a\n$b,\n $c ' });
  assertEquals(opts.onlyList, ['$a', '$b', '$c']);
});

// ---------------------------------------------------------------------------
// Runtime-support synthesis (ABI shape)
// ---------------------------------------------------------------------------

// M8a1: a node's `align` is in BYTES. Asyncify built its stack and data accesses
// with the EXPONENT 2; converting it to 4 is invisible to validation (2 bytes is
// a legal alignment too), so the value itself is pinned — a mutant setting it
// back to 2 survived every other test.
test('Asyncify — every load and store it builds is 4-byte aligned, in bytes', () => {
  const m = moduleWithImport();
  new AsyncifyPass().run(m, {
    optimizeLevel: 2,
    shrinkLevel: 0,
    debugInfo: false,
    closedWorld: false,
    passArgs: {},
    partialInliningIfs: 0,
  });
  const aligns: number[] = [];
  for (const f of m.functions) {
    walkExpression(f.body, (e) => {
      if (e.kind === ExpressionKind.Load || e.kind === ExpressionKind.Store) {
        aligns.push((e as { align: number }).align);
      }
    });
  }
  assert(aligns.length > 0, 'the pass built no memory accesses to check');
  assertEquals([...new Set(aligns)], [4]);
});

test('Asyncify Stage 1 — adds the 2 globals with the ABI shape', () => {
  const m = moduleWithImport();
  new AsyncifyPass().run(m, {
    optimizeLevel: 2,
    shrinkLevel: 0,
    debugInfo: false,
    closedWorld: false,
    passArgs: {},
    partialInliningIfs: 0,
  });

  for (const name of [ASYNCIFY_STATE, ASYNCIFY_DATA]) {
    const g = m.globals.find((x) => x.name === name);
    assert(g, `missing global ${name}`);
    assertEquals(g!.type, ValType.I32);
    assertEquals(g!.mutable, true);
    assertEquals(g!.init!.children.map((e) => e.kind), [ExpressionKind.Const]);
  }
});

test('Asyncify Stage 1 — adds & exports the 5 control functions in order', () => {
  const m = moduleWithImport();
  new AsyncifyPass().run(m, {
    optimizeLevel: 2,
    shrinkLevel: 0,
    debugInfo: false,
    closedWorld: false,
    passArgs: {},
    partialInliningIfs: 0,
  });

  // Exports: original `foo` preserved + the 5 control functions, in upstream order.
  const exportNames = m.exports.filter((e) => e.kind === ExternalKind.Func).map((e) => e.name);
  assertEquals(exportNames, [
    'foo',
    ASYNCIFY_START_UNWIND,
    ASYNCIFY_STOP_UNWIND,
    ASYNCIFY_START_REWIND,
    ASYNCIFY_STOP_REWIND,
    ASYNCIFY_GET_STATE,
  ]);

  // Signatures.
  assertEquals(funcByName(m, `$${ASYNCIFY_START_UNWIND}`)!.sig.params, [ValType.I32]);
  assertEquals(funcByName(m, `$${ASYNCIFY_START_UNWIND}`)!.sig.results, []);
  assertEquals(funcByName(m, `$${ASYNCIFY_START_REWIND}`)!.sig.params, [ValType.I32]);
  assertEquals(funcByName(m, `$${ASYNCIFY_STOP_UNWIND}`)!.sig.params, []);
  assertEquals(funcByName(m, `$${ASYNCIFY_GET_STATE}`)!.sig.results, [ValType.I32]);
});

test('Asyncify Stage 1 — synthesizes a memory for a memoryless module (result validates)', () => {
  // The control functions (and instrumented code) load/store the coroutine stack
  // from linear memory. A module reaching the pass without one must still produce
  // valid wasm — asyncify ensures a memory exists (matching MemoryUtils::ensureExists).
  const m = moduleWithImport();
  m.memories = [];
  new AsyncifyPass().run(m, {
    optimizeLevel: 2,
    shrinkLevel: 0,
    debugInfo: false,
    closedWorld: false,
    passArgs: {},
    partialInliningIfs: 0,
  });
  assertEquals(m.memories.length, 1, 'asyncify must add a memory when none exists');
  const bytes = writeWasm(m);
  assert(
    WebAssembly.validate(bytes as BufferSource),
    'asyncified memoryless module must validate (loads/stores need a memory)',
  );
});

test('Asyncify Stage 1 — import-globals imports the two globals instead of defining them', () => {
  const m = moduleWithImport();
  new AsyncifyPass().run(m, {
    optimizeLevel: 2,
    shrinkLevel: 0,
    debugInfo: false,
    closedWorld: false,
    passArgs: { 'asyncify-import-globals': '' },
    partialInliningIfs: 0,
  });
  // The two globals are imported from env, not defined locally.
  assert(!m.globals.some((g) => g.name === ASYNCIFY_STATE), 'state global must not be defined');
  assert(!m.globals.some((g) => g.name === ASYNCIFY_DATA), 'data global must not be defined');
  const importedGlobals = m.imports
    .filter((i) => i.kind === ExternalKind.Global)
    .map((i) => i.global.name)
    .sort();
  assertEquals(importedGlobals, [ASYNCIFY_DATA, ASYNCIFY_STATE].sort());
  assert(
    WebAssembly.validate(writeWasm(m) as BufferSource),
    'import-globals module must still validate',
  );
});

test('Asyncify — in-wasm asyncify.* import mode: imports removed, control fns internal, validates', async () => {
  // Mimics TinyGo's goroutine shape: the scheduler imports asyncify.* and calls
  // them internally; `wasm-opt --asyncify` (and now this pass) removes those
  // imports and wires the calls to the synthesized control functions.
  const wat = `(module
    (import "asyncify" "start_unwind" (func $su (param i32)))
    (import "asyncify" "stop_unwind" (func $stu))
    (import "asyncify" "start_rewind" (func $sr (param i32)))
    (import "asyncify" "stop_rewind" (func $str))
    (memory 1)
    (global $buf (mut i32) (i32.const 16))
    (func $park (call $su (global.get $buf)))
    (func $worker (result i32) (call $park) (i32.const 42))
    (func $main (export "main") (result i32) (call $worker)))`;
  const { readWat } = await import('../../../src/tools/read-wat.ts');
  const m = readWat(wat);
  new AsyncifyPass().run(m, {
    optimizeLevel: 2,
    shrinkLevel: 0,
    debugInfo: false,
    closedWorld: false,
    passArgs: {},
    partialInliningIfs: 0,
  });

  // All asyncify.* imports are gone.
  assert(
    !m.imports.some((i) => i.kind === ExternalKind.Func && i.module === 'asyncify'),
    'asyncify.* imports must be removed',
  );
  // The control functions exist internally, keyed by internal name.
  const fnNames = new Set(m.functions.map((f) => f.name));
  assert(fnNames.has('$' + ASYNCIFY_START_UNWIND), 'control fn start_unwind must be defined');
  assert(fnNames.has('$' + ASYNCIFY_STOP_REWIND), 'control fn stop_rewind must be defined');
  // Import mode → the control functions are NOT exported (module drives itself).
  const exportNames = new Set(
    m.exports.filter((e) => e.kind === ExternalKind.Func).map((e) => e.name),
  );
  assert(!exportNames.has(ASYNCIFY_START_UNWIND), 'import mode must not export the control fns');
  assert(exportNames.has('main'), "the module's own export is preserved");
  // The transformed module validates.
  assert(
    WebAssembly.validate(writeWasm(m) as BufferSource),
    'asyncified import-mode module must validate',
  );
});

// wasmtk, 2026-10-13: Asyncify threw `Flatten: unresolved call target "$asyncify_stop_unwind"`
// on TinyGo 0.43 output; upstream Binaryen 123 ran it, and its output printed the program's
// `wg-counter: 45`. TinyGo 0.43 added a function that calls `asyncify.stop_unwind` (the resume
// boundary: the BOTTOM-MOST runtime) AND something that can unwind. Upstream's propagation stops
// at the bottom-most runtime (Asyncify.cpp 722-726), so that function is never instrumented; ours
// instrumented it, and flattening it hit the control function, which exists only later.
const BOTTOM_MOST = `(module
  (import "asyncify" "start_unwind" (func $su (param i32)))
  (import "asyncify" "stop_unwind" (func $stu))
  (import "asyncify" "start_rewind" (func $sr (param i32)))
  (import "asyncify" "stop_rewind" (func $str))
  (import "env" "sleep" (func $sleep))
  (memory 1)
  ;; The resume boundary that also reaches a suspend, as TinyGo 0.43's
  ;; \`main.main$1.asyncifysuspendcatch.0.paniccatch\`.
  (func $catch (export "catch") (result i32)
    (call $worker)
    (call $stu)
    (i32.const 7))
  (func $worker (call $sleep))
  (func $plain (export "plain") (call $worker)))`;
const PASS_OPTIONS = (passArgs: Record<string, string>): PassOptions => ({
  optimizeLevel: 2,
  shrinkLevel: 0,
  debugInfo: false,
  closedWorld: false,
  passArgs,
  partialInliningIfs: 0,
});

test('Asyncify — an import named after an Object.prototype key is unidentified, not a host function', () => {
  // 🔧 the field is the input's: "toString" came back as a host function's source text and
  // became an IR name (security review round 4, A1)
  for (const field of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf']) {
    const m = readWat(`(module (import "asyncify" "${field}" (func (param i32))))`);
    assertThrows(
      () => resolveAsyncifyImports(m),
      Error,
      `unidentified asyncify import "asyncify.${field}"`,
    );
  }
});

test('Asyncify — the bottom-most runtime is a propagation barrier (TinyGo 0.43)', () => {
  const m = readWat(BOTTOM_MOST);
  resolveAsyncifyImports(m);
  const { instrumentedFuncs } = analyzeModule(m, parseAsyncifyOptions({}));
  assert(!instrumentedFuncs.has('$catch'), 'a function calling stop_unwind is not instrumented');
  assert(instrumentedFuncs.has('$worker'), 'the suspending function still is');
  assert(instrumentedFuncs.has('$plain'), 'and an ordinary caller of it still is');

  const out = readWat(BOTTOM_MOST);
  new AsyncifyPass().run(out, PASS_OPTIONS({}));
  assert(WebAssembly.validate(writeWasm(out) as BufferSource), 'the asyncified module validates');
});

test('Asyncify — an add-listed bottom-most function is flattened, not a crash', () => {
  // Forced into instrumentation, `$catch` is flattened while its call to the control function
  // `$asyncify_stop_unwind` names a function not yet added; Flatten is given its type.
  const m = readWat(BOTTOM_MOST);
  new AsyncifyPass().run(m, PASS_OPTIONS({ 'asyncify-addlist': '$catch' }));
  assert(WebAssembly.validate(writeWasm(m) as BufferSource), 'the asyncified module validates');
});

test('Asyncify — a list entry is escaped before it is printed (review round 2)', () => {
  // The entry is the caller's text (a CLI `--pass-arg`): a control character in it must reach the
  // terminal escaped, in the warning and in the error alike.
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => void warned.push(a.join(' '));
  try {
    new AsyncifyPass().run(
      readWat(BOTTOM_MOST),
      PASS_OPTIONS({ 'asyncify-addlist': '$no\u001b[2Jsuch' }),
    );
  } finally {
    console.warn = warn;
  }
  assertEquals(warned.length, 1);
  assert(!warned[0]!.includes('\u001b'), `raw ESC in: ${JSON.stringify(warned[0])}`);
  assert(warned[0]!.includes('\\u001b[2J'), 'the ESC is written out');
});

test('Asyncify Stage 1 — rejects multi-memory modules', () => {
  const m = moduleWithImport();
  m.memories.push({ name: '$mem2', limits: limitsOf(1) });
  assertThrows(
    () =>
      new AsyncifyPass().run(m, {
        optimizeLevel: 2,
        shrinkLevel: 0,
        debugInfo: false,
        closedWorld: false,
        passArgs: {},
        partialInliningIfs: 0,
      }),
    Error,
    'multi-memory',
  );
});

// The memory64 refusal reads the memories themselves (M7c): there is no flag
// beside them to set, or to leave stale. A defined 64-bit memory and an
// IMPORTED one are both refused — each is the module's only memory.
for (
  const [label, make] of [
    ['a defined 64-bit memory', (m: WasmModule) => {
      m.memories = [{ name: '$mem', limits: limitsOf(1, null, { is64: true }) }];
    }],
    ['an imported 64-bit memory', (m: WasmModule) => {
      m.memories = [];
      m.imports.push({
        kind: ExternalKind.Memory,
        module: 'env',
        field: 'mem',
        memory: { name: '$mem', limits: limitsOf(1, null, { is64: true }) },
      });
    }],
  ] as const
) {
  test(`Asyncify Stage 1 — rejects ${label}`, () => {
    const m = moduleWithImport();
    make(m);
    assertThrows(
      () =>
        new AsyncifyPass().run(m, {
          optimizeLevel: 2,
          shrinkLevel: 0,
          debugInfo: false,
          closedWorld: false,
          passArgs: {},
          partialInliningIfs: 0,
        }),
      Error,
      'memory64',
    );
  });
}

test('Asyncify Stage 1 — start_unwind body matches the ABI (state=1, data set, gt_u check)', () => {
  const m = moduleWithImport();
  new AsyncifyPass().run(m, {
    optimizeLevel: 2,
    shrinkLevel: 0,
    debugInfo: false,
    closedWorld: false,
    passArgs: {},
    partialInliningIfs: 0,
  });

  // Built as an unnamed block of three; a region takes the block's contents.
  const body = region(funcByName(m, `$${ASYNCIFY_START_UNWIND}`)!.body);
  assertEquals(body.children.length, 3);

  // child 0: global.set $__asyncify_state (i32.const 1)
  const setState = body.children[0] as GlobalSetExpr;
  assertEquals(setState.kind, ExpressionKind.GlobalSet);
  assertEquals(setState.var, varName(ASYNCIFY_STATE));
  assertEquals((setState.value as { value: { value: number } }).value.value, State.Unwinding);

  // child 1: global.set $__asyncify_data (local.get 0)
  const setData = body.children[1] as GlobalSetExpr;
  assertEquals(setData.var, varName(ASYNCIFY_DATA));
  assertEquals(setData.value.kind, ExpressionKind.LocalGet);

  // child 2: if (i32.gt_u (load off 0) (load off 4)) (unreachable)
  const check = body.children[2] as IfExpr;
  assertEquals(check.kind, ExpressionKind.If);
  assertEquals(check.condition.kind, ExpressionKind.Binary);
  assertEquals((check.condition as { opcode: BinaryOp }).opcode, BinaryOp.GtUI32);
  const lhs = (check.condition as { left: { offset: bigint } }).left;
  const rhs = (check.condition as { right: { offset: bigint } }).right;
  assertEquals(lhs.offset, 0n);
  assertEquals(rhs.offset, 4n);
  assertEquals(soleInstr(check.ifTrue).kind, ExpressionKind.Unreachable);
  assertEquals(check.ifFalse, null);
});

test('Asyncify Stage 1 — get_state returns the state global; stop_* reset to 0', () => {
  const m = moduleWithImport();
  new AsyncifyPass().run(m, {
    optimizeLevel: 2,
    shrinkLevel: 0,
    debugInfo: false,
    closedWorld: false,
    passArgs: {},
    partialInliningIfs: 0,
  });

  const getState = soleInstr(funcByName(m, `$${ASYNCIFY_GET_STATE}`)!.body);
  assertEquals(getState.kind, ExpressionKind.GlobalGet);
  assertEquals((getState as { var: Var }).var, varName(ASYNCIFY_STATE));

  const stop = region(funcByName(m, `$${ASYNCIFY_STOP_UNWIND}`)!.body);
  const setState = stop.children[0] as GlobalSetExpr;
  assertEquals((setState.value as { value: { value: number } }).value.value, State.Normal);
});

// ---------------------------------------------------------------------------
// Encode → decode round-trip (validity)
// ---------------------------------------------------------------------------

test('Asyncify Stage 1 — runtime support encodes to valid wasm & round-trips', () => {
  const m = moduleWithImport();
  new AsyncifyPass().run(m, {
    optimizeLevel: 2,
    shrinkLevel: 0,
    debugInfo: false,
    closedWorld: false,
    passArgs: {},
    partialInliningIfs: 0,
  });

  const bytes = writeWasm(m);
  assert(bytes.length > 8);
  assertEquals([...bytes.slice(0, 4)], [0x00, 0x61, 0x73, 0x6d]); // \0asm

  const decoded = readForPasses(bytes);
  // The 2 globals survive (internal names are re-synthesized as $globalN since
  // we emit no name section — assert on count, which was 0 before the pass).
  assertEquals(decoded.globals.length, 2);
  // The 5 control functions survive as host exports (export names ARE preserved).
  const decodedFnExports = decoded.exports.filter((e) => e.kind === ExternalKind.Func).map((e) =>
    e.name
  );
  for (
    const n of [
      ASYNCIFY_START_UNWIND,
      ASYNCIFY_STOP_UNWIND,
      ASYNCIFY_START_REWIND,
      ASYNCIFY_STOP_REWIND,
      ASYNCIFY_GET_STATE,
    ]
  ) {
    assert(decodedFnExports.includes(n), `export ${n} missing after round-trip`);
  }
});
