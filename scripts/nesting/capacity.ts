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
 * Each figure is the deepest the stage completes within three bounds: the stack, 120 s, and a
 * memory budget (`--budget-mb`, default 64: what the stage may add to what it starts from); the
 * cause at the bound follows it (stack, memory, time). A watchdog kills any probe past 1 GB.
 *
 * Usage: bun scripts/nesting/capacity.ts [--stages=a,b] [--runtimes=bun,node22,node24,node26,deno]
 *   [--shapes=chain,blocks,…] (default every one of SHAPES, stages.ts) [--budget-mb=64] (0: none)
 *   [--workers=3]
 */

import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { denoCommand } from '../deno.ts';
import { nodeCommand } from '../v8.ts';
import { MEMORY_WORDS, notMeasurable, SHAPES } from './stages.ts';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const PROBE = fileURLToPath(new URL('./probe.ts', import.meta.url));
const ALL_STAGES = [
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
const CAP = 100_000;
/** One probe's time limit: past it the probe is killed and reported as time, not stack. */
const PROBE_MS = 120_000;

const arg = (name: string): string[] | undefined =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3).split(',');
const stages = arg('stages') ?? ALL_STAGES;
const runtimes = arg('runtimes') ?? ['bun', 'node22', 'node24', 'node26', 'deno'];
const shapes = arg('shapes') ?? SHAPES;
/**
 * The memory a stage may add to what it starts from, in MB (0: no budget). Half a Cloudflare
 * Worker's 128 MB (owner, 2026-12-07): the rest holds the engine, binaryang's code, the module
 * and the caller's own code. V8 (Node, Deno): the heap is capped at the stage's baseline plus
 * this, so the engine itself refuses past it; Bun: no flag caps its heap, so the probe judges the
 * process's peak against it.
 */
const BUDGET_MB = Number(arg('budget-mb')?.[0] ?? 64);
/** Probes at once: 3 keeps this machine out of swap (six reached 15 GB, 2026-12-07). */
const WORKERS = Number(arg('workers')?.[0] ?? 3);
/** A probe above this is killed, whatever the budget: it protects the machine, not a figure. */
const WATCHDOG_MB = 1024;

/** V8's young generation kept small, so the old-space cap is most of the heap. */
const SEMI_SPACE_MB = 4;

