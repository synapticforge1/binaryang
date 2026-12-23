// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/MemoryPacking.cpp
// Copyright 2016 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/memory-packing
 *
 * MemoryPacking (open-work 2, step 6e, 2026-10-08): the data segments of a
 * memory, rewritten as the fewest bytes that build the same image. Every
 * active segment is applied in order to an image of the memory, and the
 * image is written back as segments split only where a run of zeros is
 * longer than a segment header costs (`packMemory`, which `wasm-ctor-eval`
 * writes its memory with): adjacent segments merge, zero padding goes.
 *
 * Only where the image is provably the same at every instantiation:
 *
 * - one memory, DEFINED here (an imported memory's size is the host's, so an
 *   out-of-bounds segment — which traps at instantiation — cannot be told);
 * - every segment ACTIVE, on that memory, with a constant `i32` offset; no
 *   passive segment (one may be named by index from code, which renumbering
 *   would break) and no instruction that names a segment (`memory.init`,
 *   `data.drop`, `array.new_data`, `array.init_data`);
 * - the image ends within the memory's initial size — the original would
 *   trap at instantiation past it, and so must the output.
 *
 * Measured first, on our -Oz output (`memshapes.ts`): 421 of 421 corpus
 * modules eligible; 38,058 bytes of data entries in 1,381 segments → 29,901
 * in 390. Upstream: `MemoryPacking.cpp`, which also handles the passive and
 * bulk-memory cases this one leaves alone.
 *
 * @license Apache-2.0
 */

import {
  asRegion,
  type Expression,
  ExpressionKind,
  makeBlock,
  makeConst,
  makeDataDrop,
  makeDrop,
  makeGlobalGet,
  makeGlobalSet,
  makeI32Const,
  makeI64Const,
  makeIf,
  makeLoad,
  makeMemoryFill,
  makeMemoryInit,
  makeNop,
  makeRegion,
} from '../ir/expressions.ts';
import type { WasmModule } from '../ir/module.ts';
import { ValType } from '../ir/types.ts';
import { mapExpression, walkExpression } from '../ir/walk.ts';
import { replaceAll } from '../core/arrays.ts';
import { ExternalKind } from '../core/binary.ts';
import { Opcode } from '../core/opcode.ts';
import {
  type DataSegment,
  type Func,
  type Memory,
  type RegionExpr,
  requireIndex,
  type Var,
  varIndex,
} from '../ir/ir.ts';
import { packMemory } from '../tools/wasm-ctor-eval.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';

// ---------------------------------------------------------------------------
// Pass class
// ---------------------------------------------------------------------------

/** Rewrites a memory's data segments as the fewest bytes that build the same image. */
export class MemoryPackingPass implements Pass {
  readonly name = 'MemoryPacking';
  readonly description =
    'Merges adjacent data segments and drops zero runs, keeping the memory image identical.';
  readonly requiresNonNullableLocalFixups = false;

  run(module: WasmModule, _options: PassOptions): void {
    if (!packModule(module)) packSegments(module);
  }
}

registerPass(MemoryPackingPass);

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

const NAMES_A_SEGMENT = new Set<string>([
  ExpressionKind.MemoryInit,
  ExpressionKind.DataDrop,
  ExpressionKind.ArrayNewData,
  ExpressionKind.ArrayInitData,
]);

/** Packs `module`'s data segments when the conditions above hold; returns whether it did. */
export function packModule(module: WasmModule): boolean {
  if (module.memories.length !== 1) return false;
  if (module.imports.some((i) => i.kind === ExternalKind.Memory)) return false;
  const memory = module.memories[0]!;
  if (memory.limits.is64) return false;
  const segments: { offset: number; data: Uint8Array }[] = [];
  for (const d of module.dataSegments) {
    const c = d.offset?.children;
    if (
      d.kind !== 'active' || c?.length !== 1 || c[0]!.kind !== ExpressionKind.Const ||
      c[0]!.value.type !== ValType.I32
    ) return false;
    segments.push({ offset: c[0]!.value.value >>> 0, data: d.data });
  }
  if (segments.length === 0) return false;
  for (const fn of module.functions) {
    let names = false;
    walkExpression(fn.body as unknown as Expression, (e) => {
      if (NAMES_A_SEGMENT.has(e.kind)) names = true;
    });
    if (names) return false;
  }
  const pageSize = 1n << BigInt(memory.limits.pageSizeLog2 ?? 16);
  const end = segments.reduce((n, s) => Math.max(n, s.offset + s.data.length), 0);
  if (BigInt(end) > memory.limits.initial * pageSize) return false;
  const image = new Uint8Array(end);
  for (const s of segments) image.set(s.data, s.offset);
  const packed: DataSegment[] = packMemory(image).map(({ offset, data }) => ({
    name: '',
    kind: 'active',
    memoryVar: varIndex(0),
    offset: makeRegion([makeConst({ type: ValType.I32, value: offset })]),
    data,
  }));
  replaceAll(module.dataSegments, packed);
  return true;
}

