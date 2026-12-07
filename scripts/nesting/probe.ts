// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * ONE cold probe of how deep a stage nests (nesting option 2, `cmem/hardening.md` § "Nesting
 * option 2"): run STAGE on SHAPE nested DEPTH deep, against the source tree at ROOT — a copy whose
 * `MAX_NESTING_DEPTH` is lifted, made by `capacity.ts`, since the real limit refuses past 256
 * before any stage recurses. Prints one line: `ok`; `deep <message>` when the stage ran out of
 * stack (a RangeError, or the stage's own "too deeply nested" report); or `error <message>`.
 *
 * Before the verdict it prints `grew <MB>`: the process's peak less what it held before the stage
 * (Bun is judged on it against `NESTING_BUDGET_MB`; V8's heap is capped by capacity.ts instead).
 * DEPTH `baseline` prints the heap after the stage's warm-up, `baseline <MB>`.
 *
 * Usage: <runtime> scripts/nesting/probe.ts <root> <stage> <shape> <depth>
 * Stages: wat2wasm, read, validate, wasm2wat, fold (wasm2wat folded), prepare, write, interp,
 * opt (-O1), opt2, opt3, opts, optz, and the tools objdump, strip, ctoreval, bundle. Shapes:
 * `SHAPES` in stages.ts (the first eight there, the rest in more-shapes.ts). The stages themselves
 * are in stages.ts (the browser probe, browsers.ts, runs the same ones in a page).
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

/** Bun's collector, when the runtime is Bun: the only one whose heap no flag caps. */
const bunGc = (globalThis as { Bun?: { gc(sync: boolean): void } }).Bun?.gc;
/** V8's collector, when `--expose-gc` is on (the baseline probe). */
const v8Gc = (globalThis as { gc?: () => void }).gc;

if (import.meta.main) {
  const [root, stage, shape, depthText] = process.argv.slice(2) as [string, string, string, string];
  const lib = await loadLib(root);
  // The stage once at depth 1 first, not counted: its code compiled, its tables built.
  verdict(() => runStage(lib, stage, shape, 1));
  if (depthText === 'baseline') {
    // The heap the stage starts from (capacity.ts caps V8's heap at this plus the budget).
    v8Gc?.();
    console.log(`baseline ${Math.ceil(process.memoryUsage().heapUsed / 2 ** 20)}`);
  } else {
    bunGc?.(true);
    const before = process.memoryUsage().rss;
    const v = verdict(() => runStage(lib, stage, shape, Number(depthText)));
    // The process's peak, less what it held before the stage: an over-estimate when the peak was
    // reached while loading, so a budget judged on it errs on the safe side.
    const grew = Math.max(
      0,
      Math.round((process.resourceUsage().maxRSS * 1024 - before) / 2 ** 20),
    );
    console.log(`grew ${grew}`);
    const budget = Number(process.env['NESTING_BUDGET_MB'] ?? 0);
    // Bun: judged on that peak. V8: its heap is capped (capacity.ts), so the engine judges.
    if (v === 'ok' && bunGc !== undefined && budget > 0 && grew > budget) {
      console.log(`memory grew ${grew} MB, over the ${budget} MB budget (peak process memory)`);
    } else console.log(v);
  }
}
