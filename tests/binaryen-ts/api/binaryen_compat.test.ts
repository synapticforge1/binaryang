// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module binaryen-ts/tests/api/binaryen_compat_test
 *
 * Tests for the npm:binaryen compatibility facade. Verifies the namespace
 * surface (readBinary, Features, setShrinkLevel, ...) and Module instance
 * methods (optimize, emitBinary, getExportByIndex, ...) behave like the
 * upstream binaryen.js bindings.
 *
 * @license MIT
 */

import { assert, assertEquals, assertNotEquals, assertThrows } from '@std/assert';
import * as binaryen from '../../../src/compat/binaryen-compat.ts';
import { ValType } from '../../../src/ir/types.ts';
import { type CallIndirectExpr, ExpressionKind } from '../../../src/ir/expressions.ts';
import { varName } from '../../../src/ir/ir.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { test } from 'node:test';

// ---------------------------------------------------------------------------
// Fixture: same ADD_MODULE used by encoder tests — a tiny module with one
// exported `add(i32, i32) -> i32` function: `(local.get 0) (local.get 1) i32.add`.
// ---------------------------------------------------------------------------

const ADD_MODULE = new Uint8Array([
  0x00,
  0x61,
  0x73,
  0x6d,
  0x01,
  0x00,
  0x00,
  0x00, // wasm header
  0x01,
  0x07,
  0x01,
  0x60,
  0x02,
  0x7f,
  0x7f,
  0x01,
  0x7f, // type section
  0x03,
  0x02,
  0x01,
  0x00, // function section
  0x07,
  0x07,
  0x01,
  0x03,
  0x61,
  0x64,
  0x64,
  0x00,
  0x00, // export "add"
  0x0a,
  0x09,
  0x01,
  0x07,
  0x00,
  0x20,
  0x00,
  0x20,
  0x01,
  0x6a,
  0x0b, // code
]);

// ---------------------------------------------------------------------------
// Type ID constants
// ---------------------------------------------------------------------------

test('type ID constants match upstream binaryen.js values', () => {
  assertEquals(binaryen.none, 0);
  assertEquals(binaryen.i32, 2);
  assertEquals(binaryen.i64, 3);
  assertEquals(binaryen.f32, 4);
  assertEquals(binaryen.f64, 5);
  assertEquals(binaryen.v128, 6);
  // binaryen.js 132's own values, measured 2026-10-28 (open-work 52 (a)): this test's name said
  // "upstream" while it pinned 7 and 8, the facade's old numbering.
  assertEquals(binaryen.funcref, 18);
  assertEquals(binaryen.externref, 10);
  assertEquals(binaryen.anyref, 34);
  assertEquals(binaryen.eqref, 42);
  assertEquals(binaryen.i31ref, 50);
  assertEquals(binaryen.structref, 58);
  assertEquals(binaryen.arrayref, 66);
  assertEquals(binaryen.stringref, 82);
  assertEquals(binaryen.nullref, 90);
  assertEquals(binaryen.nullexternref, 98);
  assertEquals(binaryen.nullfuncref, 106);
  assertEquals(binaryen.auto, -1);
});

test('external kind constants match upstream binaryen.js values', () => {
  assertEquals(binaryen.ExternalFunction, 0);
  assertEquals(binaryen.ExternalTable, 1);
  assertEquals(binaryen.ExternalMemory, 2);
  assertEquals(binaryen.ExternalGlobal, 3);
  assertEquals(binaryen.ExternalTag, 4);
});

test('Features match upstream binaryen.js 132, bit for bit', () => {
  // Measured 2026-10-28 (open-work 52 (a)): All was 0x7fffffff here, and five flags sat at other
  // bits. Every value below is binaryen.js 132's.
  const want: Record<string, number> = {
    MVP: 0,
    Atomics: 1,
    MutableGlobals: 2,
    NontrappingFPToInt: 4,
    SIMD128: 8,
    BulkMemory: 16,
    SignExt: 32,
    ExceptionHandling: 64,
    TailCall: 128,
    ReferenceTypes: 256,
    Multivalue: 512,
    GC: 1024,
    Memory64: 2048,
    RelaxedSIMD: 4096,
    ExtendedConst: 8192,
    Strings: 16384,
    MultiMemory: 32768,
    StackSwitching: 65536,
    SharedEverything: 131072,
    FP16: 262144,
    BulkMemoryOpt: 524288,
    CallIndirectOverlong: 1048576,
    AcquireReleaseAtomics: 4194304,
    CustomPageSizes: 8388608,
    WideArithmetic: 33554432,
    CompactImports: 67108864,
    RelaxedAtomics: 134217728,
    All: 268435455,
  };
  assertEquals({ ...binaryen.Features }, want);
});

