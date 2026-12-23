// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// What the fifth round of the 4.3.0 review found in the binary reader and the validator
// (2026-12-23), each in 4.2.0 too: invalid modules read as valid ones, valid text refused after a
// `try … delegate`, a name section that took time by the square, and a custom section that made
// `wasm2wat` leave instructions out.

import { describe, it } from 'node:test';
import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import process from 'node:process';

import { formatErrors, type WabtError } from '../../../src/core/error.ts';
import { allFeatures } from '../../../src/core/feature.ts';
import { readBinaryIr } from '../../../src/reader/binary-reader.ts';
import { wasm2wat } from '../../../src/tools/wasm2wat.ts';
import { wasmValidate } from '../../../src/tools/wasm-validate.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';

const features = { features: allFeatures() };
const leb = (v: number): number[] => v < 128 ? [v] : [(v & 127) | 128, ...leb(v >>> 7)];
const section = (id: number, body: readonly number[]) => [id, ...leb(body.length), ...body];
const vec = (items: readonly (readonly number[])[]) => [...leb(items.length), ...items.flat()];
const name = (s: string) => [...leb(s.length), ...[...s].map((c) => c.charCodeAt(0))];
const module = (...sections: (readonly number[])[]) =>
  Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...sections.flat()]);
const VOID = [0x60, 0, 0];
/** A module of one function `[] -> []` with `code` (its `end` added), after `before`. */
const body = (code: readonly number[], ...before: (readonly number[])[]) =>
  module(
    section(1, vec([VOID, [0x5e, 0x78, 0x01]])),
    section(3, vec([[0]])),
    ...before,
    section(10, vec([[...leb(code.length + 2), 0, ...code, 0x0b]])),
  );
const verdict = (bytes: Uint8Array) => formatErrors(wasmValidate(bytes, features).errors);
const textErrors = (fields: string) =>
  formatErrors(wat2wasm(`(module ${fields})`, { validate: true, ...features }).errors);

describe('invalid binaries the reader took', () => {
  it('a `delegate` after a `catch_all`', () => {
    // try; drop 1; catch_all; drop 2; delegate 0: the handler was read as the body.
    const bytes = body([0x06, 0x40, 0x41, 1, 0x1a, 0x19, 0x41, 2, 0x1a, 0x18, 0]);
    assertStringIncludes(verdict(bytes), 'delegate does not match a try');
  });

  it('a block type that is a negative number of two bytes', () => {
    // block 81 7f (-127); i32.const 0; end; drop: read as `(block (result i32))`.
    const bytes = body([0x02, 0x81, 0x7f, 0x41, 0, 0x0b, 0x1a]);
    assertStringIncludes(verdict(bytes), 'expected valid block signature type');
  });

  it('a block type that never ends is malformed, not an internal error', () => {
    const found = verdict(body([0x02, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x0b]));
    assert(found !== '' && !found.includes('internal'), found);
  });

  it('`array.new_data` and `array.init_data` with no data count section', () => {
    const data = section(11, vec([[1, 1, 0x61]]));
    const uses = {
      new_data: [0x41, 0, 0x41, 0, 0xfb, 0x09, 1, 0, 0x1a],
      init_data: [0xd0, 1, 0x41, 0, 0x41, 0, 0x41, 0, 0xfb, 0x12, 1, 0],
    };
    for (const [what, code] of Object.entries(uses)) {
      const without = [...body(code), ...data];
      assertStringIncludes(verdict(Uint8Array.from(without)), 'data count section required', what);
      const withCount = [...body(code, section(12, [1])), ...data];
      assertEquals(verdict(Uint8Array.from(withCount)), '', what);
    }
  });
});

