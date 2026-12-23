// Based on WebAssembly/wabt (https://github.com/WebAssembly/wabt)
// Original source: src/tools/wasm2wat.cc
// Copyright 2016 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module
 * `wasm2wat` — decode a `.wasm` binary and render it as WebAssembly text format.
 *
 * Library entry point ({@link wasm2wat}) returns `{ text, errors, result }`.
 * On decode error the text is empty and `result === Result.Error`; the
 * decoder accumulates errors rather than throwing.
 *
 * CLI form, through the package root's dispatcher (`main.ts`):
 *
 * ```sh
 * deno run -A jsr:@jrmarcum/binaryang wasm2wat input.wasm > output.wat
 * ```
 *
 * Library usage:
 *
 * ```ts
 * import { wasm2wat } from "jsr:@jrmarcum/binaryang/wasm2wat";
 *
 * const bytes = await Deno.readFile("module.wasm");
 * const { text } = wasm2wat(bytes, { readDebugNames: true });
 * console.log(text);
 * ```
 *
 * Pipeline: `readBinaryIr` (with `readDebugNames: true` by default, so the
 * names the binary carries are the names printed) → `generateNames` only
 * when asked (`generateNames: true` / `--generate-names`) → `writeWatModule`.
 * The `inlineExport` option controls whether exports are rendered inline
 * inside their defining item (default `true`).
 */

import { readBinaryIr } from '../reader/binary-reader.ts';
import type { ReadBinaryOptions } from '../reader/binary-reader.ts';
import { writeWatModule } from '../writer/wat-writer.ts';
import { generateNames } from '../ir/generate-names.ts';
import { Result } from '../core/result.ts';
import {
  addError,
  formatErrors,
  hasErrors,
  isStackExhausted,
  makeErrorList,
  nestingTooDeep,
  unknownLocation,
} from '../core/error.ts';
import type { ErrorList } from '../core/error.ts';
import {
  cliError,
  cliExit,
  cliProcess,
  cliRead,
  cliRefuseOverwritingInput,
  cliWrite,
  cliWriteStdout,
} from '../host.ts';
import { helpText, type ToolHelp, wantsHelp } from '../cli/help.ts';
import { FeatureFlags } from '../cli/feature-flags.ts';
import { allFeatures, type Features } from '../core/feature.ts';
import { wasmValidate } from './wasm-validate.ts';

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Options for {@link wasm2wat}. */
export interface Wasm2WatOptions {
  /** Source filename shown in error messages. Default: `'<input>'`. */
  filename?: string;
  /** Parse the name section and apply symbolic names. Default: `true`. */
  readDebugNames?: boolean;
  /** Emit inline exports. Default: `true` (passed to wat-writer). */
  inlineExport?: boolean;
  /**
   * Emit folded s-expressions rather than a flat instruction sequence.
   * Default: `true`. Pass `false` for linear.
   *
   * Both assemble to identical bytes; this is a readability choice. Linear
   * shows the stack machine as it executes, which is what you want when
   * inspecting execution order; folded shows the expression tree.
   *
   * 🔧 The default flipped to folded in 1.5.4. Nothing that consumes folded
   * WAT could consume our linear output: binaryen-ts re-read 1 of 421 corpus
   * modules, and `wasm-opt` could not read `wasm2wat` output at all. Folded,
   * that is 421 of 421.
   *
   * ⚠️ The two forms assemble to IDENTICAL bytes on all 421 corpus modules,
   * which is what makes this a default change rather than a behaviour change.
   * Linear stays fully supported and is pinned by the same baseline.
   */
  fold?: boolean;
  /**
   * Write each function in the form it was WRITTEN, where the binary records it
   * (S7: the `binaryang.text-form` section our `wat2wasm` writes — every
   * instruction bare or folded, grouped as in the source, so linear stays
   * linear and a mix stays the same mix). `false` ignores the record and lets
   * `fold` decide every function. A function the binary records nothing for —
   * written as the plain nested fold, or from any other tool, or optimized — is
   * written by `fold` either way.
   *
   * Default: **`true` unless `fold` is given** — `wat2wasm` → `wasm2wat`
   * transpiles verbatim (owner, 2026-09-19), and NAMING a form asks for that
   * form everywhere. CLI: `--fold` folds every function, `--linear` writes
   * every one flat.
   */
  asWritten?: boolean;
  /**
   * Invent names (`$f0`, `$g0`, `$t0`, …) for the entities that have none.
   * Default: **`false`**, as upstream `wasm2wat`, where it is
   * `--generate-names`.
   *
   * 🔧 This used to happen ALWAYS. Once the binary carries its names (N1,
   * cmem/names.md) an invented name is indistinguishable from a real one in
   * the text, so WAT → `wat2wasm` → `wasm2wat` no longer gave back the WAT it
   * started from — `(func …)` came back as `(func $f0 …)`, and the next
   * `wat2wasm` wrote `f0` into the name section as if the author had.
   * Unnamed entities now print as upstream prints them: `(;0;)`, referenced
   * by index.
   */
  generateNames?: boolean;
  /**
   * Validate the module first, and write nothing when it is invalid — exactly `wasm-validate`'s
   * verdict, with {@link features}. Default: `false` for this LIBRARY function, as `wat2wasm`'s
   * (DG5: parsing and validating are separate library steps). The CLI turns it ON, as upstream
   * `wasm2wat`, which validates unless given `--no-check` (divergence CL14, 2026-10-28).
   */
  validate?: boolean;
  /** The proposals `validate` allows. Default: every feature. The CLI passes upstream's defaults and flags. */
  features?: Features;
}