// ---------------------------------------------------------------------------
// Global setters / getters
// ---------------------------------------------------------------------------

test('setShrinkLevel / setOptimizeLevel / setDebugInfo round-trip', () => {
  binaryen.setShrinkLevel(2);
  assertEquals(binaryen.getShrinkLevel(), 2);
  binaryen.setOptimizeLevel(3);
  assertEquals(binaryen.getOptimizeLevel(), 3);
  binaryen.setDebugInfo(true);
  assertEquals(binaryen.getDebugInfo(), true);

  // reset for other tests
  binaryen.setShrinkLevel(0);
  binaryen.setOptimizeLevel(2);
  binaryen.setDebugInfo(false);
});

// ---------------------------------------------------------------------------
// readBinary + emitBinary round-trip
// ---------------------------------------------------------------------------

test('readBinary -> emitBinary preserves a parseable module', () => {
  const mod = binaryen.readBinary(ADD_MODULE);
  const out = mod.emitBinary();

  // Re-parse the output to confirm it's a valid wasm module.
  const reparsed = binaryen.readBinary(out);
  assertEquals(reparsed.getNumExports(), 1);
  const exp = binaryen.getExportInfo(reparsed.getExportByIndex(0));
  assertEquals(exp.kind, binaryen.ExternalFunction);
  assertEquals(exp.name, 'add');
});

// ---------------------------------------------------------------------------
// Inspection: getNumExports / getExportByIndex / getExportInfo
// ---------------------------------------------------------------------------

test('getNumExports + getExportByIndex + getExportInfo', () => {
  const mod = binaryen.readBinary(ADD_MODULE);
  assertEquals(mod.getNumExports(), 1);

  const exp = binaryen.getExportInfo(mod.getExportByIndex(0));
  assertEquals(exp.kind, binaryen.ExternalFunction);
  assertEquals(exp.name, 'add');

  assertThrows(
    () => mod.getExportByIndex(99),
    RangeError,
    'out of range',
  );
});

test('getExportInfo: each export kind reports its upstream External* id', () => {
  // S6 step 5 item 6 (M2e): the IR's kind IS the id now, so the facade passes it
  // through; a function export alone could not tell a pass-through from a constant.
  const mod = new binaryen.Module();
  mod.addMemoryExport('m', 'm');
  mod.addGlobalExport('g', 'g');
  mod.addTableExport('t', 't');
  const kinds = [0, 1, 2].map((i) => binaryen.getExportInfo(mod.getExportByIndex(i)).kind);
  assertEquals(kinds, [binaryen.ExternalMemory, binaryen.ExternalGlobal, binaryen.ExternalTable]);
});

// ---------------------------------------------------------------------------
// Inspection: getFunction / getFunctionInfo / expandType
// ---------------------------------------------------------------------------

test('getFunction + getFunctionInfo + expandType for `add(i32,i32)->i32`', () => {
  const mod = binaryen.readBinary(ADD_MODULE);
  const exp = binaryen.getExportInfo(mod.getExportByIndex(0));
  const func = mod.getFunction(exp.value);
  if (!func) throw new Error(`function ${exp.value} not found`);

  const info = binaryen.getFunctionInfo(func);
  assertEquals(binaryen.expandType(info.params), [binaryen.i32, binaryen.i32]);
  assertEquals(binaryen.expandType(info.results), [binaryen.i32]);
  // No extra vars beyond the two parameters.
  assertEquals(info.vars.length, 0);
});