// ---------------------------------------------------------------------------
// Upstream's segment splitting (open-work 31 step 49)
// ---------------------------------------------------------------------------
//
// Where the image packing above refuses (a passive segment, an instruction that names a segment,
// a 64-bit memory, an image past the initial size, one segment at a non-constant offset), the
// segments are packed as upstream's `MemoryPacking.cpp` does: each split around its runs of
// zeros, a passive one's `memory.init`s rewritten as `memory.init`s of the pieces and
// `memory.fill`s of the zeros, its `data.drop`s as drops of the pieces, and a passive segment
// nothing initializes from removed. Upstream's options `zeroFilledMemory` and `trapsNeverHappen`
// are not ours: both are taken as off, upstream's default.
//
// Diverging (owner, 2026-12-14: "we want to see the trap"): upstream turns a `memory.init` that
// must trap into `unreachable` (the trap's kind changes), and a split `memory.init` whose
// destination runs off the end writes its first pieces before it traps. Here a trap stays what it
// was: a `memory.init` that may trap is left as it is, and so is its segment; only one that
// provably copies in bounds is split; and one starting with zeros checks the drop state with a
// load that traps out of bounds, as the `memory.init` would have.

/** A piece of a segment: `[start, end)`, and whether it is all zeros (then filled, not copied). */
interface Range {
  isZero: boolean;
  start: number;
  end: number;
}

/** `memory.init`: 2-byte opcode, segment and memory index, three 2-byte operands. */
const MEMORY_INIT_SIZE = 10;
/** `memory.fill`: 2-byte opcode, memory index, three 2-byte operands. */
const MEMORY_FILL_SIZE = 9;
/** `data.drop`: 2-byte opcode, about a byte of index. */
const DATA_DROP_SIZE = 3;
/** The web's limit on data segments (upstream's `WebLimitations::MaxDataSegments`). */
const MAX_DATA_SEGMENTS = 100_000;

const TWO_64 = 1n << 64n;

/** The constant an active segment's offset is, unsigned; `undefined` if it is not one. */
function constOffset(d: DataSegment): { value: bigint; is64: boolean } | undefined {
  const c = d.offset?.children;
  if (c?.length !== 1 || c[0]!.kind !== ExpressionKind.Const) return undefined;
  const v = c[0]!.value;
  if (v.type === ValType.I32) return { value: BigInt(v.value >>> 0), is64: false };
  if (v.type === ValType.I64) return { value: BigInt.asUintN(64, v.value), is64: true };
  return undefined;
}

/** An expression's constant value, unsigned, if it is an integer constant. */
function constValue(e: Expression): bigint | undefined {
  if (e.kind !== ExpressionKind.Const) return undefined;
  if (e.value.type === ValType.I32) return BigInt(e.value.value >>> 0);
  if (e.value.type === ValType.I64) return BigInt.asUintN(64, e.value.value);
  return undefined;
}

/** Whether `[offset, offset + size)` fits in the memory's initial size (upstream `provablyInBounds`). */
function provablyInBounds(memory: Memory, offset: bigint, size: bigint): boolean {
  const log2 = BigInt(memory.limits.pageSizeLog2 ?? 16);
  const end = offset + size;
  if (end >= TWO_64) {
    if (end !== TWO_64 || log2 === 0n) return false;
    return BigInt(memory.limits.initial) === 1n << (64n - log2);
  }
  const pageSize = 1n << log2;
  let pages = end >> log2;
  if (end % pageSize !== 0n) pages++;
  return pages <= BigInt(memory.limits.initial);
}

