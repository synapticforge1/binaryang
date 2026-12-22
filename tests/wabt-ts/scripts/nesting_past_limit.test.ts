// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// Six walks that recursed once a level and are loops now. Open-work 60 B2: a constant
// expression in `wasm-objdump` (its instruction list) and in the validator (`isConstExpr`), and the
// optimizer's look for `pop`s and `br_on_*` in a statement's operands (spill-stack-values, met by
// `i64.add128`). MAX_NESTING_DEPTH refuses such a module long before they would run out of stack, so
// they are run as the nesting probes run them: on a copy of `src/` with the limit lifted.
// Before: 1,264 levels (objdump), 2,272 (validator) and 3,200 (the optimizer) on Node 22; Bun, whose
// frames are smaller, held 8,064, 16,384 and ~25,000. B2b, found by a scan of `src/` for functions that
// call themselves: lower-block-params (2,000 levels held, 3,000 failed, Node 24), pick-load-signs
// (3,000 / 4,000) and non-nullable-locals (4,000 / 6,000).

import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { expect } from '@std/expect';
import { loadLib } from '../../../scripts/nesting/probe.ts';
import { liftedCopy } from '../../../scripts/nesting/runtimes.ts';
import { probeBinary, runStage } from '../../../scripts/nesting/stages.ts';

const DEPTH = 40_000;

describe('nesting past the limit: these walks use no host stack', () => {
  const copy = liftedCopy();
  after(() => copy.remove());
  const lib = loadLib(copy.root);
  for (
    const [stage, shape] of [
      ['objdump', 'constexpr'],
      ['objdump', 'constgc'],
      ['validate', 'constexpr'],
      ['validate', 'constgc'],
    ] as const
  ) {
    it(`${stage} on ${shape}, ${DEPTH} levels`, async () => {
      expect(runStage(await lib, stage, shape, DEPTH)).toBe(undefined);
    });
  }

  // The steps alone, not through the optimizer: every -O level runs the first two before anything
  // else, and the whole optimizer takes 13 s at this depth.
  const src = (file: string) => import(pathToFileURL(`${copy.root}/src/${file}`).href);
  const read = async (shape: string) => (await lib).readForPasses(probeBinary(shape, DEPTH));

  it(`spill-stack-values on add128, ${DEPTH} levels`, async () => {
    const { spillStackValues } = await src('passes/spill-stack-values.ts');
    // Nothing to rewrite: `add128` leaves two values, and a `pop` of one of several stays.
    expect(spillStackValues(await read('add128'))).toBe(0);
  });

  for (const [shape, moved] of [['loopparam', 0], ['overparam', 1]] as const) {
    it(`lower-block-params on ${shape}, ${DEPTH} levels`, async () => {
      const { lowerBlockParams } = await src('passes/lower-block-params.ts');
      const { spillStackValues } = await src('passes/spill-stack-values.ts');
      const m = await read(shape);
      expect(lowerBlockParams(m)).toBe(1);
      // The `-O` levels' next step: it moves each statement the lowering split off back into its
      // consumer (`loopparam` has none), a chain as long as the nesting (2,048 held at -O3, Node 22, before).
      expect(spillStackValues(m)).toBe(moved);
    });
  }

  it(`pick-load-signs on signedload, ${DEPTH} levels`, async () => {
    const { PickLoadSignsPass } = await src('passes/pick-load-signs.ts');
    new PickLoadSignsPass().run(await read('signedload'));
  });

  it(`non-nullable-locals on nonnull, ${DEPTH} levels`, async () => {
    const { uncoveredNonNullableLocals } = await src('passes/non-nullable-locals.ts');
    const m = await read('nonnull') as { functions: unknown[] };
    expect(uncoveredNonNullableLocals(m.functions[0]).size).toBe(0);
  });
});
