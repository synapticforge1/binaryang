// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module scripts/binaryen-ts/diag_fib
 *
 * Isolate where `_fib` stops matching the input: compare `_fib(n)` of the
 * original against (a) our parse→encode (no passes) and (b) each -Oz pass added
 * cumulatively. Pinpoints whether a semantic divergence is in the encoder or a
 * specific pass.
 *
 * Run: bun scripts/v8.ts scripts/binaryen-ts/diag_fib.ts
 *
 * @license MIT
 */

import { ValType } from '../../src/ir/types.ts';
import * as fs from 'node:fs/promises';
import { readForPasses } from '../../src/ir/prepare.ts';
import { writeWasm } from '../../src/ir/write-wasm.ts';
import { createPass, PassRunner } from '../../src/passes/pass.ts';
import { ExternalKind } from '../../src/core/binary.ts';
import '../../src/passes/index.ts';

const ROOT = new URL('../../upstream/binaryen/test/', import.meta.url).pathname.replace(/^\//, '');
const orig = new Uint8Array(await fs.readFile(ROOT + 'fib-dbg.wasm'));

const OZ = [
  'DCE',
  'PickLoadSigns',
  'Vacuum',
  'RemoveUnusedBrs',
  'RemoveUnusedNames',
  'OptimizeInstructions',
  'CoalesceLocals',
  'SimplifyLocals',
  'LocalCSE',
  'RemoveUnusedModuleElements',
];

// Permissive stub imports (fib only reads a global; everything stubbed to 0).
function stubImports(): Record<string, Record<string, unknown>> {
  return new Proxy({}, {
    get: () =>
      new Proxy({}, {
        get: () => {
          // Provide whatever shape is asked for: a memory, a global, or a fn.
          return undefined;
        },
      }),
  });
}

function fibOf(bytes: Uint8Array, n: number): string {
  try {
    const mod = readForPasses(bytes);
    const imports: Record<string, Record<string, unknown>> = {};
    for (const imp of mod.imports) {
      imports[imp.module] ??= {};
      if (imp.kind === ExternalKind.Memory) {
        const { limits } = imp.memory;
        imports[imp.module][imp.field] = new WebAssembly.Memory({
          initial: Number(limits.initial),
          ...(limits.max !== undefined ? { maximum: Number(limits.max) } : {}),
        });
      } else if (imp.kind === ExternalKind.Global) {
        const vt = imp.global.type;
        const t = vt === ValType.I64
          ? 'i64'
          : vt === ValType.F32
          ? 'f32'
          : vt === ValType.F64
          ? 'f64'
          : 'i32';
        imports[imp.module][imp.field] = new WebAssembly.Global({
          value: t as WebAssembly.ValueType,
          mutable: imp.global.mutable,
        }, t === 'i64' ? 0n : 0);
      } else if (imp.kind === ExternalKind.Table) {
        const { limits } = imp.table;
        imports[imp.module][imp.field] = new WebAssembly.Table({
          element: 'anyfunc',
          initial: Number(limits.initial),
          ...(limits.max !== undefined ? { maximum: Number(limits.max) } : {}),
        });
      } else imports[imp.module][imp.field] = () => 0;
    }
    void stubImports;
    const inst = new WebAssembly.Instance(
      new WebAssembly.Module(bytes as BufferSource),
      imports as WebAssembly.Imports,
    );
    const f = inst.exports['_fib'] as (n: number) => number;
    return String(f(n));
  } catch (e) {
    return 'ERR:' + (e as Error).message.slice(0, 50);
  }
}

const N = 7;
console.log(`# _fib(${N})`);
console.log(`input (original):        ${fibOf(orig, N)}`);
console.log(`ours parse->encode:      ${fibOf(writeWasm(readForPasses(orig)), N)}`);

console.log('\n## cumulative:');
for (let i = 1; i <= OZ.length; i++) {
  const mod = readForPasses(orig);
  const runner = new PassRunner(mod, { optimizeLevel: 2, shrinkLevel: 2 });
  for (const n of OZ.slice(0, i)) runner.addPass(createPass(n));
  runner.run();
  console.log(`+${OZ[i - 1].padEnd(28)} ${fibOf(writeWasm(mod), N)}`);
}

console.log('\n## each pass individually (fresh parse):');
for (const name of [...new Set(OZ)]) {
  const mod = readForPasses(orig);
  new PassRunner(mod, { optimizeLevel: 2, shrinkLevel: 2 }).addPass(createPass(name)).run();
  console.log(`${name.padEnd(28)} ${fibOf(writeWasm(mod), N)}`);
}
