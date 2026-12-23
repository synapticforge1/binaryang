// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// How large one type may be, and what its users cost (the release review of 4.3.0, 2026-12-23;
// ir/limits.ts): a function or a branch names a type in a byte, so 11 KB of functions of 5,000
// parameters took 923 MB to read. And what a reader took n² steps for: n calls beside n imports,
// n `struct.new_default` of n fields.

import { describe, it } from 'node:test';
import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import process from 'node:process';

import { formatErrors } from '../../../src/core/error.ts';
import { allFeatures } from '../../../src/core/feature.ts';
import { MAX_MATERIALIZED_LOCALS } from '../../../src/ir/limits.ts';
import { wasm2wat } from '../../../src/tools/wasm2wat.ts';
import { wasmValidate } from '../../../src/tools/wasm-validate.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';

const features = { features: allFeatures() };
const leb = (v: number): number[] => v < 128 ? [v] : [(v & 127) | 128, ...leb(v >>> 7)];
const section = (id: number, body: readonly number[]) => [id, ...leb(body.length), ...body];
const times = (n: number, code: readonly number[]) => Array.from({ length: n }, () => code).flat();
const vec = (items: readonly (readonly number[])[]) => [...leb(items.length), ...items.flat()];
const type = (params: number, results: number) => [
  ...[0x60, ...leb(params), ...times(params, [0x7f])],
  ...[...leb(results), ...times(results, [0x7f])],
];
const struct = (fields: number) => [0x5f, ...leb(fields), ...times(fields, [0x7f, 0])];
const func = (code: readonly number[]) => [...leb(code.length + 2), 0, ...code, 0x0b];
const module = (...sections: (readonly number[])[]) =>
  Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...sections.flat()]);
const verdict = (bytes: Uint8Array) => formatErrors(wasmValidate(bytes, features).errors);
const textErrors = (fields: string) =>
  formatErrors(wat2wasm(`(module ${fields})`, features).errors);
const cpuMs = (work: () => void) => {
  const t = process.cpuUsage();
  work();
  const { user, system } = process.cpuUsage(t);
  return (user + system) / 1000;
};
const i32s = (n: number) => 'i32 '.repeat(n);

describe('the size of one type', () => {
  it('1,000 parameters, 1,000 results and 10,000 fields; one more is refused, in both forms', () => {
    const cases: [string, number, (n: number) => number[], (n: number) => string][] = [
      ['param', 1000, (n) => type(n, 0), (n) => `(type (func (param ${i32s(n)})))`],
      ['result', 1000, (n) => type(0, n), (n) => `(type (func (result ${i32s(n)})))`],
      ['field', 10_000, struct, (n) => `(type (struct (field ${i32s(n)})))`],
    ];
    for (const [what, max, binary, text] of cases) {
      assertEquals(verdict(module(section(1, vec([binary(max)])))), '', what);
      assertEquals(textErrors(text(max)), '', what);
      const over = `${what} count ${max + 1} exceeds the limit of ${max}`;
      assertStringIncludes(verdict(module(section(1, vec([binary(max + 1)])))), over);
      assertStringIncludes(textErrors(text(max + 1)), over);
    }
    assertStringIncludes(textErrors(`(func (block (param ${i32s(1001)})))`), 'exceeds the limit');
  });

  it('parameters count as locals of the module, in functions and imports', () => {
    const many = MAX_MATERIALIZED_LOCALS / 1000 + 20; // 1,020 functions of 1,000 parameters: 6 KB
    const functions = module(
      section(1, vec([type(1000, 0)])),
      section(3, vec(times(many, [0]).map((t) => [t]))),
      section(10, vec(Array.from({ length: many }, () => func([])))),
    );
    assertStringIncludes(verdict(functions), 'too many locals');
    const imports = module(
      section(1, vec([type(1000, 0)])),
      section(2, vec(Array.from({ length: many }, () => [1, 0x6d, 1, 0x66, 0, 0]))),
    );
    assertStringIncludes(verdict(imports), 'too many locals');
    const text = `(type $t (func (param ${i32s(1000)}))) ${'(func (type $t))'.repeat(many)}`;
    assertStringIncludes(textErrors(text), 'too many locals');
  });

  it('results of functions, and parameters of tags, are held to the same number', () => {
    const many = MAX_MATERIALIZED_LOCALS / 1000 + 20;
    const functions = module(
      section(1, vec([type(0, 1000)])),
      section(3, vec(Array.from({ length: many }, () => [0]))),
      section(10, vec(Array.from({ length: many }, () => func([0])))),
    );
    assertStringIncludes(verdict(functions), 'too many function results');
    const tags = module(
      section(1, vec([type(1000, 0)])),
      section(13, vec(Array.from({ length: many }, () => [0, 0]))),
    );
    assertStringIncludes(verdict(tags), 'too many function results');
    const some = `(type $r (func (result ${i32s(1000)}))) (type $p (func (param ${i32s(1000)})))`;
    for (const user of ['(func (type $r) unreachable)', '(tag (type $p))']) {
      const text = `${some} ${user.repeat(many)}`;
      assertStringIncludes(textErrors(text), 'too many function results', user);
      assertStringIncludes(textErrors(`${user.repeat(many)} ${some}`), 'too many function results');
    }
  });

  it('text that would be written over the limits of a binary is refused', () => {
    // 1,000 functions of 1,000 parameters fit; the locals another declares are too many for 7 KB.
    const text = `(type $t (func (param ${i32s(1000)}))) ${'(func (type $t))'.repeat(1000)}
      (func (local ${i32s(30_000)}))`;
    assertStringIncludes(textErrors(text), 'too many locals');
  });
});

