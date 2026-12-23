// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/ir/branch-hints.h
// Copyright 2025 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module
 * Branch hints are only for branches. A `metadata.code.branch_hint` section
 * lists, per function, the byte offset of each hinted instruction; the
 * instruction there must be an `if` or a `br_if`. The testsuite's
 * `custom/branch_hint.wast` calls a hint on anything else INVALID
 * (`assert_invalid_custom`, "invalid target").
 *
 * 🔧 Nothing checked it: `(@metadata.code.branch_hint "\01") i32.eq` assembled
 * and validated, its hint written into the section as if it meant something
 * (wasmtk, 2026-09-28, item 4). The reader keeps the section RAW, so the check
 * reads the bytes the hints point into: an offset is measured from the start
 * of the function body, just after its size (upstream's convention, and the
 * writer's). Only section framing and body sizes are read here — everything
 * else about the module comes from the reader (`funcImports`).
 *
 * @license Apache-2.0
 */

import { addError, type ErrorList } from '../core/error.ts';
import { CUSTOM_SECTION_NAME_CODE_METADATA } from '../core/binary.ts';

const BRANCH_HINT = `${CUSTOM_SECTION_NAME_CODE_METADATA}branch_hint`;
const IF = 0x04;
const BR_IF = 0x0d;
const CODE_SECTION = 10;
const CUSTOM_SECTION = 0;

/** A LEB128 u32 at `p`: its value and the position after it. */
function leb(b: Uint8Array, p: number): [value: number, next: number] {
  let r = 0, s = 0, x: number;
  do {
    if (p >= b.length) throw new RangeError('truncated LEB128');
    x = b[p++]!;
    r += (x & 0x7f) * 2 ** s;
    s += 7;
  } while (x & 0x80);
  return [r, p];
}

const at = (offset: number) => ({ filename: '', line: 0, column: 0, offset });

/**
 * Report every branch hint in `binary` whose instruction is not an `if` or a
 * `br_if`. `funcImports` is the number of imported functions (the reader's
 * count), so a hint's function index finds its body. A binary with no such
 * section is left alone; framing this cannot follow is the reader's to report.
 *
 * `branches`: the file offsets at which an `if` or a `br_if` INSTRUCTION starts, from the
 * decoded module. 🔧 Without it only the byte at the offset was read, so a hint landing INSIDE
 * an immediate whose value is 4 or 13 passed as an `if` / `br_if` — `(func i32.const 4 drop)`
 * hinted at its `04` (open-work 50, 2026-10-28). With it, the offset must be an instruction's.
 */
export function checkBranchHints(
  binary: Uint8Array,
  funcImports: number,
  errors: ErrorList,
  branches?: ReadonlySet<number>,
): void {
  const bodies: { start: number; end: number }[] = [];
  const hints: { section: number; data: Uint8Array }[] = [];
  try {
    for (let p = 8; p < binary.length;) {
      const id = binary[p]!;
      const [size, body] = leb(binary, p + 1);
      const end = body + size;
      if (id === CODE_SECTION) {
        let [n, q] = leb(binary, body);
        for (; n > 0; n--) {
          const [len, r] = leb(binary, q);
          bodies.push({ start: r, end: r + len });
          q = r + len;
        }
      } else if (id === CUSTOM_SECTION) {
        const [nameLen, r] = leb(binary, body);
        const name = new TextDecoder().decode(binary.subarray(r, r + nameLen));
        if (name === BRANCH_HINT) {
          hints.push({ section: p, data: binary.subarray(r + nameLen, end) });
        }
      }
      p = end;
    }
  } catch {
    return;
  }

  for (const { section, data } of hints) {
    try {
      let [groups, q] = leb(data, 0);
      let lastFunc = -1;
      for (; groups > 0; groups--) {
        const [func, r] = leb(data, q);
        let [count, s] = leb(data, r);
        const body = bodies[func - funcImports];
        // The section's order: functions by index, a function's hints by offset, none twice.
        // 🔧 Two hints at one offset passed (the 4.3.0 review).
        if (func <= lastFunc) {
          addError(
            errors,
            at(section),
            `@${BRANCH_HINT} annotation: function ${func} is out of order`,
          );
        }
        lastFunc = func;
        let lastOffset = -1;
        for (; count > 0; count--) {
          const [offset, t] = leb(data, s);
          if (offset <= lastOffset) {
            addError(
              errors,
              at(section),
              `@${BRANCH_HINT} annotation: function ${func}, offset ${offset} is ` +
                (offset === lastOffset ? 'hinted twice' : 'out of order'),
            );
          }
          lastOffset = offset;
          const [len, u] = leb(data, t);
          s = u + len;
          // 🔧 A hint longer than the section passed (the 4.3.0 review).
          if (s > data.length) throw new RangeError('hint past the section');
          const pos = body === undefined ? undefined : body.start + offset;
          const op = pos !== undefined && pos < body!.end ? binary[pos] : undefined;
          const isInstruction = branches === undefined || (pos !== undefined && branches.has(pos));
          if ((op !== IF && op !== BR_IF) || !isInstruction) {
            addError(
              errors,
              at(pos ?? section),
              `@${BRANCH_HINT} annotation: invalid target — function ${func}, offset ${offset} ` +
                'is not an `if` or a `br_if`',
            );
          }
        }
        q = s;
      }
      if (q !== data.length) throw new RangeError('bytes after the last function');
    } catch {
      addError(errors, at(section), `${BRANCH_HINT} section: malformed`);
    }
  }
}

/** The file offsets where an `if` or a `br_if` instruction starts, as the reader decoded them. */
export function branchOffsets(module: object): Set<number> {
  const out = new Set<number>();
  const seen = new Set<object>();
  // A worklist, not the host stack (nesting option 2, 2026-11-30: recursing, it held ~1,660
  // nested loops on Node 22). Only a set is filled, so the order does not matter.
  const work: unknown[] = [module];
  while (work.length > 0) {
    const node = work.pop();
    if (node === null || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    const rec = node as Record<string, unknown>;
    const isBranch = rec['kind'] === 'if' ||
      (rec['kind'] === 'br' && rec['condition'] !== undefined);
    if (isBranch) {
      const offset = (rec['loc'] as { offset?: number } | undefined)?.offset;
      if (offset !== undefined) out.add(offset);
    }
    for (const value of Object.values(rec)) {
      if (value !== null && typeof value === 'object') work.push(value);
    }
  }
  return out;
}
