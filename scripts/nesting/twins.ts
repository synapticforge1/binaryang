// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * The RECURSIVE TWINS of the walks that nesting option 2 made iterative (`cmem/hardening.md`
 * § "Nesting option 2"). A walk's steps are a generator — `yield child` hands a child to a driver
 * that keeps the stack, so no nesting spends the host's stack. A generator per node costs the
 * optimizer time, though, so each such walk also has a twin, a plain recursive function made
 * from the generator's own text (`yield child` → a direct call; the visitor, `v` there, is `self`,
 * since a loop's `v` may shadow it), which runs the first levels of a
 * tree; past them the generator takes over.
 *
 * The twin is GENERATED, never edited: it stands between `// <recursive-twin NAME>` and
 * `// </recursive-twin NAME>` in its file. `--write` regenerates every twin from its generator;
 * `--check` (and `tests/wabt-ts/scripts/recursive_twins.test.ts`) fails when one differs from
 * what its generator gives, so the two cannot drift apart.
 *
 * Usage: bun scripts/nesting/twins.ts --write | --check
 */

import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../', import.meta.url));

/** One twin: which file, which generator, and the rewrite that makes it recursive. */
export interface Twin {
  readonly name: string;
  readonly file: string;
  /** The generator's text, from its header up to and including its closing brace. */
  readonly source: (text: string) => string;
  /** The generator text → the twin's text. */
  readonly derive: (generator: string) => string;
}

/** `text` from the line starting with `header` up to the next line that is exactly `close`. */
function block(text: string, header: string, close: string): string {
  const a = text.indexOf(header);
  if (a < 0) throw new Error(`twins: no ${JSON.stringify(header)}`);
  const end = text.indexOf(`\n${close}\n`, a);
  if (end < 0) throw new Error(`twins: no end for ${JSON.stringify(header)}`);
  return text.slice(a, end + close.length + 2);
}

/** Every `yield` replaced by `call(…)`: statements, then parenthesized expressions. Exact or throws. */
function callsFor(text: string, call: string): string {
  // A grouping parenthesis only: never a call's own, after a name or a closing bracket.
  let out = text.replace(/(?<![\w$\])])\(yield ([^()]+)\)/g, `${call}($1)`);
  out = out.replace(/\byield ([^;]+);/g, `${call}($1);`);
  if (/\byield\b/.test(out)) {
    throw new Error(`twins: a yield is left: ${out.match(/.*\byield\b.*/)![0].trim()}`);
  }
  return out;
}

