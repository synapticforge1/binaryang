// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module binaryen-ts/tests/binary/typed_ref_test
 *
 * Regression tests for UP-7 — concrete typed references (`(ref $T)` /
 * `(ref null $T)`) through the whole pipeline.
 *
 * Every value-type position used to be `ValType`, a flat string enum with no
 * room for a heap type. `RefType` existed, but only inside `FuncTypeDef` and on
 * expression `type` fields, so anything declared — a local, a global, a table
 * element, a function parameter or result, a tag payload — was widened to
 * `ValType.AnyRef` on the way in.
 *
 * That was reported as a missing-feature gap ("widen five `ModuleBuilder`
 * signatures"). It was actually a third wrong-bytes bug: a local declared
 * `(ref null 0)` decoded to `anyref`, so re-encoding a GC module produced one
 * engines reject —
 * "array.fill[0] expected type (ref null 0), found local.get of type anyref".
 * A bare `parseWasm` → `encodeWasm`, no passes involved.
 *
 * It also forced a second, quieter failure: two func heap types differing ONLY
 * in their concrete heap types were indistinguishable after the collapse, so
 * `gcFuncTypeIndex` could not pick between them and threw "ambiguous GC
 * function type". Fixing UP-7 deleted that error path — the match is exact now.
 *
 * @license MIT
 */

import { assert, assertEquals } from '@std/assert';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { makeI32Const, makeRefNull } from '../../../src/ir/expressions.ts';
import { ModuleBuilder } from '../../../src/ir/module.ts';
import { ValType } from '../../../src/ir/types.ts';
import { isRefType, type RefType } from '../../../src/ir/gc-types.ts';
import { readWat } from '../../../src/tools/read-wat.ts';
import { varIndex } from '../../../src/ir/ir.ts';
import { test } from 'node:test';

/**
 * Hand-built GC module with a `(ref null 0)` LOCAL:
 *
 * ```wat
 * (type $a (array (mut i32)))  (type $f (func (result i32)))
 * (func (export "read") (result i32) (local (ref null $a))
 *   (local.set 0 (array.new $a (i32.const 0) (i32.const 3)))
 *   (array.fill $a (local.get 0) (i32.const 0) (i32.const 7) (i32.const 3))
 *   (array.get $a (local.get 0) (i32.const 2)))
 * ```
 *
 * `array.fill` requires `(ref null 0)` exactly — `anyref` is a supertype and is
 * rejected — so this fixture fails the moment the local's type is widened.
 */
const TYPED_REF_LOCAL_MODULE = new Uint8Array([
  0x00,
  0x61,
  0x73,
  0x6d,
  0x01,
  0x00,
  0x00,
  0x00,
  0x01,
  0x08,
  0x02,
  0x5e,
  0x7f,
  0x01,
  0x60,
  0x00,
  0x01,
  0x7f,
  0x03,
  0x02,
  0x01,
  0x01,
  0x07,
  0x08,
  0x01,
  0x04,
  0x72,
  0x65,
  0x61,
  0x64,
  0x00,
  0x00,
  0x0a,
  0x22,
  0x01,
  0x20,
  0x01,
  0x01,
  0x63,
  0x00, //                       locals: 1 x (ref null 0)
  0x41,
  0x00,
  0x41,
  0x03,
  0xfb,
  0x06,
  0x00, //     array.new 0
  0x21,
  0x00, //                                   local.set 0
  0x20,
  0x00,
  0x41,
  0x00,
  0x41,
  0x07,
  0x41,
  0x03,
  0xfb,
  0x10,
  0x00, // array.fill 0
  0x20,
  0x00,
  0x41,
  0x02,
  0xfb,
  0x0b,
  0x00, //     array.get 0
  0x0b,
]);

async function runRead(bytes: Uint8Array): Promise<number> {
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  const { instance } = await WebAssembly.instantiate(buf, {});
  return (instance.exports['read'] as () => number)();
}

/** The local-declaration type bytes of the single function body. */
function localDeclBytes(bytes: Uint8Array): number[] {
  let i = 8;
  while (i < bytes.length) {
    const id = bytes[i++];
    let size = 0, shift = 0, b: number;
    do {
      b = bytes[i++];
      size |= (b & 0x7f) << shift;
      shift += 7;
    } while (b & 0x80);
    if (id === 10) {
      // code section: vec count, body size, then the local groups
      let j = i;
      j++; // vec count (1)
      while (bytes[j] & 0x80) j++;
      j++; // body size
      while (bytes[j] & 0x80) j++;
      j++; // group count
      const count = bytes[j++];
      // one group: count, then the value type
      return [count, bytes[j], bytes[j + 1]];
    }
    i += size;
  }
  return [];
}

test('typed-ref local: the fixture runs', async () => {
  assertEquals(await runRead(TYPED_REF_LOCAL_MODULE), 7);
});

test('typed-ref local: survives a bare parse-encode round-trip', async () => {
  const out = writeWasm(readForPasses(TYPED_REF_LOCAL_MODULE));
  // 0x63 = (ref null ht), 0x00 = heap type index 0. Widening it to anyref
  // (0x6e) is the UP-7 bug and makes the module invalid.
  assertEquals(localDeclBytes(out), [1, 0x63, 0x00]);
  assertEquals(await runRead(out), 7);
});

test('typed-ref local: the parser records a RefType, not AnyRef', () => {
  const mod = readForPasses(TYPED_REF_LOCAL_MODULE);
  const local = mod.functions[0].locals[0];
  assert(
    isRefType(local.type),
    `local decoded as ${JSON.stringify(local.type)}, expected a RefType`,
  );
  const rt = local.type as RefType;
  assertEquals(rt.heapType, varIndex(0));
  assertEquals(rt.nullable, true);
});

test('typed-ref: ModuleBuilder accepts a concrete ref for a local and a global', async () => {
  const m = new ModuleBuilder();
  const t = m.addType({
    name: '',
    kind: 'array',
    field: { name: '', type: ValType.I32, mutable: true },
  });
  m.addType({ name: '', kind: 'func', sig: { params: [], results: [ValType.I32] } });
  const arrRef: RefType = { heapType: varIndex(t), nullable: true };

  m.addGlobal('$g', arrRef, true, makeRefNull(arrRef));
  m.addFunction('read', [], [ValType.I32], makeI32Const(5), [{ type: arrRef }]);
  m.addExport('read', 'read');

  const bytes = writeWasm(m.build());
  assertEquals(await runRead(bytes), 5);

  const parsed = readForPasses(bytes);
  assert(isRefType(parsed.globals[0].type), 'global lost its concrete ref type');
  assert(isRefType(parsed.functions[0].locals[0].type), 'local lost its concrete ref type');
});

test('typed-ref: two func types differing only in heap type are no longer ambiguous', () => {
  // Before UP-7 both signatures collapsed to `(anyref) -> ()`, so
  // `gcFuncTypeIndex` found two matches and threw "ambiguous GC function type".
  const m = new ModuleBuilder();
  const a = m.addType({
    name: '',
    kind: 'array',
    field: { name: '', type: ValType.I32, mutable: true },
  });
  const b = m.addType({
    name: '',
    kind: 'array',
    field: { name: '', type: ValType.I64, mutable: true },
  });
  const refA: RefType = { heapType: varIndex(a), nullable: true };
  const refB: RefType = { heapType: varIndex(b), nullable: true };

  const fa = m.addType({ name: '', kind: 'func', sig: { params: [refA], results: [] } });
  const fb = m.addType({ name: '', kind: 'func', sig: { params: [refB], results: [] } });
  assert(fa !== fb);

  m.addFunction('takesA', [refA], [], makeI32Const(0));
  m.addFunction('takesB', [refB], [], makeI32Const(0));

  // Encoding resolves each function against its OWN heap type; no throw, and
  // the two must land on different type indices.
  const bytes = writeWasm(m.build());
  const parsed = readForPasses(bytes);
  assertEquals(parsed.functions.length, 2);

  const p0 = parsed.functions[0].sig.params[0];
  const p1 = parsed.functions[1].sig.params[0];
  assert(isRefType(p0) && isRefType(p1), 'params lost their concrete ref types');
  assertEquals((p0 as RefType).heapType, varIndex(a));
  assertEquals((p1 as RefType).heapType, varIndex(b));
});

test('WAT: (ref null $t) parses to a real RefType, not anyref', () => {
  const mod = readWat(`
    (module
      (type $a (array (mut i32)))
      (type $f (func (result i32)))
      (func (export "read") (result i32) (local $r (ref null $a))
        (i32.const 5)))
  `);
  const local = mod.functions[0].locals[0];
  assert(isRefType(local.type), `WAT local decoded as ${JSON.stringify(local.type)}`);
  assertEquals((local.type as RefType).heapType, varIndex(0));
  assertEquals((local.type as RefType).nullable, true);
});

test('WAT: (ref $t) is non-nullable', () => {
  const mod = readWat(`
    (module
      (type $a (array (mut i32)))
      (type $f (func (param (ref $a))))
      (func (export "f") (param (ref $a)) (nop)))
  `);
  const p = mod.functions[0].sig.params[0];
  assert(isRefType(p), `WAT param decoded as ${JSON.stringify(p)}`);
  assertEquals((p as RefType).nullable, false);
});

test('typed-ref local.get carries the concrete type into the IR', () => {
  const mod = readForPasses(TYPED_REF_LOCAL_MODULE);
  let seen: unknown = null;
  const walk = (e: unknown): void => {
    if (seen || !e || typeof e !== 'object') return;
    const node = e as Record<string, unknown>;
    if (node['kind'] === 'local.get') {
      seen = node['type'];
      return;
    }
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) v.forEach(walk);
      else walk(v);
    }
  };
  walk(mod.functions[0].body);
  assert(seen !== null, 'no local.get found');
  assert(isRefType(seen), `local.get typed ${JSON.stringify(seen)}, expected a RefType`);
});

test('makeLocalGet on an out-of-range local index fails loudly', () => {
  // Previously `locals[idx]?.type ?? ValType.I32` silently typed it i32.
  const bad = Uint8Array.from(TYPED_REF_LOCAL_MODULE);
  // rewrite the first `local.get 0` operand (0x20 0x00) to index 9
  for (let i = 0; i < bad.length - 1; i++) {
    if (bad[i] === 0x20 && bad[i + 1] === 0x00) {
      bad[i + 1] = 0x09;
      break;
    }
  }
  let threw = false;
  try {
    readForPasses(bad);
  } catch (e) {
    threw = true;
    // The VALIDATOR's words since open-work 13 (hardening pass 1): the typing
    // step that finds no such local hands the failure to the validator, which
    // says where. (It was the typing step's "no local", and before 1.6.0
    // binaryen-ts's decoder's "out of range".)
    assert(
      (e as Error).message.includes('local variable out of range'),
      `unexpected error: ${(e as Error).message}`,
    );
  }
  assert(threw, 'an out-of-range local index was accepted');
});
