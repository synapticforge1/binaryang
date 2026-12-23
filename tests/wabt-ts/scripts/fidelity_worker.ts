// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// A worker for fidelity.test.ts: six items, the third of which goes `well`, `hangs` or `dies`.

import process from 'node:process';
import { workerPart } from '../../../scripts/fidelity/pool.ts';

const how = process.argv[2];
const { k, of, skip } = workerPart()!;
for (let i = k + of * skip; i < 6; i += of) {
  console.log(`at item ${i}`);
  // Before it hangs or dies, the line above must have left this process.
  if (i === 2 && how !== 'well') await new Promise((done) => setTimeout(done, 200));
  if (i === 2 && how === 'hangs') { for (;;); }
  if (i === 2 && how === 'dies') process.exit(1);
  console.log(`ran ${i}`);
  console.log('item');
}
console.log('done');
