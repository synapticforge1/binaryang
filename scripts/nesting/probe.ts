// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * ONE cold probe of how deep a stage nests (nesting option 2, `cmem/hardening.md` § "Nesting
 * option 2"): run STAGE on SHAPE nested DEPTH deep, against the source tree at ROOT — a copy whose
 * `MAX_NESTING_DEPTH` is lifted, made by `capacity.ts`, since the real limit refuses past 256
 * before any stage recurses. Prints one line: `ok`; `deep <message>` when the stage ran out of
 * stack (a RangeError, or the stage's own "too deeply nested" report); or `error <message>`.
 *
 * Usage: <runtime> scripts/nesting/probe.ts <root> <stage> <shape> <depth>
 * Stages: wat2wasm, read, validate, wasm2wat, prepare, write, interp, opt (-O1), opt2, opt3, opts,
 * optz. Shapes: chain, blocks.
 */

import process from 'node:process';
import { pathToFileURL } from 'node:url';

const [root, stage, shape, depthText] = process.argv.slice(2) as [string, string, string, string];
const depth = Number(depthText);
const src = pathToFileURL(`${root}/src`).href;

/** The function body as flat bytes: an `i32.add` chain or nested blocks, `depth` deep. */
export function probeBinary(shapeName: string, n: number): Uint8Array {
  const body: number[] = [0x00]; // no locals
  if (shapeName === 'chain') {
    body.push(0x41, 0x00);
    for (let i = 0; i < n; i++) body.push(0x41, 0x01, 0x6a);
  } else {
    for (let i = 0; i < n; i++) body.push(0x02, 0x40);
    for (let i = 0; i < n; i++) body.push(0x0b);
    body.push(0x41, 0x00);
  }
  body.push(0x0b);
  const leb = (v: number): number[] => {
    const out: number[] = [];
    do {
      let b = v & 0x7f;
      v >>>= 7;
      if (v !== 0) b |= 0x80;
      out.push(b);
    } while (v !== 0);
    return out;
  };
  const section = (id: number, payload: number[]) => [id, ...leb(payload.length), ...payload];
  return new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    ...section(1, [0x01, 0x60, 0x00, 0x01, 0x7f]), // () -> i32
    ...section(3, [0x01, 0x00]),
    ...section(7, [0x01, 0x01, 0x66, 0x00, 0x00]), // export "f"
    ...section(10, [0x01, ...leb(body.length), ...body]),
  ]);
}

/** The same function as folded text. */
function probeText(): string {
  const inner = shape === 'chain'
    ? '(i32.add '.repeat(depth) + '(i32.const 0)' + ' (i32.const 1))'.repeat(depth)
    : '(block '.repeat(depth) + ')'.repeat(depth) + ' (i32.const 0)';
  return `(module (func (export "f") (result i32) ${inner}))`;
}

/** Each optimizer stage's `-O` level, as `wasm-opt` sets them. */
const OPT_LEVELS: Record<string, [number, number]> = {
  opt: [1, 0],
  opt2: [2, 0],
  opt3: [3, 0],
  opts: [2, 1],
  optz: [2, 2],
};

const DEEP_WORDS = /too deep|nest|stack|recursion/i;
type WithErrors = { errors: readonly { message?: string }[] };
const problems = (r: WithErrors): string | undefined =>
  r.errors.length > 0 ? r.errors.map((e) => e.message ?? String(e)).join('; ') : undefined;

async function run(): Promise<string | undefined> {
  switch (stage) {
    case 'wat2wasm': {
      const { wat2wasm } = await import(`${src}/tools/wat2wasm.ts`);
      return problems(wat2wasm(probeText(), { textForm: false }));
    }
    case 'read': {
      const { readBinaryIr } = await import(`${src}/reader/binary-reader.ts`);
      const { makeErrorList } = await import(`${src}/core/error.ts`);
      const errors = makeErrorList();
      readBinaryIr(probeBinary(shape, depth), errors, {});
      return problems({ errors });
    }
    case 'validate': {
      const { wasmValidate } = await import(`${src}/tools/wasm-validate.ts`);
      return problems(wasmValidate(probeBinary(shape, depth)));
    }
    case 'wasm2wat': {
      const { wasm2wat } = await import(`${src}/tools/wasm2wat.ts`);
      return problems(wasm2wat(probeBinary(shape, depth)));
    }
    case 'prepare': {
      const { readForPasses } = await import(`${src}/ir/prepare.ts`);
      readForPasses(probeBinary(shape, depth));
      return undefined;
    }
    case 'write': {
      const { readForPasses } = await import(`${src}/ir/prepare.ts`);
      const { writeWasm } = await import(`${src}/ir/write-wasm.ts`);
      writeWasm(readForPasses(probeBinary(shape, depth)));
      return undefined;
    }
    case 'interp': {
      const { readBinaryIr } = await import(`${src}/reader/binary-reader.ts`);
      const { makeErrorList } = await import(`${src}/core/error.ts`);
      const { interpModule } = await import(`${src}/tools/wasm-interp.ts`);
      const errors = makeErrorList();
      const m = readBinaryIr(probeBinary(shape, depth), errors, {});
      const read = problems({ errors });
      if (read !== undefined) return `read: ${read}`;
      const shown = JSON.stringify(
        interpModule(m, { runAllExports: true }),
        (_k, v) => (typeof v === 'bigint' ? String(v) : v),
      );
      // The export returns `depth` (chain) or 0 (blocks): anything else did not run to the end.
      const want = shape === 'chain' ? depth : 0;
      return shown.includes(`"value":${want}}`) ? undefined : `interp: ${shown.slice(0, 160)}`;
    }
    case 'opt':
    case 'opt2':
    case 'opt3':
    case 'opts':
    case 'optz': {
      const { readForPasses } = await import(`${src}/ir/prepare.ts`);
      const { writeWasm } = await import(`${src}/ir/write-wasm.ts`);
      const { PassRunner } = await import(`${src}/passes/index.ts`);
      const m = readForPasses(probeBinary(shape, depth));
      const [optimizeLevel, shrinkLevel] = OPT_LEVELS[stage]!;
      new PassRunner(m, { optimizeLevel, shrinkLevel }).addDefaultOptimizationPasses().run();
      writeWasm(m);
      return undefined;
    }
    default:
      throw new Error(`unknown stage ${stage}`);
  }
}

if (import.meta.main) {
  try {
    const problem = await run();
    if (problem === undefined) console.log('ok');
    else console.log(`${DEEP_WORDS.test(problem) ? 'deep' : 'error'} ${problem.slice(0, 200)}`);
  } catch (e) {
    const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    const deep = e instanceof RangeError || DEEP_WORDS.test(msg);
    console.log(`${deep ? 'deep' : 'error'} ${msg.slice(0, 200)}`);
  }
}