export const TWINS: readonly Twin[] = [
  {
    name: 'visitor-list',
    file: 'src/ir/expr-visitor.ts',
    source: (t) => block(t, 'function* listSteps(v: ExprVisitor, exprs: Expr[]): Steps {', '}'),
    derive: (g) =>
      callsFor(
        g.replace(
          'function* listSteps(v: ExprVisitor, exprs: Expr[]): Steps {',
          'function listRecursive(self: ExprVisitor, exprs: Expr[]): Result {',
        ).replaceAll("v['", "self['"),
        "self['dispatch']",
      ),
  },
  {
    name: 'visitor-node',
    file: 'src/ir/expr-visitor.ts',
    source: (t) => block(t, 'function* nodeSteps(v: ExprVisitor, e: Expr): Steps {', '}'),
    derive: (g) =>
      callsFor(
        g.replace(
          'function* nodeSteps(v: ExprVisitor, e: Expr): Steps {',
          'function nodeRecursive(self: ExprVisitor, e: Expr): Result {',
        ).replaceAll('yield* listSteps(v, ', 'listRecursive(self, ').replaceAll("v['", "self['"),
        "self['dispatch']",
      ),
  },
  {
    name: 'flow',
    file: 'src/passes/remove-unused-brs.ts',
    source: (t) =>
      block(t, 'function* flowSteps(e: Expression, tail: ReadonlySet<string>): FlowSteps {', '}'),
    derive: (g) =>
      callsFor(
        g.replace(
          'function* flowSteps(e: Expression, tail: ReadonlySet<string>): FlowSteps {',
          'function flowRecursive(e: Expression, tail: ReadonlySet<string>): Expression {',
        )
          .replace('const list = function* (', 'const list = (')
          .replace(
            '): Generator<[Expression, ReadonlySet<string>], Expression[] | null, Expression> {',
            '): Expression[] | null => {',
          )
          .replaceAll('(yield* list(', '(list(')
          .replaceAll('yield* list(', 'list('),
        'flowChild',
      ),
  },
  {
    name: 'cse',
    file: 'src/passes/local-cse.ts',
    source: (t) =>
      block(
        t,
        '  const visitSteps = function* (e: Expression): Generator<Expression, void, void> {',
        '  };',
      ),
    derive: (g) =>
      callsFor(
        g.replace(
          '  const visitSteps = function* (e: Expression): Generator<Expression, void, void> {',
          '  const visitRecursive = (e: Expression): void => {',
        ),
        'visitChild',
      ),
  },
  {
    name: 'simplify-visit',
    file: 'src/passes/simplify-locals.ts',
    source: (t) =>
      block(
        t,
        '  const visitSteps = function* (e: Expression): Generator<Expression, void, void> {',
        '  };',
      ),
    derive: (g) =>
      g.replace(
        '  const visitSteps = function* (e: Expression): Generator<Expression, void, void> {',
        '  const visitRecursive = (e: Expression): void => {',
      ).replaceAll('yield* nodeSteps(e);', 'nodeRecursive(e);'),
  },
  {
    name: 'simplify-node',
    file: 'src/passes/simplify-locals.ts',
    source: (t) =>
      block(
        t,
        '  const nodeSteps = function* (e: Expression): Generator<Expression, void, void> {',
        '  };',
      ),
    derive: (g) =>
      callsFor(
        g.replace(
          '  const nodeSteps = function* (e: Expression): Generator<Expression, void, void> {',
          '  const nodeRecursive = (e: Expression): void => {',
        ),
        'visitChild',
      ),
  },
  {
    name: 'deep-key',
    file: 'src/passes/code-folding.ts',
    source: (t) =>
      block(
        t,
        'function* deepKeySteps(\n  e: Expression,\n  labels: string[],\n): Generator<[Expression, string[]], string, string> {',
        '}',
      ),
    derive: (g) =>
      callsFor(
        g.replace(
          'function* deepKeySteps(\n  e: Expression,\n  labels: string[],\n): Generator<[Expression, string[]], string, string> {',
          'function deepKeyRecursive(e: Expression, labels: string[]): string {',
        ),
        'deepKeyChild',
      ),
  },
  {
    name: 'map-seq',
    file: 'src/ir/walk.ts',
    source: (t) =>
      block(
        t,
        'function* _mapSeqSteps(\n  expr: Expression,\n  fn: (e: Expression) => Mapped,\n): Generator<Expression, Mapped, Mapped> {',
        '}',
      ),
    derive: (g) =>
      callsFor(
        g.replace(
          'function* _mapSeqSteps(\n  expr: Expression,\n  fn: (e: Expression) => Mapped,\n): Generator<Expression, Mapped, Mapped> {',
          'function _mapSeqRecursive(expr: Expression, fn: (e: Expression) => Mapped): Mapped {',
        ),
        '_mapSeq',
      ).replace(/_mapSeq\(([^()]+)\)/g, '_mapSeq($1, fn)'),
  },
  {
    name: 'simplify-rebuild',
    file: 'src/passes/simplify-locals.ts',
    source: (t) =>
      block(
        t,
        '  const rebuildSteps = function* (e: Expression): Generator<Expression, Expression, Expression> {',
        '  };',
      ),
    derive: (g) =>
      callsFor(
        g.replace(
          '  const rebuildSteps = function* (e: Expression): Generator<Expression, Expression, Expression> {',
          '  const rebuildRecursive = (e: Expression): Expression => {',
        ),
        'rebuildChild',
      ),
  },
  {
    name: 'stack-ir-emit',
    file: 'src/passes/stack-ir.ts',
    source: (t) =>
      block(
        t,
        '  const emitSteps = function* (e: Expression): Generator<Expression, void, void> {',
        '  };',
      ),
    derive: (g) =>
      g.replace(
        '  const emitSteps = function* (e: Expression): Generator<Expression, void, void> {',
        '  const emitRecursive = (e: Expression): void => {',
      ).replaceAll('yield* emitNodeSteps(e);', 'emitNodeRecursive(e);'),
  },
  {
    name: 'stack-ir-node',
    file: 'src/passes/stack-ir.ts',
    source: (t) =>
      block(
        t,
        '  const emitNodeSteps = function* (e: Expression): Generator<Expression, void, void> {',
        '  };',
      ),
    derive: (g) =>
      callsFor(
        g.replace(
          '  const emitNodeSteps = function* (e: Expression): Generator<Expression, void, void> {',
          '  const emitNodeRecursive = (e: Expression): void => {',
        ),
        'emitChild',
      ),
  },
  {
    name: 'cfg',
    file: 'src/passes/cfg.ts',
    source: (t) =>
      block(t, '  private *visitSteps(e: Expression): Generator<Expression, void, void> {', '  }'),
    derive: (g) =>
      callsFor(
        g.replace(
          '  private *visitSteps(e: Expression): Generator<Expression, void, void> {',
          '  private visitRecursive(e: Expression): void {',
        ),
        'this.visitChild',
      ),
  },
];