/** Return value from {@link wasm2wat}. */
export interface Wasm2WatResult {
  /** The rendered WAT text. Empty string on error. */
  text: string;
  /** Accumulated decode errors. */
  errors: ErrorList;
  /** `Result.Ok` on success; `Result.Error` if `errors` is non-empty. */
  result: Result;
}

/**
 * Decode a wasm binary and render it as a WAT text module.
 *
 * On decode errors `text` is empty and `result` is `Result.Error`.
 */
export function wasm2wat(binary: Uint8Array, opts: Wasm2WatOptions = {}): Wasm2WatResult {
  // Too deeply nested to walk: REPORTED, never a bare RangeError (open-work 13).
  try {
    return disassemble(binary, opts);
  } catch (e) {
    if (!isStackExhausted(e)) throw e;
    return { text: '', errors: nestingTooDeep(opts.filename), result: Result.Error };
  }
}

function disassemble(binary: Uint8Array, opts: Wasm2WatOptions): Wasm2WatResult {
  if (opts.validate === true) {
    const checked = wasmValidate(binary, {
      ...(opts.filename === undefined ? {} : { filename: opts.filename }),
      features: opts.features ?? allFeatures(),
    });
    if (checked.result !== Result.Ok) {
      return { text: '', errors: checked.errors, result: Result.Error };
    }
  }
  const errors = makeErrorList();
  const readDebugNames = opts.readDebugNames !== false;
  const readOpts: ReadBinaryOptions = { readDebugNames };
  if (opts.filename !== undefined) readOpts.filename = opts.filename;

  const module = readBinaryIr(binary, errors, readOpts);

  if (hasErrors(errors)) {
    return { text: '', errors, result: Result.Error };
  }

  // Only on request — see `Wasm2WatOptions.generateNames`.
  if (opts.generateNames === true) generateNames(module);

  let text: string;
  try {
    text = write(module, opts);
  } catch (e) {
    // What the text cannot say of an INVALID module read without validation (a table whose
    // initializer is `unreachable`, or two expressions) is an error of the input. 🔧 The writer's
    // refusal escaped: `wasm2wat --no-check` ended in a stack trace (the 4.3.0 review; in 4.2.0 too).
    if (!(e instanceof Error) || !e.message.startsWith('wat writer: ')) throw e;
    addError(errors, unknownLocation(opts.filename ?? ''), e.message);
    return { text: '', errors, result: Result.Error };
  }
  return { text, errors, result: Result.Ok };
}

