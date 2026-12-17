// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module scripts/binaryen-ts/diag_driftfn
 *
 * Find which function(s) change expression count across a parse→encode→reparse
 * round-trip — these are where the encoder emits a byte stream our parser then
 * reconstructs differently (typically via empty-stack nop insertion).
 *
 * Run:
 *   bun scripts/binaryen-ts/diag_driftfn.ts <relpath>
 *
 * @license MIT
 */

import * as fs from 'node:fs/promises';
import { readForPasses } from '../../src/ir/prepare.ts';
import { writeWasm } from '../../src/ir/write-wasm.ts';
import { walkExpression } from '../../src/ir/walk.ts';
import type { Expression } from '../../src/ir/expressions.ts';

import process from 'node:process';

const ROOT = new URL('../../upstream/binaryen/test/', import.meta.url).pathname.replace(/^\//, '');
const rel = process.argv.slice(2)[0];
const orig = new Uint8Array(await fs.readFile(ROOT + rel));
const mod1 = readForPasses(orig);
const mod2 = readForPasses(writeWasm(mod1));

function count(e: Expression | null): number {
  if (!e) return 0;
  let n = 0;
  walkExpression(e, () => n++);
  return n;
}

for (let i = 0; i < mod1.functions.length; i++) {
  const c1 = count(mod1.functions[i].body);
  const c2 = count(mod2.functions[i].body);
  if (c1 !== c2) {
    console.log(`defined-fn #${i} (${mod1.functions[i].name}): ${c1} -> ${c2}  (Δ${c2 - c1})`);
  }
}
