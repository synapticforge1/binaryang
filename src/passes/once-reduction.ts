// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/passes/OnceReduction.cpp
// Copyright 2021 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module passes/once-reduction
 *
 * OnceReduction (open-work 63, group 1, step 63; upstream's `once-reduction`): a "once" function
 * is guarded by a global so that its work runs one time,
 *
 *   (func $foo (if (global.get $foo$once) (then (return))) (global.set $foo$once (i32.const 1)) …)
 *
 * and when that global is only ever written with a positive constant and read nowhere else, a
 * call to `$foo` (or a write of the global) where the global is certainly written already, in the
 * same basic block before it or in a block that dominates it, is removed. What a function
 * certainly writes on entry (its entry block) is known to its callers, round after round while
 * that grows. Last, a once function with nothing after its guard loses its body, and one whose
 * only work is to call another once function loses its guard (unless that one lost its own: two
 * calling each other would loop).
 *
 * Upstream's, kept: the pattern exactly (the guard first in the body, the arm a bare `return`, no
 * else; the set right after it, of the same global, reached); integer globals, not imported, not
 * exported; a write of anything but a positive constant (signed) disqualifies the global, as does
 * any other read of it in a function; functions without parameters or results; upstream's CFG
 * (`cfg-walker.ts`) and dominator tree (`wto.ts`). A removed node becomes a `nop`, as upstream's
 * `ExpressionManipulator::nop`.
 *
 * Not here: `@binaryen.idempotent` functions (upstream treats them as once with a made-up global);
 * this IR carries no such annotation. And a `return_call` to a once function is never removed:
 * upstream's would be made a `nop`, so the code after it, which never ran, would run
 * (reported as WebAssembly/binaryen#9540).
 *
 * Upstream runs it in the global pre-passes from -O2, after memory-packing; so does this.
 *
 * Reference: `WebAssembly/binaryen/src/passes/OnceReduction.cpp`
 *
 * @license Apache-2.0
 */

import { ExternalKind } from '../core/binary.ts';
import { type Expression, ExpressionKind, makeNop, type RegionExpr } from '../ir/expressions.ts';
import type { Var } from '../ir/ir.ts';
import type { WasmFunction, WasmModule } from '../ir/module.ts';
import { Unreachable, ValType } from '../ir/types.ts';
import { mapExpression, walkExpression } from '../ir/walk.ts';
import { type CFGBlock, walkCFG } from './cfg-walker.ts';
import { type Pass, type PassOptions, registerPass } from './pass.ts';
import { domTree, NO_INDEX } from './wto.ts';

/**
 * Marks a node to become a `nop`: set in place, carried by the copies `mapExpression` makes of a
 * node on its way up (it copies a node even when its children are unchanged, so a node's identity
 * does not survive the map).
 */
const NOP = Symbol('once-reduction nop');
type Marked = Expression & { [NOP]?: true };

function nopMarked(body: RegionExpr): RegionExpr {
  return mapExpression(body, (e) => ((e as Marked)[NOP] === true ? makeNop() : e)) as RegionExpr;
}

/** Removes calls to "once" functions where they certainly ran already. */
export class OnceReductionPass implements Pass {
  readonly name = 'OnceReduction';
  readonly description = 'Remove calls to run-once functions where they certainly ran already.';
  readonly requiresNonNullableLocalFixups = false;

  run(module: WasmModule, _options: PassOptions): void {
    // Which globals may be "once": integer, defined, not exported, written only with positive
    // constants, read only in a once function's guard.
    const onceGlobals = new Map<string, boolean>();
    for (const imp of module.imports) {
      if (imp.kind === ExternalKind.Global) onceGlobals.set(imp.global.name, false);
    }
    for (const g of module.globals) onceGlobals.set(g.name, isInteger(g.type));
    for (const exp of module.exports) {
      if (exp.kind === ExternalKind.Global) onceGlobals.set(varName(exp.var), false);
    }
    // Each function's guard global, when it is a once function.
    const onceFuncGlobals = new Map<string, string>();

    for (const fn of module.functions) {
      const reads = new Map<string, number>();
      walkExpression(fn.body, (e) => {
        if (e.kind === ExpressionKind.GlobalGet) {
          const n = varName(e.var);
          reads.set(n, (reads.get(n) ?? 0) + 1);
        } else if (e.kind === ExpressionKind.GlobalSet) {
          // An unreachable set, or one of a type that is not an integer, does not matter.
          if (!isInteger(e.value.type)) return;
          if (!isPositiveConst(e.value)) onceGlobals.set(varName(e.var), false);
        }
      });
      if (fn.sig.params.length === 0 && fn.sig.results.length === 0) {
        const global = getOnceGlobal(fn);
        if (global !== undefined) {
          // Once as far as this function shows; others may yet show the global is not.
          onceFuncGlobals.set(fn.name, global);
          reads.set(global, reads.get(global)! - 1);
        }
      }
      for (const [global, count] of reads) if (count > 0) onceGlobals.set(global, false);
    }
    // A function is once only if its global is.
    for (const [fn, global] of onceFuncGlobals) {
      if (onceGlobals.get(global) !== true) onceFuncGlobals.delete(fn);
    }
    if (onceFuncGlobals.size === 0) return;

    // The once globals each function certainly writes, its own included.
    const setInFuncs = new Map<string, Set<string>>();
    let known = 0;
    for (const fn of module.functions) {
      const global = onceFuncGlobals.get(fn.name);
      setInFuncs.set(fn.name, new Set(global === undefined ? [] : [global]));
    }
    // To the fixed point, as upstream, but callees first, and again only the callers of a function
    // that learned something. 🔧 Every function was done again each round, one round per call of
    // the longest chain: 4,000 functions took 27 s (the 4.3.0 review).
    const { order, callers } = calleesFirst(module);
    const waiting = new Set(order);
    for (const fn of waiting) {
      waiting.delete(fn);
      const before = setInFuncs.get(fn.name)!;
      const now = optimizeFunction(fn, onceGlobals, onceFuncGlobals, setInFuncs);
      // Past the bound nothing more is learned: a set may always say less.
      if (now.size <= before.size || known + now.size - before.size > MAX_KNOWN_WRITES) continue;
      known += now.size - before.size;
      setInFuncs.set(fn.name, now);
      // Added last, and reached by this same loop.
      for (const caller of callers.get(fn.name) ?? []) waiting.add(caller);
    }

    optimizeOnceBodies(module, onceFuncGlobals);
  }
}

registerPass(OnceReductionPass);

/** The most entries the sets of globals each function writes may hold together. */
const MAX_KNOWN_WRITES = 1 << 21;

/** The module's functions, a callee before its callers where no cycle forbids it, and who calls whom. */
function calleesFirst(
  module: WasmModule,
): { order: WasmFunction[]; callers: Map<string, Set<WasmFunction>> } {
  const byName = new Map(module.functions.map((fn) => [fn.name, fn] as const));
  const callers = new Map<string, Set<WasmFunction>>();
  const callees = new Map<WasmFunction, WasmFunction[]>();
  for (const fn of module.functions) {
    const called = new Set<WasmFunction>();
    walkExpression(fn.body, (e) => {
      if (e.kind !== ExpressionKind.Call) return;
      const callee = byName.get(varName(e.func));
      if (callee !== undefined) called.add(callee);
    });
    callees.set(fn, [...called]);
    for (const { name } of called) {
      const of = callers.get(name);
      if (of === undefined) callers.set(name, new Set([fn]));
      else of.add(fn);
    }
  }
  const order: WasmFunction[] = [];
  const seen = new Set<WasmFunction>();
  for (const root of module.functions) {
    if (seen.has(root)) continue;
    seen.add(root);
    const path = [{ fn: root, next: 0 }];
    while (path.length > 0) {
      const at = path[path.length - 1]!;
      const callee = callees.get(at.fn)![at.next++];
      if (callee === undefined) {
        order.push(at.fn);
        path.pop();
      } else if (!seen.has(callee)) {
        seen.add(callee);
        path.push({ fn: callee, next: 0 });
      }
    }
  }
  return { order, callers };
}

/** Upstream's `getOnceGlobal`: the global of a body in the once pattern. */
function getOnceGlobal(fn: WasmFunction): string | undefined {
  const list = bodyList(fn);
  if (list === undefined || list.length < 2) return undefined;
  const iff = list[0]!;
  if (iff.kind !== ExpressionKind.If || iff.ifFalse !== null) return undefined;
  const get = iff.condition;
  if (get.kind !== ExpressionKind.GlobalGet) return undefined;
  const arm = iff.ifTrue.children;
  if (arm.length !== 1 || arm[0]!.kind !== ExpressionKind.Return || arm[0]!.values.length !== 0) {
    return undefined;
  }
  const set = list[1]!;
  // The set must write: an unreachable one does not, and the function could run again.
  if (
    set.kind !== ExpressionKind.GlobalSet || varName(set.var) !== varName(get.var) ||
    set.value.type === Unreachable
  ) return undefined;
  return varName(get.var);
}

/**
 * The statements of a body, as upstream's `Block` list: the body's own, or those of the one
 * block that is the whole body (binaryen's reader makes such a body that block). Undefined when
 * the body is a single other instruction (upstream's body is then no block).
 */
function bodyList(fn: WasmFunction): readonly Expression[] | undefined {
  const top = fn.body.children;
  if (top.length === 1) return top[0]!.kind === ExpressionKind.Block ? top[0]!.children : undefined;
  return top;
}

/**
 * Upstream's `Optimizer` on one function: removes what is certainly done already, and returns the
 * once globals its entry block certainly writes.
 */
function optimizeFunction(
  fn: WasmFunction,
  onceGlobals: ReadonlyMap<string, boolean>,
  onceFuncGlobals: ReadonlyMap<string, string>,
  setInFuncs: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  type Info = { exprs: Expression[] };
  const cfg = walkCFG<Info>(fn.body, {
    contents: () => ({ exprs: [] }),
    visit: (e: Expression, b: CFGBlock<Info> | null) => {
      if (b !== null && (e.kind === ExpressionKind.GlobalSet || e.kind === ExpressionKind.Call)) {
        b.contents.exprs.push(e);
      }
    },
  }, { bodyLabel: fn.bodyFrameLabel });
  const blocks = cfg.blocks;
  if (blocks.length === 0) return new Set();
  const iDoms = domTree(blocks);
  const written: Set<string>[] = blocks.map(() => new Set());
  let removed = false;
  for (let i = 0; i < blocks.length; i++) {
    const parent = iDoms[i]!;
    // The entry, or an unreachable block (left to DCE).
    if (parent === NO_INDEX) {
      if (i > 0) continue;
    } else {
      written[i] = new Set(written[parent]);
    }
    const here = written[i]!;
    const once = (global: string, e: Expression): void => {
      if (here.has(global)) {
        (e as Marked)[NOP] = true;
        removed = true;
      } else here.add(global);
    };
    for (const e of blocks[i]!.contents.exprs) {
      if (e.kind === ExpressionKind.GlobalSet) {
        const global = varName(e.var);
        if (onceGlobals.get(global) === true) once(global, e);
      } else if (e.kind === ExpressionKind.Call) {
        const target = varName(e.func);
        const global = onceFuncGlobals.get(target);
        if (global !== undefined && e.isReturn !== true) {
          once(global, e);
          continue;
        }
        for (const g of setInFuncs.get(target) ?? []) here.add(g);
      }
    }
  }
  if (removed) fn.body = nopMarked(fn.body);
  return written[0]!;
}

/** Upstream's `optimizeOnceBodies`: a once function's own body, when its payload is trivial. */
function optimizeOnceBodies(
  module: WasmModule,
  onceFuncGlobals: ReadonlyMap<string, string>,
): void {
  // The once functions whose guard was removed: one calling such a one keeps its own.
  const removedExitLogic = new Set<string>();
  for (const fn of module.functions) {
    if (!onceFuncGlobals.has(fn.name)) continue;
    const list = bodyList(fn)!;
    if (list.length === 2) {
      // Nothing after the guard: nothing observable to keep.
      fn.body = { ...fn.body, children: [makeNop()], type: fn.body.type } as RegionExpr;
      continue;
    }
    if (list.length !== 3) continue;
    const payload = list[2]!;
    if (payload.kind !== ExpressionKind.Call || !onceFuncGlobals.has(varName(payload.func))) {
      continue;
    }
    // 🔧 Itself, by a tail call (a plain one is gone already): the guard is what ends it.
    if (varName(payload.func) === fn.name) continue;
    // Its only work is another once function, which has its own guard: one guard is enough.
    if (removedExitLogic.has(varName(payload.func))) continue;
    (list[0] as Marked)[NOP] = true;
    (list[1] as Marked)[NOP] = true;
    fn.body = nopMarked(fn.body);
    removedExitLogic.add(fn.name);
  }
}

function isInteger(t: unknown): boolean {
  return t === ValType.I32 || t === ValType.I64;
}

/** A constant above zero, read signed, as upstream's `getInteger() > 0`. */
function isPositiveConst(e: Expression): boolean {
  if (e.kind !== ExpressionKind.Const) return false;
  const v = e.value;
  if (v.type === ValType.I32) return ((v.value as number) | 0) > 0;
  if (v.type === ValType.I64) return BigInt.asIntN(64, v.value as bigint) > 0n;
  return false;
}

function varName(v: Var): string {
  if (v.kind !== 'name') throw new Error('once-reduction: a reference by index');
  return v.name;
}
