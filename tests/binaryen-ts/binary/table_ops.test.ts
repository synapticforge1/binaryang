// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module binaryen-ts/tests/binary/table_ops_test
 *
 * Round-trip tests for `table.get` (0x25) and `table.set` (0x26).
 * Replaces the prior `nop` stubs in the binary parser.
 *
 * @license MIT
 */

import { assertEquals } from '@std/assert';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import {
  type Expression,
  ExpressionKind,
  type TableGetExpr,
  type TableSetExpr,
} from '../../../src/ir/expressions.ts';
import { readWat } from '../../../src/tools/read-wat.ts';
import { elemFuncNames } from '../../../src/ir/module.ts';
import { varIndex } from '../../../src/ir/ir.ts';
import { test } from 'node:test';

test('table.get: WAT → encode → parse round-trip preserves the opcode + table-index slot', () => {
  // funcref table at index 0; `f` reads element 0 and returns it.
  // Note: binary form stores tables by numeric index, and the reader keeps a
  // table reference as that index (binaryen-ts's decoder, deleted at 1.6.0,
  // made up `$tableN`). The opcode kind and the index expression are what
  // matter for the round-trip contract.
  const mod = readWat(`(module
    (table $t 1 funcref)
    (func $f (result funcref)
      (table.get $t (i32.const 0))))`);
  const out = writeWasm(mod);
  const reparsed = readForPasses(out);
  const top = unwrap(reparsed.functions[0].body);
  assertEquals(top.kind, ExpressionKind.TableGet);
  const g = top as TableGetExpr;
  assertEquals(g.table, varIndex(0));
  assertEquals(g.index.kind, ExpressionKind.Const);
});

test('table.set: WAT → encode → parse round-trip preserves the opcode', () => {
  // externref table; `f` writes a null ref at index 0.
  const mod = readWat(`(module
    (table $t 1 externref)
    (func $f
      (table.set $t (i32.const 0) (ref.null extern))))`);
  const out = writeWasm(mod);
  const reparsed = readForPasses(out);
  const top = unwrap(reparsed.functions[0].body);
  assertEquals(top.kind, ExpressionKind.TableSet);
  const s = top as TableSetExpr;
  assertEquals(s.table, varIndex(0));
  assertEquals(s.index.kind, ExpressionKind.Const);
});

test('table.get with default table reference (no $name prefix)', () => {
  // Bare `(table.get index)` — default to the first table.
  const mod = readWat(`(module
    (table $only 2 funcref)
    (func $f (result funcref)
      (table.get (i32.const 1))))`);
  const out = writeWasm(mod);
  const reparsed = readForPasses(out);
  const top = unwrap(reparsed.functions[0].body);
  assertEquals(top.kind, ExpressionKind.TableGet);
  const g = top as TableGetExpr;
  assertEquals(g.table, varIndex(0));
});

test('element segment: flag-4 (expression-form) active funcref segment round-trips and dispatches', async () => {
  // Hand-crafted module equivalent to:
  //   (table 4 funcref)
  //   (elem (i32.const 0) func $a $b)
  //   (func $a (param i32)(result i32) (i32.add (local.get 0)(i32.const 1)))
  //   (func $b (param i32)(result i32) (i32.mul (local.get 0)(i32.const 2)))
  //   (func (export "callA")(param i32)(result i32)
  //     (call_indirect (type 0)(local.get 0)(i32.const 0)))
  //
  // The bytes are exactly what `wabt` (reference-types enabled) emits: the
  // element section uses the FLAG-4 encoding — `0x04` flags, an `i32.const 0`
  // offset expr, then a vec of `ref.func` EXPRESSIONS (`0xd2 idx 0x0b`) rather
  // than the legacy flag-0 vec(funcidx). The old parser only handled flag 0 and
  // silently dropped this segment, leaving the table empty so `call_indirect`
  // trapped with "null function". Regression guard for that bug.
  const bytes = new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    0x01,
    0x86,
    0x80,
    0x80,
    0x80,
    0x00,
    0x01,
    0x60,
    0x01,
    0x7f,
    0x01,
    0x7f,
    0x03,
    0x84,
    0x80,
    0x80,
    0x80,
    0x00,
    0x03,
    0x00,
    0x00,
    0x00,
    0x04,
    0x84,
    0x80,
    0x80,
    0x80,
    0x00,
    0x01,
    0x70,
    0x00,
    0x04,
    0x07,
    0x89,
    0x80,
    0x80,
    0x80,
    0x00,
    0x01,
    0x05,
    0x63,
    0x61,
    0x6c,
    0x6c,
    0x41,
    0x00,
    0x02,
    0x09,
    0x8c,
    0x80,
    0x80,
    0x80,
    0x00,
    0x01,
    0x04,
    0x41,
    0x00,
    0x0b,
    0x02,
    0xd2,
    0x00,
    0x0b,
    0xd2,
    0x01,
    0x0b,
    0x0a,
    0xa7,
    0x80,
    0x80,
    0x80,
    0x00,
    0x03,
    0x87,
    0x80,
    0x80,
    0x80,
    0x00,
    0x00,
    0x20,
    0x00,
    0x41,
    0x01,
    0x6a,
    0x0b,
    0x87,
    0x80,
    0x80,
    0x80,
    0x00,
    0x00,
    0x20,
    0x00,
    0x41,
    0x02,
    0x6c,
    0x0b,
    0x89,
    0x80,
    0x80,
    0x80,
    0x00,
    0x00,
    0x20,
    0x00,
    0x41,
    0x00,
    0x11,
    0x00,
    0x00,
    0x0b,
  ]);

  const mod = readForPasses(bytes);
  // The segment must survive parsing with both function references intact.
  assertEquals(mod.elements.length, 1);
  assertEquals(elemFuncNames(mod.elements[0]!), ['$func0', '$func1']);

  // And re-encoding must produce a binary whose table is actually populated,
  // so the `call_indirect` resolves at runtime instead of trapping.
  const out = writeWasm(mod);
  const compiled = await WebAssembly.compile(out as BufferSource);
  const instance = new WebAssembly.Instance(compiled);
  const callA = instance.exports['callA'] as (x: number) => number;
  assertEquals(callA(10), 11); // dispatches to $a: 10 + 1
});

