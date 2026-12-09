// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// A function with no `(type …)` has the implicit type `(sub final (func …))` in a rec group of its
// own, so only a FINAL type with no supertype can stand for it. 🔧 The interner reused any
// singleton type with the signature, and gave such a function the open `(sub (func))` written
// before it: the type section said `$t1`, the source meant a type a `call_indirect (type $t1)`
// does not match. Found when wasm-tools 1.264 fixed the same choice (type-subtyping.wast
// modules 15 and 16, 2026-12-08); 1.263 made it too.

import { test } from 'node:test';
import { expect } from '@std/expect';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { wasm2wat } from '../../../src/tools/wasm2wat.ts';

const typeOfFunc = (wat: string, index: number): string => {
  const text = wasm2wat(wat2wasm(wat, { textForm: false }).binary).text;
  // `(func (;1;) (export "f") (type $final))`: the type by name, or by index when it has none.
  const line = text.split('\n').find((l) => l.includes(`(func (;${index};)`));
  return line?.match(/\(type ([^)]+)\)/)?.[1] ?? '?';
};

test('an implicit (func) takes the final type, not an open (sub (func)) before it', () => {
  const wat = `(module
    (type $open (sub (func)))
    (type $final (sub final (func)))
    (func (type $open))
    (func (export "f")))`;
  expect(typeOfFunc(wat, 1)).toBe('$final');
});

test('nor a subtype: an implicit (func) beside only (sub $t (func)) types gets a new one', () => {
  const wat = `(module
    (type $t1 (sub (func)))
    (type $t2 (sub $t1 (func)))
    (func (export "f")))`;
  expect(typeOfFunc(wat, 0)).toBe('2');
});

test('a bare (func) type is final, and still the one reused', () => {
  const wat = `(module
    (type $open (sub (func)))
    (type $bare (func))
    (func (export "f")))`;
  expect(typeOfFunc(wat, 0)).toBe('$bare');
});

test('so a call_indirect against the open type traps on the implicit-typed function', async () => {
  const wat = `(module
    (type $open (sub (func)))
    (type $final (sub final (func)))
    (table funcref (elem $g))
    (func $g)
    (func (export "f") (call_indirect (type $open) (i32.const 0))))`;
  const { instance } = await WebAssembly.instantiate(
    wat2wasm(wat, { textForm: false }).binary as BufferSource,
  );
  expect(() => (instance.exports['f'] as () => void)()).toThrow(/signature|type/i);
});