/** Whether the module may be packed (upstream `canOptimize`); zeroes what later segments overwrite. */
function canOptimize(module: WasmModule): boolean {
  const importedMemories = module.imports.filter((i) => i.kind === ExternalKind.Memory).length;
  if (module.memories.length + importedMemories !== 1) return false;
  // An imported memory may hold anything (upstream: unless `zeroFilledMemory`, not ours).
  if (importedMemories !== 0) return false;
  const segments = module.dataSegments;
  if (segments.length <= 1) return true;
  for (const d of segments) {
    if (d.kind === 'active' && constOffset(d) === undefined) return false;
  }
  // Overlapping active segments: only the last write to a byte is seen (a defined memory is
  // never exposed after a failed instantiation), so what a later one overwrites becomes zero.
  const spans: [bigint, bigint][] = [];
  for (const d of segments) {
    if (d.kind !== 'active') continue;
    const start = constOffset(d)!.value;
    const end = start + BigInt(d.data.length);
    if (start === end) continue;
    if (spans.some(([s, e]) => s < end && start < e)) {
      zeroOutTrampledData(segments);
      break;
    }
    spans.push([start, end]);
  }
  return true;
}

/** Zero every byte of an active segment that a later one writes (upstream `zeroOutTrampledData`). */
function zeroOutTrampledData(segments: DataSegment[]): void {
  const covered: [bigint, bigint][] = [];
  for (let i = segments.length - 1; i >= 0; i--) {
    const d = segments[i]!;
    if (d.kind !== 'active' || d.data.length === 0) continue;
    const start = constOffset(d)!.value;
    const end = start + BigInt(d.data.length);
    let data: Uint8Array | undefined;
    for (const [s, e] of covered) {
      const from = s > start ? s : start;
      const to = e < end ? e : end;
      if (from < to) {
        data ??= new Uint8Array(d.data);
        data.fill(0, Number(from - start), Number(to - start));
      }
    }
    if (data !== undefined) segments[i] = { ...d, data };
    covered.push([start, end]);
  }
}

/** The kinds that name a data segment, and the field that names it. */
function segmentVarOf(e: Expression): Var | undefined {
  switch (e.kind) {
    case ExpressionKind.MemoryInit:
    case ExpressionKind.DataDrop:
    case ExpressionKind.ArrayInitData:
      return e.segment;
    case ExpressionKind.ArrayNewData:
      return e.dataVar;
    default:
      return undefined;
  }
}

/**
 * A trap of the kind a `memory.init` of a dropped segment traps with: out of bounds. Four bytes
 * at the last address run past any memory, 32-bit or 64-bit.
 */
function outOfBounds(memory: Memory): Expression {
  return memory.limits.is64 === true
    ? makeDrop(makeLoad(Opcode.I32Load, 0n, 1, makeI64Const(-1n)))
    : makeDrop(makeLoad(Opcode.I32Load, 0n, 1, makeI32Const(-1)));
}

/** A pointer constant of the memory's address type. */
function constPtr(memory: Memory, value: bigint): Expression {
  return memory.limits.is64 === true
    ? makeI64Const(BigInt.asIntN(64, value))
    : makeI32Const(Number(BigInt.asIntN(32, value)));
}

/**
 * A `data.drop` of an active segment (dropped at instantiation already) is a `nop` (upstream
 * `optimizeSegmentOps`). Upstream also rewrites a `memory.init` that must trap, or that names an
 * active segment, as a check and `unreachable`: not here, where the trap keeps its kind.
 */
function optimizeSegmentOps(module: WasmModule): void {
  const segments = module.dataSegments;
  for (const fn of module.functions) {
    fn.body = mapExpression(fn.body, (e) =>
      e.kind === ExpressionKind.DataDrop &&
        segments[requireIndex(e.segment, 'memory-packing')]?.kind === 'active'
        ? makeNop()
        : e);
  }
}

/**
 * Every function's segment-naming nodes, by segment, and each function's in `mapExpression`'s
 * order: the rewrite finds them again by that order, as a node whose operands it rewrote is a new
 * object.
 */
