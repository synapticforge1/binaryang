// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/tools/wasm-opt.cpp
// Copyright 2016 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module tools/wasm-opt
 *
 * TypeScript implementation of the `wasm-opt` optimization tool.
 *
 * `wasm-opt` is the primary CLI tool produced by the upstream Binaryen project.
 * It reads a `.wasm` binary (or `.wat` text), applies optimization passes, and
 * writes an optimized `.wasm` binary.
 *
 * **Native path** (default): `.wasm` → {@link readForPasses} (the wabt-ts reader,
 * then `prepareForPasses`) → {@link PassRunner} → {@link writeWasm} (wabt-ts's writer) → `.wasm`.
 * Pure TypeScript; no subprocess, no external tool. `-S` prints the result as
 * WAT through the one WAT writer.
 *
 * The `--hybrid` path that handed the work to an upstream `wasm-opt`
 * subprocess left the product at 1.7.0 (owner, 2026-09-28): comparison with
 * upstream lives in the repo's `comparison/` suite, never in the tool.
 *
 * **CLI usage**, through the package root's dispatcher (Deno, Node 22.18+, Bun):
 * ```sh
 * deno run -A jsr:@jrmarcum/binaryang wasm-opt input.wasm -o output.wasm -O2
 * node main.ts wasm-opt input.wasm -o output.wasm -O2
 * bun main.ts wasm-opt input.wasm -o output.wasm -O2
 * ```
 *
 * @license Apache-2.0
 */

import { readForPasses } from '../ir/prepare.ts';
import { writeWasm, writeWat } from '../ir/write-wasm.ts';
import { WatInputError } from './read-wat.ts';
import { ErrorFormat, formatErrors, hasErrors } from '../core/error.ts';
import { allFeatures, type Features } from '../core/feature.ts';
import { FEATURE_DEFINITIONS } from '../definitions/mod.ts';
import { wat2wasm } from './wat2wasm.ts';
import { wasmValidate } from './wasm-validate.ts';
import {
  defaultPassOptions,
  formatMinifyMap,
  listPasses,
  type MinifyMap,
  optimizeToConvergence,
  PassRunner,
  resolvePassName,
  shrinkPassOptions,
  takeMinifyMap,
} from '../passes/index.ts';
import type { PassOptions } from '../passes/pass.ts';
import { OZ_ROUNDS } from '../passes/converge.ts';
import { ModuleBuilder } from '../ir/module.ts';
import { applyTarget, checkTarget, TargetError } from './target.ts';
import { memcpyToBulkMemory } from './memcpy-to-bulk-memory.ts';
import { helpText, type ToolHelp, wantsHelp } from '../cli/help.ts';
import {
  cliError,
  cliExit,
  cliInfo,
  cliProcess,
  cliRefuseOverwritingInput,
  cliWrite,
  cliWriteStdout,
  fsRead,
  writesToStdout,
} from '../host.ts';

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/**
 * Options accepted by {@link wasmOpt}.
 * Mirrors the CLI flags accepted by the upstream `wasm-opt` binary.
 */
export interface WasmOptOptions {
  /** Output file path. Use `"-"` for stdout. Default: `"output.wasm"`. */
  output: string;
  /** Optimization level (0-4). Sets the opt / shrink level presets. */
  optimizeLevel: 0 | 1 | 2 | 3 | 4;
  /** Shrink level (0-2). */
  shrinkLevel: 0 | 1 | 2;
  /**
   * Whether to emit WAT text instead of binary WASM.
   * Equivalent to `--emit-text` / `-S`. The text is the optimized BYTES read
   * back and written by the one WAT writer, so it is exactly what `-o` would
   * have written, `--converge` included.
   */
  emitText: boolean;
  /**
   * Whether to validate the input before optimizing and the module after.
   * Equivalent to `--validate`; `--no-validate` skips both, as upstream's
   * `--no-validation`.
   */
  validate: boolean;
  /**
   * What to run, in order (overrides the default pass sequence for the level): pass names, and
   * `-O1` … `-O4`, `-Os`, `-Oz` for that level's default passes at that level, as upstream's
   * command line orders them (`--vacuum -O2` runs both). The named passes run at
   * `optimizeLevel` / `shrinkLevel`.
   */
  passes: string[];
  /**
   * Passes not to run, wherever they are queued: `--skip-pass` / `-sp`. Default: none.
   * See {@link PassOptions.passesToSkip}.
   */
  passesToSkip?: string[];
  /**
   * The features the INPUT may use: `--enable-*`, `--disable-*`, `--mvp-features`,
   * `--all-features`. Default: every feature. The output is checked with every feature on.
   */
  features?: Features;
  /** Whether to preserve debug names in the output. Default: `false`. */
  debugInfo: boolean;
  /** Whether to enable closed-world optimizations. Default: `false`. */
  closedWorld: boolean;
  /**
   * Per-pass tuning arguments, forwarded to {@link PassOptions.passArgs}.
   * Keys follow the upstream convention `passname@argname`; values are strings.
   * Example: `{ "inlining@maxSize": "20" }`.
   */
  passArgs: Record<string, string>;
  /**
   * Maximum number of `if` arms partial inlining (Pattern B) will split out
   * of one function. Mirrors upstream `wasm-opt --partial-inlining-ifs N` /
   * `-pii N`. Default `0` (disabled). Setting >= 1 also enables Pattern A.
   * See {@link PassOptions.partialInliningIfs} for full rationale.
   */
  partialInliningIfs: number;
  /**
   * Repeat the pass schedule in rounds until another round saves under 0.1%
   * (averaged over two rounds), keeping the smallest round's output. Upstream
   * `wasm-opt --converge` / `-c`, with a cheaper stopping rule than its fixed
   * point. Default `false`. See {@link optimizeToConvergence}.
   */
  converge: boolean;
  /**
   * A portability profile from D4 (`'portable'`) the output must fit: `--target <name>`. The input
   * is refused when it uses anything the profile excludes, naming the engines measured refusing
   * it; what the profile lowers is lowered before any optimization; the output is checked against
   * the profile again. Default: none. See `tools/target`.
   */
  target?: string;
  /**
   * Rewrite a libc `memcpy` / `memmove` whose code is EXACTLY a known one (TinyGo's wasi-libc) to
   * one `memory.copy`, introducing bulk memory: `--memcpy-to-bulk-memory`. Also done under a
   * `target` with an optimization level, which permits bulk memory. Default `false`. See
   * `tools/memcpy-to-bulk-memory`.
   */
  memcpyToBulkMemory?: boolean;
  /**
   * Receives the old → new map when a minify pass ran (`--minify-imports`,
   * `--minify-imports-and-exports`, `--minify-imports-and-exports-and-modules`) — the names the
   * HOST must apply. The CLI prints it to stdout, as upstream does — to stderr when the module
   * itself goes to stdout.
   */
  onMinifyMap?: (map: MinifyMap) => void;
}

const defaults: WasmOptOptions = {
  output: 'output.wasm',
  optimizeLevel: 0,
  shrinkLevel: 0,
  emitText: false,
  validate: true,
  passes: [],
  debugInfo: false,
  closedWorld: false,
  passArgs: {},
  partialInliningIfs: 0,
  converge: false,
};

// ---------------------------------------------------------------------------
// Main function
// ---------------------------------------------------------------------------

/**
 * Runs `wasm-opt` on a file, or on the module's BYTES.
 *
 * Uses the TypeScript pass infrastructure: parse → run passes → encode.
 *
 * A `Uint8Array` is optimized as given, which is what a browser page holding a module
 * needs (open-work 28, 2026-10-12): no file system involved. It is binary when it starts with
 * the `\0asm` magic, and WAT text otherwise. A path is read from disk (Deno, Node or Bun), and is
 * WAT when it ends in `.wat`.
 *
 * @param input   - Path to a `.wasm` or `.wat` file, or the module's bytes.
 * @param options - Optimization options.
 * @returns The optimized WASM binary, or its WAT text when `emitText` is `true`.
 */
export async function wasmOpt(
  input: string | Uint8Array,
  options: Partial<WasmOptOptions> = {},
): Promise<Uint8Array | string> {
  const opts: WasmOptOptions = { ...defaults, ...options };

  const fromPath = typeof input === 'string';
  const inputBytes = fromPath ? await fsRead(input) : input;
  const isWat = fromPath ? input.endsWith('.wat') : !hasWasmMagic(inputBytes);

  const out = _nativeOptimize(inputBytes, isWat, opts, fromPath ? input : '<input>');
  // `validate` (default true) checks the optimized binary with THIS project's validator, every
  // feature on — the one that judged the input (`validateInput`), as upstream wasm-opt validates
  // with its own. 🔧 It was the HOST engine's `WebAssembly.compile`, so the verdict depended on
  // the runtime: on Bun (JavaScriptCore) a valid memory64 module failed "optimized module failed
  // validation … Memory64 is not enabled" with no pass run, and an input JSC refuses was blamed
  // on the optimizer (open-work 52 (c), 2026-10-28).
  if (opts.validate) {
    const { errors } = wasmValidate(out, { filename: '<optimized>', features: allFeatures() });
    if (hasErrors(errors)) {
      throw new WatInputError(`optimized module failed validation:\n${formatErrors(errors)}`);
    }
  }
  // `-S`: the bytes just validated, as text — read back by the one reader and
  // printed by the one WAT writer.
  return opts.emitText ? writeWat(readForPasses(out)) : out;
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

/**
 * Parses CLI args and runs `wasm-opt`.
 * Defaults to `process.argv.slice(2)` when invoked as a CLI script.
 *
 * Works on Deno, Node 22.18+, and Bun via `node:` standard-library imports.
 *
 * @example
 * ```sh
 * deno run -A jsr:@jrmarcum/binaryang wasm-opt input.wasm -o out.wasm -O2
 * node main.ts wasm-opt input.wasm -o out.wasm -O2
 * ```
 */
const HELP: ToolHelp = {
  usage: 'wasm-opt [options] <input.wasm|.wat>',
  description:
    "Optimize a WebAssembly module with binaryang's passes, the Binaryen pipeline ported: a level,\nor passes named one by one, in order. Validates its input and its output.",
  examples: [
    ['optimize for size', 'wasm-opt in.wasm -Oz -o out.wasm'],
    [
      'make the output run on every widely used engine, then optimize',
      'wasm-opt in.wasm --target portable -O2 -o out.wasm',
    ],
    ['run two passes, in order', 'wasm-opt in.wasm --vacuum --dce -o out.wasm'],
  ],
  options: [
    ['-o, --output <file>', 'Output file (default: output.wasm; - for stdout)'],
    ['-O0 .. -O4', 'Run the default passes at that level, where the flag stands'],
    ['-O, -Os, -Oz', 'The same, optimizing for size (shrink level 1, 2; -O is -Os)'],
    ['-ol, --optimize-level N', 'The level the named passes and later -O flags take (0-4)'],
    ['-s, --shrink-level N', 'The shrink level the named passes and later -O flags take (0-2)'],
    ['-sp, --skip-pass <name>', 'Do not run that pass, wherever it is queued (repeatable)'],
    ['-c, --converge', 'Repeat the passes until a round saves under 0.1%'],
    ['-S, --emit-text', 'Emit WAT text'],
    ['-g, --debuginfo, --debug-info', 'Keep debug names'],
    [
      '-n, --no-validation, --no-validate',
      'Do not validate the input or the output (--validate: do, the default)',
    ],
    ['-cw, --closed-world', 'Let passes assume every caller of an internal function is visible'],
    [
      '--enable-<f>, --disable-<f>',
      "The features the input may use (upstream's names); -all, --mvp-features",
    ],
    ['-q, --quiet', 'No "Wrote ..." line'],
    ['--target <name>', 'Make the output fit a portability profile (portable), or refuse it'],
    [
      '--memcpy-to-bulk-memory',
      "A libc memcpy / memmove that is exactly TinyGo's becomes memory.copy (also under --target with -O)",
    ],
    ['-pa, --pass-arg KEY@VALUE', 'A per-pass argument (KEY alone: KEY@1)'],
    [
      '-pii, --partial-inlining-ifs N',
      'Partial inlining: split out up to N if arms of one function (0 = off)',
    ],
    ['--print-all-passes', 'List every registered pass and exit'],
    ['--<pass-name>', 'Run one pass by name (kebab or Pascal case: --dce, --memory64-lowering)'],
  ],
};

export async function main(args: string[] = cliProcess().argv.slice(2)): Promise<void> {
  if (wantsHelp(args) || args.includes('-h')) {
    console.log(helpText(HELP));
    return;
  }
  // A bad argument is a one-line diagnostic, not a stack trace.
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(args);
  } catch (e) {
    cliError(`wasm-opt: ${e instanceof Error ? e.message : String(e)}`);
    cliExit(1);
  }

  if (parsed.printAllPasses) {
    for (const name of listPasses()) {
      console.log(name);
    }
    return;
  }

  if (!parsed.input) {
    cliError('Usage: wasm-opt <input.wasm> [options]');
    cliError('  -o <file>            Output file (default: output.wasm)');
    cliError('  -O0 .. -O4           Run the default passes at that level');
    cliError('  -O, -Os, -Oz         The same, for size (shrink level 1, 2; -O is -Os)');
    cliError('  -c, --converge       Repeat the passes until a round saves < 0.1%');
    cliError('  -S                   Emit WAT text');
    cliError('  --<pass-name>        Run a specific pass by name');
    cliError('  --pass-arg KEY@VALUE Per-pass argument');
    cliError('  --partial-inlining-ifs N  Enable split inlining (Pattern A/B); -pii N');
    cliError(
      '  --target portable    Make the output run on every widely used engine, or refuse',
    );
    cliError('  --print-all-passes   List all registered passes and exit');
    cliExit(1);
  }

  // A failure is a DIAGNOSTIC, not a stack trace: nothing above this catches,
  // so an unparseable input surfaced as an uncaught exception.
  let result: Uint8Array | string;
  // The minify map goes to stdout, as upstream prints it — to stderr when
  // stdout carries the module itself (`-o -`, `-o /dev/stdout`).
  let minifyOut = '';
  const toStdout = !writesToStdout(parsed.options.output ?? 'output.wasm');
  const onMinifyMap = (map: MinifyMap) => {
    const text = formatMinifyMap(map);
    if (toStdout) minifyOut = text;
    else cliError(text.endsWith(String.fromCharCode(10)) ? text.slice(0, -1) : text, true);
  };
  try {
    result = await wasmOpt(parsed.input, { ...parsed.options, onMinifyMap });
  } catch (e) {
    cliError(
      `wasm-opt: ${e instanceof Error ? e.message : String(e)}`,
      e instanceof WatInputError || e instanceof TargetError,
    );
    cliExit(1);
  }
  if (minifyOut !== '') await cliWriteStdout('wasm-opt', minifyOut);
  const outPath = parsed.options.output ?? 'output.wasm';
  // The report goes to stderr when the module goes to stdout (`-o /dev/stdout`), so stdout holds
  // the module alone.
  const say = parsed.quiet === true
    ? (_line: string) => {}
    : writesToStdout(outPath)
    ? (line: string) => cliError(line)
    : (line: string) => cliInfo(line);
  // In place is upstream's `wasm-opt a.wasm -o a.wasm`, and stays allowed: the input's own
  // format, written atomically. A CHANGE of format in place (`a.wat` rewritten as binary)
  // destroys the source, and is refused.
  if (outPath !== '-' && parsed.input.endsWith('.wat') !== (typeof result === 'string')) {
    await cliRefuseOverwritingInput('wasm-opt', [parsed.input], outPath);
  }

  if (typeof result === 'string') {
    if (outPath === '-') {
      await cliWriteStdout('wasm-opt', result + '\n');
    } else {
      await cliWrite('wasm-opt', outPath, result);
      say(`Wrote WAT: ${outPath}`);
    }
  } else {
    if (outPath === '-') {
      await cliWriteStdout('wasm-opt', result);
    } else {
      await cliWrite('wasm-opt', outPath, result);
      say(`Wrote WASM: ${outPath} (${result.byteLength} bytes)`);
    }
  }
}

// ---------------------------------------------------------------------------
// Internal: native TypeScript optimization
// ---------------------------------------------------------------------------

/**
 * Refuse an invalid INPUT before the passes see it, as upstream `wasm-opt`
 * does ("error validating input").
 *
 * Without it, an invalid input was optimized and then reported as
 * "optimized module failed validation: WebAssembly.compile(): …" — which
 * blames the optimizer for the user's module, in V8's words, at an offset into
 * bytes the user never had (2026-09-29, open-work 16).
 *
 * A BINARY input: its diagnostics carry offsets into the user's own file. A
 * WAT input is validated as text by `wat2wasm` (`validate`), at `line:col` —
 * since 2026-09-29; before, it was checked here as the bytes it was assembled
 * to and shown at the filename alone, having no position the user could use.
 */
function validateInput(bytes: Uint8Array, filename: string, features: Features): void {
  const { errors } = wasmValidate(bytes, { filename, features });
  if (!hasErrors(errors)) return;
  throw new WatInputError(`input module is not valid:\n${formatErrors(errors)}`);
}

/** Whether `b` starts with the binary format's magic number, `\0asm`. */
function hasWasmMagic(b: Uint8Array): boolean {
  return b.length >= 4 && b[0] === 0x00 && b[1] === 0x61 && b[2] === 0x73 && b[3] === 0x6d;
}

function _nativeOptimize(
  inputBytes: Uint8Array,
  isWat: boolean,
  opts: WasmOptOptions,
  filename = '<input>',
): Uint8Array {
  // External WAT goes through wabt-ts to bytes, then the one reader — the one text
  // route (`readWat` is exactly these two steps; they are spelled out here so
  // the input is validated as the bytes the passes will read). binaryen-ts's
  // own WAT parser reads only a folded subset; it rejected the linear text our
  // own `wasm2wat` writes. A binary takes the same reader (One front end,
  // stage 3: binaryen-ts's own decoder is no longer an entry point).
  let input = inputBytes;
  if (isWat) {
    // The lexer takes the BYTES, so malformed UTF-8 is refused where it stands; the decoded text
    // is only for echoing the source line. 🔧 Decoding first turned a raw 0xFF into U+FFFD, which
    // the lexer then accepted as valid text (review H-1, 2026-11-18).
    const text = new TextDecoder().decode(inputBytes);
    // Validated as TEXT, so an invalid module is reported at its `line:col`
    // with the source line — as upstream, which validates its input.
    const r = wat2wasm(inputBytes, {
      filename,
      validate: opts.validate,
      features: opts.features ?? allFeatures(),
    });
    if (hasErrors(r.errors)) {
      throw new WatInputError(formatErrors(r.errors, ErrorFormat.Long, text));
    }
    input = r.binary;
  }
  // Read first: bytes that do not DECODE throw the reader's `WasmBinaryError`,
  // which is this entry point's contract (`one_reader.test.ts`); only a
  // module that decodes is then judged valid or not.
  const module = readForPasses(input, filename);
  // A WAT input was validated as text above.
  if (opts.validate && !isWat) validateInput(input, filename, opts.features ?? allFeatures());
  // On the input's own bytes, before anything changes the tree: the match is exact code.
  const optimizing = opts.optimizeLevel > 0 || opts.shrinkLevel > 0;
  if (opts.memcpyToBulkMemory === true || (opts.target !== undefined && optimizing)) {
    memcpyToBulkMemory(input, module);
  }
  // A target refuses or lowers BEFORE the optimizer sees the module.
  if (opts.target !== undefined) applyTarget(input, module, opts.target);

  const passOpts: PassOptions = {
    optimizeLevel: opts.optimizeLevel,
    shrinkLevel: opts.shrinkLevel,
    // TEXT output keeps the names, as upstream's printer does: `-g` governs the name SECTION of a
    // binary, and debugInfo decides nothing else here (it only keeps that section, `pass.ts`).
    // 🔧 `-S` read its text back from bytes optimized without names, so `wasm-opt x.wasm --dce -S`
    // printed `(func (;0;) …)` where upstream prints `$add` (open-work 50, divergence CL9).
    debugInfo: opts.debugInfo || opts.emitText,
    closedWorld: opts.closedWorld,
    passArgs: opts.passArgs,
    partialInliningIfs: opts.partialInliningIfs,
    // Checked here, before anything runs: a misspelt name is an error, not a pass never skipped.
    ...(opts.passesToSkip === undefined
      ? {}
      : { passesToSkip: opts.passesToSkip.map(resolvePassName) }),
  };

  const steps = stepsOf(opts);
  const schedule = (runner: PassRunner): void => {
    for (const step of steps) {
      if ('pass' in step) runner.add(step.pass);
      else runner.addDefaultOptimizationPasses(step);
    }
  };

  // Plain -Oz (the default passes at shrink level 2) runs OZ_ROUNDS rounds, each after the first
  // on the last one's bytes read back (owner, 2026-12-11: "run 3 times minimum", then, round 3
  // being the last to change anything, "the 0.1% run can be eliminated"). `--converge` keeps
  // its threshold after them.
  const only = steps.length === 1 ? steps[0]! : undefined;
  const ozRounds = only !== undefined && !('pass' in only) && only.shrinkLevel >= 2;
  const minRounds = ozRounds ? OZ_ROUNDS : 1;
  let bytes: Uint8Array;
  let last = module;
  if (opts.converge || minRounds > 1) {
    const r = optimizeToConvergence(
      module,
      passOpts,
      schedule,
      opts.converge ? { minRounds } : { minRounds, maxRounds: OZ_ROUNDS },
    );
    bytes = r.bytes;
    last = r.module;
  } else {
    const runner = new PassRunner(module, passOpts);
    schedule(runner);
    runner.run();
    bytes = writeWasm(module);
  }
  const map = takeMinifyMap(last);
  if (map !== undefined) opts.onMinifyMap?.(map);
  // Read back: the check judges the bytes written, not the IR they came from.
  if (opts.target !== undefined) checkTarget(bytes, readForPasses(bytes), opts.target);
  return bytes;
}

// ---------------------------------------------------------------------------
// Arg parser
// ---------------------------------------------------------------------------

/** Result of parsing `wasm-opt` CLI arguments. Exposed for embedders and tests. */
export interface ParsedArgs {
  /** Positional input file path, or `null` if missing. */
  input: string | null;
  /** Parsed option overrides, layered on top of {@link wasmOpt} defaults. */
  options: Partial<WasmOptOptions>;
  /** Whether `--print-all-passes` was supplied. */
  printAllPasses: boolean;
  /** `-q` / `--quiet`: no "Wrote …" line. */
  quiet?: boolean;
}

/**
 * The levels each `-O` flag sets, as upstream's (`optimization-options.h`, version 134): `-O` is
 * `-Os`. Every one but `-O0` also runs the default passes, at these levels, where it stands.
 */
const O_FLAGS: ReadonlyMap<string, readonly [0 | 1 | 2 | 3 | 4, 0 | 1 | 2]> = new Map(
  Object.entries({
    '-O': [2, 1],
    '-O0': [0, 0],
    '-O1': [1, 0],
    '-O2': [2, 0],
    '-O3': [3, 0],
    '-O4': [4, 0],
    '-Os': [2, 1],
    '-Oz': [2, 2],
  }),
);

/** One step of a run: a pass by name, or a level's default passes at that level. */
type Step = { readonly pass: string } | {
  readonly optimizeLevel: 0 | 1 | 2 | 3 | 4;
  readonly shrinkLevel: 0 | 1 | 2;
};

/**
 * What `opts` runs, in order: each entry of `passes` (a pass name, or `-O1` … `-Oz` for that
 * level's default passes), or, with none, the default passes at `optimizeLevel` / `shrinkLevel`
 * when either is above 0.
 */
function stepsOf(opts: WasmOptOptions): Step[] {
  if (opts.passes.length === 0) {
    return opts.optimizeLevel > 0 || opts.shrinkLevel > 0
      ? [{ optimizeLevel: opts.optimizeLevel, shrinkLevel: opts.shrinkLevel }]
      : [];
  }
  const steps: Step[] = [];
  for (const p of opts.passes) {
    if (!p.startsWith('-')) {
      steps.push({ pass: p });
      continue;
    }
    const levels = O_FLAGS.get(p);
    if (levels === undefined) throw new Error(`passes: "${p}" is neither a pass nor -O0 … -Oz`);
    if (p !== '-O0') steps.push({ optimizeLevel: levels[0], shrinkLevel: levels[1] });
  }
  return steps;
}

/**
 * Upstream `wasm-opt`'s feature flags (binaryen's spellings, version 134), and the features of
 * ours each stands for. Empty: a feature binaryang does not model, accepted and ignored, so a
 * script written for upstream keeps working (a module that USES one is refused as before).
 */
const BINARYEN_FEATURES: Readonly<Record<string, readonly (keyof Features)[]>> = {
  'sign-ext': ['signExtension'],
  threads: ['threads'],
  'mutable-globals': ['mutableGlobals'],
  'nontrapping-float-to-int': ['satFloatToInt'],
  simd: ['simd'],
  'bulk-memory': ['bulkMemory'],
  'bulk-memory-opt': ['bulkMemory'],
  'call-indirect-overlong': [],
  'exception-handling': ['exceptions'],
  'tail-call': ['tailCall'],
  'reference-types': ['referenceTypes'],
  multivalue: ['multiValue'],
  gc: ['gc', 'functionReferences'],
  memory64: ['memory64'],
  'relaxed-simd': ['relaxedSimd'],
  'extended-const': ['extendedConst'],
  strings: [],
  multimemory: ['multiMemory'],
  'stack-switching': [],
  'shared-everything': [],
  fp16: [],
  'custom-descriptors': ['customDescriptors'],
  multibyte: [],
  'acquire-release-atomics': [],
  'custom-page-sizes': ['customPageSizes'],
  'wide-arithmetic': ['wideArithmetic'],
  'compact-imports': ['compactImports'],
  'relaxed-atomics': [],
  // Deprecated upstream: part of gc now.
  'typed-function-references': ['functionReferences'],
};

/** Our own (wabt's) spellings, `--enable-exceptions` and the rest, which this tool took too. */
const WABT_FEATURES = new Map<string, keyof Features>(
  FEATURE_DEFINITIONS.entries.map((f) => [f.cli, f.name as keyof Features]),
);

/**
 * Upstream `wasm-opt` options binaryang does not implement (version 134's `--help`, less its
 * passes), refused by name: a script written for upstream learns it here, not from "Unknown pass"
 * nor from an option silently skipped (every unknown short option was, until 2026-12-11).
 */
const UNSUPPORTED = new Set([
  ...['--fuzz-exec-before', '-feh', '--fuzz-exec', '-fe', '--fuzz-exec-second'],
  ...['--extra-fuzz-command', '-efc', '--translate-to-fuzz', '-ttf', '--initial-fuzz', '-if'],
  ...['--fuzz-passes', '-fp', '--no-fuzz-memory', '--no-fuzz-oob'],
  ...['--fuzz-preserve-imports-exports', '--fuzz-against-js', '--fuzz-no-invokes'],
  ...['--fuzz-hang-limit', '--fuzz-import', '--emit-spec-wrapper', '-esw'],
  ...['--emit-wasm2c-wrapper', '--input-source-map', '-ism', '--output-source-map', '-osm'],
  ...['--output-source-map-url', '-osu', '--experimental-new-eh', '--emit-exnref'],
  ...['--always-inline-max-function-size', '-aimfs', '--flexible-inline-max-function-size'],
  ...['-fimfs', '--one-caller-inline-max-function-size', '-ocimfs'],
  ...['--inline-max-combined-binary-size', '-imcbs', '--inline-functions-with-loops', '-ifwl'],
  ...['--ignore-implicit-traps', '-iit', '--traps-never-happen', '-tnh'],
  ...['--low-memory-unused', '-lmu', '--fast-math', '-ffm', '--zero-filled-memory', '-uim'],
  ...['--expect-later-toolchain-opts', '--emit-module-names', '--preserve-type-order'],
  ...['--generate-stack-ir', '--optimize-stack-ir', '--print-stack-ir', '--no-stack-ir'],
  ...['--debug', '-d'],
]);

/**
 * `--pass-arg`'s value as a key and a value. Upstream's form is `KEY@VALUE`, and a bare `KEY` is
 * `KEY@1`; ours was `KEY=VALUE` and `PASS@KEY=VALUE` (PASS a pass's name), kept.
 * 🔧 Only ours was read, so upstream's `--pass-arg one-caller-inline-max-size@20`, the form this
 * project's own docs give, set a key of that whole text and changed nothing (2026-12-11).
 */
function passArg(kv: string): [string, string] {
  const at = kv.indexOf('@');
  const eq = kv.indexOf('=');
  const isPass = (name: string): boolean => {
    try {
      resolvePassName(name);
      return true;
    } catch {
      return false;
    }
  };
  if (eq > 0 && (at < 0 || (eq > at && isPass(kv.slice(0, at))))) {
    return [kv.slice(0, eq), kv.slice(eq + 1)];
  }
  if (at > 0) return [kv.slice(0, at), kv.slice(at + 1)];
  return [kv, '1'];
}

/**
 * Parses `wasm-opt` CLI argv into a {@link ParsedArgs} structure. Exposed so
 * embedders (and tests) can drive the same parser used by the CLI entry point.
 *
 * Upstream's rules (version 134, `optimization-options.h`, `command-line.cpp`): each `-O` flag
 * runs the default passes where it stands, among the passes named, at its own levels
 * (`--vacuum -O2` runs both; `-O2 -O2`, the pipeline twice); `-ol N` / `-s N` set the levels the
 * named passes and later `-O` flags take; `--name=value` is `--name value`; an unknown option is
 * an error. 🔧 Before 2026-12-11 a named pass dropped the `-O` level, `-ol` / `-s` read their
 * number as the input file, and an unknown short option was skipped.
 */
export function parseArgs(args: string[]): ParsedArgs {
  const result: ParsedArgs = {
    input: null,
    options: {},
    printAllPasses: false,
  };
  const passes: string[] = [];
  const passArgs: Record<string, string> = {};
  const skip: string[] = [];
  let optimizeLevel: 0 | 1 | 2 | 3 | 4 = 0;
  let shrinkLevel: 0 | 1 | 2 = 0;
  /** The features a flag turned off; `undefined` while no feature flag was given. */
  let disabled: Set<keyof Features> | undefined;
  const everyFeature = Object.keys(allFeatures()) as (keyof Features)[];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    // `--name=value` (and `-n=value`), as upstream: the value is the text after the first `=`.
    const eq = arg.startsWith('-') ? arg.indexOf('=') : -1;
    const a = eq > 0 ? arg.slice(0, eq) : arg;
    const inline = eq > 0 ? arg.slice(eq + 1) : undefined;
    /** The option's value: after its `=`, or the next argument, which may not be an option. */
    const value = (what: string, dash = false): string => {
      if (inline !== undefined) return inline;
      const v = args[i + 1];
      if (v === undefined || (v.startsWith('-') && !(dash && v === '-'))) {
        throw new Error(`${a} requires ${what}`);
      }
      i++;
      return v;
    };
    /** A flag takes no value: `-S=1` is an error, as upstream's "Unexpected argument". */
    const flag = (): void => {
      if (inline !== undefined) throw new Error(`${a} takes no value (got "${inline}")`);
    };
    const levels = O_FLAGS.get(a);
    if (levels !== undefined) {
      flag();
      [optimizeLevel, shrinkLevel] = levels;
      if (a !== '-O0') passes.push(a === '-O' ? '-Os' : a);
    } else if (a === '-o' || a === '--output') {
      // Without the guard a trailing `-o` (or `-o -O2`) silently fell back to the default
      // `output.wasm` instead of reporting the missing path. `-` alone is STDOUT, which `main`
      // handles: the guard refused it, so `-o -` — `-S -o -` above all — could not be written
      // (2026-09-29).
      result.options.output = value('an output path argument', true);
    } else if (a === '--optimize-level' || a === '-ol') {
      const v = value('a level, 0 to 4');
      if (!/^[0-4]$/.test(v)) throw new Error(`${a}: "${v}" is not a level, 0 to 4`);
      optimizeLevel = Number(v) as 0 | 1 | 2 | 3 | 4;
    } else if (a === '--shrink-level' || a === '-s') {
      const v = value('a level, 0 to 2');
      if (!/^[0-2]$/.test(v)) throw new Error(`${a}: "${v}" is not a level, 0 to 2`);
      shrinkLevel = Number(v) as 0 | 1 | 2;
    } else if (a === '--skip-pass' || a === '-sp') {
      skip.push(value('a pass name'));
    } else if (a === '-S' || a === '--emit-text') {
      flag();
      result.options.emitText = true;
    } else if (a === '-g' || a === '--debug-info' || a === '--debuginfo') {
      flag();
      result.options.debugInfo = true;
    } else if (a === '--hybrid') {
      // Removed at 1.7.0. Refused by name: left to the pass-name fallback it
      // would read as a request for a pass called "hybrid".
      throw new Error(
        '--hybrid was removed in 1.7.0: binaryang no longer runs upstream wasm-opt. ' +
          'Run upstream wasm-opt directly to compare.',
      );
    } else if (a === '--validate') {
      flag();
      result.options.validate = true;
    } else if (a === '--no-validate' || a === '--no-validation' || a === '-n') {
      flag();
      result.options.validate = false;
    } else if (a === '--closed-world' || a === '-cw') {
      flag();
      result.options.closedWorld = true;
    } else if (a === '--converge' || a === '-c') {
      flag();
      result.options.converge = true;
    } else if (a === '--quiet' || a === '-q') {
      flag();
      result.quiet = true;
    } else if (a === '--pass-arg' || a === '-pa') {
      const [k, v] = passArg(value('KEY@VALUE'));
      passArgs[k] = v;
    } else if (a === '--partial-inlining-ifs' || a === '-pii') {
      // 🔧 Any next word was taken for the count, and one that was none ignored: `-pii -O3` ran at
      // no level at all, and said nothing.
      const v = value('a count of ifs');
      if (!/^\d{1,9}$/.test(v)) throw new Error(`${a}: "${v}" is not a count of ifs`);
      result.options.partialInliningIfs = Number(v);
    } else if (a === '--print-all-passes') {
      flag();
      result.printAllPasses = true;
    } else if (a === '--memcpy-to-bulk-memory') {
      flag();
      result.options.memcpyToBulkMemory = true;
    } else if (a === '--target') {
      result.options.target = value('a profile name (portable)');
    } else if (a === '--all-features' || a === '-all' || a === '--enable-all') {
      flag();
      disabled = new Set();
    } else if (a === '--mvp-features' || a === '-mvp') {
      flag();
      disabled = new Set(everyFeature);
    } else if (a === '--detect-features') {
      // Deprecated upstream, and a no-op there: features are always detected.
      flag();
    } else if (/^--(enable|disable)-./.test(a)) {
      flag();
      const on = a.startsWith('--enable-');
      const name = a.slice(on ? 9 : 10);
      const ours = WABT_FEATURES.get(name);
      const theirs = Object.hasOwn(BINARYEN_FEATURES, name) ? BINARYEN_FEATURES[name] : undefined;
      const keys = theirs ?? (ours === undefined ? undefined : [ours]);
      if (keys === undefined) throw new Error(`unknown feature flag ${a}`);
      disabled ??= new Set();
      for (const k of keys) on ? disabled.delete(k) : disabled.add(k);
    } else if (UNSUPPORTED.has(a)) {
      throw new Error(`${a} is an upstream wasm-opt option binaryang does not implement`);
    } else if (a.startsWith('--')) {
      // Any other --name is a pass (e.g. --vacuum, --dce); `--name=ARG` gives it an argument.
      const name = a.slice(2);
      passes.push(name);
      if (inline !== undefined) passArgs[name] = inline;
    } else if (a.startsWith('-') && a !== '-') {
      throw new Error(`unknown option ${a}`);
    } else if (result.input !== null) {
      throw new Error(`a second input file, ${a} (the first: ${result.input})`);
    } else {
      result.input = a;
    }
  }

  // The levels matter only to something that runs: `-s 2` alone runs nothing, as upstream.
  if (passes.length > 0) {
    result.options.passes = passes;
    result.options.optimizeLevel = optimizeLevel;
    result.options.shrinkLevel = shrinkLevel;
  }
  if (skip.length > 0) result.options.passesToSkip = skip;
  if (disabled !== undefined) {
    const features = allFeatures();
    for (const k of disabled) features[k] = false;
    result.options.features = features;
  }
  if (Object.keys(passArgs).length > 0) result.options.passArgs = passArgs;
  return result;
}

// ---------------------------------------------------------------------------
// Convenience re-exports from pass layer
// ---------------------------------------------------------------------------

export { defaultPassOptions, listPasses, PassRunner, shrinkPassOptions };
export type { PassOptions };
// What `target` refuses with, for a caller to catch and read.
export { TargetError } from './target.ts';
export type { TargetFinding } from './target.ts';

// Allow `ignore unused` for ModuleBuilder re-export (used in JSDoc examples)
export { ModuleBuilder };

// ---------------------------------------------------------------------------
// CLI entrypoint
// ---------------------------------------------------------------------------
//
// For CLI use, invoke the package root, `main.ts` (Deno, Node 22.18+, Bun):
// it is the ONE entry, and runs its dispatcher under `import.meta.main`. No
// tool module self-executes; each exports `main(args)`, registered in the
// root's COMMANDS table. (This said the check was omitted because
// `import.meta.main` was "not yet universal across Node versions"; the 22.18
// floor has it, and the root uses it since 1.6.1.) Callers that need standalone
// execution can import `main` from this module and call it directly.
