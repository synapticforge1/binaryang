// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module scripts/check-random
 *
 * Random programs through the optimizer: each optimized at every level, by single passes and by a
 * random sequence of passes, must do what it did before (`scripts/random/`). Made permanent after
 * the release review of 4.3.0, whose reviewers found most of its 15 optimizer bugs this way
 * (owner, 2026-12-22).
 *
 * ```sh
 * bun run random                            # 60 s on 4 processes, seeds from the commit
 * bun run random --from=1 --seconds=300     # seeds from 1, for 5 minutes
 * bun run random --seed=4711                # one seed: its program, reduced, when it fails
 * ```
 *
 * The seeds follow the commit's hash, so every commit tries new programs and the same commit the
 * same ones. A worker that stops answering is an endless loop the optimizer made: it is stopped,
 * and its seed fails.
 */

import { spawn, spawnSync } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { randomProgram } from './random/programs.ts';
import { assemble, firstDifference, modesFor, reduce } from './random/compare.ts';

const option = (name: string): string | undefined =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const PROCESSES = 4;
/** One seed takes well under a second. */
const SILENT_MS = 30_000;
/** One seed looked at by hand, a failing program made smaller included. */
const ONE_SEED_MS = 120_000;

const seconds = Number(option('seconds') ?? '60');
const one = option('seed');
const worker = option('worker');

if (one !== undefined && !process.argv.includes('--here')) {
  // In a process of its own, as the workers are: the optimizer, or the program it made, may not end,
  // and neither may one of the smaller programs tried (each stopped alone would be a process each).
  const { error, status } = spawnSync(process.execPath, [
    ...process.execArgv,
    fileURLToPath(import.meta.url),
    ...process.argv.slice(2),
    '--here',
  ], { stdio: 'inherit', timeout: ONE_SEED_MS, killSignal: 'SIGKILL' });
  if (error !== undefined) {
    console.log(`seed ${one} did not end within ${ONE_SEED_MS / 1000} s: an endless loop`);
  }
  process.exitCode = error === undefined ? status ?? 1 : 1;
} else if (one !== undefined) {
  const seed = Number(one);
  const text = randomProgram(seed);
  const bytes = assemble(text);
  const d = bytes === undefined
    ? undefined
    : firstDifference(bytes, option('mode')?.split('+') ?? modesFor(seed));
  if (bytes === undefined) console.log(`seed ${seed}: not a valid module, skipped`);
  else if (d === undefined) console.log(`seed ${seed}: every mode does what the program does`);
  else {
    console.log(`seed ${seed} ${d.mode}\n  before: ${d.want}\n  after:  ${d.got}\n`);
    console.log(reduce(text, d.mode));
    process.exitCode = 1;
  }
} else if (worker !== undefined) {
  // A worker: every PROCESSES-th seed from its own, until the time is up; one line per event.
  const end = Date.now() + seconds * 1000;
  for (let seed = Number(worker); Date.now() < end; seed += PROCESSES) {
    console.log(`seed ${seed}`);
    const bytes = assemble(randomProgram(seed));
    if (bytes === undefined) {
      console.log(`invalid ${seed}`);
      continue;
    }
    const d = firstDifference(bytes, modesFor(seed));
    if (d !== undefined) {
      console.log(`FAIL ${seed} ${d.mode} ${JSON.stringify(d.got.slice(0, 160))}`);
    }
  }
  console.log('done');
} else {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 30_000 })
    .stdout.trim();
  const from = Number(option('from') ?? (parseInt(head.slice(0, 6), 16) || 1) * 100);
  let ran = 0;
  let invalid = 0;
  const failures: string[] = [];
  await Promise.all(Array.from({ length: PROCESSES }, (_, k) =>
    new Promise<void>((resolve) => {
      const child = spawn(process.execPath, [
        ...process.execArgv,
        fileURLToPath(import.meta.url),
        `--worker=${from + k}`,
        `--seconds=${seconds}`,
      ], { stdio: ['ignore', 'pipe', 'inherit'] });
      let current = '';
      let done = false;
      let buffer = '';
      const hung = () => {
        failures.push(`${current} did not end within ${SILENT_MS / 1000} s: an endless loop`);
        done = true;
        child.kill('SIGKILL');
      };
      let timer = setTimeout(hung, SILENT_MS);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d: string) => {
        clearTimeout(timer);
        timer = setTimeout(hung, SILENT_MS);
        buffer += d;
        const lines = buffer.split('\n');
        buffer = lines.pop()!;
        for (const line of lines.map((l) => l.trim())) {
          if (line.startsWith('seed ')) {
            current = line;
            ran++;
          } else if (line.startsWith('invalid ')) invalid++;
          else if (line.startsWith('FAIL ')) failures.push(line.slice(5));
          else if (line === 'done') done = true;
        }
      });
      child.on('close', () => {
        clearTimeout(timer);
        if (!done) failures.push(`${current}: its worker ended early`);
        resolve();
      });
    })));
  console.log(
    `random programs: ${ran - invalid} from seed ${from}, ${invalid} not valid and skipped`,
  );
  for (const f of failures.slice(0, 40)) console.log(`  ✗ seed ${f}`);
  if (failures.length > 0) {
    console.log(`${failures.length} failed; see one with: bun run random --seed=N`);
  }
  // A generator that stopped making programs would pass everything.
  if (ran - invalid < Math.max(20, ran / 2)) {
    console.log('✗ too few valid programs');
    process.exitCode = 1;
  }
  if (failures.length > 0) process.exitCode = 1;
}
