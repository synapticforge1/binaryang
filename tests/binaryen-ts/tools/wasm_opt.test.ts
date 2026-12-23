// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module binaryen-ts/tests/tools/wasm_opt_test
 *
 * Tests for the Phase 6 native `wasm-opt` pipeline and the RemoveUnusedNames pass.
 *
 * Coverage:
 * - RemoveUnusedNames unit tests (direct IR)
 * - wasmOpt integration: native parse → passes → encode
 * - Optimization levels and explicit pass selection
 * - listPasses registry sanity check
 *
 * @license MIT
 */

import { assert, assertEquals, assertInstanceOf, assertThrows } from '@std/assert';

import {
  asRegion,
  BinaryOp,
  type BlockExpr,
  type Expression,
  ExpressionKind,
  makeBinary,
  makeBlock,
  makeBreak,
  makeI32Const,
  makeLocalGet,
  makeLoop,
  makeNop,
  makeReturn,
  makeUnreachable,
} from '../../../src/ir/expressions.ts';
import {
  ModuleBuilder,
  noAsWrittenMetadata,
  type WasmFunction,
  type WasmModule,
} from '../../../src/ir/module.ts';
import { None, ValType } from '../../../src/ir/types.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { listPasses, PassRunner, resolvePassName } from '../../../src/passes/index.ts';
import { parseArgs, wasmOpt } from '../../../src/tools/wasm-opt.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { varIndex } from '../../../src/ir/ir.ts';
import { region, soleInstr, soleOf } from '../region_helpers.ts';
import { test } from 'node:test';
import * as fsx from '../../test_fs.ts';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function emptyModule(): WasmModule {
  return {
    functions: [],
    globals: [],
    memories: [],
    tables: [],
    tags: [],
    elements: [],
    dataSegments: [],
    imports: [],
    exports: [],
    types: [],
    hasDataCountSection: false,
    hasNameSection: false,
    name: '',
    ...noAsWrittenMetadata(),
  };
}

function makeTestFn(name: string, body: Expression): WasmFunction {
  return { name, sig: { params: [], results: [] }, locals: [], body: asRegion(body) };
}

/** Encode a simple add(i32,i32)->i32 module as a WASM binary. */
function buildAddWasm(): Uint8Array {
  const body = makeBlock(
    [
      makeReturn(
        [makeBinary(
          BinaryOp.AddI32,
          makeLocalGet(varIndex(0), ValType.I32),
          makeLocalGet(varIndex(1), ValType.I32),
        )],
      ),
    ],
    null,
  );
  const mod = new ModuleBuilder()
    .addFunction('add', [ValType.I32, ValType.I32], [ValType.I32], body)
    .addExport('add', 'add')
    .build();
  return writeWasm(mod);
}

/** Encode a module whose body has dead code after unreachable. */
function buildDeadCodeWasm(): Uint8Array {
  const body = makeBlock([
    makeUnreachable(),
    makeNop(), // dead
    makeNop(), // dead
  ]);
  // Exported: since RemoveUnusedModuleElements runs at every -O level (as
  // upstream), an unreferenced function is removed before this can look at it.
  const mod = new ModuleBuilder()
    .addFunction('fn', [], [], body)
    .addExport('fn', 'fn')
    .build();
  return writeWasm(mod);
}

