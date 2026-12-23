// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module scripts/check-fidelity
 *
 * Result fidelity: what a program OUTPUTS is the same after the optimizer as before it (owner,
 * 2026-12-23). Three layers, since none of them finds what the others do:
 *
 * - the spec testsuite's modules, the legacy exception ones too: every pass on its own, the results
 *   and the calls to imports compared (`spec-behaviour/differential.ts` `outcomes`). The levels
 *   run in `bun run spec-behaviour`, for the legacy modules here;
 * - the compilers' 421 programs committed with the tests, really run: the text each prints, its exit
 *   code and its other calls to the host, at every level and after every pass on its own
 *   (`fidelity/programs.ts`). No compiler here writes exceptions, so they find no bug in those;
 * - random programs (`bun run random`), which mix what neither of the others has together.
 *
 * ```sh
 * bun run fidelity <spec> <legacy>            # the corpora `bun run spec:prepare` wrote
 * bun run fidelity --programs                 # the 421 programs alone
 * bun run fidelity --programs --only=fib --mode=Oz
 * ```
 */

import { readFileSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { runPool, workerPart } from './fidelity/pool.ts';
import {
  type Outcome,
  outcomeDifference,
  programBytes,
  programNames,
  runProgram,
} from './fidelity/programs.ts';
import { LEVELS, optimizeAs, PASSES } from './random/compare.ts';
import { collectInputs } from './spec-behaviour/collect.ts';
import { outcomes, type SpecInput } from './spec-behaviour/differential.ts';

const PROCESSES = 12;
/** One module by one pass takes milliseconds; the largest program at -O4 a few seconds. */
const SILENT_MS = 60_000;
/** Fewer programs that print, or modules compared, means the check stopped looking. */
const MIN_PRINTING = 360;
const MIN_MODULES = 2200;
const MIN_LEGACY = 6;

const args = process.argv.slice(2);
const option = (name: string): string | undefined =>
  args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const only = option('only');
const mode = option('mode');
const [spec, legacy] = args.filter((a) => !a.startsWith('--'));
const programsOnly = args.includes('--programs');
if (!programsOnly && legacy === undefined) {
  console.error('usage: bun run fidelity <spec> <legacy>   (what `bun run spec:prepare` wrote)');
  console.error('       bun run fidelity --programs [--only=<name>] [--mode=<level or passes>]');
  process.exit(2);
}

const levels = Object.keys(LEVELS);
/** One thing to compare, in each of `modes`. */
interface Item {
  readonly name: string;
  readonly modes: readonly string[];
  readonly run: () => { count: string; differs: (mode: string) => string | undefined };
}

function program(name: string): Item {
  return {
    name,
    modes: [...levels, ...PASSES],
    run: () => {
      const bytes = programBytes(name);
      const want = runProgram(bytes);
      const again = outcomeDifference(want, runProgram(bytes));
      if (again !== undefined) throw new Error(`the program itself is not repeatable: ${again}`);
      return {
        count: want.printed > 0 ? 'printing' : `silent ${name} ${want.end}`,
        differs: (m) => outcomeDifference(want, runProgram(optimizeAs(bytes, m)) satisfies Outcome),
      };
    },
  };
}

function specModule(input: SpecInput, kind: 'module' | 'legacy', modes: readonly string[]): Item {
  return {
    name: input.name,
    modes,
    run: () => {
      const bytes = new Uint8Array(readFileSync(input.path));
      const v128 = new Map(input.v128 ?? []);
      const want = outcomes(bytes, input.invokes, v128);
      return {
        count: want[0]!.startsWith('INVALID') ? `refused ${input.name}` : kind,
        differs: (m) => {
          const got = outcomes(optimizeAs(bytes, m), input.invokes, v128);
          const at = want.findIndex((w, i) => got[i] !== w);
          return at < 0 && got.length === want.length
            ? undefined
            : `want ${want[Math.max(at, 0)]} got ${got[Math.max(at, 0)]}`;
        },
      };
    },
  };
}

const items: Item[] = [
  ...programNames().map(program),
  ...(programsOnly ? [] : [
    ...collectInputs(spec!, '', true).map((i) => specModule(i, 'module', PASSES)),
    ...collectInputs(legacy!, 'legacy/', true).map((i) =>
      specModule(i, 'legacy', [...levels, ...PASSES])
    ),
  ]),
].filter((i) => only === undefined || i.name.includes(only));

if (items.length === 0) {
  console.error(`nothing to compare: no module's name holds ${JSON.stringify(only)}`);
  process.exit(2);
}

const part = workerPart();
if (part !== undefined) {
  for (let i = part.k + part.of * part.skip; i < items.length; i += part.of) {
    const item = items[i]!;
    console.log(`at ${item.name}`);
    try {
      const { count, differs } = item.run();
      console.log(count);
      for (const m of mode?.split('+') ?? item.modes) {
        console.log(`at ${item.name} ${m}`);
        try {
          const d = differs(m);
          if (d !== undefined) console.log(`FAIL ${item.name} ${m}: ${d.slice(0, 400)}`);
          else console.log('same');
        } catch (e) {
          const why = (e as Error).message.split('\n')[0]!;
          // Flatten refuses `try_table` and `br_on_*` by design, as upstream's does.
          if (m === 'Flatten' && /^flatten: \w+ is not supported/.test(why)) console.log('flat');
          else console.log(`FAIL ${item.name} ${m}: refused: ${why.slice(0, 300)}`);
        }
      }
    } catch (e) {
      console.log(`FAIL ${item.name}: ${(e as Error).message.split('\n')[0]}`);
    }
    console.log('item');
  }
  console.log('done');
} else {
  const counts = new Map<string, number>();
  const seen: string[] = [];
  const failures = await runPool({
    script: fileURLToPath(import.meta.url),
    args,
    processes: Math.min(PROCESSES, items.length),
    silentMs: SILENT_MS,
    restarts: 2,
    onLine: (line) => {
      const kind = line.split(' ', 1)[0]!;
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
      if (line !== kind) seen.push(line);
    },
  });
  const n = (kind: string) => counts.get(kind) ?? 0;
  if (only !== undefined || args.includes('--list')) {
    for (const s of seen) console.log(`  ${s}`);
  }
  for (const f of failures.slice(0, 40)) console.log(`  ✗ ${f}`);
  console.log(
    `result fidelity: ${n('printing') + n('silent')} programs (${n('printing')} print), ` +
      `${n('module')} spec modules, ${n('legacy')} legacy (${n('refused')} the engine refuses); ${
        n('same')
      } optimized ` +
      `outputs do what the input does, ${n('flat')} refused by Flatten as by design, ` +
      `${failures.length} failed`,
  );
  if (failures.length > 0) process.exitCode = 1;
  if (only === undefined) {
    const few = (what: string, got: number, least: number) => {
      if (got >= least) return;
      console.log(`✗ ${got} ${what}, at least ${least} expected`);
      process.exitCode = 1;
    };
    few('programs print', n('printing'), MIN_PRINTING);
    if (!programsOnly) {
      few('spec modules compared', n('module'), MIN_MODULES);
      few('legacy exception modules compared', n('legacy'), MIN_LEGACY);
    }
  }
}