describe('what the validator took, or refused', () => {
  it('`array.init_data` of a data segment that is not there', () => {
    const fields = (segment: number) =>
      `(memory 1) (data $d "a") (type $a (array (mut i8))) (func (param (ref $a))
        local.get 0 i32.const 0 i32.const 0 i32.const 1 array.init_data $a ${segment})`;
    assertEquals(textErrors(fields(0)), '');
    assertStringIncludes(textErrors(fields(7)), 'data_segment variable out of range');
  });

  it('a shared table', () => {
    assertStringIncludes(textErrors('(table 1 1 shared funcref)'), 'tables may not be shared');
    assertEquals(textErrors('(memory 1 1 shared)'), '');
  });

  it('a label after a `try … delegate` is the one its name says', () => {
    const valid = [
      '(func (result i32) block $o (result i32) block $i try delegate 0 br $i end i32.const 1 end)',
      '(func try $o nop catch_all try delegate 0 rethrow $o end)',
    ];
    for (const fields of valid) assertEquals(textErrors(fields), '', fields);
    // `$i` gives an i32 and the branch carries none.
    const invalid = '(func block $o block $i (result i32) try delegate 0 br $i end drop end)';
    assertStringIncludes(textErrors(invalid), 'type mismatch');
  });
});

describe('the name section', () => {
  it('gives 40,000 functions of one name theirs in time that grows with them', () => {
    const n = 40_000; // 43 s before
    const bytes = module(
      section(1, vec([VOID])),
      section(3, vec(Array.from({ length: n }, () => [0]))),
      section(10, vec(Array.from({ length: n }, () => [2, 0, 0x0b]))),
      section(0, [
        ...name('name'),
        ...section(1, vec(Array.from({ length: n }, (_, i) => [...leb(i), ...name('a')]))),
      ]),
    );
    const before = process.cpuUsage();
    const errors: WabtError[] = [];
    const m = readBinaryIr(bytes, errors, { readDebugNames: true });
    const { user, system } = process.cpuUsage(before);
    assertEquals(formatErrors(errors), '');
    const names = m.functions.map((f) => f.name);
    assertEquals([names[0], names[1], names[2], names[n - 1]], [
      '$a',
      '$a.1',
      '$a.2',
      `$a.${n - 1}`,
    ]);
    assert((user + system) / 1000 < 8000, `${(user + system) / 1000} ms`);
  });
});

describe('the text-form section', () => {
  it('cannot make `wasm2wat` leave an instruction out', () => {
    const fields = '(func (result i32) i32.const 1 (loop (param i32) (result i32)))';
    const { binary } = wat2wasm(`(module ${fields})`, { textForm: false });
    // Version 2, one function, every instruction bare but: both folded, the `loop` around the const.
    const forms = [2, 1, 0, 1, 2, 2, 0, 1, 0, 2];
    const stale = [...binary, ...section(0, [...name('binaryang.text-form'), ...forms])];
    const { text, errors } = wasm2wat(Uint8Array.from(stale), features);
    assertEquals(formatErrors(errors), '');
    assertStringIncludes(text, 'i32.const 1');
    assertEquals([...wat2wasm(text, { textForm: false }).binary], [...binary]);
  });
});

