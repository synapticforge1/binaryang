// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// An index has no sign: the text format's `u32` is digits. The parser took a signed token where
// one stands (the release review of 4.3.0): `br -1` looked for the label past the last and failed
// inside, and `call +0` was read as `call 0`.

import { describe, it } from 'node:test';
import { assertEquals, assertStringIncludes } from '@std/assert';

import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { formatErrors } from '../../../src/core/error.ts';
import { Result } from '../../../src/core/result.ts';

const BODIES = ['br -1', '(br -1)', 'br +0', 'call -1', 'call +0', '(call +0)', 'global.get -0'];

describe('an index with a sign', () => {
  for (const body of BODIES) {
    it(`${body}: refused, where it stands`, () => {
      const { result, errors } = wat2wasm(`(module (global i32 (i32.const 0)) (func ${body}))`);
      assertEquals(result, Result.Error);
      assertStringIncludes(formatErrors(errors), 'expected var (name or index)');
    });
  }

  it('a constant keeps its sign', () => {
    const { result } = wat2wasm('(module (func (result i32) i32.const -1 i32.const +2 i32.add))');
    assertEquals(result, Result.Ok);
  });
});