/** Unwrap the binary parser's outer body block to get at the single
 *  instruction inside. Used here because all fixtures have one-instruction
 *  bodies. */
function unwrap(e: Expression): Expression {
  // A body is a region now; a block of one is still unwrapped where it is real.
  if (e.kind === ExpressionKind.Block || e.kind === ExpressionKind.Region) {
    const b = e as { children: Expression[] };
    if (b.children.length === 1) return unwrap(b.children[0]);
  }
  return e;
}

// ---------------------------------------------------------------------------
// Tier B — element-segment forms that the table model cannot represent must
// fail loudly rather than silently drop data / shift table indices.
// ---------------------------------------------------------------------------

const MAGIC = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

// 🔧 This asserted that a `ref.null` entry was REFUSED — the element model held
// function NAMES, and omitting the entry shifted every later table index, so
// refusing was better than dropping. M3 holds each entry as the constant
// expression it is, so the entry is kept, and the segment round-trips.
test('element segment: a ref.null entry is kept, and re-encodes as itself', () => {
  // 1 segment, flag 4 (active, expr-list), offset i32.const 0, one `ref.null func`
  // — into table 0, which the module declares: without it the segment names a
  // table that does not exist, which the reader refuses (binaryen-ts's deleted
  // decoder read it).
  const table = [0x01, 0x70, 0x00, 0x01]; // (table 1 funcref)
  const body = [0x01, 0x04, 0x41, 0x00, 0x0b, 0x01, 0xd0, 0x70, 0x0b];
  const bytes = new Uint8Array([
    ...MAGIC,
    0x04,
    table.length,
    ...table,
    0x09,
    body.length,
    ...body,
  ]);
  const mod = readForPasses(bytes);
  assertEquals(mod.elements[0]!.elemExprs.map((e) => e.children.map((c) => c.kind)), [[
    'ref.null',
  ]]);
  assertEquals(elemFuncNames(mod.elements[0]!), []);
  assertEquals(writeWasm(mod), bytes);
});

// 🔧 This asserted that a PASSIVE segment was REJECTED. `ElementSegment.mode`
// now represents one, so it is read rather than refused — and the test checks
// that it is read CORRECTLY, which is what the refusal was standing in for.
//
// The history is worth keeping: a passive segment was once parsed-and-dropped,
// so a `table.init` consuming it found an empty table. Refusing was better than
// dropping; representing it is better than refusing.
test('element segment: a passive segment is read as passive, not as active', () => {
  // Element section: 1 segment, flag 1 (passive), elemkind 0x00, no entries.
  const body = [0x01, 0x01, 0x00, 0x00];
  const bytes = new Uint8Array([...MAGIC, 0x09, body.length, ...body]);
  const mod = readForPasses(bytes);
  assertEquals(mod.elements.length, 1, 'the segment must survive');
  assertEquals(mod.elements[0]!.kind, 'passive');
  // An active segment would have an offset; a passive one has nowhere to copy to.
  assertEquals('offset' in mod.elements[0]!, false, 'a passive segment has no offset');
});

test('element segment: a declared segment is read as declared', () => {
  // Flag 3 (declarative) — bit 0 and bit 1. ⚠️ The table-index test was
  // `flags & 2`, which would have consumed an index this segment does not have;
  // it is `(flags & 3) === 2` now. That expression was correct only while flags
  // 3 and 7 were unreachable.
  const body = [0x01, 0x03, 0x00, 0x00];
  const bytes = new Uint8Array([...MAGIC, 0x09, body.length, ...body]);
  const mod = readForPasses(bytes);
  assertEquals(mod.elements.length, 1);
  assertEquals(mod.elements[0]!.kind, 'declared');
});
