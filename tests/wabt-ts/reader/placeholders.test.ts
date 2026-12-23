// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// What a small module may make a reader hold for operands that are not there, and what each
// statement costs beside them (the release review of 4.3.0, 2026-12-23; ir/placeholders.ts).

import { describe, it } from 'node:test';
import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import process from 'node:process';

import { formatErrors } from '../../../src/core/error.ts';
import { allFeatures } from '../../../src/core/feature.ts';
import { FREE_PLACEHOLDERS } from '../../../src/ir/placeholders.ts';
import { wasmValidate } from '../../../src/tools/wasm-validate.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';

const features = { features: allFeatures() };
const assemble = (fields: string) => {
  const { binary, errors } = wat2wasm(`(module ${fields})`, features);
  return { binary, errors: formatErrors(errors) };
};

const leb = (v: number): number[] => v < 128 ? [v] : [(v & 127) | 128, ...leb(v >>> 7)];
const section = (id: number, body: readonly number[]) => [id, ...leb(body.length), ...body];
/** A module of `(type (func (result i32…)))`, `(type (func))`, `(type (array i32))`; two functions. */
const module = (results: number, code: readonly number[]) => {
  const body = [0, ...code, 0x0b];
  const types = [3, 0x60, 0, ...leb(results), ...Array<number>(results).fill(0x7f)];
  return Uint8Array.from([
    ...[0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
    ...section(1, [...types, 0x60, 0, 0, 0x5e, 0x7f, 1]),
    ...section(3, [2, 0, 1]),
    ...section(10, [2, 3, 0, 0, 0x0b, ...leb(body.length), ...body]),
  ]);
};
const times = (n: number, code: readonly number[]) => Array.from({ length: n }, () => code).flat();
const verdict = (bytes: Uint8Array) => formatErrors(wasmValidate(bytes, features).errors);

const cpuMs = (work: () => void) => {
  const t = process.cpuUsage();
  work();
  const { user, system } = process.cpuUsage(t);
  return (user + system) / 1000;
};

const TOO_MANY = 'too many operand placeholders';

describe('operands that are not there', () => {
  const [UNREACHABLE, DROP, NOP] = [0, 0x1a, 1];
  const fixed = (n: number) => [0xfb, 8, 2, ...leb(n)];

  it('a count of 100,000,000 is refused, in text and in binary', () => {
    const text = assemble(
      '(type $a (array i32)) (func unreachable array.new_fixed $a 100000000 drop)',
    );
    assertStringIncludes(text.errors, TOO_MANY);
    const bytes = module(0, [UNREACHABLE, ...fixed(100_000_000), DROP]);
    assert(bytes.length < 60);
    assertStringIncludes(verdict(bytes), TOO_MANY);
  });

  it("many counts add up: the limit is the module's", () => {
    const each = [UNREACHABLE, ...fixed(1000), DROP];
    assertEquals(verdict(module(0, times(90, each))), '');
    assertStringIncludes(verdict(module(0, times(110, each))), TOO_MANY);
    const text = (n: number) =>
      assemble(
        `(type $a (array i32)) (func ${'unreachable array.new_fixed $a 1000 drop '.repeat(n)})`,
      );
    assertEquals(text(90).errors, '');
    // Said once, though each of the rest is past the limit too.
    assertEquals(text(120).errors.split(TOO_MANY).length - 1, 1);
  });

  it('a call of 1,000 results asks for 999', () => {
    assertStringIncludes(verdict(module(1000, [...times(1000, [0x10, 0]), UNREACHABLE])), TOO_MANY);
    const { errors } = assemble(
      `(func $p (result ${'i32 '.repeat(1000)}) unreachable) (func ${
        'call $p '.repeat(1000)
      } unreachable)`,
    );
    assertStringIncludes(errors, TOO_MANY);
  });

  it('a module may have as many as it has bytes, and the free ones', () => {
    const operands = FREE_PLACEHOLDERS + 20_000;
    const nops = times(30_000, [NOP]);
    assertEquals(verdict(module(0, [...nops, UNREACHABLE, ...fixed(operands), DROP])), '');
  });

  it('operands that are there are not counted', () => {
    const n = FREE_PLACEHOLDERS * 2;
    const code = [...times(n, [0x41, 0]), ...fixed(n), DROP];
    assertEquals(verdict(module(0, code)), '');
  });

  // 26 s before, 0.1 now, and with the square of the size: each statement walked them all.
  it('40,000 statements beside 40,000 waiting values, in text and in binary', () => {
    const bytes = module(1000, [...times(40, [0x10, 0]), ...times(40_000, [NOP]), UNREACHABLE]);
    const read = cpuMs(() => assertEquals(verdict(bytes), ''));
    assert(read < 6000, `${read | 0} ms of CPU to read`);
    const parse = cpuMs(() =>
      assertEquals(
        assemble(`(func $p (result ${'i32 '.repeat(1000)}) unreachable)
          (func ${'call $p '.repeat(40)} ${'nop '.repeat(40_000)} unreachable)`).errors,
        '',
      )
    );
    assert(parse < 6000, `${parse | 0} ms of CPU to parse`);
  });

  it('40,000 values dropped one by one', () => {
    const bytes = module(1000, [...times(40, [0x10, 0]), ...times(40_000, [DROP])]);
    const read = cpuMs(() => assertEquals(verdict(bytes), ''));
    assert(read < 6000, `${read | 0} ms of CPU`);
  });
});
