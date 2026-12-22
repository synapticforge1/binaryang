// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * The lint is not vacuous: `bun lint`, through THIS project's bunfig.toml, must report every rule
 * below on the line built to break it. Run before every lint (`bun run lint`).
 *
 * BEFORE it, because it also refuses a Bun without `bun lint` (below 1.5.0): there, `bun lint` in
 * the script named `lint` is that script again, without end (loader-js's answer to letter C73).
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
  ['no-shadow-restricted-names', 'export const s = (undefined: number): number => undefined;'], // default
  ['no-restricted-globals', 'export const n = (x: number): boolean => isNaN(x);'], // bunfig.toml
];

/** The first Bun with `bun lint`. Fixed: not the project's floor, which moves with each release. */
const FIRST_WITH_LINT = '1.5.0';

/** Why the Bun named `version` cannot lint, or `undefined` if it can. */
export function cannotLint(version: string | undefined): string | undefined {
  if (version === undefined) return 'the lint runs on Bun: bun run lint';
  const [a, b] = [version, FIRST_WITH_LINT].map((v) => v.split('.').map((n) => parseInt(n, 10)));
  for (let i = 0; i < 3; i++) {
    if (a![i] !== b![i]) {
      return a![i]! > b![i]!
        ? undefined
        : `the lint needs Bun ${FIRST_WITH_LINT} or later, the first with \`bun lint\`: this is ${version}`;
    }
  }
  return undefined;
}

if (import.meta.main) {
  const refusal = cannotLint(process.versions['bun']);
  if (refusal !== undefined) {
    console.log(refusal);
    process.exit(1);
  }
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
