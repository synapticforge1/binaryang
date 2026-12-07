// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * The shapes and stages the nesting probes run (`probe.ts` on a runtime, `browsers.ts` in a
 * page): one stage on one shape nested `depth` deep, against the library a caller hands in — a
 * copy of `src/` with `MAX_NESTING_DEPTH` lifted. Runtime-neutral: nothing here imports `node:`.
 */

/**
 * The shapes, each nesting one construct `n` deep; every one returns `n` (chain) or 0, which the
 * interpreter stage checks. `call` nests calls as operands through an identity function, `tee`
 * `local.tee`s, `select` its first operand; the rest nest the construct itself.
 */
export const SHAPES = ['chain', 'blocks', 'if', 'loop', 'trytable', 'call', 'tee', 'select'];

/** The module as bytes: `f` (exported) holds the shape; `call` adds an identity function. */
export function probeBinary(shapeName: string, n: number): Uint8Array {
  const locals = shapeName === 'tee' ? [0x01, 0x01, 0x7f] : [0x00];
  const body: number[] = [...locals];
  const nest = (open: number[]) => {
    for (let i = 0; i < n; i++) body.push(...open);
    for (let i = 0; i < n; i++) body.push(0x0b);
    body.push(0x41, 0x00);
  };
  switch (shapeName) {
    case 'chain':
      body.push(0x41, 0x00);
      for (let i = 0; i < n; i++) body.push(0x41, 0x01, 0x6a);
      break;
    case 'blocks':
      nest([0x02, 0x40]);
      break;
    case 'if':
      nest([0x41, 0x01, 0x04, 0x40]);
      break;
    case 'loop':
      nest([0x03, 0x40]);
      break;
    case 'trytable':
      nest([0x1f, 0x40, 0x00]);
      break;
    case 'call':
      body.push(0x41, 0x00);
      for (let i = 0; i < n; i++) body.push(0x10, 0x01);
      break;
    case 'tee':
      body.push(0x41, 0x00);
      for (let i = 0; i < n; i++) body.push(0x22, 0x00);
      break;
    case 'select':
      body.push(0x41, 0x00);
      for (let i = 0; i < n; i++) body.push(0x41, 0x01, 0x41, 0x01, 0x1b);
      break;
    default:
      throw new Error(`unknown shape ${shapeName}`);
  }
  body.push(0x0b);
  const leb = (v: number): number[] => {
    const out: number[] = [];
    do {
      let x = v & 0x7f;
      v >>>= 7;
      if (v !== 0) x |= 0x80;
      out.push(x);
    } while (v !== 0);
    return out;
  };
  const section = (id: number, payload: number[]) => [id, ...leb(payload.length), ...payload];
  const fn = (code: number[]) => [...leb(code.length), ...code];
  const call = shapeName === 'call';
  return new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    // () -> i32, and (i32) -> i32 for the identity
    ...section(1, [0x02, 0x60, 0x00, 0x01, 0x7f, 0x60, 0x01, 0x7f, 0x01, 0x7f]),
    ...section(3, call ? [0x02, 0x00, 0x01] : [0x01, 0x00]),
    ...section(7, [0x01, 0x01, 0x66, 0x00, 0x00]), // export "f"
    ...section(10, [
      call ? 0x02 : 0x01,
      ...fn(body),
      ...(call ? fn([0x00, 0x20, 0x00, 0x0b]) : []),
    ]),
  ]);
}

/** The same module as folded text. */
export function probeText(shape: string, depth: number): string {
  const nest = (open: string) => open.repeat(depth) + ')'.repeat(depth) + ' (i32.const 0)';
  const around = (open: string, close: string) =>
    open.repeat(depth) + '(i32.const 0)' + close.repeat(depth);
  const inner: Record<string, string> = {
    chain: around('(i32.add ', ' (i32.const 1))'),
    blocks: nest('(block '),
    if: '(if (i32.const 1) (then '.repeat(depth) + '))'.repeat(depth) + ' (i32.const 0)',
    loop: nest('(loop '),
    trytable: nest('(try_table '),
    call: around('(call $id ', ')'),
    tee: around('(local.tee 0 ', ')'),
    select: around('(select ', ' (i32.const 1) (i32.const 1))'),
  };
  const local = shape === 'tee' ? ' (local i32)' : '';
  const id = shape === 'call' ? ' (func $id (param i32) (result i32) (local.get 0))' : '';
  return `(module (func (export "f") (result i32)${local} ${inner[shape]!})${id})`;
}

/** Each optimizer stage's `-O` level, as `wasm-opt` sets them. */
const OPT_LEVELS: Record<string, [number, number]> = {
  opt: [1, 0],
  opt2: [2, 0],
  opt3: [3, 0],
  opts: [2, 1],
  optz: [2, 2],
};