function segmentReferrers(
  module: WasmModule,
): { bySegment: Map<number, Expression[]>; inOrder: Map<Func, Expression[]> } {
  const bySegment = new Map<number, Expression[]>();
  const inOrder = new Map<Func, Expression[]>();
  for (const fn of module.functions) {
    const order: Expression[] = [];
    mapExpression(fn.body, (e) => {
      const v = segmentVarOf(e);
      if (v !== undefined) {
        const i = requireIndex(v, 'memory-packing');
        bySegment.set(i, [...(bySegment.get(i) ?? []), e]);
        order.push(e);
      }
      return e;
    });
    inOrder.set(fn, order);
  }
  return { bySegment, inOrder };
}

/**
 * Whether a segment may be split (upstream `canSplit`). Ours also leaves whole a segment that a
 * `memory.init` may trap on: an active one (dropped at instantiation), or a passive one copied by
 * a `memory.init` whose operands are not constants that copy at least a byte, within the
 * segment and within the memory's initial size (which it never goes below).
 */
function canSplit(memory: Memory, d: DataSegment, referrers: readonly Expression[]): boolean {
  // Segments for LLVM's coverage tools are read by them as they are.
  if (d.name.replace(/^\$/, '').startsWith('__llvm')) return false;
  // An empty one may trap at instantiation: RemoveUnusedModuleElements decides.
  if (d.data.length === 0) return false;
  for (const r of referrers) {
    if (r.kind === ExpressionKind.MemoryInit) {
      if (d.kind !== 'passive') return false;
      const dest = constValue(r.dest);
      const offset = constValue(r.source);
      const size = constValue(r.size);
      if (dest === undefined || offset === undefined || size === undefined) return false;
      if (size === 0n || offset + size > BigInt(d.data.length)) return false;
      if (!provablyInBounds(memory, dest, size)) return false;
    } else if (
      r.kind === ExpressionKind.ArrayNewData || r.kind === ExpressionKind.ArrayInitData
    ) return false;
  }
  return d.kind === 'passive' || constOffset(d) !== undefined;
}

/** A segment's pieces (upstream `calculateRanges`). */
function calculateRanges(
  memory: Memory,
  d: DataSegment,
  referrers: readonly Expression[],
): Range[] {
  const data = d.data;
  let ranges: Range[] = [];
  if (data.length === 0) return ranges;
  // A segment that may trap at instantiation keeps its last byte, which is enough to trap.
  let preserveTrap = d.kind === 'active';
  const c = constOffset(d);
  if (c !== undefined && provablyInBounds(memory, c.value, BigInt(data.length))) {
    preserveTrap = false;
  }
  for (let start = 0; start < data.length;) {
    let end = start;
    while (end < data.length && data[end] === 0) end++;
    if (end > start) {
      ranges.push({ isZero: true, start, end });
      start = end;
    }
    while (end < data.length && data[end] !== 0) end++;
    if (end > start) {
      ranges.push({ isZero: false, start, end });
      start = end;
    }
  }
  // The zeros worth a split: a guess assuming each `memory.init` covers the whole segment.
  let threshold = 0;
  if (d.kind === 'passive') {
    threshold += 2;
    let edgeThreshold = 0;
    for (const r of referrers) {
      if (r.kind === ExpressionKind.MemoryInit) {
        threshold += MEMORY_FILL_SIZE + MEMORY_INIT_SIZE;
        edgeThreshold += MEMORY_FILL_SIZE;
      } else {
        threshold += DATA_DROP_SIZE;
      }
    }
    // Zeros at an edge add no segment or `data.drop`: merged back when not worth splitting.
    if (ranges.length >= 2) {
      const last = ranges[ranges.length - 1]!;
      if (last.isZero && last.end - last.start <= edgeThreshold) {
        ranges[ranges.length - 2]!.end = last.end;
        ranges.pop();
      }
    }
    if (ranges.length >= 2) {
      const first = ranges[0]!;
      if (first.isZero && first.end - first.start <= edgeThreshold) {
        ranges[1]!.start = first.start;
        ranges.shift();
      }
    }
  } else {
    threshold = 8;
  }
  const merged: Range[] = [{ ...ranges[0]! }];
  let i: number;
  for (i = 1; i < ranges.length - 1; ++i) {
    const left = merged[merged.length - 1]!;
    const curr = ranges[i]!;
    if (curr.isZero && curr.end - curr.start <= threshold) {
      left.end = ranges[i + 1]!.end;
      ++i;
    } else {
      merged.push({ ...curr });
    }
  }
  if (i < ranges.length) merged.push({ ...ranges[ranges.length - 1]! });
  if (preserveTrap) {
    const back = merged[merged.length - 1]!;
    if (back.isZero) {
      back.end--;
      merged.push({ isZero: false, start: data.length - 1, end: data.length });
    }
  }
  ranges = merged;
  return ranges;
}

