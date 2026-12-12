// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// `wasm-opt`'s command line as upstream's (version 134: `optimization-options.h`,
// `tool-options.h`, `command-line.cpp`; owner, 2026-12-11). Before it, a script written for
// upstream ran differently here, mostly without a word: a named pass dropped the `-O` level
// (`--vacuum -O2` ran only vacuum), `-O` and every unknown short option (`-all`, `-tnh`, `-n`) were
// skipped, `-s 2` / `-ol 3` / `--skip-pass dce` read their value as the input file, the feature
// flags were "Unknown pass", and `--pass-arg KEY@VALUE` set nothing.

import { assert, assertEquals, assertThrows } from '@std/assert';
import { describe, it, test } from 'node:test';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseArgs, wasmOpt } from '../../../src/tools/wasm-opt.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { writeWasm } from '../../../src/ir/write-wasm.ts';
import { createPass, PassRunner } from '../../../src/passes/index.ts';
import * as fsx from '../../test_fs.ts';
import { runTsAsync } from '../../run_ts.ts';

const WAT = `(module
  (func $sq (param i32) (result i32) (i32.mul (local.get 0) (local.get 0)))
  (func $unused (param i32 i32) (result i32) (local.get 0))
  (func (export "f") (param i32 i32) (result i32)
    (local i32)
    (local.set 2 (i32.add (call $sq (local.get 0)) (call $unused (local.get 1) (i32.const 9))))
    (drop (local.tee 2 (local.get 2)))
    (if (result i32) (i32.gt_u (local.get 2) (i32.const 100))
      (then (i32.sub (local.get 2) (local.get 1)))
      (else (i32.add (local.get 2) (local.get 1))))))`;
const wasm = (): Uint8Array => wat2wasm(WAT).binary;

/** What `wasmOpt` makes of WAT under the parsed command line `args`. */
async function viaCli(args: string[]): Promise<Uint8Array> {
  return await wasmOpt(wasm(), parseArgs(args).options) as Uint8Array;
}

/** The same steps by hand, on a PassRunner per step. */
function byHand(
  steps: ({ pass: string } | { optimizeLevel: 0 | 1 | 2 | 3 | 4; shrinkLevel: 0 | 1 | 2 })[],
  levels: { optimizeLevel: 0 | 1 | 2 | 3 | 4; shrinkLevel: 0 | 1 | 2 },
  passesToSkip?: string[],
): Uint8Array {
  const mod = readForPasses(wasm());
  const runner = new PassRunner(mod, { ...levels, ...(passesToSkip ? { passesToSkip } : {}) });
  for (const s of steps) 'pass' in s ? runner.add(s.pass) : runner.addDefaultOptimizationPasses(s);
  runner.run();
  return writeWasm(mod);
}

describe('-O flags run where they stand, at their own levels', () => {
  it('parses each -O as a step among the passes; -O is -Os; -O0 runs nothing', () => {
    const p = parseArgs(['in.wasm', '--vacuum', '-O2', '--dce', '-O', '-O0']);
    assertEquals(p.options.passes, ['vacuum', '-O2', 'dce', '-Os']);
    // -O0 last: the levels named passes take are its.
    assertEquals([p.options.optimizeLevel, p.options.shrinkLevel], [0, 0]);
  });

  it('--vacuum -O2 runs vacuum, then the -O2 pipeline (it ran vacuum only)', async () => {
    const got = await viaCli(['in.wasm', '--vacuum', '-O2']);
    const want = byHand([{ pass: 'vacuum' }, { optimizeLevel: 2, shrinkLevel: 0 }], {
      optimizeLevel: 2,
      shrinkLevel: 0,
    });
    assertEquals([...got], [...want]);
    const vacuumOnly = byHand([{ pass: 'vacuum' }], { optimizeLevel: 2, shrinkLevel: 0 });
    assert(got.length < vacuumOnly.length);
  });

  it('-O3 -Os runs -O3 then -Os, each at its own levels', async () => {
    const got = await viaCli(['in.wasm', '-O3', '-Os']);
    const want = byHand([{ optimizeLevel: 3, shrinkLevel: 0 }, {
      optimizeLevel: 2,
      shrinkLevel: 1,
    }], {
      optimizeLevel: 2,
      shrinkLevel: 1,
    });
    assertEquals([...got], [...want]);
  });

  it('-ol / -s set the levels named passes take, and run nothing alone', () => {
    const p = parseArgs(['in.wasm', '-ol', '3', '--shrink-level=1', '--dce']);
    assertEquals(p.options.passes, ['dce']);
    assertEquals([p.options.optimizeLevel, p.options.shrinkLevel], [3, 1]);
    const alone = parseArgs(['in.wasm', '-s', '2']);
    assertEquals(alone.input, 'in.wasm');
    assertEquals(alone.options.passes, undefined);
    assertEquals(alone.options.shrinkLevel, undefined);
    assertThrows(() => parseArgs(['in.wasm', '-s', '3']), Error, 'not a level, 0 to 2');
    assertThrows(() => parseArgs(['in.wasm', '-ol']), Error, 'requires a level');
  });
});

