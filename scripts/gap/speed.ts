// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * RUN speed of two builds of the six (emit.ts output), the owner's second target for open-work
 * 31 (cmem/optimizer.md: "smaller file and faster run"). Each call runs `run(N)` on a fresh
 * instance, `_initialize` first, as benches/browser-opt/worker.ts does; a figure is the median of
 * REPS calls; three trials, A and B interleaved. Every checksum must equal the original module's.
 * Run it on both engines: V8 (`bun scripts/v8.ts scripts/gap/speed.ts …`) and JavaScriptCore
 * (`bun scripts/gap/speed.ts …`). A pair whose outputs are byte-identical shows the noise.
 *
 * Usage: speed.ts <dirA> <dirB> [N=300] [REPS=21]
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { readSix, sixNames } from './lib.ts';

const [dirA, dirB, n, reps] = process.argv.slice(2);
if (dirA === undefined || dirB === undefined) {
  console.error('usage: speed.ts <dirA> <dirB> [N=300] [REPS=21]');
  process.exit(2);
}
const N = Number(n ?? 300);
const REPS = Number(reps ?? 21);
type Run = (n: number) => number;

const compile = (bytes: Uint8Array) => new WebAssembly.Module(bytes as BufferSource);
function fresh(mod: WebAssembly.Module): Run {
  const ex = new WebAssembly.Instance(mod, {}).exports as Record<string, unknown>;
  if (typeof ex['_initialize'] === 'function') (ex['_initialize'] as () => void)();
  return ex['run'] as Run;
}
const median = (xs: readonly number[]) => [...xs].sort((x, y) => x - y)[xs.length >> 1]!;
function time(mod: WebAssembly.Module): number {
  const times: number[] = [];
  for (let i = 0; i < REPS; i++) {
    const run = fresh(mod);
    const start = performance.now();
    run(N);
    times.push(performance.now() - start);
  }
  return median(times);
}

const engine = 'Bun' in globalThis ? 'JSC' : 'V8';
let differs = 0;
for (const name of sixNames()) {
  const expected = fresh(compile(readSix(name)))(N);
  const a = compile(readFileSync(join(dirA, name)));
  const b = compile(readFileSync(join(dirB, name)));
  if (fresh(a)(N) !== expected || fresh(b)(N) !== expected) {
    differs++;
    console.log(`${name}: CHECKSUM DIFFERS from the original's`);
    continue;
  }
  const ta: number[] = [];
  const tb: number[] = [];
  for (let k = 0; k < 3; k++) {
    ta.push(time(a));
    tb.push(time(b));
  }
  const ma = median(ta);
  const mb = median(tb);
  const trials = (t: number[]) => t.map((x) => x.toFixed(2)).join('/');
  console.log(
    `${engine} ${name.padEnd(22)} A ${ma.toFixed(2)}  B ${mb.toFixed(2)} ms ` +
      `(${((mb / ma - 1) * 100).toFixed(1)}%)  trials A ${trials(ta)} B ${trials(tb)}`,
  );
}
process.exit(differs > 0 ? 1 : 0);