/** A data segment's name that no segment has, from `base`. */
function freshSegmentName(taken: Set<string>, base: string): string {
  let name = base;
  for (let n = 0; taken.has(name); n++) name = `${base}_${n}`;
  taken.add(name);
  return name;
}

/** The new segments for one segment's nonzero pieces (upstream `createSplitSegments`). */
function createSplitSegments(
  d: DataSegment,
  ranges: Range[],
  packed: DataSegment[],
  segmentsRemaining: number,
  taken: Set<string>,
): void {
  let count = 0;
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i]!;
    if (range.isZero) continue;
    let offset: RegionExpr | undefined;
    if (d.kind === 'active') {
      const c = constOffset(d);
      if (c !== undefined) {
        // Saturating: an overflow stays past the end, and keeps trapping.
        const max = c.is64 ? TWO_64 - 1n : (1n << 32n) - 1n;
        let total = c.value + BigInt(range.start);
        if (total > max) total = max;
        offset = makeRegion([
          c.is64
            ? makeI64Const(BigInt.asIntN(64, total))
            : makeI32Const(Number(BigInt.asIntN(32, total))),
        ]);
      } else {
        offset = d.offset;
      }
    }
    if (MAX_DATA_SEGMENTS <= packed.length + segmentsRemaining) {
      // Too many: the rest merge into this one, all but zeros at the end.
      let lastNonzero = ranges.length - 1;
      if (ranges[lastNonzero]!.isZero) --lastNonzero;
      range.end = ranges[lastNonzero]!.end;
      ranges.splice(i + 1, lastNonzero - i);
    }
    let name = '';
    if (d.name !== '') {
      name = count === 0 ? d.name : freshSegmentName(taken, `${d.name}.${count}`);
      count++;
    }
    packed.push({
      ...d,
      name,
      ...(offset === undefined ? {} : { offset }),
      data: d.data.slice(range.start, range.end),
    });
  }
}

/** How a referrer is rewritten (its operands are constants, or it has none). */
type Replacement = () => Expression;

/** The replacements for one segment's `memory.init`s and `data.drop`s (upstream `createReplacements`). */
function createReplacements(
  module: WasmModule,
  memory: Memory,
  ranges: readonly Range[],
  segments: readonly number[],
  referrers: readonly Expression[],
  replacements: Map<Expression, Replacement>,
): void {
  if (ranges.length === 1 && !ranges[0]!.isZero) return;
  let dropState: Var | undefined;
  const getDropState = (): Var => {
    if (dropState !== undefined) return dropState;
    const taken = new Set(module.globals.map((g) => g.name));
    let name = '$__mem_segment_drop_state';
    for (let n = 0; taken.has(name); n++) name = `$__mem_segment_drop_state_${n}`;
    const index = module.imports.filter((i) => i.kind === ExternalKind.Global).length +
      module.globals.length;
    module.globals.push({
      name,
      type: ValType.I32,
      mutable: true,
      init: asRegion(makeI32Const(0)),
    });
    dropState = varIndex(index);
    return dropState;
  };
  for (const r of referrers) {
    if (r.kind !== ExpressionKind.MemoryInit) continue;
    const start = Number(constValue(r.source)!);
    const end = start + Number(constValue(r.size)!);
    let initIndex = 0;
    let first = 0;
    while (first < ranges.length && ranges[first]!.end <= start) {
      if (!ranges[first]!.isZero) ++initIndex;
      ++first;
    }
    const destConst = constValue(r.dest)!;
    const checkDrop = ranges[first]!.isZero;
    if (checkDrop) getDropState();
    const pieces: { dest: bigint; bytes: number; range: Range; offset: number; segment: number }[] =
      [];
    let written = 0;
    for (let i = first; i < ranges.length && ranges[i]!.start < end; ++i) {
      const range = ranges[i]!;
      const bytes = Math.min(range.end, end) - Math.max(range.start, start);
      pieces.push({
        dest: BigInt(written),
        bytes,
        range,
        offset: Math.max(start, range.start) - range.start,
        segment: range.isZero ? -1 : segments[initIndex++]!,
      });
      written += bytes;
    }
    const state = dropState;
    replacements.set(r, () => {
      const out: Expression[] = [];
      // A `memory.fill` first would not trap on a dropped segment as the `memory.init` did.
      if (checkDrop) out.push(makeIf(makeGlobalGet(state!, ValType.I32), [outOfBounds(memory)]));
      for (const p of pieces) {
        const dest = constPtr(memory, destConst + p.dest);
        out.push(
          p.range.isZero
            ? makeMemoryFill(dest, makeI32Const(0), constPtr(memory, BigInt(p.bytes)))
            : makeMemoryInit(
              varIndex(p.segment),
              dest,
              makeI32Const(p.offset),
              makeI32Const(p.bytes),
            ),
        );
      }
      return out.length === 1 ? out[0]! : makeBlock(out);
    });
  }
  // The `data.drop`s, now that it is known whether a drop state is kept.
  for (const r of referrers) {
    if (r.kind !== ExpressionKind.DataDrop) continue;
    const out: Expression[] = [];
    if (dropState !== undefined) out.push(makeGlobalSet(dropState, makeI32Const(1)));
    let dropIndex = 0;
    for (const range of ranges) {
      if (!range.isZero) out.push(makeDataDrop(varIndex(segments[dropIndex++]!)));
    }
    replacements.set(
      r,
      () => out.length === 0 ? makeNop() : out.length === 1 ? out[0]! : makeBlock(out),
    );
  }
}

