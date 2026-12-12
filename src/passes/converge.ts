// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module passes/converge
 *
 * Pipeline convergence: run the same pass schedule in ROUNDS on one module
 * until another round stops paying for itself. `wasm-opt --converge` (`-c`,
 * as upstream) asks for it; plain `-Oz` runs it too, {@link OZ_ROUNDS} rounds
 * (owner, 2026-12-11: "run 3 times minimum", then, round 3 being the last to
 * change anything, "the 0.1% run can be eliminated").
 *
 * Each round after the first starts from the previous round's BYTES, read back
 * (owner, 2026-12-11). The read gives every node the reader's form, so the
 * next round sees what one more `wasm-opt` run on the output would see:
 * measured that day, a re-run in memory reached six -Oz 136,401 and a re-read
 * one 136,369, the corpus 797,051 and 796,940.
 *
 * The owner's rule (2026-09-19): "perform passes until there is a delta
 * decrease in size in the range of 0.1% then stop" — read over a WINDOW of
 * rounds, so one flat round between two productive ones does not stop it.
 * Upstream's stopping rule is a fixed point (no change at all); this one is
 * cheaper and stops at the same place when the gains run out.
 *
 * The cautions it is built on (cmem/open-work.md, the convergence note):
 * - a round can GROW the module before a later one shrinks it, so the result
 *   is the smallest round seen — never larger than round 1;
 * - passes can undo each other (LocalCSE's tee vs CoalesceLocals), so a round
 *   whose bytes repeat an earlier round's is a cycle, and it stops there;
 * - the delta can only be read by ENCODING each round, which is the honest
 *   measure and a real cost, so there is a round cap.
 *
 * Measured before building (2026-09-28, 2,919 modules at `-Oz`): round 2
 * saves 0.012%, round 3 0.002%, and no round grew a module.
 *
 * @license MIT
 */

import { writeWasm } from '../ir/write-wasm.ts';
import { readForPasses } from '../ir/prepare.ts';
import type { WasmModule } from '../ir/module.ts';
import { carryMinifyMap } from './minify-imports-and-exports.ts';
import { type PassOptions, PassRunner } from './pass.ts';

/** How {@link optimizeToConvergence} decides to stop. */
export interface ConvergeOptions {
  /**
   * Stop once the average relative gain over the last {@link window} rounds
   * is below this. Default `0.001` — 0.1%.
   */
  threshold: number;
  /** How many rounds the average is taken over. Default `2`. */
  window: number;
  /** The most rounds that run, whatever the gains. Default `20`. */
  maxRounds: number;
  /**
   * The fewest rounds that run before the threshold may stop them. Default `1`. A repeat of the
   * previous round's bytes stops them sooner: every later round would repeat it too, since each
   * starts from those same bytes.
   */
  minRounds: number;
}

/** The defaults: 0.1% averaged over two rounds, at least one round and at most 20. */
export const defaultConvergeOptions: ConvergeOptions = {
  threshold: 0.001,
  window: 2,
  maxRounds: 20,
  minRounds: 1,
};

/**
 * The rounds plain `-Oz` runs: no fewer, and no threshold after them (owner, 2026-12-11). A
 * round whose bytes repeat the last one's still ends it early, with the same output. Measured
 * that day, re-read between rounds: six 136,519 → 136,377 → 136,369 → no change; the corpus
 * 797,212 → 796,940 → no change; run speed unchanged on V8 and JavaScriptCore.
 */
export const OZ_ROUNDS = 3;

/** Why the rounds stopped. */
export type ConvergeStop = 'threshold' | 'fixed-point' | 'cycle' | 'max-rounds';

/** What {@link optimizeToConvergence} did. */
export interface ConvergeReport {
  /** The encoded size after each round, round 1 first. */
  sizes: number[];
  /** The round (1-based) whose output is the result: the smallest. */
  bestRound: number;
  /** Why it stopped. */
  stoppedBy: ConvergeStop;
}

/** What {@link optimizeToConvergence} returns. */
export interface ConvergeResult {
  /** The smallest round's encoding — never larger than round 1's. */
  bytes: Uint8Array;
  /** The last round's module: the one given, after round 1; a re-read one after later rounds. */
  module: WasmModule;
  report: ConvergeReport;
}

/**
 * Run `schedule`'s passes on `module` in rounds until they stop paying
 * (see the module doc) and return the SMALLEST round's encoding.
 *
 * `schedule` fills a fresh {@link PassRunner} for each round — the same passes
 * every time, e.g. `(r) => r.addDefaultOptimizationPasses()`. Round 1 runs on
 * `module` in place; each later round on the previous round's bytes, read back,
 * and the minify map so far moves with it. The result is the returned bytes,
 * which may be an earlier round's; `module` in the result is the last round's.
 */
export function optimizeToConvergence(
  module: WasmModule,
  options: Partial<PassOptions>,
  schedule: (runner: PassRunner) => void,
  converge: Partial<ConvergeOptions> = {},
): ConvergeResult {
  const { threshold, window, maxRounds, minRounds } = { ...defaultConvergeOptions, ...converge };
  if (!(window >= 1) || !(maxRounds >= 1) || !(minRounds >= 1)) {
    throw new Error(
      `converge: window (${window}), maxRounds (${maxRounds}) and minRounds (${minRounds}) must be at least 1`,
    );
  }
  const sizes: number[] = [];
  const seen = new Map<string, number>(); // bytes hash → round
  let best: Uint8Array | null = null;
  let bestRound = 0;
  let stoppedBy: ConvergeStop = 'max-rounds';
  let current = module;
  let last: Uint8Array | null = null;

  for (let round = 1; round <= maxRounds; round++) {
    if (last !== null) {
      const next = readForPasses(last);
      carryMinifyMap(current, next);
      current = next;
    }
    const runner = new PassRunner(current, options);
    schedule(runner);
    runner.run();
    const bytes = writeWasm(current);
    last = bytes;
    sizes.push(bytes.length);
    if (best === null || bytes.length < best.length) {
      best = bytes;
      bestRound = round;
    }

    const key = hashBytes(bytes);
    const earlier = seen.get(key);
    if (earlier !== undefined) {
      // The same bytes as an earlier round: the next rounds repeat what
      // followed it. The previous round is a fixed point; anything older, a cycle.
      stoppedBy = earlier === round - 1 ? 'fixed-point' : 'cycle';
      break;
    }
    seen.set(key, round);

    if (round > window && round >= minRounds) {
      let gain = 0;
      for (let r = round - window; r < round; r++) {
        gain += (sizes[r - 1]! - sizes[r]!) / sizes[r - 1]!;
      }
      if (gain / window < threshold) {
        stoppedBy = 'threshold';
        break;
      }
    }
  }
  return { bytes: best!, module: current, report: { sizes, bestRound, stoppedBy } };
}

/**
 * Run `schedule`'s passes on `module` IN PLACE, in up to `rounds` rounds, stopping early when a
 * round's bytes repeat the round before (a fixed point). For the callers whose module others hold
 * by reference — the API's `Module.optimize` and the binaryen.js-style `Module.optimize()` —
 * which {@link optimizeToConvergence}'s read-back between rounds would replace (owner,
 * 2026-12-11: "yes, 3 rounds" for them too). Unlike it, no round is undone: the module is the
 * last round's.
 */
export function optimizeRoundsInPlace(
  module: WasmModule,
  options: Partial<PassOptions>,
  schedule: (runner: PassRunner) => void,
  rounds: number,
): void {
  if (!(rounds >= 1)) throw new Error(`converge: rounds (${rounds}) must be at least 1`);
  let previous: string | undefined;
  for (let round = 1; round <= rounds; round++) {
    const runner = new PassRunner(module, options);
    schedule(runner);
    runner.run();
    if (round === rounds) break;
    const key = hashBytes(writeWasm(module));
    if (key === previous) break;
    previous = key;
  }
}

/** The bytes' length and a 53-bit FNV-1a — collisions only cost an early stop. */
function hashBytes(b: Uint8Array): string {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < b.length; i++) {
    h1 = Math.imul(h1 ^ b[i]!, 0x01000193);
    h2 = Math.imul(h2 ^ b[i]!, 0x5bd1e995);
  }
  return `${b.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}