// C7 (wasmtk § 20): `params` / `results` are each ONE packed type, as binaryen.js@132
// returns them — they were arrays (`[]`, `[2]`), so `results === binaryen.none` took
// the wrong branch. Only a tuple stays an array (the facade has no type interner).
test('getFunctionInfo packs params and results as binaryen.js does', () => {
  const mod = binaryen.readBinary(
    new Uint8Array(
      wat2wasm(`(module
      (func $void)
      (func $one (param i64) (result i32) (i32.const 1))
      (func $two (param i32 f64) (result i32 i64) (i32.const 1) (i64.const 2)))`).binary,
    ),
  );
  const info = (name: string) => {
    const f = mod.getFunction(name);
    if (!f) throw new Error(`function ${name} not found`);
    return binaryen.getFunctionInfo(f);
  };
  assertEquals(info('$void').params, binaryen.none);
  assertEquals(info('$void').results, binaryen.none); // the comparison binaryen.js code makes
  assertEquals(info('$one').params, binaryen.i64);
  assertEquals(info('$one').results, binaryen.i32);
  assertEquals(binaryen.expandType(info('$two').params), [binaryen.i32, binaryen.f64]);
  assertEquals(binaryen.expandType(info('$two').results), [binaryen.i32, binaryen.i64]);
});

test('a reference to a defined FUNCTION type is reported as funcref, a struct as anyref', () => {
  // 🔧 Every `(ref null $T)` was `anyref`, a func ref too (security review round 4, R1-3).
  const mod = binaryen.readBinary(
    new Uint8Array(
      wat2wasm(`(module (type $f (func)) (type $s (struct))
      (func $g (param (ref null $f) (ref null $s) externref)))`).binary,
    ),
  );
  const f = mod.getFunction('$g');
  if (!f) throw new Error('function $g not found');
  assertEquals(binaryen.expandType(binaryen.getFunctionInfo(f).params), [
    binaryen.funcref,
    binaryen.anyref,
    binaryen.externref,
  ]);
});

test('a handle taken before a pass renumbers the types still reports its params right', () => {
  // the review of round 4's batch 1: the handle kept the OLD types array
  const mod = binaryen.readBinary(
    new Uint8Array(
      wat2wasm(`(module (type $u (struct (field i32))) (type $f (func)) (type $s (struct))
      (func $g (param (ref null $f) (ref null $s))))`).binary,
    ),
  );
  const g = mod.getFunction('$g');
  if (!g) throw new Error('function $g not found');
  const want = [binaryen.funcref, binaryen.anyref];
  assertEquals(binaryen.expandType(binaryen.getFunctionInfo(g).params), want);
  mod.runPasses(['remove-unused-types']); // drops $u: every index shifts
  assertEquals(binaryen.expandType(binaryen.getFunctionInfo(g).params), want);
});

test('readBinary validates only when asked: upstream reads an invalid module, { validate: true } refuses it', () => {
  // round 4, R1-4: off by default, as upstream; `i64.const` returned as an i32 is invalid
  const invalid = new Uint8Array(
    wat2wasm('(module (func (export "f") (result i32) (i64.const 1)))').binary,
  );
  assertEquals(typeof binaryen.readBinary(invalid).emitBinary, 'function'); // read, as upstream
  let said = 'accepted';
  try {
    binaryen.readBinary(invalid, { validate: true });
  } catch (e) {
    said = (e as Error).message;
  }
  assert(/type mismatch|expected|i32|i64/.test(said) && said !== 'accepted', said);
  assertEquals(typeof binaryen.readBinary(ADD_MODULE, { validate: true }).emitBinary, 'function');
});

test('getFunction returns null for missing name', () => {
  const mod = binaryen.readBinary(ADD_MODULE);
  assertEquals(mod.getFunction('nope'), null);
});

test('expandType accepts both packed and array inputs', () => {
  assertEquals(binaryen.expandType(binaryen.i32), [binaryen.i32]);
  assertEquals(
    binaryen.expandType([binaryen.i32, binaryen.i64]),
    [binaryen.i32, binaryen.i64],
  );
});

test('expandType(none) is an empty list (arity 0), not [none]', () => {
  // Upstream `expandType` is arity-driven, so a void function's results expand
  // to []. The previous `[typeId]` fallback returned [none], rendering one
  // spurious result.
  assertEquals(binaryen.expandType(binaryen.none), []);
});

test('an unrecognized type id throws instead of being silently dropped from a signature', () => {
  // 999 is not a valid wasm type id. It used to be silently filtered out of the
  // param list, producing a 1-param function instead of erroring — a
  // signature-corruption footgun.
  const mod = new binaryen.Module();
  assertThrows(
    () =>
      mod.addFunction(
        'f',
        binaryen.createType([binaryen.i32, 999]),
        binaryen.none,
        [],
        mod.i32.const(0),
      ),
    TypeError,
    'unrecognized wasm type id 999',
  );
});

