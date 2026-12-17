// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * One upstream pass's figure from passrank.ts, by function, on one of the six: the control
 * (binaryang's -Oz after upstream's bare read-and-write of our -Oz) against binaryang's -Oz after
 * the pass. Prints the functions whose bodies shrink most. When the pass adds or removes
 * functions the indices no longer line up, and it says so instead.
 *
 * `DUMP=<prefix>` also writes `<prefix>-control.wasm` and `<prefix>-with.wasm`, for
 * `wasm-dis` and fnwat.ts.
 *
 * Usage: bun scripts/gap/passfn.ts <module.wasm> <pass> [top=25]
 */

import { writeFileSync } from 'node:fs';
import process from 'node:process';
import { codeBytes, functionSizes, ours, readSix, upstream } from './lib.ts';

const [name, pass, top] = process.argv.slice(2);
if (name === undefined || pass === undefined) {
  console.error('usage: bun scripts/gap/passfn.ts <module.wasm> <pass> [top=25]');
  process.exit(2);
}
const first = ours(readSix(name));
const control = ours(upstream(first, []));
const withPass = ours(upstream(first, [`--${pass}`]));
const dump = process.env['DUMP'];
if (dump !== undefined) {
  writeFileSync(`${dump}-control.wasm`, control);
  writeFileSync(`${dump}-with.wasm`, withPass);
}
const a = functionSizes(control);
const b = functionSizes(withPass);
const names = functionSizes(first).names;
const saved = codeBytes(control) - codeBytes(withPass);
console.log(
  `${name} ${pass}: control ${codeBytes(control)}, with ${codeBytes(withPass)} (${saved})`,
);
if (a.sizes.length !== b.sizes.length || a.imported !== b.imported) {
  console.log(
    `function counts differ (${a.imported}+${a.sizes.length} vs ${b.imported}+${b.sizes.length}): ` +
      'no per-function figures',
  );
  process.exit(0);
}
const rows = a.sizes
  .map((size, i) => ({ index: i + a.imported, saved: size - b.sizes[i]!, size }))
  .filter((r) => r.saved !== 0)
  .sort((x, y) => y.saved - x.saved);
console.log(`${rows.length} functions differ; sum ${rows.reduce((t, r) => t + r.saved, 0)}`);
for (const r of rows.slice(0, Number(top ?? 25))) {
  const label = names.get(r.index) ?? '';
  console.log(
    `${String(r.saved).padStart(6)}  of ${String(r.size).padStart(6)}  #${r.index} ${label}`,
  );
}
