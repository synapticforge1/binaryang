// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module ir/structural-json
 *
 * One string per structure, whatever order its fields were created in. The passes that find
 * equal code (LocalCSE, CodeFolding, DuplicateFunctionElimination, MergeSimilarFunctions, …)
 * compare nodes by their JSON, and plain `JSON.stringify` writes fields in creation order: a
 * node a pass made with a factory (`makeLocalGet`: `kind, type, var`) and the same node from the
 * reader (`kind, var, loc, type`) gave different strings, so equal code was not seen as equal
 * until a write and a re-read rebuilt every node in the reader's order (open-work 31, 2026-12-11:
 * that is what a second -Oz run after a re-read found and an in-memory one did not).
 *
 * @license MIT
 */

/**
 * `JSON.stringify` with every plain object's fields in sorted order, and a bigint (an `i64`
 * literal) written as `<n>n`. Arrays keep their order; anything that is not a plain object or an
 * array is written as `JSON.stringify` writes it.
 */
export function structuralJson(value: unknown): string {
  return JSON.stringify(value, (_, x: unknown) => {
    if (typeof x === 'bigint') return `${x}n`;
    if (x === null || typeof x !== 'object' || Array.isArray(x)) return x;
    if (Object.getPrototypeOf(x) !== Object.prototype) return x;
    const keys = Object.keys(x);
    let sorted = true;
    for (let i = 1; i < keys.length && sorted; i++) sorted = keys[i - 1]! <= keys[i]!;
    if (sorted) return x;
    const out: Record<string, unknown> = {};
    for (const k of keys.sort()) out[k] = (x as Record<string, unknown>)[k];
    return out;
  });
}
