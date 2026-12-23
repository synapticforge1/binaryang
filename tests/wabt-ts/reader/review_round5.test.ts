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

describe('what the sixth run found', () => {
  const HINT = '(@metadata.code.branch_hint "\\01")';
  const IF = '(if (result i32) (then (i32.const 1)) (else (i32.const 2)))';
  /** The hints written for function 0, as [offset in the body, value]. */
  const hints = (binary: Uint8Array): number[][] => {
    const key = [...'metadata.code.branch_hint'].map((c) => c.charCodeAt(0));
    const at = binary.findIndex((_, i) => key.every((b, k) => binary[i + k] === b));
    assert(at >= 0, 'no branch hint section');
    const p = at + key.length; // functions, function index, hints, then (offset, size, value) each
    const out: number[][] = [];
    for (let i = 0; i < binary[p + 2]!; i++) {
      out.push([binary[p + 3 + 3 * i]!, binary[p + 5 + 3 * i]!]);
    }
    return out;
  };
  const assemble = (fields: string) => {
    const r = wat2wasm(`(module ${fields})`, { validate: true, ...features });
    assertEquals(formatErrors(r.errors), '');
    assertEquals(verdict(r.binary), '');
    return r.binary;
  };

  it('a hint stays on its folded branch when a later instruction takes the value', () => {
    // 00 | local.get 0 | if: the `if` is the fourth byte of the body, whatever takes its value.
    for (const taker of ['if end', 'drop', 'local.set 1', '(drop)', 'i32.eqz drop']) {
      const binary = assemble(
        `(func (param i32) (local i32) local.get 0 ${HINT} ${IF} ${taker})`,
      );
      assertEquals(hints(binary), [[5, 1]], taker); // 01 01 7f | 20 00 | 04
    }
  });

  it('a hint among the children of a folded instruction stands on the child after it', () => {
    // 00 | block | i32.const 1 | local.get 0 | br_if
    assertEquals(
      hints(assemble(
        `(func (param i32) (block (drop (i32.const 1) ${HINT} (br_if 0 (local.get 0)))))`,
      )),
      [[7, 1]],
    );
    // Among a branch's own children: 00 | block | local.get 0 | if
    const inner = '(if (result i32) (local.get 0) (then (i32.const 1)) (else (i32.const 0)))';
    assertEquals(
      hints(assemble(`(func (param i32) (block (br_if 0 ${HINT} ${inner})))`)),
      [[5, 1]],
    );
    // After the last child it stands on the instruction itself: 00 | block | local.get 0 | br_if
    assertEquals(
      hints(assemble(`(func (param i32) (block (br_if 0 (local.get 0) ${HINT})))`)),
      [[5, 1]],
    );
    // Before the condition of a folded `if`: 00 | local.get 0 | if
    assertEquals(
      hints(assemble(`(func (param i32) (if ${HINT} ${inner} (then)))`)),
      [[3, 1]],
    );
  });

  it('two hints of one kind on one instruction are still refused, two on two are not', () => {
    assertStringIncludes(
      textErrors(`(func (param i32) ${HINT} ${HINT} (if (local.get 0) (then)))`),
      'duplicate annotation',
    );
    const both = '(if (local.get 0) (then))';
    assertEquals(
      hints(assemble(`(func (param i32) ${HINT} ${both} ${HINT} ${both})`)),
      [[3, 1], [8, 1]], // 00 | local.get 0 | if 40 end | local.get 0 | if
    );
  });

  it('`wat2wasm` refuses a hint on an instruction that is no branch, when validating', () => {
    for (const code of [`${HINT} i32.const 0 drop`, `(drop (i32.const 1) ${HINT})`]) {
      const source = `(module (func ${code}))`;
      const checked = wat2wasm(source, { validate: true, ...features });
      assertStringIncludes(formatErrors(checked.errors), 'invalid target');
      assertEquals(checked.binary.length, 0);
      // Without validation it is written, as every invalid module is, and the validator says so.
      const unchecked = wat2wasm(source);
      assertEquals(formatErrors(unchecked.errors), '');
      assertStringIncludes(verdict(unchecked.binary), 'invalid target');
    }
  });

  it('a folded instruction keeps its written form whatever its children leave', () => {
    const bodies = [
      '(i32.const 1) (i32.const 2) (drop (drop))', // the inner one takes a value from outside
      '(block (drop (i32.eqz (i32.const 1) (br_if 0 (local.get 0)))))',
      '(if (i32.const 1) (nop) (then))',
      '(if (i32.const 1) (call 0) (then))',
      '(if (i32.const 1) (block) (then))',
      '(if (i32.const 1) (local.set 1 (local.get 0)) (then))',
      '(block (if (i32.const 1) (br_if 0 (local.get 0)) (then)))',
      '(block br 0 (drop (i32.eqz)))',
      '(i32.const 1) (i32.const 2) (i32.const 3) return (drop (select))',
      '(drop (i32.eqz (i32.const 1) (nop)))',
      '(drop (i32.add (i32.const 1) (call 0) (i32.const 2)))',
    ];
    for (const code of bodies) {
      const source = `(module (func) (func (param i32) (local i32) ${code}))`;
      const first = wat2wasm(source);
      assertEquals(formatErrors(first.errors), '', code);
      const { text } = wasm2wat(first.binary);
      // The text says the instructions as they were written …
      const squeezed = text.replace(/\s*;; label = @\d+\s*/g, ' ').replace(/ \(;@\d+;\)/g, '')
        .replace(/\s+/g, ' ').replace(/ \)/g, ')');
      assertStringIncludes(squeezed, code, code);
      // … and assembles to the same bytes, the record of the form included.
      assertEquals(wat2wasm(text).binary, first.binary, code);
    }
  });

  it('a `br_on_null` to a label with values keeps the written form of what follows', () => {
    const source = `(module (type $t (func (param i32) (result i32)))
      (func (param i32) (param (ref null $t)) (result i32)
        (block (result i32)
          local.get 0 local.get 1 br_on_null 0 (call_ref $t (i32.const 7)) return)))`;
    const first = wat2wasm(source, features);
    assertEquals(formatErrors(first.errors), '');
    const { text } = wasm2wat(first.binary, features);
    assertStringIncludes(
      text.replace(/\s+/g, ' '),
      'br_on_null 0 (;@1;) (call_ref $t (i32.const 7)) return',
    );
    assertEquals(wat2wasm(text, features).binary, first.binary);
  });

  it('a relocation mark stands among the items before `(then`', () => {
    const r = wat2wasm('(module (memory 1) (func (if (@reloc data) (i32.const 1) (then))))');
    assertEquals(formatErrors(r.errors), '');
  });
});

