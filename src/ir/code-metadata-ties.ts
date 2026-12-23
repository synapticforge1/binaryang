/**
 * Which instruction a code-metadata annotation of a TEXT module stands on, kept beside the tree.
 *
 * An annotation is a statement before its instruction, and the instruction is usually the next
 * statement. Not always: an instruction that gives a value is held by the one that takes it, so
 * `(@metadata.code.branch_hint "\\01") (if (result i32) …) drop` has the `drop` next, the `if`
 * inside it. The text parser records the instruction here, and what walks the tree asks.
 *
 * @module
 */

import type { CodeMetadataExpr, Expr } from './ir.ts';

const TARGET = new WeakMap<CodeMetadataExpr, Expr>();
/** The other way round, for {@link retieCodeMetadata}. */
const ANNOTATIONS = new WeakMap<Expr, CodeMetadataExpr[]>();
/** The names of an instruction's annotations. */
const NAMES = new WeakMap<Expr, Set<string>>();
const HINTED = new WeakSet<object>();

/** Records that `annotation` stands on `target`. */
export function tieCodeMetadata(annotation: CodeMetadataExpr, target: Expr): void {
  TARGET.set(annotation, target);
  const list = ANNOTATIONS.get(target);
  if (list === undefined) ANNOTATIONS.set(target, [annotation]);
  else list.push(annotation);
  const names = NAMES.get(target);
  if (names === undefined) NAMES.set(target, new Set([annotation.name]));
  else names.add(annotation.name);
}

/**
 * `now` stands where `old` stood (name resolution builds each node anew): the annotations on
 * `old` are on `now`.
 */
export function retieCodeMetadata(old: Expr, now: Expr): void {
  if (old === now) return;
  const list = ANNOTATIONS.get(old);
  if (list === undefined) return;
  ANNOTATIONS.delete(old);
  NAMES.delete(old);
  for (const a of list) tieCodeMetadata(a, now);
}

/** Is an annotation of this name on `target` already? */
export function hasCodeMetadataNamed(target: Expr, name: string): boolean {
  return NAMES.get(target)?.has(name) ?? false;
}

/** The instruction {@link tieCodeMetadata} recorded for `annotation`, if any. */
export function tiedTarget(annotation: CodeMetadataExpr): Expr | undefined {
  return TARGET.get(annotation);
}

/** Records that the text of `module` held a code-metadata annotation. */
export function noteCodeMetadata(module: object): void {
  HINTED.add(module);
}

/** Did the text of `module` hold a code-metadata annotation? */
export function hasCodeMetadata(module: object): boolean {
  return HINTED.has(module);
}
