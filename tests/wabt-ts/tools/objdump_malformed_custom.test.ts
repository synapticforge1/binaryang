// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// `wasm-objdump` on custom sections that make no sense (the release review of 4.3.0): it stops in
// the section with a warning that says where, as upstream does, where it stopped in silence; and
// what it prints is bounded by what it was given. A `linking` subsection was read to the end of its
// section whatever length it gave, so overlapping ones made 106 KB print 8.6 GB.

import { describe, it } from 'node:test';
import { assert, assertEquals, assertStringIncludes } from '@std/assert';

import { Result } from '../../../src/core/result.ts';
import { ErrorLevel } from '../../../src/core/error.ts';
import { wasmObjdump } from '../../../src/tools/wasm-objdump.ts';

const leb = (v: number): number[] => {
  const out: number[] = [];
  do {
    out.push((v & 0x7f) | (v > 0x7f ? 0x80 : 0));
    v >>>= 7;
  } while (v > 0);
  return out;
};
const str = (s: string) => [...leb(s.length), ...new TextEncoder().encode(s)];
const custom = (name: string, payload: readonly number[]): number[] => {
  const body = [...str(name), ...payload];
  return [0, ...leb(body.length), ...body];
};
const wasm = (...sections: number[][]) =>
  new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...sections.flat()]);
const details = (...sections: number[][]) => wasmObjdump(wasm(...sections), { details: true });

const CASES: readonly (readonly [name: string, payload: number[], message: string])[] = [
  ['linking', [2, 8, 60, 0], 'invalid sub-section size: extends past end'],
  ['linking', [2, 8, 1, 2], 'invalid symbol count 2, only 0 bytes left'],
  ['linking', [2, 8, 4, 1, 0, 0, 0], 'unable to read length of symbol name'],
  ['reloc.CODE', [0, 5, 0, 1, 1], 'invalid relocation count 5, only 3 bytes left'],
  ['reloc.CODE', [9, 0], 'invalid relocation section index: 9'],
  ['target_features', [1, 0x2b, 9, 0x61], 'unable to read feature name'],
  ['name', [1, 50, 0], 'invalid sub-section size: extends past end'],
  ['name', [1, 1, 9], 'invalid name count 9, only 0 bytes left'],
];

describe('wasm-objdump: a malformed custom section', () => {
  for (const [name, payload, message] of CASES) {
    it(`${name} [${payload.join(' ')}]: a warning, and the rest printed`, () => {
      const { text, errors, result } = details(
        custom(name, payload),
        custom('after', []),
      );
      assertEquals(result, Result.Ok);
      assertEquals(errors.map((e) => [e.level, e.message]), [[ErrorLevel.Warning, message]]);
      assert(errors[0]!.loc.offset > 8, 'where');
      assertStringIncludes(text, '"after"');
    });
  }

  it('a well-formed one: no warning', () => {
    const { text, errors } = details(
      custom('linking', [2, 8, 4, 1, 3, 0, 0]),
      custom('target_features', [1, 0x2b, 4, ...new TextEncoder().encode('simd')]),
    );
    assertStringIncludes(text, 'symbol table [count=1]');
    assertStringIncludes(text, '[+] simd');
    assertEquals(errors, []);
  });

  it('subsections that overlap are not read past their length', () => {
    // 200 subsections of length 3, each a symbol table whose count promises all that follows.
    const units = Array.from({ length: 200 }, () => [8, 3, 200, 1, 0]).flat();
    const { text } = details(custom('linking', [2, ...units]));
    assert(text.length < 2000, `${text.length} characters`);
  });

  it('one long name asked for by many symbols is printed whole only so often', () => {
    const symbols = [...leb(3000), ...Array.from({ length: 3000 }, () => [3, 0, 0]).flat()];
    const input = [
      custom('n'.repeat(100_000), []),
      custom('linking', [2, 8, ...leb(symbols.length), ...symbols]),
    ];
    const { text } = details(...input);
    // 300 MB before.
    assert(text.length < 25_000_000, `${text.length} characters`);
    assertStringIncludes(text, `S <${'n'.repeat(100_000)}> section=0`);
    assertStringIncludes(text, `   - 2999: S <${'n'.repeat(64)}…> section=0`);
  });
});
