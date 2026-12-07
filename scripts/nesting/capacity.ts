// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * The COLD capacity of each stage on each runtime: the deepest nesting a fresh process completes,
 * bisected to within 2% (nesting option 2: a stage made iterative is re-measured here, and the
 * limit rises only to what every stage then holds with margin — `cmem/open-work.md`, and
 * `LOWEST_MEASURED_CAPACITY` in `tests/wabt-ts/parser/nesting_limit.test.ts`).
 *
 * It copies `src/` to a fresh folder under the system temp directory with `MAX_NESTING_DEPTH`
 * lifted (the real limit refuses at 256 before any stage recurses), runs `probe.ts` once per
 * depth in a new process, and removes the copy at the end. Node lines run through fnm, Deno
 * through `scripts/deno.ts`; a runtime that is not installed reports as such. Deno runs with the
 * temp folder as its working directory, so no `deno.lock` lands in the repo.
 *
 * Usage: bun scripts/nesting/capacity.ts [--stages=a,b] [--runtimes=bun,node22,node24,node26,deno]
 *   [--shapes=chain,blocks,…] (default every one of SHAPES, stages.ts)
 */

import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { denoCommand } from '../deno.ts';
import { nodeCommand } from '../v8.ts';
import { SHAPES } from './stages.ts';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const PROBE = fileURLToPath(new URL('./probe.ts', import.meta.url));
const ALL_STAGES = [
  'wat2wasm',
  'read',
  'validate',
  'wasm2wat',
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
const CAP = 100_000;
/** One probe's time limit: past it the probe is killed and reported as time, not stack. */
const PROBE_MS = 120_000;

const arg = (name: string): string[] | undefined =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3).split(',');
const stages = arg('stages') ?? ALL_STAGES;
const runtimes = arg('runtimes') ?? ['bun', 'node22', 'node24', 'node26', 'deno'];
const shapes = arg('shapes') ?? SHAPES;

function command(runtime: string, args: string[]): [string, string[]] {
  if (runtime === 'bun') return ['bun', args];
  if (runtime === 'deno') return denoCommand(['run', '-A', ...args]);
  const major = Number(runtime.replace(/^node/, ''));
  if (!Number.isInteger(major)) throw new Error(`unknown runtime ${runtime}`);
  return nodeCommand(major, [], args[0]!, args.slice(1));
}

function probe(runtime: string, root: string, stage: string, shape: string, depth: number) {
  const [cmd, argv] = command(runtime, [PROBE, root, stage, shape, String(depth)]);
  return new Promise<string>((resolve) => {
    // Its own process group (POSIX), so the timeout ends the runtime too: a Node probe runs under
    // `fnm exec`, and killing fnm alone left `node` running, holding the pipe, for 20 minutes and
    // more (mac-arm64, 2026-12-06: nested calls at -O2+). Windows: `taskkill /T` ends the tree.
    const windows = process.platform === 'win32';
    const p = spawn(cmd, argv, {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !windows,
    });
    let out = '';
    let err = '';
    let timedOut = false;
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => {
      timedOut = true;
      if (windows) spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore' });
      else {
        try {
          process.kill(-p.pid!, 'SIGKILL');
        } catch {
          p.kill('SIGKILL');
        }
      }
    }, PROBE_MS);
    p.on('error', (e) => resolve(`error cannot start: ${e.message}`));
    p.on('close', () => {
      clearTimeout(timer);
      if (timedOut) return resolve(`error timeout: over ${PROBE_MS / 1000} s (time, not stack)`);
      resolve(out.trim().split('\n').pop() || `error no output: ${err.trim().slice(0, 120)}`);
    });
  });
}

async function capacity(runtime: string, root: string, stage: string, shape: string) {
  let lo = 0;
  let hi = 0;
  let other = '';
  for (let d = 256; d <= CAP; d *= 2) {
    const r = await probe(runtime, root, stage, shape, d);
    if (r === 'ok') lo = d;
    else {
      if (!r.startsWith('deep')) other = r;
      hi = d;
      break;
    }
  }
  if (hi === 0) return `>=${lo}`;
  if (lo === 0) return `<256${other ? ` (${other.slice(0, 100)})` : ''}`;
  while (hi - lo > Math.max(2, lo * 0.02)) {
    const mid = Math.floor((lo + hi) / 2);
    const r = await probe(runtime, root, stage, shape, mid);
    if (r === 'ok') lo = mid;
    else {
      if (!r.startsWith('deep')) other = r;
      hi = mid;
    }
  }
  return `${lo}${other ? ` (a non-stack failure was seen: ${other.slice(0, 100)})` : ''}`;
}

if (import.meta.main) {
  const root = mkdtempSync(join(tmpdir(), 'binaryang-nesting-'));
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  process.on('SIGINT', () => {
    cleanup();
    process.exit(130);
  });
  try {
    cpSync(join(REPO, 'src'), join(root, 'src'), { recursive: true });
    const nesting = join(root, 'src', 'ir', 'nesting.ts');
    const text = readFileSync(nesting, 'utf8');
    const lifted = text.replace(
      'export const MAX_NESTING_DEPTH = 256;',
      'export const MAX_NESTING_DEPTH = 100_000_000;',
    );
    if (lifted === text) throw new Error('nesting.ts: MAX_NESTING_DEPTH is not where it was');
    writeFileSync(nesting, lifted);

    const jobs = runtimes.flatMap((r) => stages.flatMap((s) => shapes.map((h) => [r, s, h])));
    let next = 0;
    const lines: string[] = [];
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        while (next < jobs.length) {
          const [runtime, stage, shape] = jobs[next++]!;
          const c = await capacity(runtime!, root, stage!, shape!);
          const line = `${runtime!.padEnd(7)} ${stage!.padEnd(9)} ${shape!.padEnd(7)} ${c}`;
          lines.push(line);
          console.log(line);
        }
      }),
    );
    console.log('\n== sorted\n' + lines.sort().join('\n'));
  } finally {
    cleanup();
  }
}