test('getFunctionInfo reports module/base as "" for a defined function and includes type', () => {
  const mod = binaryen.readBinary(ADD_MODULE);
  const exp = binaryen.getExportInfo(mod.getExportByIndex(0));
  const func = mod.getFunction(exp.value);
  if (!func) throw new Error(`function ${exp.value} not found`);
  const info = binaryen.getFunctionInfo(func);
  // Upstream uses "" (UTF8ToString of an empty C string), not null.
  assertEquals(info.module, '');
  assertEquals(info.base, '');
  // `type` is present (the packed result type — single i32 here), not undefined.
  assertEquals(info.type, binaryen.i32);
});

// ---------------------------------------------------------------------------
// setFeatures (informational)
// ---------------------------------------------------------------------------

test('setFeatures updates the features field, and getFeatures reads it', () => {
  const mod = binaryen.readBinary(ADD_MODULE);
  // Default is MVP (0), as binaryen.js 132's getFeatures() for a new module (open-work 52 (a);
  // it was All here).
  assertEquals(mod.features, binaryen.Features.MVP);
  assertEquals(mod.getFeatures(), 0);
  mod.setFeatures(binaryen.Features.All);
  assertEquals(mod.getFeatures(), binaryen.Features.All);
});

// ---------------------------------------------------------------------------
// optimize() actually runs the pipeline
// ---------------------------------------------------------------------------

test('optimize() at -Oz produces a valid, possibly smaller wasm', () => {
  const mod = binaryen.readBinary(ADD_MODULE);
  binaryen.setShrinkLevel(2);
  binaryen.setOptimizeLevel(2);
  mod.optimize();
  binaryen.setShrinkLevel(0); // reset

  const out = mod.emitBinary();
  // Re-parse to verify validity.
  const reparsed = binaryen.readBinary(out);
  assertEquals(reparsed.getNumExports(), 1);
  // For this tiny module size shouldn't grow.
  if (out.length > ADD_MODULE.length) {
    throw new Error(
      `optimized output (${out.length} B) larger than input (${ADD_MODULE.length} B)`,
    );
  }
});

test('optimize() does not throw on a module with no functions', () => {
  // Minimal empty module — wasm header only.
  const EMPTY = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const mod = binaryen.readBinary(EMPTY);
  mod.optimize();
  const out = mod.emitBinary();
  assertNotEquals(out.length, 0);
});

// ---------------------------------------------------------------------------
// Programmatic construction — new binaryen.Module() + low-level factories
// ---------------------------------------------------------------------------

test('new Module() returns an empty, emittable module', () => {
  const mod = new binaryen.Module();
  assertEquals(mod.getNumExports(), 0);
  const bytes = mod.emitBinary();
  // Wasm header at minimum.
  assertEquals(bytes[0], 0x00);
  assertEquals(bytes[1], 0x61);
  assertEquals(bytes[2], 0x73);
  assertEquals(bytes[3], 0x6d);
});

test('createType packs as upstream binaryen.js does', () => {
  assertEquals(binaryen.createType([]), binaryen.none);
  assertEquals(binaryen.createType([binaryen.i32]), binaryen.i32);
  assertEquals(binaryen.createType([binaryen.i32, binaryen.i64]), [binaryen.i32, binaryen.i64]);
});

test('ExpressionId constants match upstream binaryen.js values', () => {
  assertEquals(binaryen.BlockId, 1);
  assertEquals(binaryen.IfId, 2);
  assertEquals(binaryen.LoopId, 3);
  assertEquals(binaryen.CallId, 6);
  assertEquals(binaryen.LocalGetId, 8);
  assertEquals(binaryen.ConstId, 14);
  assertEquals(binaryen.NopId, 22);
  assertEquals(binaryen.UnreachableId, 23);
});

