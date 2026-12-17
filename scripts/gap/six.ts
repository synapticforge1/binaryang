// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * The six real-compiler modules' code bytes after binaryang at `LEVEL` (default -Oz), per module
 * and in total, for this tree or the one `GAP_SRC` names (lib.ts). The size ratchet
 * (`bun run optimize-corpus`) judges the same totals against upstream; this is the quick look.
 *
 * Usage: bun scripts/gap/six.ts
 */

import { codeBytes, ours, readSix, sixNames } from './lib.ts';

let total = 0;
for (const name of sixNames()) {
  const bytes = codeBytes(ours(readSix(name)));
  total += bytes;
  console.log(`${name.padEnd(22)} ${bytes}`);
}
console.log(`total ${total}`);
