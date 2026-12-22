// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// Three walks that recursed once a level and are loops now (open-work 60 B2): a constant
// expression in `wasm-objdump` (its instruction list) and in the validator (`isConstExpr`), and the
// optimizer's look for `pop`s and `br_on_*` in a statement's operands (spill-stack-values, met by
// `i64.add128`). MAX_NESTING_DEPTH refuses such a module long before they would run out of stack, so
// they are run as the nesting probes run them: on a copy of `src/` with the limit lifted.
// Before: 1,264 levels (objdump), 2,272 (validator) and 3,200 (the optimizer) on Node 22; Bun, whose
// frames are smaller, held 8,064, 16,384 and ~25,000.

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

  it(`spill-stack-values on add128, ${DEPTH} levels`, async () => {
    // The step alone: every -O level runs it first, and the whole optimizer takes 13 s here.
    const { spillStackValues } = await import(
      pathToFileURL(`${copy.root}/src/passes/spill-stack-values.ts`).href
    );
    const { readForPasses } = await lib;
    const m = readForPasses(probeBinary('add128', DEPTH));
    // Nothing to rewrite: `add128` leaves two values, and a `pop` of one of several stays.
    expect(spillStackValues(m)).toBe(0);
  });
});
