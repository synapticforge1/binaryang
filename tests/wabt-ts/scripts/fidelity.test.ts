// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// The result-fidelity check itself (scripts/check-fidelity.ts, `bun run fidelity`; owner,
// 2026-12-23): that it covers every pass, that it sees a program's output change, and that a
// worker that hangs or dies fails the check instead of passing it.

import { describe, it } from 'node:test';
import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { fileURLToPath } from 'node:url';

import { behaviour, NOT_ALONE, PASSES } from '../../../scripts/random/compare.ts';
import { runPool } from '../../../scripts/fidelity/pool.ts';
import {
  outcomeDifference,
  programBytes,
  programNames,
  runProgram,
} from '../../../scripts/fidelity/programs.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { runTs } from '../../run_ts.ts';

const program = (text: string, code = 0, more = ''): Uint8Array =>
  wat2wasm(`(module
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1)
    (data (i32.const 0) "\\10\\00\\00\\00\\05\\00\\00\\00") (data (i32.const 16) "${text}")
    (func (export "_start")
      (drop (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8))) ${more}
      (call $exit (i32.const ${code}))))`).binary;

describe('result fidelity: what is checked', () => {
  it('every registered pass is checked alone, or named with the reason it is not', () => {
    // From a process of its own: Bun runs every test file in one, and some register passes to test.
    const { stdout } = runTs(new URL('./fidelity_passes.ts', import.meta.url), []);
    const registered = stdout.trim().split(/\r?\n/);
    assertEquals([...PASSES, ...Object.keys(NOT_ALONE)].sort(), registered.sort());
  });

  it("a program's printed text, exit code and calls to its host are seen", () => {
    const want = runProgram(program('hello'));
    assertEquals(want, { end: 'exit 0', output: '1:hello<proc_exit(0)>', printed: 5 });
    assertEquals(outcomeDifference(want, runProgram(program('hello'))), undefined);
    assertStringIncludes(
      outcomeDifference(want, runProgram(program('hallo')))!,
      'output at 3: want "1:hello',
    );
    assert(outcomeDifference(want, runProgram(program('hello', 3))) !== undefined, 'exit code');
    const trap = runProgram(program('hello', 0, '(unreachable)'));
    assert(/^trap: unreachable/i.test(trap.end), trap.end);
    assert(outcomeDifference(want, trap) !== undefined, 'a trap');
  });

  it("the compilers' programs run and print", () => {
    const names = programNames();
    assert(names.length > 400, String(names.length));
    const { end, output } = runProgram(programBytes('1_select.wat'));
    assertEquals(end, 'exit 0');
    assertStringIncludes(output, '1:received one\n1:received two\n');
  });
});

describe('result fidelity: its workers', () => {
  const pool = async (how: string, restarts: number) => {
    const lines: string[] = [];
    const failures = await runPool({
      script: fileURLToPath(new URL('./fidelity_worker.ts', import.meta.url)),
      args: [how],
      processes: 2,
      silentMs: 4000,
      restarts,
      onLine: (line) => lines.push(line),
    });
    return { failures, lines: lines.sort() };
  };

  it('share the items, each once', async () => {
    assertEquals(await pool('well', 0), {
      failures: [],
      lines: ['ran 0', 'ran 1', 'ran 2', 'ran 3', 'ran 4', 'ran 5'],
    });
  });

  it('one that hangs is stopped, fails, and the items after it still run', async () => {
    const { failures, lines } = await pool('hangs', 1);
    assertEquals(failures, ['item 2: did not end within 4 s: an endless loop']);
    assertEquals(lines, ['ran 0', 'ran 1', 'ran 3', 'ran 4', 'ran 5']);
  });

  it('one that dies fails', async () => {
    const { failures } = await pool('dies', 0);
    assertEquals(failures, ['item 2: its worker ended early']);
  });
});

describe('the random check tells one exception from another', () => {
  const ends = (body: string) =>
    behaviour(
      wat2wasm(`(module (tag $e (export "e")) (tag $v (export "v") (param i32)) (tag $h)
        (func (export "f") (param i32 i32) (result i32) ${body}))`).binary,
    ).split(' | ')[0];

  it('by its tag and by its value: each was "exception"', () => {
    assertEquals(ends('(throw $e)'), 'exception e');
    assertEquals(ends('(throw $v (i32.const 7))'), 'exception v 7');
    assertEquals(ends('(throw $v (i32.const 8))'), 'exception v 8');
    assertEquals(ends('(throw $h)'), 'exception of no exported tag');
    assertEquals(ends('(unreachable)'), ends('(unreachable)'));
    assert(ends('(unreachable)')!.startsWith('trap: '));
  });
});
