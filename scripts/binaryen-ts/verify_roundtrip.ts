// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module scripts/binaryen-ts/verify_roundtrip
 *
 * Verifies parser/encoder round-trip on the corpus: parse a .wasm to IR,
 * encode back to bytes, parse the result, confirm function/global/data counts
 * survive and the second parse succeeds with no diagnostics.
 *
 * Run:
 *   bun scripts/v8.ts scripts/binaryen-ts/verify_roundtrip.ts
 *
 * @license MIT
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { readForPasses } from '../../src/ir/prepare.ts';
import { writeWasm } from '../../src/ir/write-wasm.ts';
import { walkExpression } from '../../src/ir/walk.ts';
import type { WasmModule } from '../../src/ir/module.ts';

const ROOT = new URL('../../upstream/binaryen/test', import.meta.url).pathname.replace(/^\//, '');

async function findWasmFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function recurse(d: string): Promise<void> {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) await recurse(full);
      else if (e.isFile() && e.name.endsWith('.wasm')) out.push(full);
    }
  }
  await recurse(dir);
  return out;
}

function summary(mod: WasmModule): { fns: number; globals: number; data: number; exprs: number } {
  let exprs = 0;
  for (const fn of mod.functions) {
    if (!fn.body) continue;
    walkExpression(fn.body, () => {
      exprs++;
    });
  }
  return {
    fns: mod.functions.length,
    globals: mod.globals.length,
    data: mod.dataSegments.length,
    exprs,
  };
}

async function validates(bytes: Uint8Array): Promise<{ ok: boolean; err?: string }> {
  try {
    await WebAssembly.compile(bytes as BufferSource);
    return { ok: true };
  } catch (e) {
    return { ok: false, err: e instanceof Error ? e.message : String(e) };
  }
}

const rel = (f: string): string => path.relative(ROOT, f).split(path.sep).join('/');

const files = await findWasmFiles(ROOT);
const ok: string[] = [];
const reparseFail: { file: string; err: string }[] = [];
const drift: {
  file: string;
  before: ReturnType<typeof summary>;
  after: ReturnType<typeof summary>;
}[] = [];
const validateFail: { file: string; err: string }[] = [];
/**
 * Files rejected by the FIRST parse. These used to be `continue`d past without
 * being counted anywhere, so the summary could report "0 failures" while
 * silently not exercising part of the corpus — the only way to notice was that
 * the category totals no longer added up to the file count. They are legitimate
 * (malformed crash fixtures, invalid-magic fuzz inputs, component-model files,
 * and loud non-MVP rejections), but they must be VISIBLE.
 */
const parseFail: { file: string; err: string }[] = [];

for (const file of files) {
  const buf = await fs.readFile(file);
  let mod1: WasmModule;
  try {
    mod1 = readForPasses(new Uint8Array(buf), file);
  } catch (e) {
    parseFail.push({
      file: rel(file),
      err: e instanceof Error ? e.message : String(e),
    });
    continue;
  }
  let bytes2: Uint8Array;
  try {
    bytes2 = writeWasm(mod1);
  } catch (e) {
    reparseFail.push({
      file: path.relative(ROOT, file).replace(/\\/g, '/'),
      err: 'encode: ' + (e instanceof Error ? e.message : String(e)),
    });
    continue;
  }
  let mod2: WasmModule;
  try {
    mod2 = readForPasses(bytes2, file + '::roundtrip');
  } catch (e) {
    reparseFail.push({
      file: path.relative(ROOT, file).replace(/\\/g, '/'),
      err: 'reparse: ' + (e instanceof Error ? e.message : String(e)),
    });
    continue;
  }
  // Skip validation for inputs that don't themselves validate
  // (intentionally-malformed test fixtures).
  const inputValid = await validates(new Uint8Array(buf));
  if (inputValid.ok) {
    const outputValid = await validates(bytes2);
    if (!outputValid.ok) {
      validateFail.push({
        file: path.relative(ROOT, file).replace(/\\/g, '/'),
        err: outputValid.err ?? '',
      });
    }
  }
  const s1 = summary(mod1);
  const s2 = summary(mod2);

  // Entity counts are exact. Expression counts are checked for CONVERGENCE:
  // constructs that are legitimately REWRITTEN on decode (block/loop/if
  // parameters spilled to locals, a mixed-target br_table turned into a
  // dispatch trampoline) add local.set/local.get nodes on the first trip. What
  // must never happen is growth that keeps going — the `unreachable-pops`
  // defect added an expression on EVERY trip. Mirrors
  // tests/binaryen-ts/binary/corpus_roundtrip.test.ts.
  let s3 = s2;
  if (s1.exprs !== s2.exprs) {
    try {
      s3 = summary(readForPasses(writeWasm(mod2), file));
    } catch {
      s3 = { ...s2, exprs: -1 };
    }
  }
  if (s1.fns !== s2.fns || s1.globals !== s2.globals || s1.data !== s2.data) {
    drift.push({ file: rel(file), before: s1, after: s2 });
  } else if (s2.exprs !== s3.exprs) {
    drift.push({ file: rel(file), before: s2, after: s3 });
  } else {
    ok.push(rel(file));
  }
}

console.log(`# round-trip results`);
console.log(`OK (exact):       ${ok.length}`);
console.log(`encode/reparse:   ${reparseFail.length}`);
console.log(`structural drift: ${drift.length}`);
console.log(`WebAssembly validate fails: ${validateFail.length}`);
console.log(`rejected on input parse:    ${parseFail.length}`);
const accounted = ok.length + reparseFail.length + drift.length + parseFail.length;
console.log(`files seen: ${files.length} (accounted for: ${accounted})`);
if (accounted !== files.length) {
  console.log(`!! ${files.length - accounted} file(s) fell through every category`);
}
console.log();

if (validateFail.length > 0) {
  console.log('## WebAssembly.compile failures on re-encoded output:');
  for (const f of validateFail.slice(0, 20)) {
    console.log(`  ${f.file}: ${f.err.slice(0, 140)}`);
  }
  console.log();
}

if (parseFail.length > 0) {
  console.log('## rejected on input parse (expected: malformed / non-MVP fixtures):');
  for (const f of parseFail) console.log(`  ${f.file}: ${f.err.slice(0, 110)}`);
  console.log();
}

if (reparseFail.length > 0) {
  console.log('## encode/reparse failures:');
  for (const f of reparseFail) console.log(`  ${f.file}: ${f.err.slice(0, 120)}`);
  console.log();
}

if (drift.length > 0) {
  console.log('## structural drift:');
  for (const d of drift) {
    console.log(`  ${d.file}:`);
    console.log(`    before: ${JSON.stringify(d.before)}`);
    console.log(`    after:  ${JSON.stringify(d.after)}`);
  }
}
