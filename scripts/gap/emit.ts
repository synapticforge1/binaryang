// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * Writes the six after binaryang at `LEVEL` (default -Oz) into a folder, from this tree or the
 * one `GAP_SRC` names (lib.ts): the inputs speed.ts compares.
 *
 * Usage: bun scripts/gap/emit.ts <outDir>
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { ours, readSix, sixNames } from './lib.ts';

const out = process.argv[2];
if (out === undefined) {
  console.error('usage: bun scripts/gap/emit.ts <outDir>');
  process.exit(2);
}
mkdirSync(out, { recursive: true });
for (const name of sixNames()) writeFileSync(join(out, name), ours(readSix(name)));
