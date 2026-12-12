// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * Shared helpers for the open-work 31 measurements (cmem/optimizer.md § "The method"): binaryang's
 * optimizer as `wasm-opt` runs it, upstream `wasm-opt` with chosen passes, and the code bytes and
 * per-function body sizes of a module.
 *
 * `GAP_SRC` (a `file:` URL of a `src/` folder, ending in `/`) measures another tree instead of
 * this one: a baseline from `git archive <rev> src | tar -x -C <dir>`, or a patched copy for an
 * ablation. `LEVEL` (`O1`, `O2`, `O3`, `Os`, `Oz`; default `Oz`) picks binaryang's level.
 * `wasm-opt` (binaryen, the version in `scripts/optimize-size-baseline.json`) must be on PATH.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { codeBytes, FEATURES } from '../opt-size.ts';

export { codeBytes };

const SRC = process.env['GAP_SRC'] ?? new URL('../../src/', import.meta.url).href;
const { readForPasses } = await import(`${SRC}ir/prepare.ts`);
const { writeWasm } = await import(`${SRC}ir/write-wasm.ts`);
const { PassRunner } = await import(`${SRC}passes/index.ts`);

/** The levels as `PassRunner` options. */
export const LEVELS: Record<string, { optimizeLevel: number; shrinkLevel: number }> = {
  O1: { optimizeLevel: 1, shrinkLevel: 0 },
  O2: { optimizeLevel: 2, shrinkLevel: 0 },
  O3: { optimizeLevel: 3, shrinkLevel: 0 },
  O4: { optimizeLevel: 4, shrinkLevel: 0 },
  Os: { optimizeLevel: 2, shrinkLevel: 1 },
  Oz: { optimizeLevel: 2, shrinkLevel: 2 },
};

/** binaryang at a level, as its `wasm-opt` does it: read, the default passes, write. */
export function ours(wasm: Uint8Array, level = process.env['LEVEL'] ?? 'Oz'): Uint8Array {
  const options = LEVELS[level];
  if (options === undefined) throw new Error(`LEVEL=${level}: not one of ${Object.keys(LEVELS)}`);
  const mod = readForPasses(wasm);
  new PassRunner(mod, options).addDefaultOptimizationPasses().run();
  return writeWasm(mod);
}

const work = mkdtempSync(join(tmpdir(), 'binaryang-gap-'));
process.on('exit', () => rmSync(work, { recursive: true, force: true }));
let runs = 0;

/**
 * Upstream `wasm-opt` with `args` (pass flags such as `--vacuum`; none is a bare read and write),
 * with the size ratchet's feature list and `--strip-dwarf`. Throws on any failure.
 */
export function upstream(wasm: Uint8Array, args: readonly string[]): Uint8Array {
  const input = join(work, `in-${runs}.wasm`);
  const output = join(work, `out-${runs++}.wasm`);
  writeFileSync(input, wasm);
  const r = spawnSync(
    'wasm-opt',
    [input, ...args, '--strip-dwarf', '--disable-compact-imports', ...FEATURES, '-o', output],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (r.error !== undefined || r.status !== 0) {
    throw new Error(`wasm-opt ${args.join(' ')}: ${r.error?.message ?? r.stderr}`);
  }
  const out = new Uint8Array(readFileSync(output));
  rmSync(input, { force: true });
  rmSync(output, { force: true });
  return out;
}

/** The six real-compiler modules (benches/browser-opt/modules), open-work 31's yardstick. */
export const SIX_DIR = fileURLToPath(
  new URL('../../benches/browser-opt/modules/', import.meta.url),
);

/** The six's file names, sorted. */
export function sixNames(): string[] {
  return readdirSync(SIX_DIR).filter((n) => n.endsWith('.wasm')).sort();
}

/** One of the six's original bytes. */
export function readSix(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(SIX_DIR, name)));
}

/** Code-section body sizes of the defined functions, the imported function count, and names. */
export function functionSizes(
  wasm: Uint8Array,
): { sizes: number[]; imported: number; names: Map<number, string> } {
  let at = 8;
  const leb = (): number => {
    let value = 0;
    let shift = 0;
    let byte = 0x80;
    while (byte & 0x80) {
      byte = wasm[at++]!;
      value += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    }
    return value;
  };
  const limits = () => {
    const flags = wasm[at++]!;
    leb();
    if (flags & 1) leb();
  };
  /** A one-byte type; a `(ref …)` type, which carries a heap type after it, is refused. */
  const oneByteType = () => {
    const t = wasm[at++]!;
    if (t === 0x63 || t === 0x64) throw new Error('an imported (ref …) type: not read here');
  };
  const text = (length: number) => new TextDecoder().decode(wasm.subarray(at, at + length));
  const sizes: number[] = [];
  const names = new Map<number, string>();
  let imported = 0;
  while (at < wasm.length) {
    const id = wasm[at++]!;
    const end = leb() + at;
    if (id === 2) {
      const count = leb();
      for (let k = 0; k < count; k++) {
        at += leb(); // module
        at += leb(); // field
        const kind = wasm[at++]!;
        if (kind === 0) {
          imported++;
          leb();
        } else if (kind === 1) {
          oneByteType();
          limits();
        } else if (kind === 2) limits();
        else if (kind === 3) {
          oneByteType();
          at++; // mutability
        } else if (kind === 4) {
          at++;
          leb();
        } else throw new Error(`import kind ${kind}: not read here`);
      }
    } else if (id === 10) {
      const count = leb();
      for (let k = 0; k < count; k++) {
        const size = leb();
        sizes.push(size);
        at += size;
      }
    } else if (id === 0) {
      const length = leb();
      const name = text(length);
      at += length;
      while (name === 'name' && at < end) {
        const sub = wasm[at++]!;
        const subEnd = leb() + at;
        if (sub === 1) {
          const count = leb();
          for (let k = 0; k < count; k++) {
            const index = leb();
            const l = leb();
            names.set(index, text(l));
            at += l;
          }
        }
        at = subEnd;
      }
    }
    at = end;
  }
  return { sizes, imported, names };
}