test('programmatic add(i32,i32)->i32 builds, emits, re-parses', () => {
  const mod = new binaryen.Module();
  mod.addFunction(
    'add',
    binaryen.createType([binaryen.i32, binaryen.i32]),
    binaryen.i32,
    [],
    mod.i32.add(
      mod.local.get(0, binaryen.i32),
      mod.local.get(1, binaryen.i32),
    ),
  );
  mod.addFunctionExport('add', 'add');

  const bytes = mod.emitBinary();
  const reparsed = binaryen.readBinary(bytes);
  assertEquals(reparsed.getNumExports(), 1);

  const exp = binaryen.getExportInfo(reparsed.getExportByIndex(0));
  assertEquals(exp.kind, binaryen.ExternalFunction);
  assertEquals(exp.name, 'add');

  const fn = reparsed.getFunction(exp.value);
  if (!fn) throw new Error('missing function after round-trip');
  const info = binaryen.getFunctionInfo(fn);
  assertEquals(binaryen.expandType(info.params), [binaryen.i32, binaryen.i32]);
  assertEquals(binaryen.expandType(info.results), [binaryen.i32]);
});

test('i32 / i64 / f32 / f64 namespaces produce correct expression types', () => {
  const mod = new binaryen.Module();
  const i32Add = mod.i32.add(mod.i32.const(1), mod.i32.const(2));
  assertEquals(i32Add.kind, 'binary');
  const i64Mul = mod.i64.mul(mod.i64.const(3n), mod.i64.const(4n));
  assertEquals(i64Mul.kind, 'binary');
  const f32Div = mod.f32.div(mod.f32.const(1.5), mod.f32.const(0.5));
  assertEquals(f32Div.kind, 'binary');
  const f64Sqrt = mod.f64.sqrt(mod.f64.const(4.0));
  assertEquals(f64Sqrt.kind, 'unary');
});

// CL19 (owner, 2026-11-05: "the clean way"; 3.0.0): binaryen.js before 132 took
// `i64.const(low, high)`; 132 aborts on a second argument, and so do we — dropping it built
// the wrong constant silently.
test('i64.const refuses the old (low, high) form, as binaryen.js 132 does', () => {
  const mod = new binaryen.Module();
  // A JavaScript caller, which no type stops.
  const untyped = mod.i64.const as unknown as (low: number, high: number) => unknown;
  assertThrows(
    () => untyped.call(mod.i64, 1, 2),
    Error,
    'i64.const now takes a single argument (which can be a bigint)',
  );
  // One argument still works, a number or a bigint.
  assertEquals(mod.i64.const(5).kind, 'const');
  assertEquals(mod.i64.const(2n ** 40n).kind, 'const');
  // A TypeScript caller is refused at compile time: the assertion is that this IS an error.
  // @ts-expect-error — `high?: never`
  assertThrows(() => mod.i64.const(1, 2));
});

test('local.get with non-i32 type respects the type ID', () => {
  const mod = new binaryen.Module();
  const lg = mod.local.get(0, binaryen.f64);
  assertEquals(lg.kind, 'local.get');
  assertEquals(lg.type, ValType.F64);
});

test('control flow factories return well-formed nodes', () => {
  const mod = new binaryen.Module();
  const blk = mod.block('$L', [mod.nop(), mod.unreachable()]);
  assertEquals(blk.kind, 'block');
  // Upstream's API types a construct from its contents; the IR's constructs
  // DECLARE, so these factories take the declaration from the contents — a
  // value when one is yielded, `none` otherwise, never `unreachable`
  // (S6 step 5 item 5 (3)).
  assertEquals(blk.type, 'none');
  assertEquals(mod.block(null, [mod.nop(), mod.i32.const(1)]).type, ValType.I32);

  const cond = mod.i32.eqz(mod.i32.const(0));
  const ifExpr = mod.if(cond, mod.i32.const(1), mod.i32.const(2));
  assertEquals(ifExpr.kind, 'if');
  assertEquals(ifExpr.type, ValType.I32);
  assertEquals(mod.if(cond, mod.unreachable(), mod.i32.const(2)).type, ValType.I32);
  assertEquals(mod.if(cond, mod.unreachable(), mod.unreachable()).type, 'none');
  assertEquals(mod.if(cond, mod.nop()).type, 'none');

  const loop = mod.loop('$top', mod.br('$top'));
  assertEquals(loop.kind, 'loop');
  assertEquals(loop.type, 'none');

  const ret = mod.return(mod.i32.const(7));
  assertEquals(ret.kind, 'return');

  const sel = mod.select(mod.i32.const(1), mod.i32.const(10), mod.i32.const(20));
  assertEquals(sel.kind, 'select');
});

