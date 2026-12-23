// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// The text format's `u32` and `u64` are digits with no sign. Limits and a page size took a signed
// one and dropped its `+`; `array.new_fixed`'s count, signed, missing or past a u32, was ignored
// and made up from the stack (the release review of 4.3.0; signed_index.test.ts for indices).

import { describe, it } from 'node:test';
import { assert, assertEquals, assertStringIncludes } from '@std/assert';

import { formatErrors } from '../../../src/core/error.ts';
import { allFeatures } from '../../../src/core/feature.ts';
import { wasmValidate } from '../../../src/tools/wasm-validate.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';

const features = { features: allFeatures() };
const assemble = (fields: string) => wat2wasm(`(module (type $a (array i32)) ${fields})`, features);
const refused = (fields: string, why: string) => {
  const errors = formatErrors(assemble(fields).errors);
  assertStringIncludes(errors, why);
  assert(!errors.includes('internal'), errors);
};

describe('a natural number takes no sign', () => {
  for (
    const [fields, got] of [
      ['(memory +1)', '+1'],
      ['(memory -0)', '-0'],
      ['(memory -1)', '-1'],
      ['(memory 1 +2)', '+2'],
      ['(memory i64 1 -2)', '-2'],
      ['(table +1 funcref)', '+1'],
      ['(table 1 -2 funcref)', '-2'],
      ['(memory 1 (pagesize +1))', '+1'],
      ['(memory (pagesize +1) (data "a"))', '+1'],
      ['(import "a" "b" (memory +1))', '+1'],
      ['(func i32.const 7 array.new_fixed $a +1 drop)', '+1'],
      ['(func (drop (array.new_fixed $a -1 (i32.const 7))))', '-1'],
    ] as const
  ) {
    it(`${fields}: refused`, () => refused(fields, `expected a natural number, got ${got}`));
  }
});

describe("array.new_fixed's count", () => {
  it('missing, or past a u32: refused', () => {
    refused('(func i32.const 7 array.new_fixed $a drop)', 'expected a natural number');
    refused('(func (drop (array.new_fixed $a (i32.const 7))))', 'expected a natural number');
    refused('(func array.new_fixed $a 4294967296 drop)', 'i32 constant out of range: 4294967296');
  });

  it('is what the instruction takes, whatever stands before it', () => {
    const valid = (body: string) => {
      const { binary, errors } = assemble(`(func ${body})`);
      assertEquals(formatErrors(errors), '');
      return wasmValidate(binary, features).errors.length === 0;
    };
    assert(valid('i32.const 1 i32.const 2 (array.new_fixed $a 3 (i32.const 1)) drop'));
    assert(valid('(drop (array.new_fixed $a 0))'));
    assert(!valid('(drop (array.new_fixed $a 0 (i32.const 1)))'));
    assert(!valid('(drop (array.new_fixed $a 3 (i32.const 1)))'));
  });
});
