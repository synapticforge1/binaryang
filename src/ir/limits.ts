// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module ir/limits
 *
 * How large one type may be, and how many locals a function and a module may have, in both front
 * ends. A type is written once and used by every function,
 * call and branch that names it in a byte or two, so its size times the module's size is what a
 * module can ask for. 🔧 Unlimited, 11 KB (one function type of 5,000 parameters, 1,250 functions
 * of it) took 923 MB to read, and 45 KB ran the process out of memory (the 4.3.0 review).
 *
 * @license MIT
 */

/** The parameters of one function type: wabt's `kMaxFunctionParams`, and the engines' limit. */
export const MAX_FUNCTION_PARAMS = 1_000;

/** The results of one function type: wabt's `kMaxFunctionResults`, and the engines' limit. */
export const MAX_FUNCTION_RESULTS = 1_000;

/** The fields of one struct type: the engines' limit (the JS API's implementation limits). */
export const MAX_STRUCT_FIELDS = 10_000;

/** What is wrong with a `what` of `count` parts, or `undefined` within `max`. */
export function countProblem(what: string, count: number, max: number): string | undefined {
  return count <= max ? undefined : `${what} count ${count} exceeds the limit of ${max}`;
}

/**
 * The most locals one function may declare and still be decoded (M6c). The spec's
 * own cap is the SUM at 2^32-1, which says nothing about memory: every slot is a
 * record here, so a legal-but-hostile 2^31 would exhaust the heap. A decoder that
 * refuses is better than one that dies. Shared with binaryen-ts's decoder, which had
 * the same defect (found at M8a1).
 */
export const MAX_MATERIALIZED_LOCALS = 1_000_000;

/**
 * The most locals a whole module may have, its functions' params counted, and still be decoded:
 * {@link MAX_MATERIALIZED_LOCALS} plus one per byte of the module. The per-function cap alone let 36 bytes declare two functions
 * of 1,000,000 locals each, 549 MB to decode, and 100 such functions ran the heap out with a bare
 * RangeError (security review round 1, 2026-11-13). Real code declares fewer locals than it has
 * bytes, so this refuses nothing a compiler writes, and what decoding can cost now grows with the
 * input's size, not with the counts written in it.
 */
export function maxModuleLocals(moduleBytes: number): number {
  return MAX_MATERIALIZED_LOCALS + moduleBytes;
}
