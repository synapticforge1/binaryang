// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * The shapes beyond the first eight (stages.ts `SHAPES`): every other IR kind that nests — one
 * that takes a value and gives one (a chain of it nests), every region form, constant
 * expressions, and the parser's flat text. Kinds that cannot form a chain of themselves are left
 * out: the void ones (`store`, `drop`, `local.set`, `global.set`, the table / memory / array bulk
 * ops, `struct.set`, `array.set`, `atomic.store`, `atomic.fence`, `data.drop`, `elem.drop`,
 * `throw`, `throw_ref`, `rethrow`, `return`, `unreachable`, `nop`), the leaves (`const`, `*.get`,
 * `memory.size`, `table.size`, `ref.null`, `ref.func`), the annotation `code_metadata` and the
 * internal `pop`. A void kind sits inside a region, which the region shapes measure.
 *
 * Each shape is the body of `f` in one module (`MODULE_TEXT`, `moduleBinary`), written as bytes
 * and as text the same way: `pre`, then `open` once per level, `seed`, `close` once per level,
 * `post`. `nodes` is how many expressions one level adds to the path (the limit's unit):
 * `capacity × nodes` is the depth in that unit. `want` is what `f` returns, which the
 * interpreter stage checks.
 */

interface Shape {
  nodes: number;
  want: (n: number) => number;
  bin: {
    pre?: number[];
    open?: number[];
    seed: number[] | ((n: number) => number[]);
    close?: number[];
    post?: number[];
  };
  text: {
    pre?: string;
    open?: string;
    seed: string | ((n: number) => string);
    close?: string;
    post?: string;
  };
  /** The chain is a global's initializer, `f` reads it: `[global type bytes, f's body bytes, f's body text, global type text]`. */
  global?: [number[], number[], string, string];
  /** The locals of `f`: `[its local declarations' bytes, their text]`. */
  locals?: [number[], string];
  /** Uses the GC types (3–6): declared only then, since `wasm-bundle` refuses a module with any. */
  gc?: boolean;
  /** Its memory is shared (atomics): only then, since `wasm-bundle` refuses a shared memory. */
  shared?: boolean;
  /** Uses the custom-descriptor types (7 and 8). */
  desc?: boolean;
}

const I0 = [0x41, 0x00];
const ZERO_V128 = [0xfd, 0x0c, ...new Array<number>(16).fill(0)];
const SPLAT0 = [0x41, 0x00, 0xfd, 0x11];
const EXTRACT0 = [0xfd, 0x1b, 0x00];
const IS_NULL = 0xd1;
const LOAD = [0x28, 0x02, 0x00];
/** `loop (type 1) end`: one i32 in, the same out. */
const LOOP_PARAM = [0x03, 0x01, 0x0b];
const I31_0 = [0x41, 0x00, 0xfb, 0x1c];
/** `(i32.and … (i32.const 0))` around the chain: `f` returns 0 whatever the chain gives. */
const MASK = { bin: [0x41, 0x00, 0x71], pre: '(i32.and ', post: ' (i32.const 0))' };
const lanes = Array.from({ length: 16 }, (_, i) => i);

export const MORE: Record<string, Shape> = {
  // Regions.
  blockval: {
    nodes: 1,
    want: () => 0,
    bin: { open: [0x02, 0x7f], seed: I0, close: [0x0b] },
    text: { open: '(block (result i32) ', seed: '(i32.const 0)', close: ')' },
  },
  ifelse: {
    nodes: 1,
    want: () => 0,
    bin: { open: [0x41, 0x00, 0x04, 0x7f, 0x41, 0x00, 0x05], seed: I0, close: [0x0b] },
    text: {
      open: '(if (result i32) (i32.const 0) (then (i32.const 0)) (else ',
      seed: '(i32.const 0)',
      close: '))',
    },
  },
  try: {
    nodes: 1,
    want: () => 0,
    bin: { open: [0x06, 0x40], seed: [], close: [0x19, 0x0b], post: I0 },
    text: { open: '(try (do ', seed: '', close: ') (catch_all))', post: ' (i32.const 0)' },
  },
  catchall: {
    nodes: 1,
    want: () => 0,
    bin: { open: [0x06, 0x40, 0x19], seed: [], close: [0x0b], post: I0 },
    text: { open: '(try (do) (catch_all ', seed: '', close: '))', post: ' (i32.const 0)' },
  },
  delegate: {
    nodes: 1,
    want: () => 0,
    bin: { open: [0x06, 0x40], seed: [], close: [0x18, 0x00], post: I0 },
    text: { open: '(try (do ', seed: '', close: ') (delegate 0))', post: ' (i32.const 0)' },
  },
  brtable: {
    nodes: 1,
    want: () => 0,
    bin: {
      open: [0x02, 0x40],
      seed: (
        n,
      ) => [
        0x41,
        0x00,
        0x0e,
        ...leb(n),
        ...Array.from({ length: n }, (_, i) => leb(i)).flat(),
        0x00,
      ],
      close: [0x0b],
      post: I0,
    },
    text: {
      open: '(block ',
      seed: (n) => `(br_table ${Array.from({ length: n }, (_, i) => i).join(' ')} 0 (i32.const 0))`,
      close: ')',
      post: ' (i32.const 0)',
    },
  },
  // Branches that carry a value through.
  brif: {
    nodes: 1,
    want: () => 0,
    bin: { pre: [0x02, 0x7f], seed: I0, close: [0x41, 0x00, 0x0d, 0x00], post: [0x0b] },
    text: {
      pre: '(block (result i32) ',
      open: '(br_if 0 ',
      seed: '(i32.const 0)',
      close: ' (i32.const 0))',
      post: ')',
    },
  },
  bron: {
    nodes: 1,
    want: () => 0,
    bin: { pre: [0x02, 0x40], seed: I31_0, close: [0xd5, 0x00], post: [0x1a, 0x0b, 0x41, 0x00] },
    text: {
      pre: '(block (drop ',
      open: '(br_on_null 0 ',
      seed: '(ref.i31 (i32.const 0))',
      close: ')',
      post: ')) (i32.const 0)',
    },
  },
  // Numeric and memory.
  unary: {
    nodes: 1,
    want: (n) => n % 2,
    bin: { seed: I0, close: [0x45] },
    text: { open: '(i32.eqz ', seed: '(i32.const 0)', close: ')' },
  },
  load: {
    nodes: 1,
    want: () => 0,
    bin: { seed: I0, close: [0x28, 0x02, 0x00] },
    text: { open: '(i32.load ', seed: '(i32.const 0)', close: ')' },
  },
  memgrow: {
    nodes: 1,
    want: () => 0,
    bin: { seed: I0, close: [0x40, 0x00], post: MASK.bin },
    text: {
      pre: MASK.pre,
      open: '(memory.grow ',
      seed: '(i32.const 0)',
      close: ')',
      post: MASK.post,
    },
  },
  tablegrow: {
    nodes: 1,
    want: () => 0,
    bin: { open: [0xd0, 0x70], seed: I0, close: [0xfc, 0x0f, 0x00], post: MASK.bin },
    text: {
      pre: MASK.pre,
      open: '(table.grow 0 (ref.null func) ',
      seed: '(i32.const 0)',
      close: ')',
      post: MASK.post,
    },
  },
  tableget: {
    nodes: 2,
    want: () => 0,
    bin: { seed: I0, close: [0x25, 0x00, IS_NULL] },
    text: { open: '(ref.is_null (table.get 0 ', seed: '(i32.const 0)', close: '))' },
  },
  // Calls.
  callindirect: {
    nodes: 1,
    want: () => 0,
    bin: { seed: I0, close: [0x41, 0x00, 0x11, 0x01, 0x00] },
    text: { open: '(call_indirect (type $t1) ', seed: '(i32.const 0)', close: ' (i32.const 0))' },
  },
  callref: {
    nodes: 1,
    want: () => 0,
    bin: { seed: I0, close: [0xd2, 0x01, 0x14, 0x01] },
    text: { open: '(call_ref $t1 ', seed: '(i32.const 0)', close: ' (ref.func $id))' },
  },
  // Atomics.
  atomicrmw: {
    shared: true,
    nodes: 1,
    want: () => 0,
    bin: { seed: I0, close: [0x41, 0x00, 0xfe, 0x1e, 0x02, 0x00] },
    text: { open: '(i32.atomic.rmw.add ', seed: '(i32.const 0)', close: ' (i32.const 0))' },
  },
  cmpxchg: {
    shared: true,
    nodes: 1,
    want: () => 0,
    bin: { seed: I0, close: [0x41, 0x00, 0x41, 0x00, 0xfe, 0x48, 0x02, 0x00] },
    text: {
      open: '(i32.atomic.rmw.cmpxchg ',
      seed: '(i32.const 0)',
      close: ' (i32.const 0) (i32.const 0))',
    },
  },
  atomicload: {
    shared: true,
    nodes: 1,
    want: () => 0,
    bin: { seed: I0, close: [0xfe, 0x10, 0x02, 0x00] },
    text: { open: '(i32.atomic.load ', seed: '(i32.const 0)', close: ')' },
  },
  notify: {
    shared: true,
    nodes: 1,
    want: () => 0,
    bin: { open: I0, seed: I0, close: [0xfe, 0x00, 0x02, 0x00] },
    text: { open: '(memory.atomic.notify (i32.const 0) ', seed: '(i32.const 0)', close: ')' },
  },
  wait: {
    shared: true,
    nodes: 1,
    want: () => 1, // "not-equal": the memory holds 0, the expected value is 1
    bin: { open: I0, seed: [0x41, 0x01], close: [0x42, 0x00, 0xfe, 0x01, 0x02, 0x00] },
    text: {
      open: '(memory.atomic.wait32 (i32.const 0) ',
      seed: '(i32.const 1)',
      close: ' (i64.const 0))',
    },
  },
  // SIMD.
  simdextract: {
    nodes: 2,
    want: () => 0,
    bin: { seed: I0, close: [0xfd, 0x11, ...EXTRACT0] },
    text: { open: '(i32x4.extract_lane 0 (i32x4.splat ', seed: '(i32.const 0)', close: '))' },
  },
  simdreplace: {
    nodes: 1,
    want: () => 0,
    bin: { seed: SPLAT0, close: [0x41, 0x00, 0xfd, 0x1c, 0x00], post: EXTRACT0 },
    text: {
      pre: '(i32x4.extract_lane 0 ',
      open: '(i32x4.replace_lane 0 ',
      seed: '(i32x4.splat (i32.const 0))',
      close: ' (i32.const 0))',
      post: ')',
    },
  },
  simdshuffle: {
    nodes: 1,
    want: () => 0,
    bin: { seed: SPLAT0, close: [...ZERO_V128, 0xfd, 0x0d, ...lanes], post: EXTRACT0 },
    text: {
      pre: '(i32x4.extract_lane 0 ',
      open: `(i8x16.shuffle ${lanes.join(' ')} `,
      seed: '(i32x4.splat (i32.const 0))',
      close: ' (v128.const i64x2 0 0))',
      post: ')',
    },
  },
  simdternary: {
    nodes: 1,
    want: () => 0,
    bin: { seed: SPLAT0, close: [...ZERO_V128, ...ZERO_V128, 0xfd, 0x52], post: EXTRACT0 },
    text: {
      pre: '(i32x4.extract_lane 0 ',
      open: '(v128.bitselect ',
      seed: '(i32x4.splat (i32.const 0))',
      close: ' (v128.const i64x2 0 0) (v128.const i64x2 0 0))',
      post: ')',
    },
  },
  simdload: {
    nodes: 2,
    want: () => 0,
    bin: { seed: I0, close: [0xfd, 0x09, 0x02, 0x00, ...EXTRACT0] },
    text: { open: '(i32x4.extract_lane 0 (v128.load32_splat ', seed: '(i32.const 0)', close: '))' },
  },
  simdlane: {
    nodes: 1,
    want: () => 0,
    bin: { open: I0, seed: SPLAT0, close: [0xfd, 0x56, 0x02, 0x00, 0x00], post: EXTRACT0 },
    text: {
      pre: '(i32x4.extract_lane 0 ',
      open: '(v128.load32_lane 0 (i32.const 0) ',
      seed: '(i32x4.splat (i32.const 0))',
      close: ')',
      post: ')',
    },
  },
  // Wide arithmetic: two results feed the next level's first two operands (flat text only).
  add128: {
    nodes: 1,
    want: () => 0,
    bin: {
      seed: [0x42, 0x00, 0x42, 0x00],
      close: [0x42, 0x00, 0x42, 0x00, 0xfc, 0x13],
      post: [0x1a, 0xa7],
    },
    text: {
      seed: 'i64.const 0 i64.const 0 ',
      close: 'i64.const 0 i64.const 0 i64.add128 ',
      post: 'drop i32.wrap_i64',
    },
  },
  // GC.
  structnew: {
    gc: true,
    nodes: 1,
    want: () => 0,
    bin: { seed: [0xd0, 0x03], close: [0xfb, 0x00, 0x03], post: [IS_NULL] },
    text: {
      pre: '(ref.is_null ',
      open: '(struct.new $s ',
      seed: '(ref.null $s)',
      close: ')',
      post: ')',
    },
  },
  structget: {
    gc: true,
    nodes: 2,
    want: () => 1,
    bin: { seed: [0xd0, 0x03], close: [0xfb, 0x00, 0x03, 0xfb, 0x02, 0x03, 0x00], post: [IS_NULL] },
    text: {
      pre: '(ref.is_null ',
      open: '(struct.get $s 0 (struct.new $s ',
      seed: '(ref.null $s)',
      close: '))',
      post: ')',
    },
  },
  arraynew: {
    gc: true,
    nodes: 1,
    want: () => 0,
    bin: { seed: [0xd0, 0x04], close: [0x41, 0x01, 0xfb, 0x06, 0x04], post: [IS_NULL] },
    text: {
      pre: '(ref.is_null ',
      open: '(array.new $a ',
      seed: '(ref.null $a)',
      close: ' (i32.const 1))',
      post: ')',
    },
  },
  arraynewfixed: {
    gc: true,
    nodes: 1,
    want: () => 0,
    bin: { seed: [0xd0, 0x04], close: [0xfb, 0x08, 0x04, 0x01], post: [IS_NULL] },
    text: {
      pre: '(ref.is_null ',
      open: '(array.new_fixed $a 1 ',
      seed: '(ref.null $a)',
      close: ')',
      post: ')',
    },
  },
  arrayget: {
    gc: true,
    nodes: 2,
    want: () => 1,
    bin: {
      seed: [0xd0, 0x04],
      close: [0xfb, 0x08, 0x04, 0x01, 0x41, 0x00, 0xfb, 0x0b, 0x04],
      post: [IS_NULL],
    },
    text: {
      pre: '(ref.is_null ',
      open: '(array.get $a (array.new_fixed $a 1 ',
      seed: '(ref.null $a)',
      close: ') (i32.const 0))',
      post: ')',
    },
  },
  arraylen: {
    gc: true,
    nodes: 2,
    want: () => 0,
    bin: { seed: I0, close: [0xfb, 0x07, 0x05, 0xfb, 0x0f] },
    text: { open: '(array.len (array.new_default $ai ', seed: '(i32.const 0)', close: '))' },
  },
  arraynewdata: {
    gc: true,
    nodes: 2,
    want: () => 0,
    bin: { seed: I0, close: [0x41, 0x00, 0xfb, 0x09, 0x05, 0x00, 0xfb, 0x0f] },
    text: {
      open: '(array.len (array.new_data $ai 0 ',
      seed: '(i32.const 0)',
      close: ' (i32.const 0)))',
    },
  },
  arraynewelem: {
    gc: true,
    nodes: 2,
    want: () => 0,
    bin: { seed: I0, close: [0x41, 0x00, 0xfb, 0x0a, 0x06, 0x00, 0xfb, 0x0f] },
    text: {
      open: '(array.len (array.new_elem $af 0 ',
      seed: '(i32.const 0)',
      close: ' (i32.const 0)))',
    },
  },
  refas: {
    nodes: 1,
    want: () => 0,
    bin: { seed: I31_0, close: [0xd4], post: [IS_NULL] },
    text: {
      pre: '(ref.is_null ',
      open: '(ref.as_non_null ',
      seed: '(ref.i31 (i32.const 0))',
      close: ')',
      post: ')',
    },
  },
  i31: {
    nodes: 2,
    want: () => 0,
    bin: { seed: I0, close: [0xfb, 0x1c, 0xfb, 0x1d] },
    text: { open: '(i31.get_s (ref.i31 ', seed: '(i32.const 0)', close: '))' },
  },
  convert: {
    nodes: 2,
    want: () => 1,
    bin: { seed: [0xd0, 0x6f], close: [0xfb, 0x1a, 0xfb, 0x1b], post: [IS_NULL] },
    text: {
      pre: '(ref.is_null ',
      open: '(extern.convert_any (any.convert_extern ',
      seed: '(ref.null extern)',
      close: '))',
      post: ')',
    },
  },
  refcast: {
    nodes: 1,
    want: () => 0,
    bin: { seed: I31_0, close: [0xfb, 0x16, 0x6c], post: [IS_NULL] },
    text: {
      pre: '(ref.is_null ',
      open: '(ref.cast (ref i31) ',
      seed: '(ref.i31 (i32.const 0))',
      close: ')',
      post: ')',
    },
  },
  reftest: {
    nodes: 2,
    want: () => 1,
    bin: { seed: I0, close: [0xfb, 0x1c, 0xfb, 0x14, 0x6c] },
    text: { open: '(ref.test (ref i31) (ref.i31 ', seed: '(i32.const 0)', close: '))' },
  },
  refeq: {
    nodes: 2,
    want: (n) => n % 2,
    bin: { seed: I0, close: [0xfb, 0x1c, ...I31_0, 0xd3] },
    text: { open: '(ref.eq (ref.i31 ', seed: '(i32.const 0)', close: ') (ref.i31 (i32.const 0)))' },
  },
  getdesc: {
    gc: true,
    nodes: 2,
    want: () => 0,
    desc: true,
    bin: {
      open: I0,
      seed: [0x42, 0x00, 0xfb, 0x00, 0x08],
      close: [0xfb, 0x20, 0x07, 0xfb, 0x22, 0x07],
      post: [IS_NULL],
    },
    text: {
      pre: '(ref.is_null ',
      open: '(ref.get_desc $A (struct.new_desc $A (i32.const 0) ',
      seed: '(struct.new $B (i64.const 0))',
      close: '))',
      post: ')',
    },
  },
  // Where a pass has a walk of its own for what the chain feeds (open-work 60 B2b). Loads, not
  // constants: a chain of constants is folded away before the pass runs.
  loopparam: { // lower-block-params: the chain is a loop's parameter
    nodes: 1,
    want: () => 0,
    bin: { seed: I0, close: LOAD, post: LOOP_PARAM },
    text: {
      open: '(i32.load ',
      seed: '(i32.const 0)',
      close: ')',
      post: ' (loop (param i32) (result i32))',
    },
  },
  overparam: { // lower-block-params: the chain's innermost operand is such a loop, so all of it is split
    nodes: 1,
    want: () => 0,
    bin: { seed: [...I0, ...LOOP_PARAM], close: LOAD },
    text: {
      open: '(i32.load ',
      seed: '(i32.const 0) (loop (param i32) (result i32))',
      close: ')',
    },
  },
  signedload: { // pick-load-signs: the chain is the address of a narrow load kept in a local
    nodes: 1,
    want: () => 0,
    locals: [[0x01, 0x01, 0x7f], '(local i32) '],
    bin: {
      seed: I0,
      close: LOAD,
      post: [0x2d, 0x00, 0x00, 0x21, 0x00, 0x20, 0x00, 0x41, 0xff, 0x01, 0x71],
    },
    text: {
      pre: '(local.set 0 (i32.load8_u ',
      open: '(i32.load ',
      seed: '(i32.const 0)',
      close: ')',
      post: ')) (i32.and (local.get 0) (i32.const 255))',
    },
  },
  nonnull: { // non-nullable-locals: the chain is the value of a non-null local
    nodes: 1,
    want: () => 0,
    gc: true,
    locals: [[0x01, 0x01, 0x64, 0x6c], '(local (ref i31)) '],
    bin: {
      seed: I0,
      close: LOAD,
      post: [0xfb, 0x1c, 0x21, 0x00, 0x20, 0x00, 0xfb, 0x1d],
    },
    text: {
      pre: '(local.set 0 (ref.i31 ',
      open: '(i32.load ',
      seed: '(i32.const 0)',
      close: ')',
      post: ')) (i31.get_s (local.get 0))',
    },
  },
  // Constant expressions: the chain is a global's initializer.
  constexpr: {
    nodes: 1,
    want: (n) => n,
    bin: { seed: I0, close: [0x41, 0x01, 0x6a] },
    text: { open: '(i32.add ', seed: '(i32.const 0)', close: ' (i32.const 1))' },
    global: [[0x7f, 0x00], [0x23, 0x00], '(global.get 0)', 'i32'],
  },
  constgc: {
    gc: true,
    nodes: 1,
    want: () => 0,
    bin: { seed: [0xd0, 0x03], close: [0xfb, 0x00, 0x03] },
    text: { open: '(struct.new $s ', seed: '(ref.null $s)', close: ')' },
    global: [
      [0x63, 0x03, 0x00],
      [0x23, 0x00, IS_NULL],
      '(ref.is_null (global.get 0))',
      '(ref null $s)',
    ],
  },
};

/**
 * The flat-text shapes: the binary of a first-eight shape, the text written flat (no
 * parentheses), which the parser reads by another path than folded text.
 */
export const FLAT: Record<
  string,
  { binaryOf: string; text: (n: number) => string; want: (n: number) => number }
> = {
  flatchain: {
    binaryOf: 'chain',
    text: (n) => 'i32.const 0 ' + 'i32.const 1 i32.add '.repeat(n),
    want: (n) => n,
  },
  flatblocks: {
    binaryOf: 'blocks',
    text: (n) => 'block '.repeat(n) + 'end '.repeat(n) + 'i32.const 0',
    want: () => 0,
  },
  flatif: {
    binaryOf: 'if',
    text: (n) => 'i32.const 1 if '.repeat(n) + 'end '.repeat(n) + 'i32.const 0',
    want: () => 0,
  },
};

export const MORE_SHAPES = [...Object.keys(MORE), ...Object.keys(FLAT)];

export function leb(v: number): number[] {
  const out: number[] = [];
  do {
    let x = v & 0x7f;
    v >>>= 7;
    if (v !== 0) x |= 0x80;
    out.push(x);
  } while (v !== 0);
  return out;
}

const GC_TYPES_TEXT = `
  (type $s (struct (field (ref null $s))))
  (type $a (array (ref null $a)))
  (type $ai (array (mut i32)))
  (type $af (array funcref))`;

const DESC_TYPES_TEXT = `
  (rec
    (type $A (sub (descriptor $B) (struct (field i32))))
    (type $B (sub (describes $A) (struct (field i64)))))`;

/** The module every `MORE` shape is the body of, as text. */
function moduleText(s: Shape, body: string, init: string): string {
  return `(module
  (type $t0 (func (result i32)))
  (type $t1 (func (param i32) (result i32)))
  (type $t2 (func))${s.gc ? GC_TYPES_TEXT : ''}${s.desc ? DESC_TYPES_TEXT : ''}
  (table 2 2 funcref)
  (memory 1 1${s.shared ? ' shared' : ''})
  (tag $e (type $t2))${s.global ? `\n  (global ${s.global[3]} ${init})` : ''}
  (export "f" (func $f))
  (elem (i32.const 0) func $id)
  (data "\\00\\00\\00\\00")
  (func $f (type $t0) ${s.locals?.[1] ?? ''}${body})
  (func $id (type $t1) (local.get 0)))`;
}

function chainBytes(s: Shape, n: number): number[] {
  const out = [...(s.bin.pre ?? [])];
  for (let i = 0; i < n; i++) out.push(...(s.bin.open ?? []));
  out.push(...(typeof s.bin.seed === 'function' ? s.bin.seed(n) : s.bin.seed));
  for (let i = 0; i < n; i++) out.push(...(s.bin.close ?? []));
  out.push(...(s.bin.post ?? []));
  return out;
}

function chainText(s: Shape, n: number): string {
  const t = s.text;
  return (t.pre ?? '') + (t.open ?? '').repeat(n) +
    (typeof t.seed === 'function' ? t.seed(n) : t.seed) + (t.close ?? '').repeat(n) +
    (t.post ?? '');
}

export function moreText(name: string, n: number): string {
  const s = MORE[name]!;
  return s.global
    ? moduleText(s, s.global[2], chainText(s, n))
    : moduleText(s, chainText(s, n), '');
}

export function moreBinary(name: string, n: number): Uint8Array {
  const s = MORE[name]!;
  const vec = (items: number[][]) => [...leb(items.length), ...items.flat()];
  const section = (id: number, payload: number[]) => [id, ...leb(payload.length), ...payload];
  const types = [
    [0x60, 0x00, 0x01, 0x7f],
    [0x60, 0x01, 0x7f, 0x01, 0x7f],
    [0x60, 0x00, 0x00],
  ];
  if (s.gc) {
    types.push([0x5f, 0x01, 0x63, 0x03, 0x00], [0x5e, 0x63, 0x04, 0x00], [0x5e, 0x7f, 0x01], [
      0x5e,
      0x70,
      0x00,
    ]);
  }
  if (s.desc) {
    types.push([
      0x4e,
      0x02,
      ...[0x50, 0x00, 0x4d, 0x08, 0x5f, 0x01, 0x7f, 0x00],
      ...[0x50, 0x00, 0x4c, 0x07, 0x5f, 0x01, 0x7e, 0x00],
    ]);
  }
  const chain = chainBytes(s, n);
  const fBody = [...(s.locals?.[0] ?? [0x00]), ...(s.global ? s.global[1] : chain), 0x0b];
  const idBody = [0x00, 0x20, 0x00, 0x0b];
  return new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    ...section(1, vec(types)),
    ...section(3, vec([[0x00], [0x01]])),
    ...section(4, vec([[0x70, 0x01, 0x02, 0x02]])),
    ...section(5, vec([[s.shared ? 0x03 : 0x01, 0x01, 0x01]])),
    ...section(13, vec([[0x00, 0x02]])),
    ...(s.global ? section(6, vec([[...s.global[0], ...chain, 0x0b]])) : []),
    ...section(7, vec([[0x01, 0x66, 0x00, 0x00]])),
    ...section(9, vec([[0x00, 0x41, 0x00, 0x0b, 0x01, 0x01]])),
    ...section(12, [0x01]),
    ...section(10, vec([[...leb(fBody.length), ...fBody], [...leb(idBody.length), ...idBody]])),
    ...section(11, vec([[0x01, 0x04, 0x00, 0x00, 0x00, 0x00]])),
  ]);
}