/** What a stage needs of the library — loaded from a lifted copy of `src/`. */
export interface Lib {
  wat2wasm(text: string, o: { textForm: boolean }): WithErrors & { binary: Uint8Array };
  readBinaryIr(b: Uint8Array, errors: unknown[], o: object): unknown;
  makeErrorList(): { message?: string }[];
  wasmValidate(b: Uint8Array, o: { features: unknown }): WithErrors;
  allFeatures(): unknown;
  wasm2wat(b: Uint8Array): WithErrors;
  readForPasses(b: Uint8Array): unknown;
  writeWasm(m: unknown): Uint8Array;
  interpModule(m: unknown, o: { runAllExports: boolean }): unknown;
  PassRunner: new (m: unknown, o: { optimizeLevel: number; shrinkLevel: number }) => {
    addDefaultOptimizationPasses(): { run(): void };
  };
  wasmObjdump(b: Uint8Array, o: { details: boolean }): WithErrors;
  wasmStrip(b: Uint8Array): WithErrors;
  ctorEval(
    m: unknown,
    o: { ctors: string[]; keptExports: string[]; log: undefined },
  ): { outcomes: { complete: boolean; reason?: string }[]; reason?: string };
  bundle(inputs: { name: string; module: unknown }[], o: { log: undefined }): { module: unknown };
}

export const DEEP_WORDS = /too deep|nest|stack|recursion/i;
type WithErrors = { errors: readonly { message?: string }[] };
const problems = (r: WithErrors): string | undefined =>
  r.errors.length > 0 ? r.errors.map((e) => e.message ?? String(e)).join('; ') : undefined;

/** Runs one stage: `undefined` when it completed, else what it said. Throws what it throws. */
export function runStage(
  lib: Lib,
  stage: string,
  shape: string,
  depth: number,
): string | undefined {
  switch (stage) {
    case 'wat2wasm':
      return problems(lib.wat2wasm(probeText(shape, depth), { textForm: false }));
    case 'read': {
      const errors = lib.makeErrorList();
      lib.readBinaryIr(probeBinary(shape, depth), errors, {});
      return problems({ errors });
    }
    case 'validate':
      // Every feature on: a shape may use one (`try_table`); the depth is what is measured.
      return problems(lib.wasmValidate(probeBinary(shape, depth), { features: lib.allFeatures() }));
    case 'wasm2wat':
      return problems(lib.wasm2wat(probeBinary(shape, depth)));
    case 'prepare':
      lib.readForPasses(probeBinary(shape, depth));
      return undefined;
    case 'write':
      lib.writeWasm(lib.readForPasses(probeBinary(shape, depth)));
      return undefined;
    case 'interp': {
      const errors = lib.makeErrorList();
      const m = lib.readBinaryIr(probeBinary(shape, depth), errors, {});
      const read = problems({ errors });
      if (read !== undefined) return `read: ${read}`;
      const shown = JSON.stringify(
        lib.interpModule(m, { runAllExports: true }),
        (_k, v) => (typeof v === 'bigint' ? String(v) : v),
      );
      // The export returns `depth` (chain) or 0: anything else did not run to the end.
      const want = shape === 'chain' ? depth : 0;
      return shown.includes(`"value":${want}}`) ? undefined : `interp: ${shown.slice(0, 160)}`;
    }
    case 'opt':
    case 'opt2':
    case 'opt3':
    case 'opts':
    case 'optz': {
      const m = lib.readForPasses(probeBinary(shape, depth));
      const [optimizeLevel, shrinkLevel] = OPT_LEVELS[stage]!;
      new lib.PassRunner(m, { optimizeLevel, shrinkLevel }).addDefaultOptimizationPasses().run();
      lib.writeWasm(m);
      return undefined;
    }
    // The tools outside the library's core stages (open-work: "the tools outside the probed
    // stages"): each through its own entry, then written where it writes.
    case 'objdump':
      return problems(lib.wasmObjdump(probeBinary(shape, depth), { details: true }));
    case 'strip':
      return problems(lib.wasmStrip(probeBinary(shape, depth)));
    case 'ctoreval': {
      const m = lib.readForPasses(probeBinary(shape, depth));
      // `f` evaluated and kept: the interpreter runs the whole body, then the writer writes it.
      const r = lib.ctorEval(m, { ctors: ['f'], keptExports: ['f'], log: undefined });
      if (r.reason !== undefined) return `ctoreval: ${r.reason}`;
      if (!r.outcomes[0]?.complete) return `ctoreval: ${r.outcomes[0]?.reason ?? 'incomplete'}`;
      lib.writeWasm(m);
      return undefined;
    }
    case 'bundle': {
      const { module } = lib.bundle([{
        name: 'a',
        module: lib.readForPasses(probeBinary(shape, depth)),
      }], {
        log: undefined,
      });
      lib.writeWasm(module);
      return undefined;
    }
    default:
      throw new Error(`unknown stage ${stage}`);
  }
}

/** One probe's verdict line: `ok`, `deep <message>` (out of stack), or `error <message>`. */
export function verdict(run: () => string | undefined): string {
  try {
    const problem = run();
    if (problem === undefined) return 'ok';
    return `${DEEP_WORDS.test(problem) ? 'deep' : 'error'} ${problem.slice(0, 200)}`;
  } catch (e) {
    const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    const deep = e instanceof RangeError || DEEP_WORDS.test(msg);
    return `${deep ? 'deep' : 'error'} ${msg.slice(0, 200)}`;
  }
}