describe('what the fourth run found', () => {
  const roundTrip = (fields: string): string => {
    const first = wat2wasm(`(module ${fields})`, features);
    assertEquals(formatErrors(first.errors), '', fields);
    const { text } = wasm2wat(first.binary, features);
    const second = wat2wasm(text, features);
    assertEquals(formatErrors(second.errors), '', text);
    assertEquals([...second.binary], [...first.binary], text);
    return text;
  };

  it('a label after a `try … delegate` is printed as the one it is', () => {
    // Each was printed with the label one level in: another branch, or text that does not parse.
    assertStringIncludes(
      roundTrip('(func block $a block $b try delegate 0 br 1 end end)'),
      'br $a',
    );
    roundTrip('(func block $a block $b try $t delegate 1 end end)');
    roundTrip('(func try try $t delegate 0 catch_all end)');
  });

  it('generated names for 20,000 imports of one name take time that grows with them', () => {
    const n = 20_000; // 41 s before
    const bytes = module(
      section(1, vec([VOID])),
      section(2, vec(Array.from({ length: n }, () => [...name('a'), ...name('b'), 0, 0]))),
    );
    const before = process.cpuUsage();
    const { text, errors } = wasm2wat(bytes, { ...features, generateNames: true });
    const { user, system } = process.cpuUsage(before);
    assertEquals(formatErrors(errors), '');
    assertStringIncludes(text, `$a.b_${n - 1} `);
    assert((user + system) / 1000 < 8000, `${(user + system) / 1000} ms`);
  });

  it('a supertype declared at or after its subtype is refused', () => {
    assertEquals(textErrors('(rec (type $b (sub (struct))) (type $a (sub $b (struct))))'), '');
    for (
      const fields of [
        '(rec (type $a (sub $b (struct))) (type $b (sub (struct))))',
        '(type (sub 1 (func))) (type (sub (func)))',
      ]
    ) assertStringIncludes(textErrors(fields), 'invalid supertype', fields);
  });

  it('a table or an element segment of a type that is no reference is refused', () => {
    for (
      const fields of [
        '(table 1 i32)',
        '(import "a" "b" (table 1 f32))',
        '(elem i32)',
        '(table 1 i32 (i32.const 0))',
      ]
    ) assertStringIncludes(textErrors(fields), 'must be a reference type', fields);
    assertEquals(textErrors('(table 1 funcref) (elem funcref) (table 1 (ref null extern))'), '');
  });

  it('a folded instruction holding one without a value comes back as it was written', () => {
    // The children are instructions in order: the tree is the reader's, and so is the written form.
    const folded = [
      '(func $f) (func (result i32) (i32.eqz (i32.const 1) (call $f)))',
      '(memory 1) (func (i32.store8 (i32.const 1) (i32.const 0) (nop)))',
      '(func $f) (func (result i32) (i32.add (i32.const 1) (call $f) (i32.const 2) (nop)))',
      '(func $f (param i32 i32)) (func (call $f (i32.const 1) (nop) (i32.const 2)))',
    ];
    for (const fields of folded) {
      const text = roundTrip(fields).replace(/\s+/g, ' ');
      const written = fields.slice(fields.lastIndexOf('(func') + 6, -1).replace(
        /^\(result i32\) /,
        '',
      );
      assertStringIncludes(text, written);
    }
  });

  it('`(@reloc)` text comes back to the same bytes, its sections in the same order', () => {
    roundTrip(
      '(memory 1) (data (i32.const 1040) (@reloc data) "\\00\\00\\00\\00" "\\04\\00\\00\\00") ' +
        '(func $f (export "w") (result i32) (i32.load (i32.add (@reloc data) (i32.const 4) (i32.const 0))))',
    );
  });

  it('text over the operand placeholders its binary may have is refused, not written', () => {
    // In tokens the text is longer than its binary in bytes: within the one budget, over the other.
    const fields = `(func $f (param ${'i32 '.repeat(1000)})) (func ${'(nop) '.repeat(60_000)}
      unreachable ${'(call $f) '.repeat(180)})`;
    assertStringIncludes(textErrors(fields), 'too many operand placeholders');
  });
});

describe('what the fifth run found', () => {
  it('`wasm2wat` without validation reports a table initializer the text cannot say', () => {
    const head = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0];
    const tables = [
      [4, 8, 1, 0x40, 0, 0x70, 0, 1, 0x00, 0x0b], // its initializer is `unreachable`
      [4, 11, 1, 0x40, 0, 0x70, 0, 1, 0xd0, 0x70, 0xd0, 0x70, 0x0b], // two expressions
    ];
    for (const table of tables) {
      for (const fold of [true, false]) {
        const { text, errors } = wasm2wat(Uint8Array.from([...head, ...table]), { fold });
        assertEquals(text, '');
        assertStringIncludes(formatErrors(errors), 'table initializer');
      }
    }
  });
});
