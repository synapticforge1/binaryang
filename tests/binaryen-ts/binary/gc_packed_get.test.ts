// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module binaryen-ts/tests/binary/gc_packed_get_test
 *
 * Regression tests for UP-1 — `struct.get_u` / `array.get_u` were unencodable,
 * and the non-packed `get` was emitted for packed fields.
 *
 * The GC spec has THREE sub-opcodes per family (`get` / `get_s` / `get_u`), but
 * the encoder chose between two with `signed ? get_s : get`. Two consequences:
 *
 *  1. `signed = false` on a PACKED field emitted the non-packed `get`, which
 *     every engine rejects ("Field 0 of type 0 has type i8. Use struct.get_s or
 *     struct.get_u instead.").
 *  2. Because the binary parser decodes `get_u` to `signed = false`, a VALID
 *     input module using `struct.get_u` came back INVALID from a bare
 *     `parseWasm` to `encodeWasm` round-trip — no passes involved. That is the
 *     WT-2g bare-round-trip-corruption class.
 *
 * The fix derives packedness from the field's declared `StorageType` at encode
 * time, which makes `signed: boolean` sufficient: a packed field admits only
 * `get_s`/`get_u` (selected by `signed`), a non-packed field only `get` (where
 * `signed` is meaningless). No IR or API change.
 *
 * @license MIT
 */

import { assert, assertEquals, assertThrows } from '@std/assert';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { WasmEncodeError, writeWasm } from '../../../src/ir/write-wasm.ts';
import {
  makeArrayGet,
  makeArrayNewFixed,
  makeI32Const,
  makeStructGet,
  makeStructNew,
} from '../../../src/ir/expressions.ts';
import { ModuleBuilder } from '../../../src/ir/module.ts';
import { ValType } from '../../../src/ir/types.ts';
import { Packed, type StorageType } from '../../../src/ir/gc-types.ts';
import { readWat } from '../../../src/tools/read-wat.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { wasmValidate } from '../../../src/tools/wasm-validate.ts';
import { allFeatures } from '../../../src/core/feature.ts';
import { hasErrors } from '../../../src/core/error.ts';
import { varIndex } from '../../../src/ir/ir.ts';
import { test } from 'node:test';

/** A one-field mutable struct holding `value`, read back via struct.get. */
function structModule(storage: StorageType, value: number, signed: boolean): Uint8Array {
  const m = new ModuleBuilder();
  const t = m.addType({
    name: '',
    kind: 'struct',
    fields: [{ name: '', type: storage, mutable: true }],
  });
  m.addType({ name: '', kind: 'func', sig: { params: [], results: [ValType.I32] } });
  m.addFunction(
    'read',
    [],
    [ValType.I32],
    makeStructGet(
      varIndex(t),
      varIndex(0),
      makeStructNew(varIndex(t), [makeI32Const(value)], { heapType: varIndex(t), nullable: false }),
      ValType.I32,
      signed,
    ),
  );
  m.addExport('read', 'read');
  return writeWasm(m.build());
}

/** A one-element mutable array holding `value`, read back via array.get. */
function arrayModule(storage: StorageType, value: number, signed: boolean): Uint8Array {
  const m = new ModuleBuilder();
  const t = m.addType({
    name: '',
    kind: 'array',
    field: { name: '', type: storage, mutable: true },
  });
  m.addType({ name: '', kind: 'func', sig: { params: [], results: [ValType.I32] } });
  m.addFunction(
    'read',
    [],
    [ValType.I32],
    makeArrayGet(
      varIndex(t),
      makeArrayNewFixed(varIndex(t), [makeI32Const(value)], {
        heapType: varIndex(t),
        nullable: false,
      }),
      makeI32Const(0),
      ValType.I32,
      signed,
    ),
  );
  m.addExport('read', 'read');
  return writeWasm(m.build());
}

async function runRead(bytes: Uint8Array): Promise<number> {
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  const { instance } = await WebAssembly.instantiate(buf, {});
  return (instance.exports['read'] as () => number)();
}

/** Sub-opcode of the first 0xfb instruction matching one of `candidates`. */
function firstSubop(bytes: Uint8Array, candidates: number[]): number {
  for (let i = 0; i < bytes.length - 1; i++) {
    if (bytes[i] === 0xfb && candidates.includes(bytes[i + 1])) return bytes[i + 1];
  }
  return -1;
}

const STRUCT_GETS = [0x02, 0x03, 0x04];
const ARRAY_GETS = [0x0b, 0x0c, 0x0d];

test('packed struct field: signed=false encodes struct.get_u and zero-extends', async () => {
  const bytes = structModule(Packed.I8, 200, false);
  assertEquals(firstSubop(bytes, STRUCT_GETS), 0x04);
  assertEquals(await runRead(bytes), 200);
});

test('packed struct field: signed=true encodes struct.get_s and sign-extends', async () => {
  const bytes = structModule(Packed.I8, 200, true);
  assertEquals(firstSubop(bytes, STRUCT_GETS), 0x03);
  assertEquals(await runRead(bytes), -56);
});

test('non-packed struct field encodes the plain struct.get', async () => {
  const bytes = structModule(ValType.I32, 200, false);
  assertEquals(firstSubop(bytes, STRUCT_GETS), 0x02);
  assertEquals(await runRead(bytes), 200);
});

test('packed array element: signed=false encodes array.get_u and zero-extends', async () => {
  const bytes = arrayModule(Packed.I8, 200, false);
  assertEquals(firstSubop(bytes, ARRAY_GETS), 0x0d);
  assertEquals(await runRead(bytes), 200);
});

test('packed array element: signed=true encodes array.get_s and sign-extends', async () => {
  const bytes = arrayModule(Packed.I8, 200, true);
  assertEquals(firstSubop(bytes, ARRAY_GETS), 0x0c);
  assertEquals(await runRead(bytes), -56);
});

test('non-packed array element encodes the plain array.get', async () => {
  const bytes = arrayModule(ValType.I32, 200, false);
  assertEquals(firstSubop(bytes, ARRAY_GETS), 0x0b);
  assertEquals(await runRead(bytes), 200);
});

test('struct.get_u survives a bare parse-encode round-trip', async () => {
  // Build the get_s form, then patch 0x03 -> 0x04 to obtain a VALID module
  // using get_u, which is what an external producer would emit.
  const input = Uint8Array.from(structModule(Packed.I8, 200, true));
  let patched = false;
  for (let i = 0; i < input.length - 1; i++) {
    if (input[i] === 0xfb && input[i + 1] === 0x03) {
      input[i + 1] = 0x04;
      patched = true;
      break;
    }
  }
  assert(patched, 'failed to construct the struct.get_u fixture');
  assertEquals(await runRead(input), 200);

  const out = writeWasm(readForPasses(input));
  assertEquals(firstSubop(out, STRUCT_GETS), 0x04);
  assertEquals(await runRead(out), 200);
});

test('array.get_u survives a bare parse-encode round-trip', async () => {
  const input = Uint8Array.from(arrayModule(Packed.I8, 200, true));
  let patched = false;
  for (let i = 0; i < input.length - 1; i++) {
    if (input[i] === 0xfb && input[i + 1] === 0x0c) {
      input[i + 1] = 0x0d;
      patched = true;
      break;
    }
  }
  assert(patched, 'failed to construct the array.get_u fixture');
  assertEquals(await runRead(input), 200);

  const out = writeWasm(readForPasses(input));
  assertEquals(firstSubop(out, ARRAY_GETS), 0x0d);
  assertEquals(await runRead(out), 200);
});

test('encoder throws on an out-of-range struct.get type index', () => {
  const m = new ModuleBuilder();
  const t = m.addType({
    name: '',
    kind: 'struct',
    fields: [{ name: '', type: Packed.I8, mutable: true }],
  });
  m.addType({ name: '', kind: 'func', sig: { params: [], results: [ValType.I32] } });
  m.addFunction(
    'read',
    [],
    [ValType.I32],
    makeStructGet(
      varIndex(99),
      varIndex(0),
      makeStructNew(varIndex(t), [makeI32Const(1)], { heapType: varIndex(t), nullable: false }),
      ValType.I32,
      false,
    ),
  );
  m.addExport('read', 'read');
  assertThrows(() => writeWasm(m.build()), WasmEncodeError, 'out of range');
});

test('encoder throws on an out-of-range struct.get field index', () => {
  const m = new ModuleBuilder();
  const t = m.addType({
    name: '',
    kind: 'struct',
    fields: [{ name: '', type: Packed.I8, mutable: true }],
  });
  m.addType({ name: '', kind: 'func', sig: { params: [], results: [ValType.I32] } });
  m.addFunction(
    'read',
    [],
    [ValType.I32],
    makeStructGet(
      varIndex(t),
      varIndex(7),
      makeStructNew(varIndex(t), [makeI32Const(1)], { heapType: varIndex(t), nullable: false }),
      ValType.I32,
      false,
    ),
  );
  m.addExport('read', 'read');
  assertThrows(() => writeWasm(m.build()), WasmEncodeError, 'field index 7 is out of range');
});

// --- WAT front door -------------------------------------------------------
//
// The encoder derives the sub-opcode from the storage type, which would let it
// silently REPAIR an invalid instruction (a `struct.get` of an i8 field would
// come out as `struct.get_u`). The parser rejects the mismatch instead, so the
// front door keeps its accept-or-throw contract.

// Note the explicit `(type $f (func (result i32)))`: with types declared the
// function's own signature must exist as a heap type, or the encoder throws
// `unresolved GC function type`. See the note on `addType`.
function packedWat(opcode: string): string {
  return `
    (module
      (type $s (struct (field (mut i8))))
      (type $f (func (result i32)))
      (func (export "read") (result i32)
        (${opcode} $s 0 (struct.new $s (i32.const 200)))))
  `;
}

test('WAT: struct.get on a packed field is rejected', () => {
  // Refused on the way in by the typing step after the reader — the text route
  // since One front end stage 5 (binaryen-ts's retired parser refused it itself).
  assertThrows(
    () => readWat(packedWat('struct.get')),
    Error,
    // The validator's words, since open-work 13 (was the typing step's
    // "reads a packed field without a sign").
    'requires the _s or _u form',
  );
});

test('WAT: struct.get_u on a packed field is accepted', () => {
  const mod = readWat(packedWat('struct.get_u'));
  assertEquals(firstSubop(writeWasm(mod), STRUCT_GETS), 0x04);
});

test('WAT: struct.get_s on a non-packed field is invalid — the validator refuses it', () => {
  // binaryen-ts's retired parser refused it. On the text route since One front
  // end stage 5 — which, like our `wat2wasm`, does not validate — the text is
  // read (divergences.md R18) and the VALIDATOR is what refuses it. Written
  // back, a sign on a non-packed field is dropped, as binaryen's writer does
  // (`checkForWriting`): the writer never emits `get_s` for one.
  const wat = `
    (module
      (type $s (struct (field (mut i32))))
      (type $f (func (result i32)))
      (func (export "read") (result i32)
        (struct.get_s $s 0 (struct.new $s (i32.const 200)))))`;
  const { errors } = wasmValidate(wat2wasm(wat).binary, { features: allFeatures() });
  assert(hasErrors(errors), 'the validator must refuse struct.get_s on a non-packed field');
  assertEquals(firstSubop(writeWasm(readWat(wat)), STRUCT_GETS), 0x02, 'written a plain get');
});
