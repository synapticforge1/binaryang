// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module scripts/random/compare
 *
 * One random program, before and after the optimizer, on the host's engine: the same results,
 * traps, exceptions, exported global and memory, or a {@link Difference}.
 */

import { wat2wasm } from '../../src/tools/wat2wasm.ts';
import { readForPasses } from '../../src/ir/prepare.ts';
import { writeWasm } from '../../src/ir/write-wasm.ts';
import { PassRunner } from '../../src/passes/index.ts';

/** The levels every program is optimized at. */
export const LEVELS: Readonly<Record<string, readonly [0 | 1 | 2 | 3 | 4, 0 | 1 | 2]>> = {
  O1: [1, 0],
  O2: [2, 0],
  O3: [3, 0],
  O4: [4, 0],
  Os: [2, 1],
  Oz: [2, 2],
};

/** The passes run on their own and in random sequences: each keeps what a program does. */
export const PASSES = [
  'CoalesceLocals',
  'CodeFolding',
  'CodePushing',
  'ConstantPropagation',
  'ConstraintAnalysis',
  'DCE',
  'DeadArgumentElimination',
  'DeadArgumentEliminationOptimizing',
  'Directize',
  'DuplicateFunctionElimination',
  'Flatten',
  'Inlining',
  'InliningOptimizing',
  'LocalCSE',
  'MergeBlocks',
  'MergeLocals',
  'MergeSimilarFunctions',
  'OnceReduction',
  'OptimizeInstructions',
  'PickLoadSigns',
  'Precompute',
  'PrecomputePropagate',
  'RedundantSetElimination',
  'RemoveUnusedBrs',
  'RemoveUnusedModuleElements',
  'RemoveUnusedNames',
  'ReorderLocals',
  'SSANoMerge',
  'SimplifyGlobals',
  'SimplifyLocals',
  'SimplifyLocalsNoStructure',
  'SimplifyLocalsNoTeeNoStructure',
  'Vacuum',
] as const;

/** What the function is called with, in order, on one instance. */
const CALLS: readonly (readonly [number, number])[] = [
  [0, 0],
  [1, 2],
  [-1, 7],
  [3, 3],
  [-0x80000000, -1],
  [2, 0],
];

/** Rounds a loop counted by the host may take in all of a program's calls. */
const TICKS = 200;

export interface Difference {
  readonly mode: string;
  readonly want: string;
  readonly got: string;
}

/** `bytes` optimized at a level's name, or by passes in order, joined by commas. */
export function optimizeAs(bytes: Uint8Array, mode: string): Uint8Array {
  const module = readForPasses(bytes);
  const level = LEVELS[mode];
  const [optimizeLevel, shrinkLevel] = level ?? [2, 2];
  const runner = new PassRunner(module, { optimizeLevel, shrinkLevel });
  if (level !== undefined) runner.addDefaultOptimizationPasses();
  else for (const p of mode.split(',')) runner.add(p);
  runner.run();
  return writeWasm(module);
}

/** What the module does: each call's result or how it ended, then its global and memory. */
export function behaviour(bytes: Uint8Array): string {
  let ticks = 0;
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes as BufferSource), {
    h: { tick: () => (++ticks > TICKS || ticks % 20 === 0 ? 1 : 0) },
  });
  const f = exports['f'] as ((a: number, b: number) => number) | undefined;
  if (f === undefined) return '';
  const out: string[] = [];
  for (const args of CALLS) {
    try {
      out.push(String(f(...args)));
    } catch (e) {
      // A trap by its message; a wasm exception (it reached the host) as itself.
      out.push(e instanceof WebAssembly.RuntimeError ? `trap: ${e.message}` : 'exception');
    }
  }
  // Absent from a program the reducer cut them from.
  const g = exports['g'] as WebAssembly.Global | undefined;
  const m = exports['m'] as WebAssembly.Memory | undefined;
  if (g !== undefined) out.push(`g=${g.value}`);
  if (m !== undefined) out.push(`m=${new Uint8Array(m.buffer, 0, 16).join(',')}`);
  return out.join(' | ');
}

