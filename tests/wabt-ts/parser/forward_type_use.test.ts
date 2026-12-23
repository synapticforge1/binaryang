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
