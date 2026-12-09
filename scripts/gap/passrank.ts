// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * What each upstream pass would still save on the six (open-work 31; cmem/optimizer.md § "The
 * method"). For each module: `ours` is binaryang's -Oz of the original; the CONTROL is binaryang's
 * -Oz again after upstream's bare read-and-write of `ours`; for each pass P, binaryang's -Oz
 * after upstream P alone on `ours`. A pass's figure is the control's bytes less P's: what P finds
 * that our pipeline does not, net of the re-encode (which alone saved 4,400 once, step 8).
 *
 * Usage: bun scripts/gap/passrank.ts [pass ...]   (default: upstream's -Oz passes)
 * Progress goes to stderr, the ranking to stdout.
 */

import process from 'node:process';
import { codeBytes, ours, readSix, sixNames, upstream } from './lib.ts';

/** Upstream `wasm-opt -Oz`'s passes (binaryen 134, `--debug`; 134 added optimize-noreturn), `strip-dwarf` left out. */
const OZ_PASSES = [
  'duplicate-function-elimination',
  'remove-unused-module-elements',
  'memory-packing',
  'once-reduction',
  'global-refining',
  'gsi',
  'ssa-nomerge',
  'optimize-noreturn',
  'dce',
  'remove-unused-names',
  'remove-unused-brs',
  'optimize-instructions',
  'heap-store-optimization',
  'pick-load-signs',
  'precompute-propagate',
  'code-pushing',
  'tuple-optimization',
  'simplify-locals-nostructure',
  'vacuum',
  'reorder-locals',
  'heap2local',
  'merge-locals',
  'optimize-casts',
  'local-subtyping',
  'coalesce-locals',
  'local-cse',
  'simplify-locals',
  'code-folding',
  'merge-blocks',
  'constraint-analysis',
  'rse',
  'dae-optimizing',
  'inlining-optimizing',
  'duplicate-import-elimination',
  'merge-similar-functions',
  'simplify-globals-optimizing',
  'reorder-globals',
  'directize',
];

const passes = process.argv.length > 2 ? process.argv.slice(2) : OZ_PASSES;
const first = sixNames().map((name) => ours(readSix(name)));
const total = (f: (o: Uint8Array) => Uint8Array) =>
  first.reduce((sum, o) => sum + codeBytes(f(o)), 0);
const oursTotal = first.reduce((sum, o) => sum + codeBytes(o), 0);
const twice = total((o) => ours(o));
const control = total((o) => ours(upstream(o, [])));
console.log(
  `ours ${oursTotal} · ours twice ${twice} · control ${control} (${control - oursTotal})`,
);
const rows: [string, number][] = [];
for (const pass of passes) {
  const saved = control - total((o) => ours(upstream(o, [`--${pass}`])));
  rows.push([pass, saved]);
  console.error(`  ${pass} ${saved}`);
}
rows.sort((a, b) => b[1] - a[1]);
for (const [pass, saved] of rows) console.log(`${String(saved).padStart(7)}  ${pass}`);