const OPEN = (name: string) =>
  `// <recursive-twin ${name}> generated by scripts/nesting/twins.ts — do not edit`;
const CLOSE = (name: string) => `// </recursive-twin ${name}>`;

/** Code with what the formatter decides removed: whitespace, and a comma before a closer. */
function normalized(code: string): string {
  return code.replace(/\s+/g, '').replace(/,([)\]}])/g, '$1');
}

/** The file's text with every twin it holds regenerated; and whether each one changed. */
export function regenerate(file: string, text: string): { text: string; stale: string[] } {
  const stale: string[] = [];
  let out = text;
  for (const twin of TWINS.filter((t) => t.file === file)) {
    const derived = twin.derive(twin.source(out));
    const open = OPEN(twin.name);
    const a = out.indexOf(open);
    const b = out.indexOf(CLOSE(twin.name));
    if (a < 0 || b < 0) throw new Error(`twins: ${file} has no markers for ${twin.name}`);
    // The markers' indentation is the twin's: a method's is two spaces.
    const lineStart = out.lastIndexOf('\n', a) + 1;
    const indent = out.slice(lineStart, a);
    const current = out.slice(a + open.length + 1, out.lastIndexOf('\n', b) + 1);
    const wanted = derived.endsWith('\n') ? derived : `${derived}\n`;
    // The formatter may wrap a generated line differently; nothing else may differ.
    if (normalized(current) !== normalized(wanted)) {
      stale.push(twin.name);
      out = out.slice(0, a + open.length + 1) + wanted + indent + out.slice(b);
    }
  }
  return { text: out, stale };
}

if (import.meta.main) {
  const write = process.argv.includes('--write');
  if (!write && !process.argv.includes('--check')) {
    console.error('usage: bun scripts/nesting/twins.ts --write | --check');
    process.exit(2);
  }
  let bad = 0;
  for (const file of [...new Set(TWINS.map((t) => t.file))]) {
    const path = `${REPO}${file}`;
    const text = readFileSync(path, 'utf8');
    const { text: next, stale } = regenerate(file, text);
    if (write && next !== text) writeFileSync(path, next);
    for (const s of stale) {
      console.log(`${write ? 'regenerated' : 'STALE'}: ${file} ${s}`);
      if (!write) bad++;
    }
  }
  if (bad > 0) {
    console.log(
      'a recursive twin differs from its generator: bun scripts/nesting/twins.ts --write',
    );
    process.exit(1);
  }
  console.log(write ? 'twins: written' : 'twins: every twin matches its generator');
}
