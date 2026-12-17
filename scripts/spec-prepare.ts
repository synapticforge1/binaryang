// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module scripts/spec-prepare
 *
 * Split the WebAssembly spec testsuite's `.wast` scripts into modules plus JSON
 * assertion manifests, ready for `scripts/spec-testsuite.ts`.
 *
 * `.wast` files are SCRIPTS — modules interleaved with assertions — so they
 * cannot be fed to a module reader directly. Upstream `wast2json` does the
 * split, which is also why it must be on PATH.
 *
 * ```sh
 * bun run spec:prepare            # uses the default suite path
 * bun run spec:prepare <src> <out>
 * ```
 *
 * ⚠️ The suite lives in a SIBLING repo and is READ ONLY. Output goes only to
 * `<out>`, never beside the sources.
 *
 * ## The feature set is the whole design of this script
 *
 * 🔑 **`--enable-all` is WRONG here, and not for the reason it looks.** It does
 * not merely permit more — it changes what `wast2json` EMITS. With it, the
 * splitter produced binaries using the experimental *compact imports* proposal,
 * whose import-kind byte is `0x7F`. Those are not standard wasm: V8 rejects them
 * outright with *"Invalid import kind 127, enable with
 * --experimental-wasm-compact-imports"*.
 *
 * The harness then reported 58 "valid modules REJECTED" that were nothing of the
 * kind — our reader was right and the corpus was wrong. **A test corpus built
 * with the wrong flags measures the flags, not the code.**
 *
 * Going the other way is just as wrong: with the DEFAULT feature set only 157 of
 * 257 files convert, silently dropping SIMD, GC, threads, tail calls and more —
 * proposals this toolchain does support. That looks like a pass because the
 * failures never enter the corpus at all.
 *
 * So the set below is explicit: every proposal wabt-ts's `Features` claims,
 * MINUS the two it declares but its binary reader does not implement. Those are
 * tracked as a finding rather than hidden by a flag.
 */

/**
 * ⚠️ Deliberately NOT `--enable-all`.
 *
 * Excluded, and why:
 * - `compact-imports` — emits a `0x7F` import kind that is not standard wasm.
 *   wabt-ts declares `Features.compactImports` but the binary reader does not
 *   implement it (`unknown import kind: 127`). A declared flag is not an
 *   implementation; enabling it here would hide that gap behind 58 fake
 *   failures.
 * - `wide-arithmetic` — same shape: declared in `Features`, unimplemented.
 */

import { mkdir, readdir, rm } from 'node:fs/promises';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const FEATURES = [
  '--enable-exceptions',
  '--enable-threads',
  '--enable-function-references',
  '--enable-tail-call',
  '--enable-annotations',
  '--enable-code-metadata',
  '--enable-gc',
  '--enable-memory64',
  '--enable-multi-memory',
  '--enable-extended-const',
  '--enable-relaxed-simd',
  '--enable-custom-page-sizes',
];

// The sibling wasmtk checkout's vendored testsuite, found from this repo's own location (wasmtk
// and binaryang are siblings, cmem/working-rules.md § Sibling repositories). 🔧 Until 2026-10-22
// this was an absolute path on the owner's machine: personal drive paths are never public
// (owner, 2026-10-22).
const DEFAULT_SRC = fileURLToPath(
  new URL('../../wasmtk/tests/module/wasm_wast/testsuite-main', import.meta.url),
);

// `||` not `??`: an EMPTY argument is a caller saying "use the default", and
// `??` passes it straight through to `readDir`, which fails with the unhelpful
// "Empty path is not allowed".
const src = process.argv.slice(2)[0] || DEFAULT_SRC;
const out = process.argv.slice(2)[1] || process.env['SPEC_OUT'];
if (!out) {
  console.error('usage: spec-prepare.ts [srcDir] <outDir>   (or set SPEC_OUT)');
  process.exit(2);
}

const wasts: string[] = [];
for (const e of await readdir(src, { withFileTypes: true })) {
  if (e.isFile() && e.name.endsWith('.wast')) wasts.push(e.name);
}
// And the suite's `custom/` folder (custom sections and annotations: `name_annot`,
// `custom_annot`, `branch_hint`). 🔧 Only the top level was read, so those never ran (security
// review round 4, R2-6). Prepared as `custom-<name>`, beside the rest.
const customDir = `${src}/custom`;
const customs = await readdir(customDir, { withFileTypes: true }).catch(() => []);
for (const e of customs) {
  if (e.isFile() && e.name.endsWith('.wast')) wasts.push(`custom/${e.name}`);
}
wasts.sort();
if (wasts.length === 0) {
  console.error(`spec-prepare: no .wast files under ${src}`);
  process.exit(1);
}

await mkdir(out, { recursive: true });
let ok = 0;
const failed: string[] = [];

let viaWasmTools = 0;

for (const name of wasts) {
  const base = name.replace(/\.wast$/, '').replace('/', '-');
  const dir = `${out}/${base}`;
  await mkdir(dir, { recursive: true });
  const cmd = spawnSync('wast2json', [...FEATURES, '-o', `${dir}/${base}.json`, `${src}/${name}`], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  if (cmd.status === 0) {
    ok++;
    continue;
  }
  // G2: `wast2json` 1.0.41 cannot split the 30 GC-proposal files — the very
  // files that test the proposal this toolchain implements and upstream wabt
  // does not, so they were the LEAST safe thirty to be missing. `wasm-tools`
  // splits all of them, into the same layout with a few command types of its
  // own (`module_definition`, `module_instance`, modules given as TEXT); the
  // harness reads those.
  await rm(dir, { recursive: true }).catch(() => {});
  await mkdir(dir, { recursive: true });
  const wtOut = spawnSync(
    'wasm-tools',
    [
      'json-from-wast',
      `${src}/${name}`,
      '--wasm-dir',
      dir,
      '-o',
      `${dir}/${base}.json`,
      '--pretty',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  if (wtOut.status === 0) {
    ok++;
    viaWasmTools++;
  } else {
    failed.push(base);
    await rm(dir, { recursive: true }).catch(() => {});
  }
}

console.log(`prepared ${ok} of ${wasts.length} .wast files into ${out}`);
if (viaWasmTools > 0) {
  console.log(`  ${viaWasmTools} of them via wasm-tools json-from-wast (wast2json could not)`);
}
if (failed.length > 0) {
  // Not an error: neither splitter could take these. Named so the harness's
  // coverage is never mistaken for the suite's.
  console.log(`skipped ${failed.length} (neither wast2json nor wasm-tools could split them):`);
  console.log('  ' + failed.join(' '));
}
