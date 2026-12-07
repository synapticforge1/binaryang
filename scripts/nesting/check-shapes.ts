// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * Every probe shape at depths 1, 2, 3 and 5, before a long run trusts it: its bytes and its text
 * give the same module (wasm2wat, names and the unused type of the first eight aside), and every
 * stage runs it to the value it should return. Pairs `notMeasurable` skips are left out.
 *
 * Usage: bun scripts/nesting/check-shapes.ts [shape,shape,…]   (exit 1 on any failure)
 */

import process from 'node:process';
import { loadLib } from './probe.ts';
import { REPO } from './runtimes.ts';
import { notMeasurable, probeBinary, probeText, runStage, SHAPES } from './stages.ts';

const STAGES = [
  'wat2wasm',
  'read',
  'validate',
  'wasm2wat',
  'fold',
  'write',
  'interp',
  'opt',
  'opt2',
  'opt3',
  'opts',
  'optz',
  'objdump',
  'strip',
  'ctoreval',
  'bundle',
];

type Text = { text?: string; wat?: string; errors: unknown[] };
type CheckLib = {
  wat2wasm(t: string, o: object): { errors: { message?: string }[]; binary: Uint8Array };
  wasm2wat(b: Uint8Array, o?: object): Text;
  allFeatures(): unknown;
};

const lib = await loadLib(REPO);
const check = lib as unknown as CheckLib;
const norm = (x: Text) =>
  String(x.text ?? x.wat).split('\n').filter((l) => !/^ {2}\((type \(;|@custom "name")/.test(l))
    .join('\n').replace(/[)\s]+$/, '');
let failed = 0;
for (const shape of process.argv[2]?.split(',') ?? SHAPES) {
  const bad = new Set<string>();
  for (const n of [1, 2, 3, 5]) {
    const t = check.wat2wasm(probeText(shape, n), {
      textForm: false,
      features: check.allFeatures(),
    });
    if (t.errors.length > 0) {
      bad.add(`n=${n} text: ${t.errors.map((e) => e.message).join('; ').slice(0, 200)}`);
      continue;
    }
    const fromBytes = norm(check.wasm2wat(probeBinary(shape, n)));
    if (fromBytes !== norm(check.wasm2wat(t.binary, { readDebugNames: false }))) {
      bad.add(`n=${n}: bytes and text give different modules`);
    }
    for (const stage of STAGES) {
      if (notMeasurable(stage, shape) !== undefined) continue;
      try {
        const r = runStage(lib, stage, shape, n);
        if (r !== undefined) bad.add(`${stage}: ${r.slice(0, 200)}`);
      } catch (e) {
        bad.add(`${stage} threw: ${String(e).slice(0, 200)}`);
      }
    }
  }
  if (bad.size > 0) failed++;
  console.log(
    bad.size > 0 ? `FAIL ${shape}\n  ${[...bad].slice(0, 6).join('\n  ')}` : `ok   ${shape}`,
  );
}
console.log(failed === 0 ? 'check-shapes: every shape holds' : `check-shapes: ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