test('addGlobal + setMemory + addFunctionImport survive round-trip', () => {
  const mod = new binaryen.Module();

  mod.addFunctionImport(
    'host_log',
    'env',
    'log',
    binaryen.createType([binaryen.i32]),
    binaryen.none,
  );
  mod.addGlobal('counter', binaryen.i32, true, mod.i32.const(0));
  mod.setMemory(1, -1, 'memory');

  mod.addFunction(
    'tick',
    binaryen.none,
    binaryen.i32,
    [],
    mod.block(
      null,
      [
        mod.global.set(
          'counter',
          mod.i32.add(mod.global.get('counter', binaryen.i32), mod.i32.const(1)),
        ),
        mod.global.get('counter', binaryen.i32),
      ],
      binaryen.i32,
    ),
  );
  mod.addFunctionExport('tick', 'tick');

  const bytes = mod.emitBinary();
  const reparsed = binaryen.readBinary(bytes);
  // Memory export + function export = 2 exports.
  assertEquals(reparsed.getNumExports(), 2);
});

// ---------------------------------------------------------------------------
// Upstream-signature parity: call_indirect (table first) + setMemory segments
// ---------------------------------------------------------------------------

test('compat: Module.call_indirect takes table as the FIRST argument (upstream order)', () => {
  // Upstream is `call_indirect(table, target, operands, params, results)`. The
  // previous signature put `table` last, so an upstream-style call bound the
  // table string into the `target` slot and shifted everything else.
  const mod = new binaryen.Module();
  const target = mod.i32.const(0);
  const ci = mod.call_indirect(
    '0',
    target,
    [],
    binaryen.none,
    binaryen.none,
  ) as CallIndirectExpr;
  assertEquals(ci.table, varName('0'));
  assertEquals(ci.callee.kind, ExpressionKind.Const); // not the bare "0" string
});

test('compat: Module.setMemory installs data segments without binding them to `shared`', () => {
  // `segments` is the 4th positional arg (upstream order). The previous
  // signature omitted it, so a positional segments array landed on `shared`
  // (marking the memory shared) and the data was silently dropped.
  const mod = new binaryen.Module();
  mod.setMemory(1, 1, null, [
    { offset: mod.i32.const(0), data: new Uint8Array([1, 2, 3]) },
  ]);
  assertEquals(mod._inner.memories[0].limits.isShared, false);
  // And `shared` itself still reaches the record (M2g).
  const shared = new binaryen.Module();
  shared.setMemory(1, 1, null, [], true);
  assertEquals(shared._inner.memories[0].limits.isShared, true);
  assertEquals(mod._inner.dataSegments.length, 1);
  assertEquals(Array.from(mod._inner.dataSegments[0].data), [1, 2, 3]);
});

// ---------------------------------------------------------------------------
// runPasses
// ---------------------------------------------------------------------------

test('Module.runPasses runs an explicit pass list', () => {
  const mod = binaryen.readBinary(ADD_MODULE);
  mod.runPasses(['DCE', 'Vacuum']);
  const out = mod.emitBinary();
  const reparsed = binaryen.readBinary(out);
  assertEquals(reparsed.getNumExports(), 1);
});

test('Module.runPasses throws on unknown pass names', () => {
  const mod = binaryen.readBinary(ADD_MODULE);
  assertThrows(
    () => mod.runPasses(['NoSuchPassExists']),
    Error,
    'Unknown pass',
  );
});

test('validate() and dispose() exist for upstream parity', () => {
  const mod = new binaryen.Module();
  assertEquals(mod.validate(), 1);
  mod.dispose();
});

test('validate() answers 0 for an invalid module, as upstream', () => {
  // 🔧 It was a stub returning 1 for ANY module: ported binaryen.js code that
  // rejects on `validate() === 0` got a silent pass (wasmtk, 2026-09-28).
  assertEquals(binaryen.readBinary(ADD_MODULE).validate(), 1, 'a valid module');
  const mod = new binaryen.Module();
  // An `i64` body in a function that returns `i32`.
  mod.addFunction('f', binaryen.none, binaryen.i32, [], mod.i64.const(1));
  const errors: string[] = [];
  const log = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.join(' '));
  try {
    assertEquals(mod.validate(), 0);
  } finally {
    console.error = log;
  }
  assert(errors.some((e) => e.includes('type mismatch')), `the reason is printed: ${errors}`);
});