function command(runtime: string, args: string[], v8Flags: string[]): [string, string[]] {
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

/** Every running probe's process group, for the watchdog. */
const running = new Map<number, () => void>();

/** Kills a probe whose process group holds more than WATCHDOG_MB (POSIX; `ps` sums the group). */
function watchdog(): ReturnType<typeof setInterval> | undefined {
  if (process.platform === 'win32') return undefined;
  return setInterval(() => {
    if (running.size === 0) return;
    const r = spawnSync('ps', ['-axo', 'pgid=,rss='], { encoding: 'utf8' });
    const byGroup = new Map<number, number>();
    for (const line of r.stdout.split('\n')) {
      const [g, kb] = line.trim().split(/\s+/).map(Number);
      if (g !== undefined && kb !== undefined && running.has(g)) {
        byGroup.set(g, (byGroup.get(g) ?? 0) + kb);
      }
    }
    for (const [g, kb] of byGroup) if (kb / 1024 > WATCHDOG_MB) running.get(g)!();
  }, 1000);
}

function probe(
  runtime: string,
  root: string,
  stage: string,
  shape: string,
  depth: number | 'baseline',
  heapMb?: number,
) {
  const v8Flags = runtime === 'bun'
    ? []
    : depth === 'baseline'
    ? ['--expose-gc']
    : heapMb !== undefined
    ? [`--max-old-space-size=${heapMb}`, `--max-semi-space-size=${SEMI_SPACE_MB}`]
    : [];
  const [cmd, argv] = command(runtime, [PROBE, root, stage, shape, String(depth)], v8Flags);
  return new Promise<string>((resolve) => {
    // Its own process group (POSIX), so the timeout ends the runtime too: a Node probe runs under
    // `fnm exec`, and killing fnm alone left `node` running, holding the pipe, for 20 minutes and
    // more (mac-arm64, 2026-12-06: nested calls at -O2+). Windows: `taskkill /T` ends the tree.
    const windows = process.platform === 'win32';
    const p = spawn(cmd, argv, {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !windows,
      env: { ...process.env, NESTING_BUDGET_MB: String(BUDGET_MB) },
    });
    let out = '';
    let err = '';
    let killed: 'time' | 'watchdog' | undefined;
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    const kill = (why: 'time' | 'watchdog') => {
      killed = why;
      if (windows) spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore' });
      else {
        try {
          process.kill(-p.pid!, 'SIGKILL');
        } catch {
          p.kill('SIGKILL');
        }
      }
    };
    if (p.pid !== undefined) running.set(p.pid, () => kill('watchdog'));
    const timer = setTimeout(() => kill('time'), PROBE_MS);
    p.on('error', (e) => resolve(`error cannot start: ${e.message}`));
    p.on('close', () => {
      clearTimeout(timer);
      if (p.pid !== undefined) running.delete(p.pid);
      if (killed === 'time') {
        return resolve(`error timeout: over ${PROBE_MS / 1000} s (time, not stack)`);
      }
      if (killed === 'watchdog') return resolve(`memory over ${WATCHDOG_MB} MB (the watchdog)`);
      const last = out.trim().split('\n').pop();
      if (last) return resolve(last);
      // V8 past its heap cap ends the process with a fatal line on stderr, no verdict.
      if (MEMORY_WORDS.test(err)) {
        return resolve(
          `memory ${err.trim().split('\n').find((l) => MEMORY_WORDS.test(l))!.slice(0, 120)}`,
        );
      }
      resolve(`error no output: ${err.trim().slice(0, 120)}`);
    });
  });
}

async function capacity(runtime: string, root: string, stage: string, shape: string) {
  // V8 under a budget: the heap capped at what the stage starts from plus the budget.
  let heapMb: number | undefined;
  if (BUDGET_MB > 0 && runtime !== 'bun') {
    const b = await probe(runtime, root, stage, shape, 'baseline');
    const m = /^baseline (\d+)$/.exec(b);
    if (m === null) return `<256 (no baseline: ${b.slice(0, 100)})`;
    heapMb = Number(m[1]) + BUDGET_MB;
  }
  const at = (d: number) => probe(runtime, root, stage, shape, d, heapMb);
  let lo = 0;
  let hi = 0;
  let cause = '';
  for (let d = 256; d <= CAP; d *= 2) {
    const r = await at(d);
    if (r === 'ok') lo = d;
    else {
      cause = r;
      hi = d;
      break;
    }
  }
  const why = () => {
    const kind = cause.startsWith('deep')
      ? 'stack'
      : cause.startsWith('memory')
      ? 'memory'
      : /timeout/.test(cause)
      ? 'time'
      : 'error';
    return `${kind}: ${cause.slice(0, 100)}`;
  };
  if (hi === 0) return `>=${lo}`;
  if (lo === 0) return `<256 (${why()})`;
  while (hi - lo > Math.max(2, lo * 0.02)) {
    const mid = Math.floor((lo + hi) / 2);
    const r = await at(mid);
    if (r === 'ok') lo = mid;
    else {
      cause = r;
      hi = mid;
    }
  }
  return `${lo} (${why()})`;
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

    const jobs = runtimes.flatMap((r) =>
      stages.flatMap((s) =>
        shapes.filter((h) => notMeasurable(s, h) === undefined).map((h) => [r, s, h])
      )
    );
    let next = 0;
    const lines: string[] = [];
    console.log(
      `budget ${
        BUDGET_MB > 0 ? `${BUDGET_MB} MB` : 'none'
      }, ${WORKERS} probes at once, watchdog ${WATCHDOG_MB} MB`,
    );
    const dog = watchdog();
    await Promise.all(
      Array.from({ length: WORKERS }, async () => {
        while (next < jobs.length) {
          const [runtime, stage, shape] = jobs[next++]!;
          const c = await capacity(runtime!, root, stage!, shape!);
          const line = `${runtime!.padEnd(7)} ${stage!.padEnd(9)} ${shape!.padEnd(7)} ${c}`;
          lines.push(line);
          console.log(line);
        }
      }),
    );
    clearInterval(dog);
    console.log('\n== sorted\n' + lines.sort().join('\n'));
  } finally {
    cleanup();
  }
}