describe('--skip-pass', () => {
  it('skips a pass in the pipeline, by any of its names, and refuses an unknown one', async () => {
    const p = parseArgs(['in.wasm', '-O2', '--skip-pass', 'inlining', '-sp=dae']);
    assertEquals(p.options.passesToSkip, ['inlining', 'dae']);
    const got = await viaCli(['in.wasm', '-O2', '--skip-pass', 'inlining', '-sp=dae']);
    const want = byHand([{ optimizeLevel: 2, shrinkLevel: 0 }], {
      optimizeLevel: 2,
      shrinkLevel: 0,
    }, ['Inlining', 'DeadArgumentElimination']);
    assertEquals([...got], [...want]);
    assert(got.length !== (await viaCli(['in.wasm', '-O2'])).length);
    await wasmOpt(wasm(), parseArgs(['in.wasm', '-O2', '-sp', 'no-such-pass']).options).then(
      () => assert(false, 'an unknown pass to skip was accepted'),
      (e: Error) => assert(e.message.includes('Unknown pass: "no-such-pass"'), e.message),
    );
  });
});

test('--dae is upstream name for DeadArgumentElimination', () => {
  assertEquals(createPass('dae').name, 'DeadArgumentElimination');
});

test('--pass-arg takes upstream KEY@VALUE, a bare KEY as KEY@1, and our KEY=VALUE', () => {
  const args = (a: string[]) => parseArgs(['in.wasm', ...a]).options.passArgs;
  assertEquals(args(['--pass-arg', 'one-caller-inline-max-size@20']), {
    'one-caller-inline-max-size': '20',
  });
  assertEquals(args(['-pa=asyncify-verbose']), { 'asyncify-verbose': '1' });
  assertEquals(args(['--pass-arg', 'asyncify-imports@env.a=b']), { 'asyncify-imports': 'env.a=b' });
  assertEquals(args(['--pass-arg', 'k=v']), { k: 'v' });
  assertEquals(args(['--pass-arg', 'Asyncify@asyncify-imports=env.x']), {
    'Asyncify@asyncify-imports': 'env.x',
  });
});

describe('feature flags, by upstream names', () => {
  const SIMD = `(module (func (export "f") (result v128) (v128.const i32x4 1 2 3 4)))`;
  const simd = (): Uint8Array => wat2wasm(SIMD).binary;

  it('--mvp-features refuses a module using SIMD; --enable-simd after it allows it', async () => {
    const refused = await wasmOpt(simd(), parseArgs(['in.wasm', '--mvp-features', '-O2']).options)
      .then(() => '', (e: Error) => e.message);
    assert(refused.includes('input module is not valid'), refused);
    const opts = parseArgs(['in.wasm', '-mvp', '--enable-simd', '-O2']).options;
    assertEquals(opts.features?.simd, true);
    assertEquals(opts.features?.threads, false);
    await wasmOpt(simd(), opts);
  });

  it('accepts -all, a feature binaryang does not model, and our own spellings', () => {
    assertEquals(parseArgs(['in.wasm', '-all']).options.features?.gc, true);
    assertEquals(parseArgs(['in.wasm', '--enable-strings']).options.features?.simd, true);
    assertEquals(
      parseArgs(['in.wasm', '--disable-exception-handling']).options.features?.exceptions,
      false,
    );
    assertEquals(
      parseArgs(['in.wasm', '--disable-exceptions']).options.features?.exceptions,
      false,
    );
    assertEquals(parseArgs(['in.wasm', '--detect-features']).options.features, undefined);
    assertThrows(() => parseArgs(['in.wasm', '--enable-bogus']), Error, 'unknown feature flag');
  });
});

describe('an option is understood or refused, never skipped', () => {
  it('refuses an unknown short option, and names upstream ones binaryang lacks', () => {
    assertThrows(() => parseArgs(['in.wasm', '-x']), Error, 'unknown option -x');
    assertThrows(() => parseArgs(['in.wasm', '-tnh']), Error, 'does not implement');
    assertThrows(() => parseArgs(['in.wasm', '--fast-math']), Error, 'does not implement');
    assertThrows(() => parseArgs(['in.wasm', '-ism', 'a.map']), Error, 'does not implement');
  });

  it('takes upstream spellings of what it has, and --name=value', () => {
    const p = parseArgs(['-n', '-cw', '--debuginfo', '-q', '--output=out.wasm', 'in.wasm']);
    assertEquals(p.options.validate, false);
    assertEquals(p.options.closedWorld, true);
    assertEquals(p.options.debugInfo, true);
    assertEquals(p.quiet, true);
    assertEquals(p.options.output, 'out.wasm');
    assertThrows(() => parseArgs(['in.wasm', '-S=1']), Error, 'takes no value');
    assertThrows(() => parseArgs(['a.wasm', 'b.wasm']), Error, 'a second input file');
  });

  it('the CLI exits 1 on an unknown option and writes nothing; -q prints no report', async () => {
    const dir = await fsx.makeTempDir({ prefix: 'binaryang-wasm-opt-flags-' });
    try {
      const input = join(dir, 'in.wasm');
      const out = join(dir, 'out.wasm');
      writeFileSync(input, wasm());
      const main = new URL('../../../main.ts', import.meta.url);
      const bad = await runTsAsync(main, ['wasm-opt', input, '-tnh', '-O2', '-o', out]);
      assertEquals(bad.code, 1, bad.stderr);
      assert(bad.stderr.includes('-tnh is an upstream wasm-opt option'), bad.stderr);
      const quiet = await runTsAsync(main, ['wasm-opt', input, '-O2', '-q', '-o', out]);
      assertEquals(quiet.code, 0, quiet.stderr);
      assert(!`${quiet.stdout}${quiet.stderr}`.includes('Wrote'), quiet.stdout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