describe('what the users of a type cost', () => {
  it('branches with many values read back from the text `wasm2wat` writes', () => {
    // 200 `br_if`s of 1,000 values: the text was refused for the placeholders they were given.
    const code = [...times(1000, [0x41, 0]), ...times(200, [0x41, 0, 0x0d, 0])];
    const bytes = module(
      section(1, vec([type(0, 1000)])),
      section(3, [1, 0]),
      section(10, vec([func(code)])),
    );
    assertEquals(verdict(bytes), '');
    for (const fold of [false, true]) {
      const back = wat2wasm(wasm2wat(bytes, { ...features, fold }).text, features);
      assertEquals(formatErrors(back.errors), '');
      assertEquals([...back.binary.slice(0, bytes.length)], [...bytes]);
    }
  });

  it('time to read text grows with it, not with its square', () => {
    const n = 40_000; // 7 to 20 s each before
    const types = Array.from({ length: n }, (_, i) => `(type $t${i} (func))`).join('');
    const cases: [string, string][] = [
      ['functions beside imports', '(import "m" "f" (func))'.repeat(n) + '(func)'.repeat(n)],
      ['functions of a named type', types + `(func (type $t${n - 1}))`.repeat(n)],
      ['blocks of a named type', `${types}(func ${`(block (type $t${n - 1}))`.repeat(n)})`],
    ];
    for (const [what, fields] of cases) {
      let found = '?';
      const ms = cpuMs(() => found = textErrors(fields));
      assertEquals(found, '', what);
      assert(ms < 5000, `${what}: ${ms} ms`);
    }
  });

  it('time grows with the module, not with its square', () => {
    const calls = (n: number) =>
      module(
        section(1, vec([type(0, 0)])),
        section(2, vec(Array.from({ length: n }, () => [1, 0x6d, 1, 0x66, 0, 0]))),
        section(3, [1, 0]),
        section(10, vec([func(times(n, [0x10, ...leb(n - 1)]))])),
      );
    const structs = (n: number) =>
      module(
        section(1, vec([struct(n), type(0, 0)])),
        section(3, [1, 1]),
        section(10, vec([func(times(4 * n, [0xfb, 1, 0, 0x1a]))])),
      );
    const table = (n: number) =>
      module(
        section(1, vec([type(0, 1000)])),
        section(3, [1, 0]),
        section(
          10,
          vec([func([...times(1001, [0x41, 0]), 0x0e, ...leb(n), ...times(n + 1, [0])])]),
        ),
      );
    for (
      const [what, bytes] of [
        ['calls beside imports', calls(20_000)], // 9 s before
        ['struct.new_default', structs(10_000)], // 400,000,000 fields looked at before
        ['br_table', table(100_000)], // 100,000,000 values
      ] as const
    ) {
      let found = '?';
      const ms = cpuMs(() => found = verdict(bytes));
      assertEquals(found, '', what);
      assert(ms < 3000, `${what}: ${ms} ms`);
    }
  });
});