describe('what the seventh run found', () => {
  const HINT = '(@metadata.code.branch_hint "\\01")';
  const IF = '(if (result i32) (local.get 0) (then (i32.const 1)) (else (i32.const 2)))';
  const hintOffsets = (binary: Uint8Array): number[] => {
    const key = [...'metadata.code.branch_hint'].map((c) => c.charCodeAt(0));
    const at = binary.findIndex((_, i) => key.every((b, k) => binary[i + k] === b));
    assert(at >= 0, 'no branch hint section');
    const p = at + key.length;
    return Array.from({ length: binary[p + 2]! }, (_, i) => binary[p + 3 + 3 * i]!);
  };

  it('a hint inside a child of a folded branch is written at its own instruction', () => {
    const cases: [string, number[]][] = [
      // 00 | block | local.get 0 | if
      [`(block (br_if 0 (i32.eqz ${HINT} ${IF})))`, [5]],
      [`(block (br_if 0 (i32.add ${HINT} ${IF} (i32.const 3))))`, [5]],
      // 00 | local.get 0 | if
      [`(return (drop (i32.eqz ${HINT} ${IF})))`, [3]],
      // 00 | block | i32.const 1 | local.get 0 | br_if
      [
        `(block (br_if 0 (i32.add (i32.const 1) ${HINT} (br_if 0 (local.get 0)) (i32.const 2))))`,
        [7],
      ],
      // Before the condition of an `if` that is a branch's child.
      [
        `(block (br_if 0 (if (result i32) ${HINT} ${IF} (then (i32.const 1)) (else (i32.const 0)))))`,
        [5],
      ],
    ];
    for (const [code, want] of cases) {
      const source = `(module (func (param i32) ${code}))`;
      const r = wat2wasm(source, { validate: true, ...features });
      assertEquals(formatErrors(r.errors), '', code);
      assertEquals(hintOffsets(r.binary), want, code);
      assertEquals(verdict(r.binary), '', code);
    }
  });

  it('two hints of one kind on one instruction are refused, before it and after its last child', () => {
    for (
      const code of [
        `(block ${HINT} (br_if 0 (local.get 0) ${HINT}))`,
        `${HINT} (if (local.get 0) ${HINT} (then))`,
      ]
    ) {
      assertStringIncludes(textErrors(`(func (param i32) ${code})`), 'duplicate annotation', code);
    }
  });

  it('the validator refuses a hint section with an offset twice, or out of order', () => {
    const hinted = (...offsets: number[]) =>
      module(
        section(1, vec([[0x60, 1, 0x7f, 0]])),
        section(3, vec([[0]])),
        section(0, [
          ...name('metadata.code.branch_hint'),
          1,
          0,
          offsets.length,
          ...offsets.flatMap((o) => [o, 1, 1]),
        ]),
        // 00 | local.get 0 | if 40 end | local.get 0 | if 40 end
        section(10, vec([[12, 0, 0x20, 0, 0x04, 0x40, 0x0b, 0x20, 0, 0x04, 0x40, 0x0b, 0x0b]])),
      );
    assertEquals(verdict(hinted(3, 8)), '');
    assertStringIncludes(verdict(hinted(3, 3)), 'hinted twice');
    assertStringIncludes(verdict(hinted(8, 3)), 'out of order');
  });

  it('a folded branch keeps its written form whatever its children are', () => {
    const bodies = [
      '(drop (block (result i32) (br 0 (i32.const 1) (nop))))',
      '(drop (block (result i32) (br 0 (i32.const 2) (call 0))))',
      '(drop (block (result i32) (br 0 (i32.const 1) (i32.const 2))))',
      '(drop (block (result i32) (i32.const 7) (br_if 0 (i32.eqz (local.get 0)))))',
      '(block (br_if 0 (nop) (local.get 0)))',
      '(return (nop))',
    ];
    for (const code of bodies) {
      const source = `(module (func) (func (param i32) (local i32) ${code}))`;
      const first = wat2wasm(source);
      assertEquals(formatErrors(first.errors), '', code);
      const { text } = wasm2wat(first.binary);
      const squeezed = text.replace(/\s*;; label = @\d+\s*/g, ' ').replace(/ \(;@\d+;\)/g, '')
        .replace(/\s+/g, ' ').replace(/ \)/g, ')');
      assertStringIncludes(squeezed, code, code);
      assertEquals(wat2wasm(text).binary, first.binary, code);
    }
  });
});

