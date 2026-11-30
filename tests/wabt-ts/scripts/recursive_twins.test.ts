// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// Each walk nesting option 2 made iterative keeps a RECURSIVE TWIN for its first levels, for
// speed (the optimizer at -Oz: 18.1 s with a generator per node, 13.8 s with the twins; 13.1 s
// before the walks were made iterative). The twin is generated from the generator's own text
// (`scripts/nesting/twins.ts`), so the two do the same thing at every depth only while they
// match: this fails the moment one is edited without the other.

import { describe, it } from 'node:test';
import { assertEquals } from '@std/assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { regenerate, TWINS } from '../../../scripts/nesting/twins.ts';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));

describe('recursive twins', () => {
  for (const file of [...new Set(TWINS.map((t) => t.file))]) {
    it(`${file}: every twin is what its generator gives`, () => {
      const { stale } = regenerate(file, readFileSync(`${REPO}${file}`, 'utf8'));
      assertEquals(stale, [], 'regenerate with: bun scripts/nesting/twins.ts --write');
    });
  }

  it('a twin edited by hand is caught', () => {
    const file = 'src/passes/cfg.ts';
    const text = readFileSync(`${REPO}${file}`, 'utf8');
    // A one-word change inside the cfg twin: what an edit to only one of the pair looks like.
    const marker = '// <recursive-twin cfg>';
    const at = text.indexOf('this.visitChild(', text.indexOf(marker));
    const edited = `${text.slice(0, at)}this.visitChildTwice(${
      text.slice(at + 'this.visitChild('.length)
    }`;
    assertEquals(regenerate(file, edited).stale, ['cfg']);
  });
});