/** Write bytes to a temp .wasm, call fn, clean up. */
async function withTempWasm<T>(
  bytes: Uint8Array,
  fn: (path: string) => Promise<T>,
): Promise<T> {
  const path = await fsx.makeTempFile({ suffix: '.wasm' });
  try {
    await fsx.writeFile(path, bytes);
    return await fn(path);
  } finally {
    await fsx.remove(path).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// listPasses / registry
// ---------------------------------------------------------------------------

test('listPasses includes RemoveUnusedNames', () => {
  const passes = listPasses();
  assert(passes.includes('RemoveUnusedNames'), 'RemoveUnusedNames must be registered');
});

test('listPasses includes all Phase 4-5 passes', () => {
  const passes = listPasses();
  for (
    const expected of [
      'DCE',
      'Vacuum',
      'RemoveUnusedBrs',
      'RemoveUnusedNames',
      'OptimizeInstructions',
      'CoalesceLocals',
      'SimplifyLocals',
      'LocalCSE',
      'RemoveUnusedModuleElements',
      'PickLoadSigns',
      'Inlining',
      'InliningOptimizing',
    ]
  ) {
    assert(passes.includes(expected), `Pass ${expected} must be registered`);
  }
});

// ---------------------------------------------------------------------------
// RemoveUnusedNames — unit tests
// ---------------------------------------------------------------------------

test('RemoveUnusedNames: strips unused block name', () => {
  const mod = emptyModule();
  // A sibling keeps the block from being the body's ONLY instruction: an
  // unnamed block that is, dissolves into the region, and the stripped name
  // could no longer be observed.
  mod.functions.push(
    makeTestFn('f', makeBlock([makeBlock([makeNop()], 'unused_label'), makeNop()])),
  );

  new PassRunner(mod).add('RemoveUnusedNames').run();

  const body = region(mod.functions[0].body).children[0] as BlockExpr;
  assertEquals(body.kind, ExpressionKind.Block);
  assertEquals(body.label, '', 'an unused block label is stripped to the empty label');
});

test('RemoveUnusedNames: keeps block name that is branched to', () => {
  const mod = emptyModule();
  // (block $exit (br $exit))
  const body = makeBlock([makeBreak('exit')], 'exit');
  mod.functions.push(makeTestFn('f', body));

  new PassRunner(mod).add('RemoveUnusedNames').run();

  const newBody = soleOf(mod.functions[0].body, ExpressionKind.Block);
  assertEquals(newBody.label, 'exit', 'used block name must be kept');
});

test('RemoveUnusedNames: replaces unused loop with body', () => {
  const mod = emptyModule();
  // (block (loop $lp (nop)))  — no br targeting $lp
  const nop = makeNop();
  const loop = makeLoop('lp', nop, None);
  const body = makeBlock([loop]);
  mod.functions.push(makeTestFn('f', body));

  new PassRunner(mod).add('RemoveUnusedNames').run();

  const newBody = region(mod.functions[0].body);
  // The loop should have been replaced by its body (nop)
  assertEquals(
    newBody.children[0].kind,
    ExpressionKind.Nop,
    'unused loop should be replaced by its body',
  );
});

test('RemoveUnusedNames: keeps loop with br back-edge', () => {
  const mod = emptyModule();
  // (loop $lp (br $lp))  — has a back-edge
  const br = makeBreak('lp');
  const loop = makeLoop('lp', br, None);
  mod.functions.push(makeTestFn('f', loop));

  new PassRunner(mod).add('RemoveUnusedNames').run();

  // The body should still be a loop (not replaced)
  assertEquals(
    soleInstr(mod.functions[0].body).kind,
    ExpressionKind.Loop,
    'loop with back-edge must not be removed',
  );
});

test('RemoveUnusedNames: strips outer name but keeps inner used name', () => {
  // (block $outer (block $inner (br $inner)))
  const mod = emptyModule();
  const inner = makeBlock([makeBreak('inner')], 'inner');
  const outer = makeBlock([inner], 'outer');
  // The sibling keeps $outer observable once its name is stripped (see above).
  mod.functions.push(makeTestFn('f', makeBlock([outer, makeNop()])));

  new PassRunner(mod).add('RemoveUnusedNames').run();

  const newOuter = region(mod.functions[0].body).children[0] as BlockExpr;
  assertEquals(newOuter.kind, ExpressionKind.Block);
  assertEquals(newOuter.label, '', 'outer unused label should be stripped');
  const newInner = newOuter.children[0] as BlockExpr;
  assertEquals(newInner.label, 'inner', 'inner used name should be kept');
});

// ---------------------------------------------------------------------------
// wasmOpt integration — native path
// ---------------------------------------------------------------------------

test('wasmOpt: native path returns valid WASM magic bytes', async () => {
  const input = buildAddWasm();
  const result = await withTempWasm(input, (path) => wasmOpt(path, { optimizeLevel: 0 }));
  assertInstanceOf(result, Uint8Array);
  assertEquals(result[0], 0x00);
  assertEquals(result[1], 0x61);
  assertEquals(result[2], 0x73);
  assertEquals(result[3], 0x6d);
});

test('wasmOpt: output is re-parseable as valid WASM module', async () => {
  const input = buildAddWasm();
  const result = await withTempWasm(input, (path) => wasmOpt(path, { optimizeLevel: 2 }));
  assertInstanceOf(result, Uint8Array);
  const mod = readForPasses(result as Uint8Array);
  assertEquals(mod.functions.length, 1);
  assertEquals(mod.exports.length, 1);
  assertEquals(mod.exports[0].name, 'add');
});

test('wasmOpt: -O1 applies DCE and removes dead code', async () => {
  const input = buildDeadCodeWasm();
  // Before optimization: body is a region of 3 (unreachable + 2 nops)
  const inputMod = readForPasses(input);
  assertEquals(region(inputMod.functions[0].body).children.length, 3);

  const result = await withTempWasm(input, (path) => wasmOpt(path, { optimizeLevel: 1 }));
  assertInstanceOf(result, Uint8Array);

  const optimized = readForPasses(result as Uint8Array);
  // DCE removes the dead nops → Vacuum collapses the single-child unnamed block.
  // After encode + re-parse (single-expr body → no wrapping block), body is unreachable.
  assertEquals(
    soleInstr(optimized.functions[0].body).kind,
    ExpressionKind.Unreachable,
    'dead nops should be eliminated; body collapses to just unreachable',
  );
});

test('wasmOpt: explicit passes override default pass set', async () => {
  // With only Vacuum specified, DCE-specific logic won't run;
  // function structure should still be present and valid
  const input = buildAddWasm();
  const result = await withTempWasm(input, (path) => wasmOpt(path, { passes: ['Vacuum'] }));
  assertInstanceOf(result, Uint8Array);
  const mod = readForPasses(result as Uint8Array);
  assertEquals(mod.functions.length, 1, 'function should still be present after Vacuum pass');
});

test('wasmOpt: empty module round-trips cleanly', async () => {
  const input = writeWasm({
    functions: [],
    globals: [],
    memories: [],
    tables: [],
    tags: [],
    elements: [],
    dataSegments: [],
    imports: [],
    exports: [],
    types: [],
    hasDataCountSection: false,
    hasNameSection: false,
    name: '',
    ...noAsWrittenMetadata(),
  });
  const result = await withTempWasm(input, (path) => wasmOpt(path, { optimizeLevel: 2 }));
  assertInstanceOf(result, Uint8Array);
  // Minimum valid WASM: 8-byte header
  assert((result as Uint8Array).byteLength >= 8);
});

test('wasmOpt: passArgs are accepted without error', async () => {
  const input = buildAddWasm();
  // passArgs forwarded — no pass currently uses them, but must not throw
  const result = await withTempWasm(input, (path) =>
    wasmOpt(path, {
      optimizeLevel: 1,
      passArgs: { 'inlining@maxSize': '10' },
    }));
  assertInstanceOf(result, Uint8Array);
});

// ---------------------------------------------------------------------------
// parseArgs — CLI flag wiring
// ---------------------------------------------------------------------------

test('parseArgs: --partial-inlining-ifs N sets PassOptions.partialInliningIfs', () => {
  const parsed = parseArgs(['--partial-inlining-ifs', '4', 'input.wasm']);
  assertEquals(parsed.options.partialInliningIfs, 4);
  assertEquals(parsed.input, 'input.wasm');
});

test('parseArgs: -pii N alias sets PassOptions.partialInliningIfs', () => {
  const parsed = parseArgs(['-pii', '8', 'in.wasm', '-o', 'out.wasm']);
  assertEquals(parsed.options.partialInliningIfs, 8);
  assertEquals(parsed.options.output, 'out.wasm');
});

test('parseArgs: --partial-inlining-ifs is NOT misread as a pass name', () => {
  const parsed = parseArgs(['--partial-inlining-ifs', '2', 'in.wasm']);
  assertEquals(parsed.options.partialInliningIfs, 2);
  // The flag is recognized, so it must not also appear in the explicit pass list.
  assertEquals(parsed.options.passes, undefined);
});

test('parseArgs: --partial-inlining-ifs without a count of ifs is refused', () => {
  // It was dropped in silence, and what stood in the count's place read as the next argument.
  for (
    const args of [
      ['in.wasm', '--partial-inlining-ifs'],
      ['--partial-inlining-ifs', '-1', 'in.wasm'],
      ['-pii', 'in.wasm'],
      ['-pii', '1e3', 'in.wasm'],
    ]
  ) {
    assertThrows(() => parseArgs(args), Error, 'count of ifs');
  }
});

test('parseArgs: a name every object has is no option, level or pass', () => {
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assertThrows(() => resolvePassName(name), Error, 'Unknown pass');
    assertThrows(() => parseArgs([`--enable-${name}`, 'in.wasm']), Error);
    assertThrows(() => parseArgs([`-${name}`, 'in.wasm']), Error);
  }
});

test('wasmOpt: -O2 with RemoveUnusedNames strips block names', async () => {
  // Build a module with a named block that has no br targeting it.
  // RemoveUnusedNames will strip the name; the encoder then unpacks the
  // resulting null-named block; the parser re-wraps single-expression bodies
  // without a block node — so the final body is just i32.const(42).
  // Typed i32: a void block around `i32.const 42` is INVALID, which this test
  // fed wasm-opt until it began validating its input (2026-09-29).
  const body = makeBlock(
    [makeI32Const(42)],
    'dead_label',
    ValType.I32,
  );
  // Exported, so RemoveUnusedModuleElements (every -O level) keeps it.
  const mod = new ModuleBuilder()
    .addFunction('fn', [], [ValType.I32], body)
    .addExport('fn', 'fn')
    .build();
  const input = writeWasm(mod);

  const result = await withTempWasm(input, (path) => wasmOpt(path, { optimizeLevel: 2 }));
  assertInstanceOf(result, Uint8Array);

  const optimized = readForPasses(result as Uint8Array);
  const fnBody = soleInstr(optimized.functions[0].body);
  // If RemoveUnusedNames did NOT run, the body would still be a named block after
  // round-trip. When it does run the name is stripped, the encoder unpacks the
  // null-named wrapper, and the parser returns a bare i32.const expression.
  assertEquals(
    fnBody.kind,
    ExpressionKind.Const,
    'dead_label block should have been stripped by RemoveUnusedNames; body simplifies to i32.const',
  );
});

test('parseArgs: trailing -o with no value throws instead of defaulting to output.wasm', () => {
  assertThrows(() => parseArgs(['in.wasm', '-o']), Error, 'requires an output path');
  assertThrows(() => parseArgs(['in.wasm', '-o', '-O2']), Error, 'requires an output path');
  // `-` alone is stdout (2026-09-29: the guard above refused it too).
  assertEquals(parseArgs(['in.wasm', '-S', '-o', '-']).options.output, '-');
});

// ---------------------------------------------------------------------------
// 1.7.0 — hybrid mode left the product; -S is native
// ---------------------------------------------------------------------------

test('parseArgs: --hybrid is refused by name, not read as a pass called "hybrid"', () => {
  assertThrows(() => parseArgs(['in.wasm', '--hybrid']), Error, '--hybrid was removed in 1.7.0');
});

// Open-work 28 part 5 (2026-10-12): a page holding a module's bytes can optimize them, with no
// file system. Bytes in must give exactly what the same module read from a path gives.
test('wasmOpt: BYTES in give the same output as the same module from a path', async () => {
  const input = buildAddWasm();
  for (const optimizeLevel of [0, 2] as const) {
    const fromPath = await withTempWasm(input, (p) => wasmOpt(p, { optimizeLevel }));
    const fromBytes = await wasmOpt(input, { optimizeLevel });
    assertInstanceOf(fromBytes, Uint8Array);
    assertEquals(fromBytes, fromPath, `-O${optimizeLevel}: bytes and path agree`);
  }
});

test('wasmOpt: WAT given as bytes is read as text (no \\0asm magic) and computes the same', async () => {
  const wat = '(module (func (export "add") (param i32 i32) (result i32) ' +
    '(i32.add (local.get 0) (local.get 1))))';
  const out = await wasmOpt(new TextEncoder().encode(wat), { optimizeLevel: 2 });
  assertInstanceOf(out, Uint8Array);
  const add = new WebAssembly.Instance(new WebAssembly.Module(out as BufferSource))
    .exports['add'] as (a: number, b: number) => number;
  assertEquals(add(2, 3), 5);
});

test('wasmOpt -S: the optimized module as text, computing what the bytes compute', async () => {
  const add = (bytes: Uint8Array) =>
    (new WebAssembly.Instance(new WebAssembly.Module(bytes as BufferSource)).exports['add'] as (
      a: number,
      b: number,
    ) => number)(2, 3);
  for (const converge of [false, true]) {
    const input = buildAddWasm();
    const bytes = await withTempWasm(input, (p) => wasmOpt(p, { optimizeLevel: 2, converge }));
    const text = await withTempWasm(
      input,
      (p) => wasmOpt(p, { optimizeLevel: 2, converge, emitText: true }),
    );
    assertInstanceOf(bytes, Uint8Array);
    assertEquals(typeof text, 'string');
    assert((text as string).startsWith('(module'), `converge=${converge}: WAT text`);
    const again = wat2wasm(text as string);
    assertEquals(again.errors.length, 0, `converge=${converge}: the text assembles`);
    assertEquals(add(again.binary), add(bytes as Uint8Array));
    assertEquals(add(again.binary), 5);
  }
});