describe('what the eighth run found', () => {
  it('a lane load is a value: what takes it keeps its written form', () => {
    const V = '(v128.const i32x4 0x00000000 0x00000000 0x00000000 0x00000000)';
    for (const width of [8, 16, 32, 64]) {
      const load = `(v128.load${width}_lane 0 (i32.const 0) ${V})`;
      for (const code of [`${load} drop`, `(i8x16.add ${V} ${load}) drop`]) {
        const first = wat2wasm(`(module (memory 1) (func ${code}))`, features);
        assertEquals(formatErrors(first.errors), '', code);
        const { text } = wasm2wat(first.binary, features);
        assertStringIncludes(text.replace(/\s+/g, ' '), code, code);
        assertEquals(wat2wasm(text, features).binary, first.binary, code);
      }
    }
  });

  it('many annotations on one instruction take time in proportion', () => {
    const source = (n: number) =>
      `(module (func ${
        Array.from({ length: n }, (_, i) => `(@metadata.code.a${i} "")`).join(' ')
      } nop))`;
    const started = process.cpuUsage();
    const r = wat2wasm(source(20_000), { validate: true, ...features });
    const ms = process.cpuUsage(started).user / 1000;
    assertEquals(formatErrors(r.errors), '');
    assert(ms < 4000, `20,000 annotations took ${ms} ms`); // 8.4 s before, ~0.3 s now
    // And the rule they are checked for still holds at the end of a long run.
    const twice = source(300).replace(' nop', ' (@metadata.code.a7 "") nop');
    assertStringIncludes(formatErrors(wat2wasm(twice).errors), 'duplicate annotation');
  });

  it('the validator refuses a hint that runs past its section, and bytes after the last', () => {
    const hinted = (...payload: number[]) =>
      module(
        section(1, vec([[0x60, 1, 0x7f, 0]])),
        section(3, vec([[0]])),
        section(0, [...name('metadata.code.branch_hint'), ...payload]),
        section(10, vec([[7, 0, 0x20, 0, 0x04, 0x40, 0x0b, 0x0b]])), // 00 | local.get 0 | if 40 end
      );
    assertEquals(verdict(hinted(1, 0, 1, 3, 1, 1)), '');
    assertStringIncludes(verdict(hinted(1, 0, 1, 3, 100, 1)), 'malformed');
    assertStringIncludes(verdict(hinted(1, 0, 1, 3, 1, 1, 0)), 'malformed');
  });
});
