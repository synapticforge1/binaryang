// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module scripts/fidelity/programs
 *
 * A compiler's program, run as a user runs it: from `_start`, on a small WASI host that keeps what
 * it writes. What it prints, its exit code and every other call it makes to its host, in order, are
 * its {@link Outcome}: what the optimizer must not change (`check-fidelity.ts`).
 */

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { allFeatures } from '../../src/core/feature.ts';
import { wat2wasm } from '../../src/tools/wat2wasm.ts';

/** The compilers' programs committed with the tests (licensing: THIRD-PARTY-NOTICES.md). */
const DIR = fileURLToPath(new URL('../../tests/wabt-ts/wasmtk/', import.meta.url));

/** The programs' file names. */
export const programNames = (): string[] =>
  readdirSync(DIR).filter((f) => f.endsWith('.wat')).sort();

/** A program's bytes, as its compiler wrote it. */
export const programBytes = (name: string): Uint8Array =>
  wat2wasm(readFileSync(DIR + name, 'utf8'), { features: allFeatures() }).binary;

/** What a run of a program shows. */
export interface Outcome {
  /** `exit 0`, `returned`, `trap: unreachable`, or why it could not be started. */
  readonly end: string;
  /** What it wrote to the standard output and error, and its other calls to the host, in order. */
  readonly output: string;
  /** Characters printed. */
  readonly printed: number;
}

class Exit extends Error {}

const BADF = 8;
const NOSYS = 52;

/** Runs `bytes` from `_start`. The same host for every run: a fixed clock, no files, no input. */
export function runProgram(bytes: Uint8Array): Outcome {
  let memory: WebAssembly.Memory | undefined;
  let end = 'returned';
  let printed = 0;
  let calls = 0;
  const output: string[] = [];
  const view = () => new DataView(memory!.buffer);
  const u32 = (at: number, value: number) => view().setUint32(at, value, true);
  const none = (count: number, size: number) => {
    u32(count, 0);
    u32(size, 0);
    return 0;
  };
  const wasi: Record<string, (...a: number[]) => number> = {
    proc_exit: (code) => {
      end = `exit ${code}`;
      throw new Exit();
    },
    fd_write: (fd, list, count, written) => {
      let total = 0;
      let text = '';
      for (let i = 0; i < count!; i++) {
        const at = view().getUint32(list! + i * 8, true);
        const size = view().getUint32(list! + i * 8 + 4, true);
        text += new TextDecoder().decode(new Uint8Array(memory!.buffer, at, size).slice());
        total += size;
      }
      output.push(`${fd}:${text}`);
      printed += text.length;
      u32(written!, total);
      return 0;
    },
    fd_read: (_fd, _list, _count, read) => {
      u32(read!, 0);
      return 0;
    },
    args_sizes_get: (count, size) => none(count!, size!),
    environ_sizes_get: (count, size) => none(count!, size!),
    args_get: () => 0,
    environ_get: () => 0,
    clock_time_get: (_id, _precision, at) => {
      view().setBigUint64(at!, 1_000_000_000n * BigInt(++calls), true);
      return 0;
    },
    random_get: (at, size) => {
      new Uint8Array(memory!.buffer, at, size).fill(7);
      return 0;
    },
    fd_prestat_get: () => BADF,
    fd_close: () => 0,
    sched_yield: () => 0,
  };
  try {
    const module = new WebAssembly.Module(bytes as BufferSource);
    const imports: Record<string, Record<string, WebAssembly.ImportValue>> = {};
    for (const { module: from, name, kind } of WebAssembly.Module.imports(module)) {
      const space = (imports[from] ??= {});
      if (kind === 'memory') {
        space[name] = memory = new WebAssembly.Memory({ initial: 16 });
      } else if (kind === 'function') {
        const known = from === 'wasi_snapshot_preview1' ? wasi[name] : undefined;
        space[name] = (...args: number[]) => {
          if (name !== 'fd_write') output.push(`<${name}(${args.join()})>`);
          if (known !== undefined) return known(...args);
          return from === 'wasi_snapshot_preview1' ? NOSYS : ++calls;
        };
      }
    }
    const { exports } = new WebAssembly.Instance(module, imports);
    if (exports['memory'] instanceof WebAssembly.Memory) memory = exports['memory'];
    const main = exports['_start'];
    if (typeof main === 'function') main();
    else end = 'no _start';
  } catch (e) {
    if (e instanceof WebAssembly.RuntimeError) end = `trap: ${e.message}`;
    else if (!(e instanceof Exit)) end = `${(e as Error).name}: ${(e as Error).message}`;
  }
  return { end, output: output.join(''), printed };
}

/** Where two outcomes part, or `undefined` when they are the same. */
export function outcomeDifference(want: Outcome, got: Outcome): string | undefined {
  if (want.output !== got.output) {
    let at = 0;
    while (want.output[at] === got.output[at]) at++;
    const near = (o: Outcome) => JSON.stringify(o.output.slice(Math.max(0, at - 20), at + 40));
    return `output at ${at}: want ${near(want)} got ${near(got)}`;
  }
  return want.end === got.end ? undefined : `end: want ${want.end} got ${got.end}`;
}
