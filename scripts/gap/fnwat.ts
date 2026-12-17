// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * Prints one function, by module function index (imports counted, as passfn.ts numbers them),
 * from a `wasm-dis` text file, so two dumps of one function can be diffed:
 * `git diff --no-index a.wat b.wat`.
 *
 * Usage: bun scripts/gap/fnwat.ts <file.wat> <index>
 */

import { readFileSync } from 'node:fs';
import process from 'node:process';

const [file, index] = process.argv.slice(2);
if (file === undefined || index === undefined) {
  console.error('usage: bun scripts/gap/fnwat.ts <file.wat> <index>');
  process.exit(2);
}
const wanted = Number(index);
let n = 0;
let on = false;
for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
  if (/^ \(import "[^"]*" "[^"]*" \(func /.test(line)) {
    n++;
    continue;
  }
  if (/^ \(func /.test(line)) on = n++ === wanted;
  else if (/^ \(/.test(line)) on = false;
  if (on) console.log(line);
}
