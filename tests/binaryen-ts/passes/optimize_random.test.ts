// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// Random programs through the optimizer (scripts/random/): each must do after every level, two
// single passes and a random sequence of passes what it did before. The seeds here are fixed; the
// gate's `random` step runs new ones for every commit (scripts/check-random.ts).

import { it } from 'node:test';
import { assert, assertEquals } from '@std/assert';

import { randomProgram } from '../../../scripts/random/programs.ts';
import { stackProgram } from '../../../scripts/random/stack.ts';
import { assemble, firstDifference, modesFor } from '../../../scripts/random/compare.ts';

const SEEDS = 100;

const GENERATORS = { randomProgram, stackProgram };
for (const [name, programOf] of Object.entries(GENERATORS)) {
  it(`${name}: programs do after the optimizer what they did before`, () => {
    let ran = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const bytes = assemble(programOf(seed));
      if (bytes === undefined) continue;
      ran++;
      const d = firstDifference(bytes, modesFor(seed));
      assertEquals(d, undefined, `${name}(${seed})`);
    }
    // A generator that stopped making programs would pass everything.
    assert(ran >= SEEDS * 0.9, `only ${ran} of ${SEEDS} programs are valid`);
  });
}

it('one seed is one program', () => {
  assertEquals(randomProgram(7), randomProgram(7));
  assert(randomProgram(7) !== randomProgram(8));
  assertEquals(stackProgram(7), stackProgram(7));
  assert(stackProgram(7) !== stackProgram(8));
});
