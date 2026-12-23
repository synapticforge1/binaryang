// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// A function, import or tag may name a type the text declares later. Its parameters come before the
// locals it declares, so the names and indices of those are known only with the type. Until the
// 4.3.0 review (2026-12-23) they were given out first: `local.get $x` read the parameter.

import { describe, it } from 'node:test';
import { assertEquals, assertStringIncludes } from '@std/assert';

import { formatErrors } from '../../../src/core/error.ts';
import { wasm2wat } from '../../../src/tools/wasm2wat.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';

const TYPE = '(type $t (func (param i32) (result i32)))';
const assembled = (fields: string): Uint8Array => {
  const { binary, errors } = wat2wasm(`(module ${fields})`);
  assertEquals(formatErrors(errors), '', fields);
  return binary;
};
const run = (binary: Uint8Array, imports: WebAssembly.Imports = {}): unknown => {
  const { exports } = new WebAssembly.Instance(
    new WebAssembly.Module(binary as BufferSource),
    imports,
  );
  return (exports['f'] as (x: number) => unknown)(42);
};

describe('a type use before its type', () => {
  const uses: Record<string, [body: string, result: number]> = {
    'a declared local by name': ['(local $x i32) local.get $x', 0],
    'the parameter by index': ['(local $x i32) local.get 0', 42],
    'a declared local by index': ['(local i32 i32) i32.const 7 local.set 2 local.get 2', 7],
    'two names': [
      '(local $x i32) (local $y i32) local.get 0 local.set $y local.get $y local.get $x i32.sub',
      42,
    ],
    'a block parameter beside it': ['(local $x i32) local.get 0 (block (type $t))', 42],
  };
  for (const [what, [body, result]] of Object.entries(uses)) {
    it(what, () => {
      const func = `(func (export "f") (type $t) ${body})`;
      const after = assembled(`${func} ${TYPE}`);
      assertEquals(run(after), result);
      assertEquals([...after], [...assembled(`${TYPE} ${func}`)]);
      // And the names go with them.
      assertEquals([...assembled(wasm2wat(after).text.slice(8, -2))], [...after]);
    });
  }

  it('in an import, by name and by index', () => {
    for (const named of ['$t', '0']) {
      const binary = assembled(
        `(import "m" "g" (func $g (type ${named}))) (func (export "f") (type $t) ` +
          `local.get 0 call $g) ${TYPE}`,
      );
      assertEquals(run(binary, { m: { g: (x: number) => x + 1 } }), 43);
    }
  });

  it('in a tag', () => {
    const fields = '(tag $e (type $p)) (func (export "f") (param i32) (result i32) ' +
      '(block $h (result i32) (try_table (catch $e $h) (throw $e (local.get 0))) unreachable))';
    assertEquals(run(assembled(`${fields} (type $p (func (param i32)))`)), 42);
  });

  it('that names no type is still refused', () => {
    const { errors } = wat2wasm('(module (func (type $none)))');
    assertStringIncludes(formatErrors(errors), '$none');
  });
});

describe('a type use of a type only an inline signature makes', () => {
  // Each with the same module, its implicit types written out in front: the same bytes.
  const P = '(type (func (param i32) (result i32)))';
  const V = '(type (func))';
  const modules: Record<string, [types: string, fields: string]> = {
    'before the function that makes it': [
      P,
      '(func (type 0) (local $x i32) local.get $x) (func (param i32) (result i32) local.get 0)',
    ],
    'after it, and called': [
      P,
      '(func (param i32) (result i32) i32.const 5 local.get 0 call 1 i32.add) ' +
      '(func (type 0) (local $x i32) local.get $x)',
    ],
    'made by a block, used by a call_indirect': [
      `(type (func (result i32))) ${V} ${P}`,
      '(table 1 funcref) (func (result i32) i32.const 9 i32.const 5 i32.const 0 ' +
      'call_indirect (type 2) i32.add) (func i32.const 1 (block (param i32) (result i32)) drop)',
    ],
    'by a block and a loop': [
      P,
      '(func (param i32) (result i32) local.get 0 (block (type 0) (br 0)) (loop (type 0)))',
    ],
    'by an import': [
      P,
      '(import "m" "f" (func (param i32) (result i32))) (import "m" "g" (func (type 0))) ' +
      '(func (result i32) i32.const 1 call 1)',
    ],
    'by a tag': [
      '(type (func (param i32)))',
      '(tag (param i32)) (tag (type 0)) (func i32.const 3 i32.const 3 drop throw 1)',
    ],
    // As operands of each other they would nest too deep.
    'by hundreds of calls in a row': [
      V,
      `(table 1 funcref) (func ${'i32.const 0 call_indirect (type 0) '.repeat(400)})`,
    ],
    // Each call leaves nothing: taken for a value, it would nest in the `i32.add` after it.
    ...Object.fromEntries(
      [
        'call 1',
        'i32.const 0 call_indirect (type 1)',
        'ref.func 1 call_ref 1',
        'block (type 1) end',
      ]
        .map((use): [string, [string, string]] => [
          `by hundreds of \`${use}\` between other instructions`,
          [
            `(type (func (result i32))) ${V}`,
            `(table 1 funcref) (elem declare func 1) (func (result i32) ${
              'i32.const 1 '.repeat(401)
            }
              ${`${use} i32.add `.repeat(400)}) (func (type 1)) (func)`,
          ],
        ]),
    ),
  };
  for (const [what, [types, fields]] of Object.entries(modules)) {
    it(what, () => {
      const bytes = assembled(fields);
      assertEquals([...bytes], [...assembled(`${types} ${fields}`)]);
      new WebAssembly.Module(bytes as BufferSource);
    });
  }

  it('counts toward the limit on locals', () => {
    const text = `(module ${'(func (type 0))'.repeat(1100)} (func (param ${'i32 '.repeat(1000)})))`;
    assertStringIncludes(formatErrors(wat2wasm(text).errors), 'too many locals');
  });
});

it('a block of a type without results is no operand of what follows', () => {
  // By a type and with no type at all: the same instructions, so the same trees, as deep.
  for (
    const block of ['block (type $v) end', 'loop (type $v) end', 'i32.const 1 if (type $v) end']
  ) {
    const body = (b: string) =>
      `(type $v (func)) (func (result i32) ${'i32.const 1 '.repeat(401)} ${
        `${b} i32.add `.repeat(400)
      })`;
    const plain = assembled(body(block.replace(' (type $v)', '')));
    assertEquals(assembled(body(block)).length, plain.length, block);
  }
});

describe('a type use that does not fit is refused', () => {
  const refused: Record<string, [fields: string, error: string]> = {
    'a tag that restates its type wrongly': [
      '(type $p (func (param i32))) (tag (type $p) (param i64))',
      'inline function type does not match explicit type',
    ],
    'a tag of a struct type': ['(type $p (struct)) (tag (type $p))', 'type'],
    'a block of an unknown type': ['(func (block (type $nope)))', 'unknown type $nope'],
  };
  for (const [what, [fields, error]] of Object.entries(refused)) {
    it(what, () => {
      const { errors } = wat2wasm(`(module ${fields})`, { validate: true });
      assertStringIncludes(formatErrors(errors), error);
    });
  }
});
