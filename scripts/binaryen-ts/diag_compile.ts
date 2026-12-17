// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module scripts/binaryen-ts/diag_compile
 *
 * Parse + encode a corpus file and run the real WebAssembly.compile() validator
 * on the re-encoded output, reporting the exact validation error.
 *
 * Run:
 *   bun scripts/v8.ts scripts/binaryen-ts/diag_compile.ts <relpath-under-upstream/binaryen/test>
 *
 * @license MIT
 */

import * as fs from 'node:fs/promises';
import { readForPasses } from '../../src/ir/prepare.ts';
import { writeWasm } from '../../src/ir/write-wasm.ts';

import process from 'node:process';

const ROOT = new URL('../../upstream/binaryen/test/', import.meta.url).pathname.replace(/^\//, '');
const rel = process.argv.slice(2)[0];
const orig = new Uint8Array(await fs.readFile(ROOT + rel));
const re = writeWasm(readForPasses(orig));
try {
  await WebAssembly.compile(re as BufferSource);
  console.log('OK compiles');
} catch (e) {
  console.log('COMPILE ERR:', (e as Error).message);
}
