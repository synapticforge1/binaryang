// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module scripts/binaryen-ts/bisect_pass
 *
 * Isolate which optimization pass turns a (valid) parsed module into invalid
 * wasm. Runs each named pass individually (parse → single pass → encode →
 * WebAssembly.compile) and reports per-pass validity, then runs the cumulative
 * -Oz pipeline prefix-by-prefix to find the first breaking step.
 *
 * Run:
 *   bun scripts/v8.ts scripts/binaryen-ts/bisect_pass.ts <relpath>
 *
 * @license MIT
 */

import * as fs from 'node:fs/promises';
import { readForPasses } from '../../src/ir/prepare.ts';
import { writeWasm } from '../../src/ir/write-wasm.ts';
import { createPass, PassRunner } from '../../src/passes/pass.ts';
import process from 'node:process';
import '../../src/passes/index.ts'; // side-effect: register all built-in passes

const ROOT = new URL('../../upstream/binaryen/test/', import.meta.url).pathname.replace(/^\//, '');
const rel = process.argv.slice(2)[0];
const orig = new Uint8Array(await fs.readFile(ROOT + rel));

const OZ = [
  'DCE',
  'PickLoadSigns',
  'Vacuum',
  'RemoveUnusedBrs',
  'RemoveUnusedNames',
  'OptimizeInstructions',
  'CoalesceLocals',
  'SimplifyLocals',
  'LocalCSE',
  'Vacuum',
  'RemoveUnusedModuleElements',
];

async function compiles(bytes: Uint8Array): Promise<string> {
  try {
    await WebAssembly.compile(bytes as BufferSource);
    return 'ok';
  } catch (e) {
    return (e as Error).message.slice(0, 110);
  }
}

console.log(`# bisect ${rel}`);
console.log(`baseline parse->encode: ${await compiles(writeWasm(readForPasses(orig)))}`);
console.log();

console.log('## each pass individually (parse -> pass -> encode):');
for (const name of [...new Set(OZ)]) {
  const mod = readForPasses(orig);
  try {
    new PassRunner(mod, { optimizeLevel: 2, shrinkLevel: 2 }).addPass(createPass(name)).run();
    console.log(`  ${name.padEnd(28)} ${await compiles(writeWasm(mod))}`);
  } catch (e) {
    console.log(`  ${name.padEnd(28)} THREW: ${(e as Error).message.slice(0, 80)}`);
  }
}

console.log();
console.log('## cumulative -Oz prefix:');
for (let i = 1; i <= OZ.length; i++) {
  const prefix = OZ.slice(0, i);
  const mod = readForPasses(orig);
  const runner = new PassRunner(mod, { optimizeLevel: 2, shrinkLevel: 2 });
  for (const n of prefix) runner.addPass(createPass(n));
  let res: string;
  try {
    runner.run();
    res = await compiles(writeWasm(mod));
  } catch (e) {
    res = 'THREW: ' + (e as Error).message.slice(0, 80);
  }
  console.log(`  [${i}] +${prefix[i - 1].padEnd(26)} ${res}`);
  if (res !== 'ok') break;
}
