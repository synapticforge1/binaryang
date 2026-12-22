// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * The lint is not vacuous: `bun lint`, through THIS project's bunfig.toml, must report every rule
 * below on the line built to break it. Run after every lint (`bun run lint`).
 *
 * 🔧 Why (2026-10-13): a config migration once turned every rule OFF, and the lint step then passed
 * on anything. A green lint cannot tell "clean" from "checking nothing". This canary can. It runs
 * on every lint, so an upgrade or a config edit that silences the linter fails at once, with no
 * reminder to remember. It holds rules Bun has on by default AND rules only bunfig.toml turns on:
 * the second kind goes silent if bunfig.toml is not read.
 *
 * The snippet is written to a TEMPORARY file under `src/`, so the project's config applies to it as
 * to real source, and is always deleted afterwards. Not gitignored on purpose: `bun lint` honours
 * `.gitignore` and would then skip the file.
 *
 * ```sh
 * bun scripts/check-lint-canary.ts
 * ```
 */

import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import process from 'node:process';

/** Each rule, and a line that breaks it: Bun's defaults AND the ones bunfig.toml turns on. */
export const CANARIES: readonly [rule: string, code: string][] = [
  ['@typescript-eslint/no-explicit-any', 'export const a = (x: any): number => x;'], // default
  ['no-debugger', 'export function d(): void { debugger; }'], // default
  ['eqeqeq', 'export const e = (x: number): boolean => x == 1;'], // bunfig.toml
  ['require-await', 'export async function w(): Promise<number> { return 1; }'], // bunfig.toml
  ['no-var', 'export function v(): number { var x = 1; return x; }'], // default
  ['prefer-const', 'export function c(): number { let y = 2; return y; }'], // default
  ['no-restricted-globals', 'export const n = (x: number): boolean => isNaN(x);'], // bunfig.toml
];

if (import.meta.main) {
  const file = 'src/__lint_canary__.ts';
  let out: string;
  try {
    writeFileSync(file, CANARIES.map(([, c]) => c).join('\n') + '\n');
    // `--no-script`: the linter itself, not the `lint` script that runs this file.
    const r = spawnSync('bun', ['lint', '--no-script', '--format', 'json', file], {
      encoding: 'utf8',
    });
    if (r.status !== 1) {
      console.log(`bun lint on the canary: exit ${r.status}, want 1\n${r.stdout}${r.stderr}`);
      process.exitCode = 1;
    }
    out = r.stdout;
  } finally {
    rmSync(file, { force: true });
  }
  const found = (JSON.parse(out) as { messages: { ruleId: string | null; line: number }[] }[])
    .flatMap((f) => f.messages);
  const missing = CANARIES.filter(([rule], i) =>
    !found.some((m) => m.ruleId === rule && m.line === i + 1)
  ).map(([rule]) => rule);
  if (missing.length > 0) {
    console.log(
      [
        'The lint is checking LESS than bunfig.toml claims. These rules did not fire on a line',
        'built to break them:',
        ...missing.map((m) => `  ${m}`),
      ].join('\n'),
    );
    process.exit(1);
  }
  if (!process.exitCode) {
    console.log(`lint canary: all ${CANARIES.length} rules fire through bunfig.toml`);
  }
}
