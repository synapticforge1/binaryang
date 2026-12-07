// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * What the nesting scripts share (capacity.ts, passes.ts): how each runtime is started, and a
 * copy of `src/` with `MAX_NESTING_DEPTH` lifted, since the real limit refuses past 256 before
 * any stage recurses.
 */

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { denoCommand } from '../deno.ts';
import { nodeCommand } from '../v8.ts';

export const REPO = fileURLToPath(new URL('../../', import.meta.url));

/**
 * The command that runs `args` (a script and its arguments) on `runtime`: `bun`, `deno`, or
 * `nodeNN` through fnm. `v8Flags` go to V8 (Node, Deno); Bun takes none.
 */
export function command(
  runtime: string,
  args: string[],
  v8Flags: string[] = [],
): [string, string[]] {
  if (runtime === 'bun') return ['bun', args];
  if (runtime === 'deno') {
    return denoCommand([
      'run',
      '-A',
      ...(v8Flags.length > 0 ? [`--v8-flags=${v8Flags.join(',')}`] : []),
      ...args,
    ]);
  }
  const major = Number(runtime.replace(/^node/, ''));
  if (!Number.isInteger(major)) throw new Error(`unknown runtime ${runtime}`);
  return nodeCommand(major, v8Flags, args[0]!, args.slice(1));
}

/** A fresh copy of `src/` under the temp directory with the limit lifted; `remove` deletes it. */
export function liftedCopy(): { root: string; remove(): void } {
  const root = mkdtempSync(join(tmpdir(), 'binaryang-nesting-'));
  cpSync(join(REPO, 'src'), join(root, 'src'), { recursive: true });
  const nesting = join(root, 'src', 'ir', 'nesting.ts');
  const text = readFileSync(nesting, 'utf8');
  const lifted = text.replace(
    'export const MAX_NESTING_DEPTH = 256;',
    'export const MAX_NESTING_DEPTH = 100_000_000;',
  );
  if (lifted === text) throw new Error('nesting.ts: MAX_NESTING_DEPTH is not where it was');
  writeFileSync(nesting, lifted);
  return { root, remove: () => rmSync(root, { recursive: true, force: true }) };
}
