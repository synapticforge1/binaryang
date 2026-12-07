// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * What a REAL module costs in memory by its size, not its depth (open-work: "memory by input
 * size"): the IR held after reading, and the peak during `-O<level>`, each as growth over the
 * process before it. Run it on Node with `--expose-gc` for steady figures:
 *
 *   bun scripts/v8.ts --v8=--expose-gc scripts/nesting/size-memory.ts <file.wasm>… [--level=2]
 *
 * mac-arm64, Node 24, 2026-12-07: zlib.wasm 167 KB → IR 30 MB, -O2 peak +182 MB; libwabt.wasm
 * 614 KB → 155 MB, +522 MB.
 */

import { readFileSync } from 'node:fs';
import process from 'node:process';
import { readForPasses } from '../../src/ir/prepare.ts';
import { PassRunner } from '../../src/passes/index.ts';

const level = Number(process.argv.find((a) => a.startsWith('--level='))?.slice(8) ?? 2) as
  | 0
  | 1
  | 2
  | 3
  | 4;
const gc = (globalThis as { gc?: () => void }).gc ?? (() => {});
for (const file of process.argv.slice(2).filter((a) => !a.startsWith('--'))) {
  const bytes = new Uint8Array(readFileSync(file));
  gc();
  const r0 = process.memoryUsage().rss;
  const m = readForPasses(bytes);
  gc();
  const held = process.memoryUsage().rss - r0;
  new PassRunner(m, { optimizeLevel: level, shrinkLevel: 0 }).addDefaultOptimizationPasses().run();
  const peak = process.resourceUsage().maxRSS * 1024 - r0;
  const mb = (x: number) => (x / 2 ** 20).toFixed(0);
  console.log(
    `${(bytes.length / 1024).toFixed(0)} KB ${file}: IR ${mb(held)} MB, -O${level} peak +${
      mb(peak)
    } MB`,
  );
}
