// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * Where an `-O` level's memory and time go on a deep module, pass by pass (the gate's evidence,
 * open-work: "the gated optimizer"). It snapshots the module before each pass of the default
 * pipeline (each pass sees what it sees in a real run), then runs every pass ALONE on its
 * snapshot in a fresh process, and prints what each grew (peak process memory less what the
 * process held before the pass, MB) and how long it took, costliest first.
 *
 * Usage: bun scripts/nesting/passes.ts --shape=call --depths=500,1000,2000 [--level=2]
 *   [--shrink=0] [--runtime=node24] [--top=10]
 *
 * A pass whose memory or time grows about 4× when the depth doubles is quadratic: open-work's
 * gate either fixes it (option 1) or skips it past the gate depth (option 2).
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { command, liftedCopy } from './runtimes.ts';
import { probeBinary } from './stages.ts';

const SELF = fileURLToPath(import.meta.url);

type Runner = new (m: unknown, o: { optimizeLevel: number; shrinkLevel: number }) => {
  addDefaultOptimizationPasses(): unknown;
  add(name: string): { run(): void };
};

async function lib(root: string) {
  const src = (f: string) => import(pathToFileURL(join(root, 'src', f)).href);
  return {
    readForPasses: (await src('ir/prepare.ts')).readForPasses as (b: Uint8Array) => unknown,
    writeWasm: (await src('ir/write-wasm.ts')).writeWasm as (m: unknown) => Uint8Array,
    PassRunner: (await src('passes/index.ts')).PassRunner as Runner,
  };
}

/** `snapshot <root> <shape> <depth> <level> <shrink> <dir>`: one file per pass, before it runs. */
async function snapshot(argv: string[]): Promise<void> {
  const [root, shape, depth, level, shrink, dir] = argv as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const { readForPasses, writeWasm, PassRunner } = await lib(root);
  const o = { optimizeLevel: Number(level), shrinkLevel: Number(shrink) };
  const m = readForPasses(probeBinary(shape, Number(depth)));
  const queue =
    (new PassRunner(m, o).addDefaultOptimizationPasses() as { _queue: { name: string }[] })
      ._queue;
  queue.forEach(({ name }, i) => {
    writeFileSync(join(dir, `${String(i).padStart(3, '0')}-${name}.wasm`), writeWasm(m));
    new PassRunner(m, o).add(name).run();
  });
  console.log(queue.map((p) => p.name).join(','));
}

/** `one <root> <file> <pass> <level> <shrink>`: prints `<MB grown> <ms>`. */
async function one(argv: string[]): Promise<void> {
  const [root, file, name, level, shrink] = argv as [string, string, string, string, string];
  const { readForPasses, PassRunner } = await lib(root);
  const m = readForPasses(new Uint8Array(readFileSync(file)));
  (globalThis as { gc?: () => void }).gc?.();
  (globalThis as { Bun?: { gc(sync: boolean): void } }).Bun?.gc(true);
  const before = process.memoryUsage().rss;
  const t = performance.now();
  new PassRunner(m, { optimizeLevel: Number(level), shrinkLevel: Number(shrink) }).add(name).run();
  const grew = Math.round((process.resourceUsage().maxRSS * 1024 - before) / 2 ** 20);
  console.log(`${Math.max(0, grew)} ${Math.round(performance.now() - t)}`);
}

function run(runtime: string, args: string[], gc: boolean): string {
  const [cmd, argv] = command(runtime, [SELF, ...args], gc ? ['--expose-gc'] : []);
  const r = spawnSync(cmd, argv, { encoding: 'utf8', maxBuffer: 64 * 2 ** 20 });
  const out = (r.stdout ?? '').trim().split('\n').pop() ?? '';
  if (r.status !== 0 || out === '') {
    throw new Error(`${args[0]}: ${(r.stderr ?? '').trim().slice(-300)}`);
  }
  return out;
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === 'snapshot') await snapshot(rest);
  else if (mode === 'one') await one(rest);
  else {
    const arg = (name: string, fallback: string) =>
      process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
    const shape = arg('shape', 'if');
    const level = arg('level', '2');
    const shrink = arg('shrink', '0');
    const runtime = arg('runtime', 'node24');
    const top = Number(arg('top', '10'));
    const copy = liftedCopy();
    try {
      for (const depth of arg('depths', '500,1000,2000').split(',')) {
        const dir = join(copy.root, `snap-${shape}-${depth}`);
        mkdirSync(dir);
        const names = run(runtime, ['snapshot', copy.root, shape, depth, level, shrink, dir], false)
          .split(',');
        const rows = names.map((name, i) => {
          const file = join(dir, `${String(i).padStart(3, '0')}-${name}.wasm`);
          const [mb, ms] = run(runtime, ['one', copy.root, file, name, level, shrink], true)
            .split(' ')
            .map(Number) as [number, number];
          return { name: `${i}:${name}`, mb, ms };
        });
        rows.sort((a, b) => b.mb - a.mb || b.ms - a.ms);
        console.log(
          `== ${shape} ${depth} levels, -O${level}${
            shrink !== '0' ? ` shrink ${shrink}` : ''
          }, ${runtime}`,
        );
        for (const r of rows.slice(0, top)) {
          console.log(`${String(r.mb).padStart(6)} MB ${String(r.ms).padStart(7)} ms  ${r.name}`);
        }
      }
    } finally {
      copy.remove();
    }
  }
}
