// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * ONE cold probe of how deep a stage nests (nesting option 2, `cmem/hardening.md` § "Nesting
 * option 2"): run STAGE on SHAPE nested DEPTH deep, against the source tree at ROOT — a copy whose
 * `MAX_NESTING_DEPTH` is lifted, made by `capacity.ts`, since the real limit refuses past 256
 * before any stage recurses. Prints one line: `ok`; `deep <message>` when the stage ran out of
 * stack (a RangeError, or the stage's own "too deeply nested" report); or `error <message>`.
 *
 * Usage: <runtime> scripts/nesting/probe.ts <root> <stage> <shape> <depth>
 * Stages: wat2wasm, read, validate, wasm2wat, prepare, write, interp, opt (-O1), opt2, opt3, opts,
 * optz, and the tools objdump, strip, ctoreval, bundle. Shapes: `SHAPES` in stages.ts. The stages themselves are in stages.ts (the browser
 * probe, browsers.ts, runs the same ones in a page).
 */

import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { type Lib, runStage, verdict } from './stages.ts';

/** The library's entry points, from the lifted copy of `src/` at `root`. */
export async function loadLib(root: string): Promise<Lib> {
  const src = (f: string) => import(pathToFileURL(`${root}/src/${f}`).href);
  return {
    ...(await src('tools/wat2wasm.ts')),
    ...(await src('reader/binary-reader.ts')),
    ...(await src('core/error.ts')),
    ...(await src('tools/wasm-validate.ts')),
    ...(await src('core/feature.ts')),
    ...(await src('tools/wasm2wat.ts')),
    ...(await src('ir/prepare.ts')),
    ...(await src('ir/write-wasm.ts')),
    ...(await src('tools/wasm-interp.ts')),
    ...(await src('passes/index.ts')),
    ...(await src('tools/wasm-objdump.ts')),
    ...(await src('tools/wasm-strip.ts')),
    ...(await src('tools/wasm-ctor-eval.ts')),
    ...(await src('tools/wasm-bundle.ts')),
  } as Lib;
}

if (import.meta.main) {
  const [root, stage, shape, depthText] = process.argv.slice(2) as [string, string, string, string];
  const lib = await loadLib(root);
  console.log(verdict(() => runStage(lib, stage, shape, Number(depthText))));
}