/** The program's bytes, or `undefined` when it is not a valid module (see programs.ts). */
export function assemble(text: string): Uint8Array | undefined {
  try {
    const { binary } = wat2wasm(text);
    return WebAssembly.validate(binary as BufferSource) ? binary : undefined;
  } catch {
    return undefined;
  }
}

/** The first of `modes` whose output does not do what the input does. */
export function firstDifference(
  bytes: Uint8Array,
  modes: readonly string[],
): Difference | undefined {
  const want = behaviour(bytes);
  for (const mode of modes) {
    let got: string;
    try {
      got = behaviour(optimizeAs(bytes, mode));
    } catch (e) {
      // Flatten refuses `try_table` by design, as upstream's does.
      if (/^flatten: \w+ is not supported/.test((e as Error).message)) continue;
      got = `${(e as Error).name}: ${(e as Error).message}`;
    }
    if (got !== want) return { mode, want, got };
  }
  return undefined;
}

/** The modes a seed is checked in: every level, two passes alone, and a sequence of 2 to 5. */
export function modesFor(seed: number): string[] {
  const at = (k: number) => PASSES[(((seed * 31 + k * 17) ^ (seed >>> 3)) >>> 0) % PASSES.length]!;
  const length = 2 + (seed % 4);
  return [
    ...Object.keys(LEVELS),
    at(0),
    at(1),
    Array.from({ length }, (_, k) => at(k * k + 2 + (seed % 7))).join(','),
  ];
}

// ---------------------------------------------------------------------------
// The reducer: the smallest program found that still differs
// ---------------------------------------------------------------------------

type Sexp = string | Sexp[];

function parse(text: string): Sexp[] {
  const root: Sexp[] = [];
  const open: Sexp[][] = [root];
  for (const t of text.match(/"[^"]*"|[()]|[^\s()"]+/g) ?? []) {
    if (t === '(') {
      const list: Sexp[] = [];
      open[open.length - 1]!.push(list);
      open.push(list);
    } else if (t === ')') open.pop();
    else open[open.length - 1]!.push(t);
  }
  return root;
}

const print = (s: Sexp): string => typeof s === 'string' ? s : `(${s.map(print).join(' ')})`;

/** `text` with parts removed or replaced by smaller ones while `mode` still differs. */
export function reduce(text: string, mode: string, budgetMs = 30_000): string {
  const root = parse(text);
  const show = () => root.map(print).join('\n');
  const differs = (): boolean => {
    const bytes = assemble(show());
    return bytes !== undefined && firstDifference(bytes, [mode]) !== undefined;
  };
  const end = Date.now() + budgetMs;
  for (let changed = true; changed && Date.now() < end;) {
    changed = false;
    const lists: Sexp[][] = [];
    const collect = (l: Sexp[]) => {
      // What counts a loop's rounds stays, so that every smaller program ends too.
      if (l.includes('$fuel')) return;
      lists.push(l);
      for (const c of l) if (typeof c !== 'string') collect(c);
    };
    collect(root);
    for (const list of lists) {
      const first = list[0] === 'loop' ? list.lastIndexOf('br_if') + 2 : 0;
      for (let i = first; i < list.length && Date.now() < end; i++) {
        const was = list[i]!;
        const tries: (Sexp | undefined)[] = [undefined];
        if (typeof was !== 'string') {
          tries.push(['i32.const', '0'], ['local.get', '0'], ['nop']);
          for (const c of was) if (typeof c !== 'string') tries.push(c);
          for (const c of was) {
            if (typeof c !== 'string' && (c[0] === 'then' || c[0] === 'else')) {
              for (const x of c.slice(1)) tries.push(x);
            }
          }
        }
        for (const t of tries) {
          const now = print(was);
          if (t !== undefined && print(t).length >= now.length) continue;
          if (t === undefined) list.splice(i, 1);
          else list[i] = t;
          if (differs()) {
            changed = true;
            if (t === undefined) i--;
            break;
          }
          if (t === undefined) list.splice(i, 0, was);
          else list[i] = was;
        }
      }
    }
  }
  return show();
}