/** The text of `module`, read from a binary, as `opts` ask for it. */
function write(module: Parameters<typeof writeWatModule>[0], opts: Wasm2WatOptions): string {
  return writeWatModule(module, {
    inlineExport: opts.inlineExport !== false,
    fold: opts.fold !== false,
    asWritten: opts.asWritten ?? opts.fold === undefined,
    // This module came from a BINARY, where a branch target is a depth and the
    // author's spelling was never in the file — so a label's name (N2) is the
    // best text there is, and `br $outer` beats `br 1 (;@1;)` beside a block
    // already printed as `$outer`. A caller that PARSED text must not set this:
    // there an index is what the author wrote.
    namedLabelTargets: true,
    // The same reasoning for every other reference: from a binary an index is
    // all there is, so `call $f` beside `(func $f …)` — upstream `wasm2wat`
    // runs `ApplyNames` for exactly this, and `wasm-tools print` agrees.
    namedReferences: true,
  });
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const HELP: ToolHelp = {
  usage: 'wasm2wat [options] <input.wasm>',
  description:
    'Read a WebAssembly binary and write it in the text format. Every instruction is written in\nthe form it was written (our wat2wasm records it), otherwise folded.',
  examples: [
    ['disassemble add.wasm to stdout', 'wasm2wat add.wasm'],
    [
      'one line per instruction, in execution order, to add.wat',
      'wasm2wat add.wasm --linear -o add.wat',
    ],
  ],
  options: [
    ['-o, --output <file>', 'Output file (default: stdout)'],
    ['-f, --fold', 'Fold every function, whatever the binary records'],
    ['-l, --linear', 'Write every function flat, one instruction per line'],
    ['--generate-names', 'Invent $f0, $g0, ... for what the binary does not name'],
    ['--no-check', 'Do not validate the module (validated by default, as upstream)'],
  ],
  features: true,
};

/**
 * CLI entry point for `wasm2wat`, registered in the top-level command dispatcher.
 *
 * Reads `process.argv` by default so it runs unchanged on Deno, Node and Bun;
 * pass `args` explicitly to drive it from a test or another tool.
 */
export async function main(args: string[] = cliProcess().argv.slice(2)): Promise<void> {
  if (wantsHelp(args)) {
    console.log(helpText(HELP));
    return;
  }
  args = args.slice();
  let input: string | undefined;
  let output: string | undefined;
  let fold = true;
  let asWritten = true;
  let generateNames = false;
  // Validates by default with upstream's default features, `--no-check` to skip, and the
  // `--enable-*` / `--disable-*` flags, as upstream wasm2wat (divergence CL14, 2026-10-28).
  let validate = true;
  const flags = new FeatureFlags();
  let bad = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--no-check') {
      validate = false;
    } else if (arg === '-o' || arg === '--output') {
      output = args[++i];
      if (output === undefined) {
        cliError(`wasm2wat: ${arg} needs a file`);
        bad = true;
      }
    } else if (arg.startsWith('--output=')) {
      // Upstream's documented spelling (`-o, --output=FILENAME`); until code lens pass 2
      // (2026-10-28) it was skipped and the text went to stdout.
      output = arg.slice('--output='.length);
    } else if (arg === '--generate-names') {
      generateNames = true;
    } else if (arg === '--fold' || arg === '-f') {
      // Explicit, even though folded is the default since 1.5.4: a script
      // that needs folded output should be able to ASK for it rather than rely
      // on the default staying put. Asked for, it means EVERY function —
      // including those the binary records as written otherwise (S7).
      fold = true;
      asWritten = false;
    } else if (arg === '--linear' || arg === '-l') {
      // The stack-machine view: one line per instruction, in execution
      // order. No longer the default, but its reason for existing is
      // unchanged. Every function, as `--fold`.
      fold = false;
      asWritten = false;
    } else if (!arg.startsWith('-')) {
      input = arg;
    } else if (flags.apply(arg) !== true) {
      // An option this tool does not have is an ERROR, never skipped (workspace contract S2).
      cliError(`wasm2wat: unknown option ${arg}`);
      bad = true;
    }
  }
  if (bad) cliExit(1);

  if (!input) {
    cliError(
      'usage: wasm2wat <input.wasm> [-o <output.wat>] [--linear|-l] [--fold|-f] [--generate-names]',
    );
    cliError(
      '  every instruction is written in the form it was written (our wat2wasm records it),\n' +
        '  otherwise FOLDED; --fold folds every function, --linear writes every one flat',
      true,
    );
    cliError(
      '  --generate-names invents $f0, $g0, ... for entities the binary does not name',
    );
    cliExit(1);
  }

  const binary = await cliRead('wasm2wat', input);
  const { text, errors, result } = wasm2wat(binary, {
    filename: input,
    fold,
    asWritten,
    generateNames,
    validate,
    features: flags.features,
  });

  if (errors.length > 0) {
    cliError(formatErrors(errors), true);
  }
  if (result !== Result.Ok) {
    cliExit(1);
  }

  if (output !== undefined) {
    await cliRefuseOverwritingInput('wasm2wat', [input], output);
    await cliWrite('wasm2wat', output, text);
  } else {
    await cliWriteStdout('wasm2wat', text + '\n');
  }
}
