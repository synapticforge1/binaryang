// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module scripts/fidelity/pool
 *
 * A check split over several processes of its own script, each stopped when it goes quiet: an
 * optimizer that made an endless loop, or fell into one, cannot be stopped from its own thread.
 * Shared by `check-random.ts` and `check-fidelity.ts`.
 *
 * A worker is the script run again with `--worker=<k> --of=<n> --skip=<j>`: it takes every nth
 * item from the kth, less the first `j`. It prints one line per event: `at <what>` before each
 * piece of work, `item` when an item is finished, `FAIL <what>`, anything else for the caller, and
 * `done` at its end.
 */

import { spawn } from 'node:child_process';
import process from 'node:process';

export interface Pool {
  /** The script's path, and its arguments beside the worker's own. */
  readonly script: string;
  readonly args: readonly string[];
  readonly processes: number;
  /** A worker that prints nothing for this long is stopped, and what it was at fails. */
  readonly silentMs: number;
  /**
   * How many stopped workers are started again after the item they were stopped at. Each costs
   * `silentMs`, and the verdict is a failure after the first: a few more say how widespread it is.
   */
  readonly restarts: number;
  /** Takes each line that is not the pool's own. */
  readonly onLine: (line: string) => void;
}

/** This process's part, when it is a worker. */
export function workerPart(): { k: number; of: number; skip: number } | undefined {
  const at = (name: string) =>
    process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const k = at('worker');
  return k === undefined
    ? undefined
    : { k: Number(k), of: Number(at('of')), skip: Number(at('skip')) };
}

/** Runs the workers to their ends; what failed, in the order it was seen. */
export async function runPool(pool: Pool): Promise<string[]> {
  const failures: string[] = [];
  let restarts = pool.restarts;
  const start = (k: number, skip: number): Promise<void> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [
        ...process.execArgv,
        pool.script,
        ...pool.args,
        `--worker=${k}`,
        `--of=${pool.processes}`,
        `--skip=${skip}`,
      ], { stdio: ['ignore', 'pipe', 'inherit'] });
      let current = 'its start';
      let finished = skip;
      let ended: 'early' | 'done' | 'stopped' = 'early';
      let buffer = '';
      const stop = () => {
        failures.push(`${current}: did not end within ${pool.silentMs / 1000} s: an endless loop`);
        ended = 'stopped';
        child.kill('SIGKILL');
      };
      let timer = setTimeout(stop, pool.silentMs);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d: string) => {
        if (ended === 'stopped') return;
        clearTimeout(timer);
        timer = setTimeout(stop, pool.silentMs);
        buffer += d;
        const lines = buffer.split('\n');
        buffer = lines.pop()!;
        for (const line of lines.map((l) => l.trim())) {
          if (line.startsWith('at ')) current = line.slice(3);
          else if (line === 'item') finished++;
          else if (line === 'done') ended = 'done';
          else if (line.startsWith('FAIL ')) failures.push(line.slice(5));
          else if (line !== '') pool.onLine(line);
        }
      });
      child.on('close', () => {
        clearTimeout(timer);
        if (ended === 'early') failures.push(`${current}: its worker ended early`);
        if (ended === 'stopped' && restarts-- > 0) void start(k, finished + 1).then(resolve);
        else resolve();
      });
    });
  await Promise.all(Array.from({ length: pool.processes }, (_, k) => start(k, 0)));
  return failures;
}