/** Upstream's MemoryPacking, where {@link packModule} refuses; returns whether it changed anything. */
export function packSegments(module: WasmModule): boolean {
  if (!canOptimize(module)) return false;
  const memory = module.memories[0]!;
  const before = module.dataSegments.length;
  optimizeSegmentOps(module);
  const { bySegment: referrers, inOrder } = segmentReferrers(module);
  // Passive segments nothing initializes from go; their `data.drop`s are `nop`s.
  const replacements = new Map<Expression, Replacement>();
  const used: { old: number; segment: DataSegment }[] = [];
  module.dataSegments.forEach((d, old) => {
    const refs = referrers.get(old) ?? [];
    if (d.kind !== 'passive' || refs.some((r) => r.kind !== ExpressionKind.DataDrop)) {
      used.push({ old, segment: d });
    } else {
      for (const r of refs) replacements.set(r, () => makeNop());
    }
  });
  const taken = new Set(module.dataSegments.map((d) => d.name).filter((n) => n !== ''));
  const packed: DataSegment[] = [];
  // The first new segment of each old one, for referrers that are not rewritten.
  const firstOf = new Map<number, number>();
  used.forEach(({ old, segment }, index) => {
    const refs = referrers.get(old) ?? [];
    const ranges = canSplit(memory, segment, refs)
      ? calculateRanges(memory, segment, refs)
      : [{ isZero: false, start: 0, end: segment.data.length }];
    const start = packed.length;
    createSplitSegments(segment, ranges, packed, used.length - index, taken);
    firstOf.set(old, start);
    const made = packed.slice(start).map((_, i) => start + i);
    createReplacements(module, memory, ranges, made, refs, replacements);
  });
  let changed = packed.length !== before || replacements.size !== 0;
  if (!changed) {
    changed = packed.some((d, i) => d.data.length !== module.dataSegments[i]!.data.length);
  }
  if (!changed) return false;
  replaceAll(module.dataSegments, packed);
  // Rewrite in the order the referrers were found, renumbering what is not replaced.
  for (const fn of module.functions) {
    const order = inOrder.get(fn) ?? [];
    let k = 0;
    fn.body = mapExpression(fn.body, (e) => {
      const v = segmentVarOf(e);
      if (v === undefined) return e;
      const original = order[k++]!;
      const replace = replacements.get(original);
      if (replace !== undefined) return replace();
      const to = firstOf.get(requireIndex(v, 'memory-packing'));
      if (to === undefined) return e;
      return e.kind === ExpressionKind.ArrayNewData
        ? { ...e, dataVar: varIndex(to) }
        : { ...e, segment: varIndex(to) } as Expression;
    });
  }
  return true;
}
