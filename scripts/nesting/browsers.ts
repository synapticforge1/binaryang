// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * The cold nesting capacity of each stage in each BROWSER (nesting option 2: "Browsers (Chrome /
 * Firefox / Safari) are not measured yet: measure them before raising the limit").
 *
 * It copies `src/` to a temp folder with `MAX_NESTING_DEPTH` lifted (as `capacity.ts` does),
 * bundles a page for the browser that runs `stages.ts` on that copy, serves it, and starts
 * `browser-driver.ts` on Node (Playwright) for each installed browser: every probe a fresh page.
 * The browsers are `check-browsers.ts`' (`browserSpecs`); one not installed is reported, not run.
 *
 * Usage: bun scripts/nesting/browsers.ts [--only=brave,firefox,safari]
 *   [--stages=…] [--shapes=…] [--at=342]
 *
 * `--at=N`: does every stage hold N levels? One probe each, as `capacity.ts --at`; exits 1 if not.
 */

import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { browserSpecs, selectSpecs } from '../check-browsers.ts';
import { nodeCommand, REFEREE } from '../v8.ts';
import { notMeasurable, SHAPES } from './stages.ts';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const arg = (name: string): string[] | undefined =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3).split(',');
const stages = arg('stages') ??
  [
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
const shapes = arg('shapes') ?? SHAPES;

/** The page: the lifted library, the shared stages, the verdict on `globalThis.__probe`. */
const PAGE = (stagesPath: string) => `
import { wat2wasm } from './src/tools/wat2wasm.ts';
import { readBinaryIr } from './src/reader/binary-reader.ts';
import { makeErrorList } from './src/core/error.ts';
import { wasmValidate } from './src/tools/wasm-validate.ts';
import { allFeatures } from './src/core/feature.ts';
import { wasm2wat } from './src/tools/wasm2wat.ts';
import { readForPasses } from './src/ir/prepare.ts';
import { writeWasm } from './src/ir/write-wasm.ts';
import { interpModule } from './src/tools/wasm-interp.ts';
import { PassRunner } from './src/passes/index.ts';
import { wasmObjdump } from './src/tools/wasm-objdump.ts';
import { wasmStrip } from './src/tools/wasm-strip.ts';
import { ctorEval } from './src/tools/wasm-ctor-eval.ts';
import { bundle } from './src/tools/wasm-bundle.ts';
import { type Lib, runStage, verdict } from ${JSON.stringify(stagesPath)};

const lib = {
  wat2wasm, readBinaryIr, makeErrorList, wasmValidate, allFeatures, wasm2wat, readForPasses,
  writeWasm, interpModule, PassRunner, wasmObjdump, wasmStrip, ctorEval, bundle,
} as unknown as Lib;
const q = new URLSearchParams(location.search);
(globalThis as { __probe?: string }).__probe = verdict(() =>
  runStage(lib, q.get('stage')!, q.get('shape')!, Number(q.get('depth')))
);
`;

/** Runs the driver, its output shown; whether it exited 0. */
function run(cmd: string, argv: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const p = spawn(cmd, argv, { stdio: ['ignore', 'pipe', 'inherit'] });
    p.stdout.on('data', (d) => process.stdout.write(d));
    p.on('close', (code) => resolve(code === 0));
    p.on('error', (e) => {
      console.log(`error ${e.message}`);
      resolve(false);
    });
  });
}

if (import.meta.main) {
  const root = mkdtempSync(join(tmpdir(), 'binaryang-nesting-browsers-'));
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
    const stagesPath = join(REPO, 'scripts', 'nesting', 'stages.ts').replaceAll('\\', '/');
    writeFileSync(join(root, 'page.ts'), PAGE(stagesPath));
    const b = spawnSync('bun', [
      'build',
      join(root, 'page.ts'),
      '--target=browser',
      '--external',
      'node:*',
      `--outfile=${join(root, 'page.js')}`,
    ], { encoding: 'utf8' });
    if (b.status !== 0) throw new Error(`the page does not bundle: ${b.stderr}`);

    const page = readFileSync(join(root, 'page.js'));
    const server = createServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (p === '/') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><script type="module" src="/page.js"></script>');
      } else if (p === '/page.js') {
        res.writeHead(200, { 'content-type': 'text/javascript' });
        res.end(page);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const port = (server.address() as AddressInfo).port;
    const jobs = stages.flatMap((s) =>
      shapes.filter((h) => notMeasurable(s, h) === undefined).map((h) => [s, h])
    );
    // A probe is a fresh page driven by Playwright, which does not drive Firefox ESR.
    const specs = selectSpecs(browserSpecs(), arg('only')).map((s) =>
      s.stock ? { ...s, missing: 'Playwright does not drive it' } : s
    );
    for (const s of specs.filter((x) => x.missing)) {
      console.log(`- ${s.name}: not run, ${s.missing}`);
    }
    for (const spec of specs.filter((x) => !x.missing)) {
      const [cmd, argv] = nodeCommand(
        REFEREE,
        [],
        join(REPO, 'scripts/nesting/browser-driver.ts'),
        [
          `http://127.0.0.1:${port}/`,
          JSON.stringify(spec),
          JSON.stringify(jobs),
          ...(arg('at') ?? []),
        ],
      );
      if (!await run(cmd, argv)) process.exitCode = 1;
    }
    server.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
