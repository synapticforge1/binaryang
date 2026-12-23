// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/wasm/wasm-stack-opts.cpp
// Copyright 2018 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module passes/stack-ir
 *
 * Local2Stack (open-work 31; upstream's StackIR `local2Stack`, which its writer applies at -O3,
 * -Os and -Oz): a value the code stores in a local and reads back ONCE, where nothing reaches the
 * stack in between, can stay on the stack — the `local.set` and the `local.get` are both left out
 * of the bytes:
 *
 *     V  local.set $x  [… code that leaves the stack as it found it …]  local.get $x  use
 *  →  V                [… the same code …]                                            use
 *
 * A tree cannot say this (the value would sit under the code between), so it is a WRITER
 * decision: {@link stackOmissions} names the nodes whose opcode the binary writer omits.
 *
 * Upstream's rules, kept:
 * - a stack simulation in the order the writer emits: a set is a CANDIDATE where it stands; an
 *   actual value pushed on top of it, then consumed, kills it (the value would be under that
 *   one); a construct's start saves the stack and its end restores it, an `else` or a
 *   branch-out clears it;
 * - the pair must be exact: the get's only reaching definition is that set, and that set's only
 *   reader is that get (reaching definitions, `local-graph.ts`: upstream's LocalGraph).
 *
 * Not done (upstream also does them in StackIR): removing a `drop` before an `unreachable`, and
 * dead code after an `unreachable` (our tree passes already remove it). A function with block
 * parameters, `try` / `try_table`, or a multi-value type is left as it is.
 *
 * Unneeded blocks (open-work 31 step 68; upstream's StackIR `removeUnneededBlocks`, which its
 * writer applies from -O2 and at -Os / -Oz): a `block` no branch names is written without its
 * `block` and `end`, its instructions in their place. {@link unneededBlocks} names them.
 *
 * Reference: `WebAssembly/binaryen/src/wasm/wasm-stack-opts.cpp`
 *
 * @license Apache-2.0
 */

import {
  type BlockExpr,
  type Expression,
  ExpressionKind,
  type LocalGetExpr,
  type LocalSetExpr,
  typeOf,
} from '../ir/expressions.ts';
import type { WasmFunction } from '../ir/module.ts';
import { requireIndex, type Var } from '../ir/ir.ts';
import { visitChildren, walkExpression } from '../ir/walk.ts';
import { LOCAL_GRAPH_MAX_WORDS, localGraphSummary } from './local-graph.ts';
import { expressionHeight, MAX_NESTING_DEPTH } from '../ir/nesting.ts';

/** How many values a type puts on the stack: `none` and `unreachable` none, a tuple its arity. */
function arity(e: Expression): number {
  const t = typeOf(e) as unknown;
  if (t === 'none' || t === 'unreachable') return 0;
  return Array.isArray(t) ? t.length : 1;
}

/**
 * The `local.set` and `local.get` nodes of `fn` the writer may leave out, in pairs; empty when
 * the function holds a shape this does not handle. An analysis that cannot read the function
 * (an untyped node, an unresolvable branch) THROWS: it is a bug in whatever made the function.
 * 🔧 Every exception was caught and the function written as it was, hiding such bugs as lost
 * size (open-work 52 (c), 2026-10-28).
 */
export function stackOmissions(fn: WasmFunction): Set<Expression> {
  return _omissions(fn);
}

/**
 * The `block`s of `fn` the writer may write without their `block` and `end`: those whose label
 * no branch names (`br`, `br_if`, `br_table`, `br_on_*`, `rethrow`, a `try`'s `delegate`, a
 * `try_table`'s catches), as upstream's StackIR `removeUnneededBlocks` decides — by name, so a
 * block whose name some other label shares is kept. A block with no label is never a target.
 *
 * Its own: a block with entry parameters is kept (upstream's blocks have none), and so is every
 * block of a function with a branch written as a depth, which a block left out would shift (the
 * passes' trees name every target).
 */
export function unneededBlocks(fn: WasmFunction): Set<Expression> {
  const targets = new Set<string>();
  const blocks: BlockExpr[] = [];
  let byDepth = false;
  const use = (v: Var) => {
    if (v.kind === 'name') targets.add(v.name);
    else byDepth = true;
  };
  walkExpression(fn.body, (e) => {
    switch (e.kind) {
      case ExpressionKind.Block:
        if (e.params === undefined) blocks.push(e);
        break;
      case ExpressionKind.Break:
      case ExpressionKind.BrOn:
      case ExpressionKind.Rethrow:
        use(e.target);
        break;
      case ExpressionKind.Switch:
        e.targets.forEach(use);
        use(e.defaultTarget);
        break;
      case ExpressionKind.TryTable:
        for (const c of e.catches) use(c.target);
        break;
      case ExpressionKind.Try:
        if (e.delegate !== undefined) use(e.delegate);
        break;
      default:
        break;
    }
  });
  if (byDepth) return new Set();
  return new Set(blocks.filter((b) => b.label === '' || !targets.has(b.label)));
}

function _omissions(fn: WasmFunction): Set<Expression> {
  // Shapes left alone.
  let unsupported = false;
  // Any such shape anywhere: a worklist, not the host stack (nesting option 2, 2026-11-30:
  // recursing, it held ~2,280 nested calls on Node 22 at -Oz).
  const work: Expression[] = [fn.body];
  while (work.length > 0 && !unsupported) {
    const e = work.pop()!;
    if (
      e.kind === ExpressionKind.Try || e.kind === ExpressionKind.TryTable ||
      ((e.kind === ExpressionKind.Block || e.kind === ExpressionKind.If ||
        e.kind === ExpressionKind.Loop) && e.params !== undefined && e.params.values.length > 0) ||
      Array.isArray(typeOf(e))
    ) unsupported = true;
    else visitChildren(e, (c) => work.push(c));
  }
  if (unsupported) return new Set();

  // Past the bitsets' budget the function is written as it is (nothing is left out).
  const graph = localGraphSummary(fn, LOCAL_GRAPH_MAX_WORDS);
  if (graph === undefined) return new Set();
  const { reads, merged, sole } = graph;
  // Exact: the get reads only this set, and no other read can see the set.
  const exact = (set: Expression, get: Expression): boolean => {
    const r = reads.get(get);
    return r !== undefined && r.count === 1 && r.only === set && !merged.has(set) &&
      sole.get(set) === 1;
  };
  const out = new Set<Expression>();
  for (const [set, get] of _pairs(fn, exact)) {
    out.add(set);
    out.add(get);
  }
  return out;
}

/**
 * Upstream's stack walk, on the tree in the writer's order: the (set, get) pairs where the set's
 * value is on top of the stack when the get would push it, and the pair is exact.
 *
 * 🔧 Exactness is decided AT the get, as upstream decides it, not after the walk: the walk goes on
 * as if each pair it took were left out (the get pushes nothing; the set's value stays). A pair
 * judged afterwards and kept left a later pair, taken on that assumption, reading the wrong value:
 * `set $c … set $d … get $c … get $d` with only (d) exact wrote `get $c` above `$d`'s value, and
 * `get $d`'s consumer took `$c` (open-work 31, step 4 → found at 1.13.0's release check: rust-debug
 * and zig-releasefast -O3 / -Os / -Oz computed wrong results).
 */
function _pairs(
  fn: WasmFunction,
  exact: (set: Expression, get: Expression) => boolean,
): [Expression, Expression][] {
  /** `null` for an actual value; a set node for a value that set could leave on the stack. */
  let values: (LocalSetExpr | null)[] = [];
  const saved: (LocalSetExpr | null)[][] = [];
  const pairs: [Expression, Expression][] = [];
  const localOf = (e: LocalGetExpr | LocalSetExpr) => requireIndex(e.var, 'local index');

  // THE BOUND (see simplify-locals.ts): a pair leaves the set's value where the get stood, and a
  // reader folds the bytes into a tree with it there. Past MAX_NESTING_DEPTH the module could not
  // be read back (`wasm-opt -Oz` of a chain of 20,000 dependent sets wrote one: wasmtk's letter
  // C48), so such a pair is kept as written. `level` is the visited node's level, `open` the sets
  // whose value the walk is in (innermost last), `heights` each candidate's value height as it
  // will stand.
  let level = 0;
  const open: { base: number; height: number }[] = [];
  const heights = new Map<LocalSetExpr, number>();

  const consume = (n: number): void => {
    while (n > 0) {
      // A candidate above the consumed value would be under it: it can never be reached.
      while (values.length > 0 && values[values.length - 1] !== null) values.pop();
      if (values.length === 0) return; // unreachable code: the stack is polymorphic
      values.pop();
      n--;
    }
  };
  const push = (e: Expression): void => {
    if (e.kind === ExpressionKind.LocalGet && values.length > 0) {
      const local = localOf(e);
      for (let j = values.length - 1; j >= 0; j--) {
        const c = values[j];
        if (c === null || c === undefined) break; // an actual value in the way
        if (localOf(c) === local) {
          if (!exact(c, e)) break; // kept: this get pushes its value, as written
          const add = heights.get(c)!;
          if (level + add - 1 > MAX_NESTING_DEPTH) break; // kept: the tree would be too deep
          const enclosing = open[open.length - 1];
          if (enclosing !== undefined) {
            enclosing.height = Math.max(enclosing.height, level - enclosing.base + add);
          }
          pairs.push([c, e]);
          values[j] = null; // the set's value stays on the stack as a plain value
          return;
        }
      }
    }
    for (let k = 0; k < arity(e); k++) values.push(null);
  };
  const begin = (): void => {
    saved.push(values);
    values = [];
  };
  const end = (e: Expression): void => {
    values = saved.pop() ?? [];
    push(e);
  };

  const emitSteps = function* (e: Expression): Generator<Expression, void, void> {
    if (e.kind === ExpressionKind.Region) {
      yield* emitNodeSteps(e);
      return;
    }
    level++;
    const isSet = e.kind === ExpressionKind.LocalSet;
    if (isSet) open.push({ base: level + 1, height: 0 });
    yield* emitNodeSteps(e);
    if (isSet) open.pop();
    level--;
  };
  const emitNodeSteps = function* (e: Expression): Generator<Expression, void, void> {
    switch (e.kind) {
      case ExpressionKind.Pop:
        // 🔧 It emits nothing and its value is on the stack already: counted as pushed here, the
        // consumer took this one, and a set that could stay on the stack stayed over the real one.
        return;
      case ExpressionKind.Region:
        for (const c of e.children) yield c;
        return;
      case ExpressionKind.Block:
        begin();
        for (const c of e.children) yield c;
        end(e);
        return;
      case ExpressionKind.Loop:
        begin();
        yield e.body;
        end(e);
        return;
      case ExpressionKind.If:
        yield e.condition;
        consume(1);
        begin();
        yield e.ifTrue;
        if (e.ifFalse !== null) {
          values = []; // `else`: what the true arm left is gone
          yield e.ifFalse;
        }
        end(e);
        return;
    }
    // An instruction: its operands, then it consumes them, then what it pushes.
    let operands = 0;
    for (const c of childrenOf(e)) {
      yield c;
      operands += arity(c);
    }
    consume(operands);
    if (typeOf(e) === 'unreachable') {
      values = []; // a branch out, a return, a trap: nothing after it is reached from here
      return;
    }
    if (e.kind === ExpressionKind.LocalSet && arity(e.value) === 1) {
      heights.set(e, Math.max(expressionHeight(e.value), open[open.length - 1]!.height));
      values.push(e); // a candidate
      return;
    }
    push(e);
  };
  // Nesting option 2 (2026-11-30): the walk's steps are generators, run by `emitChild` — the
  // recursive twins for the first levels (speed), the steps on their own stack past them.
  let emitDepth = 0;
  const emitChild = (e: Expression): void => {
    if (emitDepth >= RECURSIVE_LEVELS) {
      const steps: Generator<Expression, void, void>[] = [emitSteps(e)];
      while (steps.length > 0) {
        const step = steps[steps.length - 1]!.next();
        if (step.done) steps.pop();
        else steps.push(emitSteps(step.value));
      }
      return;
    }
    emitDepth++;
    try {
      emitRecursive(e);
    } finally {
      emitDepth--;
    }
  };
  // <recursive-twin stack-ir-emit> generated by scripts/nesting/twins.ts — do not edit
  const emitRecursive = (e: Expression): void => {
    if (e.kind === ExpressionKind.Region) {
      emitNodeRecursive(e);
      return;
    }
    level++;
    const isSet = e.kind === ExpressionKind.LocalSet;
    if (isSet) open.push({ base: level + 1, height: 0 });
    emitNodeRecursive(e);
    if (isSet) open.pop();
    level--;
  };
  // </recursive-twin stack-ir-emit>
  // <recursive-twin stack-ir-node> generated by scripts/nesting/twins.ts — do not edit
  const emitNodeRecursive = (e: Expression): void => {
    switch (e.kind) {
      case ExpressionKind.Pop:
        // 🔧 It emits nothing and its value is on the stack already: counted as pushed here, the
        // consumer took this one, and a set that could stay on the stack stayed over the real one.
        return;
      case ExpressionKind.Region:
        for (const c of e.children) emitChild(c);
        return;
      case ExpressionKind.Block:
        begin();
        for (const c of e.children) emitChild(c);
        end(e);
        return;
      case ExpressionKind.Loop:
        begin();
        emitChild(e.body);
        end(e);
        return;
      case ExpressionKind.If:
        emitChild(e.condition);
        consume(1);
        begin();
        emitChild(e.ifTrue);
        if (e.ifFalse !== null) {
          values = []; // `else`: what the true arm left is gone
          emitChild(e.ifFalse);
        }
        end(e);
        return;
    }
    // An instruction: its operands, then it consumes them, then what it pushes.
    let operands = 0;
    for (const c of childrenOf(e)) {
      emitChild(c);
      operands += arity(c);
    }
    consume(operands);
    if (typeOf(e) === 'unreachable') {
      values = []; // a branch out, a return, a trap: nothing after it is reached from here
      return;
    }
    if (e.kind === ExpressionKind.LocalSet && arity(e.value) === 1) {
      heights.set(e, Math.max(expressionHeight(e.value), open[open.length - 1]!.height));
      values.push(e); // a candidate
      return;
    }
    push(e);
  };
  // </recursive-twin stack-ir-node>
  emitChild(fn.body);
  return pairs;
}

/** Levels the recursive twins walk before the steps take over. */
const RECURSIVE_LEVELS = 200;

/** A node's direct children, in `visitChildren`' order. */
function childrenOf(e: Expression): Expression[] {
  const kids: Expression[] = [];
  visitChildren(e, (c) => kids.push(c));
  return kids;
}
