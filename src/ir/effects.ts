// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/ir/effects.h, src/ir/effects.cpp
// Copyright 2017, 2024 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module ir/effects
 *
 * What an expression does besides computing its value, and whether two pieces
 * of code may change places. Open-work 2, step 3 — the analysis the cleanup
 * passes share, as upstream's `ir/effects.h` is shared.
 *
 * **Fail-safe by construction:** a kind this file does not name is
 * {@link Effects.unknown}, which conflicts with everything. A new kind is
 * therefore never reordered until someone classifies it here; the mistake that
 * cannot happen is the silent one.
 *
 * Two traps never change places either: the trap a module reports (its kind
 * and message) is behaviour, which the behaviour gates compare.
 */

import { type Expression, ExpressionKind, labelName } from './expressions.ts';
import { visitChildren, walkExpression } from './walk.ts';
import { anyOpcodeName } from '../core/opcode.ts';
import type { Var } from './ir.ts';

/** What an expression does, other than yield its value. */
export interface Effects {
  /** Locals read / written, by index. */
  localsRead: Set<number>;
  localsWritten: Set<number>;
  /**
   * Globals read / written, by reference as written: `#3` for an index, the
   * name (`$g`) for a name — passes see globals by NAME where the module has
   * them. An index and a name are never proved different globals.
   */
  globalsRead: Set<string>;
  globalsWritten: Set<string>;
  readsMemory: boolean;
  writesMemory: boolean;
  readsTable: boolean;
  writesTable: boolean;
  /** GC heap: struct / array fields. */
  readsHeap: boolean;
  writesHeap: boolean;
  /** A call: may read and write any global state, trap, and throw. */
  calls: boolean;
  /** May trap. */
  trap: boolean;
  /**
   * May trap with a kind OTHER than "out of bounds memory access" (open-work 31): a trap's kind
   * is observable (wasmtk's runner checks it), so two traps of possibly different kinds never
   * change places — but two plain memory accesses report the same kind whichever traps first.
   */
  trapsOtherwise: boolean;
  /** May transfer control: a branch, return, throw, or a loop (which may not end). */
  branches: boolean;
  /** Holds a `pop`, which must stay first in its catch. */
  pop: boolean;
  /**
   * Holds an instruction of several results: it may leave all but the last for a `pop` outside, so
   * it may not go. Not that it may not move, as a `pop`: read so, the corpus grew 1,268 bytes.
   */
  leaves: boolean;
  /** A kind not classified here: conflicts with everything. */
  unknown: boolean;
}

export function noEffects(): Effects {
  return {
    localsRead: new Set(),
    localsWritten: new Set(),
    globalsRead: new Set(),
    globalsWritten: new Set(),
    readsMemory: false,
    writesMemory: false,
    readsTable: false,
    writesTable: false,
    readsHeap: false,
    writesHeap: false,
    calls: false,
    trap: false,
    trapsOtherwise: false,
    branches: false,
    pop: false,
    leaves: false,
    unknown: false,
  };
}

const _INT_DIVISION = /^i(32|64)\.(div|rem)_[su]$/;
const _TRAPPING_TRUNC = /^i(32|64)\.trunc_f(32|64)_[su]$/;

const _globalKey = (v: Var): string => (v.kind === 'index' ? `#${v.value}` : v.name);
function _globalRead(e: Effects, v: Var): void {
  e.globalsRead.add(_globalKey(v));
}
function _globalWrite(e: Effects, v: Var): void {
  e.globalsWritten.add(_globalKey(v));
}
function _localIndex(v: Var): number {
  if (v.kind !== 'index') throw new Error('effects: a local by name — passes see indices');
  return v.value;
}

/**
 * The effects of `expr` ITSELF, not of its children: what a walk in
 * evaluation order meets at this node, after its operands.
 */
export function shallowEffects(expr: Expression): Effects {
  const e = noEffects();
  switch (expr.kind) {
    case ExpressionKind.Nop:
    case ExpressionKind.Block:
    case ExpressionKind.Region:
    case ExpressionKind.If:
    case ExpressionKind.Const:
    case ExpressionKind.Select:
    case ExpressionKind.Drop:
    case ExpressionKind.RefNull:
    case ExpressionKind.RefIsNull:
    case ExpressionKind.RefFunc:
    case ExpressionKind.RefEq:
    case ExpressionKind.RefI31:
    case ExpressionKind.RefTest:
    case ExpressionKind.AnyConvertExtern:
    case ExpressionKind.ExternConvertAny:
    case ExpressionKind.ArrayNewFixed:
    case ExpressionKind.SIMDExtract:
    case ExpressionKind.SIMDReplace:
    case ExpressionKind.SIMDShuffle:
    case ExpressionKind.SIMDTernary:
      break;
    case ExpressionKind.Unary:
      if (_TRAPPING_TRUNC.test(anyOpcodeName(expr.opcode))) e.trap = true;
      break;
    case ExpressionKind.Binary:
      if (_INT_DIVISION.test(anyOpcodeName(expr.opcode))) e.trap = true;
      break;
    case ExpressionKind.LocalGet:
      e.localsRead.add(_localIndex(expr.var));
      break;
    case ExpressionKind.LocalSet:
    case ExpressionKind.LocalTee:
      e.localsWritten.add(_localIndex(expr.var));
      break;
    case ExpressionKind.GlobalGet:
      _globalRead(e, expr.var);
      break;
    case ExpressionKind.GlobalSet:
      _globalWrite(e, expr.var);
      break;
    case ExpressionKind.Load:
    case ExpressionKind.SIMDLoad:
      e.readsMemory = e.trap = true;
      break;
    case ExpressionKind.Store:
      e.writesMemory = e.trap = true;
      break;
    case ExpressionKind.SIMDLoadStoreLane:
      e.readsMemory = e.writesMemory = e.trap = true;
      break;
    case ExpressionKind.MemorySize:
      e.readsMemory = true;
      break;
    case ExpressionKind.MemoryGrow:
      e.readsMemory = e.writesMemory = true;
      break;
    case ExpressionKind.MemoryCopy:
    case ExpressionKind.MemoryFill:
    case ExpressionKind.MemoryInit:
      e.readsMemory = e.writesMemory = e.trap = true;
      break;
    case ExpressionKind.DataDrop:
      e.writesMemory = true;
      break;
    case ExpressionKind.AtomicLoad:
    case ExpressionKind.AtomicStore:
    case ExpressionKind.AtomicRMW:
    case ExpressionKind.AtomicCmpxchg:
    case ExpressionKind.AtomicWait:
    case ExpressionKind.AtomicNotify:
    case ExpressionKind.AtomicFence:
      // Ordering with every other memory access is their meaning.
      e.readsMemory = e.writesMemory = e.trap = true;
      break;
    case ExpressionKind.Call:
      e.calls = true;
      break;
    case ExpressionKind.CallIndirect:
      e.calls = e.trap = e.readsTable = true;
      break;
    case ExpressionKind.CallRef:
      e.calls = e.trap = true;
      break;
    case ExpressionKind.TableGet:
    case ExpressionKind.TableSize:
      e.readsTable = true;
      e.trap = expr.kind === ExpressionKind.TableGet;
      break;
    case ExpressionKind.TableSet:
    case ExpressionKind.TableFill:
    case ExpressionKind.TableCopy:
    case ExpressionKind.TableInit:
      e.readsTable = e.writesTable = e.trap = true;
      break;
    case ExpressionKind.TableGrow:
    case ExpressionKind.ElemDrop:
      e.readsTable = e.writesTable = true;
      break;
    case ExpressionKind.Unreachable:
      e.trap = true;
      break;
    case ExpressionKind.RefAs:
    case ExpressionKind.RefCast:
    case ExpressionKind.RefGetDesc:
    case ExpressionKind.I31Get:
    case ExpressionKind.ArrayLen:
    case ExpressionKind.ArrayNew:
      e.trap = true;
      break;
    case ExpressionKind.ArrayNewData:
      e.trap = e.readsMemory = true;
      break;
    case ExpressionKind.StructNew:
      // `struct.new_desc` / `struct.new_default_desc` (custom descriptors) TRAP on a null
      // descriptor. Upstream asks whether the descriptor's type is nullable; this keeps the trap for
      // every descriptor operand, which only costs a removal that was safe.
      if (expr.desc !== undefined) e.trap = true;
      break;
    case ExpressionKind.ArrayNewElem:
      e.trap = e.readsTable = true;
      break;
    case ExpressionKind.StructGet:
    case ExpressionKind.ArrayGet:
      e.readsHeap = e.trap = true;
      break;
    case ExpressionKind.StructSet:
    case ExpressionKind.ArraySet:
    case ExpressionKind.ArrayFill:
    case ExpressionKind.ArrayCopy:
      e.readsHeap = e.writesHeap = e.trap = true;
      break;
    case ExpressionKind.ArrayInitData:
      e.writesHeap = e.readsMemory = e.trap = true;
      break;
    case ExpressionKind.ArrayInitElem:
      e.writesHeap = e.readsTable = e.trap = true;
      break;
    case ExpressionKind.Break:
    case ExpressionKind.Switch:
    case ExpressionKind.Return:
    case ExpressionKind.BrOn:
    case ExpressionKind.Loop:
    case ExpressionKind.Try:
    case ExpressionKind.TryTable:
      e.branches = true;
      break;
    case ExpressionKind.Throw:
    case ExpressionKind.Rethrow:
      e.branches = true;
      break;
    case ExpressionKind.ThrowRef:
      e.branches = e.trap = true;
      break;
    case ExpressionKind.Pop:
      e.pop = true;
      break;
    default:
      e.unknown = true;
  }
  // 🔧 Not said, Precompute dropped a `select`'s unused operand, `(call $pair …)`, and the value the
  // operand it kept was to take went with it (the 4.3.0 review).
  if (Array.isArray(expr.type)) e.leaves = true;
  if (e.trap && !_OUT_OF_BOUNDS_ONLY.has(expr.kind)) e.trapsOtherwise = true;
  return e;
}

/** The instructions whose only trap is "out of bounds memory access" (atomics also trap unaligned). */
const _OUT_OF_BOUNDS_ONLY = new Set<string>([
  ExpressionKind.Load,
  ExpressionKind.Store,
  ExpressionKind.SIMDLoad,
  ExpressionKind.SIMDLoadStoreLane,
]);

/** Adds `b` into `a`. */
export function mergeEffects(a: Effects, b: Effects): Effects {
  for (const i of b.localsRead) a.localsRead.add(i);
  for (const i of b.localsWritten) a.localsWritten.add(i);
  for (const i of b.globalsRead) a.globalsRead.add(i);
  for (const i of b.globalsWritten) a.globalsWritten.add(i);
  a.readsMemory ||= b.readsMemory;
  a.writesMemory ||= b.writesMemory;
  a.readsTable ||= b.readsTable;
  a.writesTable ||= b.writesTable;
  a.readsHeap ||= b.readsHeap;
  a.writesHeap ||= b.writesHeap;
  a.calls ||= b.calls;
  a.trap ||= b.trap;
  a.trapsOtherwise ||= b.trapsOtherwise;
  a.branches ||= b.branches;
  a.pop ||= b.pop;
  a.leaves ||= b.leaves;
  a.unknown ||= b.unknown;
  return a;
}

/**
 * Which locals a handler of the function may read after a throw: none (`false`, no `try` about),
 * any (`true`), or these. See {@link invalidates}.
 */
export type Caught = boolean | ReadonlySet<number>;

/** Whether code with effects `e` writes a local that a handler may read. */
export function writesCaught(e: Effects, caught: Caught): boolean {
  return typeof caught === 'boolean'
    ? caught && e.localsWritten.size > 0
    : _meets(e.localsWritten, caught);
}

/** Whether `expr` holds a `try` or a `try_table`: see `caught` in {@link invalidates}. */
export function hasTry(expr: Expression): boolean {
  let found = false;
  walkExpression(expr, (e) => {
    if (e.kind === ExpressionKind.Try || e.kind === ExpressionKind.TryTable) found = true;
  });
  return found;
}

/** The effects of `expr` and everything under it. */
export function deepEffects(expr: Expression): Effects {
  // Every node's own effects, merged in the recursion's pre-order — so each set fills in the
  // order it did — through `walkExpression`, deep-safe (nesting option 2, 2026-11-30: recursing,
  // it held ~890 nested calls on Node 22 at -O2).
  let e: Effects | undefined;
  walkExpression(expr, (n) => {
    if (e === undefined) e = shallowEffects(n);
    else mergeEffects(e, shallowEffects(n));
  });
  return e!;
}

/** Touches state a call may read or write. */
function _touchesGlobalState(e: Effects): boolean {
  return e.readsMemory || e.writesMemory || e.readsTable || e.writesTable || e.readsHeap ||
    e.writesHeap || e.globalsRead.size > 0 || e.globalsWritten.size > 0;
}

/** An effect visible after a trap ends the instance's run — so not a local write. */
function _observable(e: Effects): boolean {
  return e.writesMemory || e.writesTable || e.writesHeap || e.globalsWritten.size > 0 ||
    e.calls || e.branches;
}

/** Anything at all beyond computing a value. */
export function hasSideEffects(e: Effects): boolean {
  return _observable(e) || e.trap || e.localsWritten.size > 0 || e.unknown || e.pop || e.leaves;
}

const _meets = (a: ReadonlySet<number>, b: ReadonlySet<number>) => {
  for (const x of a) if (b.has(x)) return true;
  return false;
};

function _writesConflict(a: Effects, b: Effects): boolean {
  if (_meets(a.localsWritten, b.localsRead) || _meets(a.localsWritten, b.localsWritten)) {
    return true;
  }
  for (const w of a.globalsWritten) {
    for (const r of [...b.globalsRead, ...b.globalsWritten]) {
      // The same reference — or one by index and one by name, never proved apart.
      if (r === w || r.startsWith('#') !== w.startsWith('#')) return true;
    }
  }
  if (a.writesMemory && (b.readsMemory || b.writesMemory)) return true;
  if (a.writesTable && (b.readsTable || b.writesTable)) return true;
  if (a.writesHeap && (b.readsHeap || b.writesHeap)) return true;
  return false;
}

/**
 * True when code with effects `writer`, run between two evaluations of code
 * with effects `reader`, may change what the second evaluation computes: it
 * writes something the reader reads, or calls (which may write any state but
 * locals), or is unclassified. What it does NOT ask: traps and branches — they
 * stop the second evaluation from happening, not change its result. LocalCSE's
 * question: may the second evaluation reuse the first's value?
 */
export function writesWhatItReads(writer: Effects, reader: Effects): boolean {
  if (writer.unknown || reader.unknown) return true;
  if (writer.calls && _touchesGlobalState(reader)) return true;
  if (_meets(writer.localsWritten, reader.localsRead)) return true;
  for (const w of writer.globalsWritten) {
    for (const r of reader.globalsRead) {
      if (r === w || r.startsWith('#') !== w.startsWith('#')) return true;
    }
  }
  if (writer.writesMemory && reader.readsMemory) return true;
  if (writer.writesTable && reader.readsTable) return true;
  if (writer.writesHeap && reader.readsHeap) return true;
  return false;
}

/**
 * True when code with effects `a` and code with effects `b` may NOT change
 * places: some order of the two is observable.
 *
 * `caught`: a `try` of the same function may catch what they throw ({@link hasTry}). 🔧 A call may
 * throw, and the handler then reads the locals as they stood at the call: a write to a local moved
 * across it is seen, or missed (the release review of 4.3.0: `f(1)` gave 2 for 1 at every level).
 * Outside every `try` a throw leaves the function and its locals with it. Every caller says which,
 * so that none forgets to ask. A set of locals: only those may still be read once a handler has
 * been entered (`handlerLocals`, passes/cfg.ts), so a write to any other goes unseen.
 */
export function invalidates(a: Effects, b: Effects, caught: Caught): boolean {
  if (a.unknown || b.unknown) return true;
  if (a.pop || b.pop) return true;
  if ((a.calls && writesCaught(b, caught)) || (b.calls && writesCaught(a, caught))) return true;
  if ((a.branches && hasSideEffects(b)) || (b.branches && hasSideEffects(a))) return true;
  if (
    (a.calls && (b.calls || b.trap || _touchesGlobalState(b))) ||
    (b.calls && (a.trap || _touchesGlobalState(a)))
  ) return true;
  if (_writesConflict(a, b) || _writesConflict(b, a)) return true;
  // A trap moved past an observable effect would show it, or hide it; two
  // traps may report different kinds — unless both can only be out of bounds
  // memory accesses, which report the same one (open-work 31; upstream lets
  // any two implicit traps change places).
  const twoKinds = a.trap && b.trap && (a.trapsOtherwise || b.trapsOtherwise);
  if ((a.trap && _observable(b)) || (b.trap && _observable(a)) || twoKinds) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Upstream's transfers of control (open-work 63, steps 64–65: CodePushing, DAE)
// ---------------------------------------------------------------------------

/** Post-order: each node after its children, in evaluation order. Iterative. */
export function postorder(root: Expression, visit: (e: Expression) => void): void {
  const stack: { e: Expression; done: boolean }[] = [{ e: root, done: false }];
  const kids: Expression[] = [];
  while (stack.length > 0) {
    const top = stack.pop()!;
    if (top.done) {
      visit(top.e);
      continue;
    }
    stack.push({ e: top.e, done: true });
    kids.length = 0;
    visitChildren(top.e, (c) => kids.push(c));
    for (let i = kids.length - 1; i >= 0; i--) stack.push({ e: kids[i]!, done: false });
  }
}

/**
 * Upstream's `hasUnremovableSideEffects` of a value (traps may happen): any side effect, a
 * transfer of control out of it, or a loop that may not end (`mayNotReturn`).
 */
export function hasUnremovableSideEffects(value: Expression): boolean {
  const effects = deepEffects(value);
  if (effects.branches) effects.branches = transfersControlFlow(value) || mayNotReturn(value);
  return hasSideEffects(effects);
}

/** A loop that a branch inside it goes back to (upstream's `mayNotReturn`). */
export function mayNotReturn(root: Expression): boolean {
  let found = false;
  postorder(root, (e) => {
    if (!found && e.kind === ExpressionKind.Loop && e.label !== '') {
      const label = e.label;
      found = branchesTo(e, label);
    }
  });
  return found;
}

function branchesTo(root: Expression, label: string): boolean {
  let found = false;
  postorder(root, (x) => {
    if (found) return;
    if (
      (x.kind === ExpressionKind.Break || x.kind === ExpressionKind.BrOn) &&
      labelName(x.target) === label
    ) {
      found = true;
    } else if (x.kind === ExpressionKind.Switch) {
      found = x.targets.some((t) => labelName(t) === label) || labelName(x.defaultTarget) === label;
    }
  });
  return found;
}

/**
 * Upstream's `transfersControlFlow`: a branch to a label not defined around it within `root`, a
 * `return` or return call, a throw not inside the body of a `try` / `try_table` with a
 * `catch_all` within `root`, a `delegate` to a label outside it.
 */
export function transfersControlFlow(root: Expression): boolean {
  const scope = new Map<string, number>();
  const open = (label: string) => {
    if (label !== '') scope.set(label, (scope.get(label) ?? 0) + 1);
  };
  const close = (label: string) => {
    if (label !== '') scope.set(label, scope.get(label)! - 1);
  };
  const outside = (label: string) => (scope.get(label) ?? 0) === 0;
  type Task = { e: Expression; caught: number } | { close: string };
  const stack: Task[] = [{ e: root, caught: 0 }];
  while (stack.length > 0) {
    const t = stack.pop()!;
    if ('close' in t) {
      close(t.close);
      continue;
    }
    const { e, caught } = t;
    switch (e.kind) {
      case ExpressionKind.Return:
        return true;
      case ExpressionKind.Call:
      case ExpressionKind.CallIndirect:
      case ExpressionKind.CallRef:
        if (e.isReturn === true) return true;
        break;
      case ExpressionKind.Break:
      case ExpressionKind.BrOn:
        if (outside(labelName(e.target))) return true;
        break;
      case ExpressionKind.Switch:
        if (e.targets.some((l) => outside(labelName(l))) || outside(labelName(e.defaultTarget))) {
          return true;
        }
        break;
      case ExpressionKind.Throw:
      case ExpressionKind.ThrowRef:
      case ExpressionKind.Rethrow:
        if (caught === 0) return true;
        break;
      case ExpressionKind.Try: {
        if (e.delegate !== undefined && outside(labelName(e.delegate))) return true;
        const all = e.catches.some((c) => c.tag === undefined);
        open(e.label);
        stack.push({ close: e.label });
        // Catch bodies run outside the try's own catching.
        for (let k = e.catches.length - 1; k >= 0; k--) {
          stack.push({ e: e.catches[k]!.body, caught });
        }
        stack.push({ e: e.body, caught: caught + (all ? 1 : 0) });
        continue;
      }
      case ExpressionKind.TryTable: {
        for (const c of e.catches) if (outside(labelName(c.target))) return true;
        const all = e.catches.some((c) => c.tag === undefined);
        open(e.label);
        stack.push({ close: e.label });
        stack.push({ e: e.body, caught: caught + (all ? 1 : 0) });
        continue;
      }
      default:
        break;
    }
    if (
      e.kind === ExpressionKind.Block || e.kind === ExpressionKind.Loop ||
      e.kind === ExpressionKind.If
    ) {
      open(e.label);
      stack.push({ close: e.label });
    }
    const kids: Expression[] = [];
    visitChildren(e, (c) => kids.push(c));
    for (let k = kids.length - 1; k >= 0; k--) stack.push({ e: kids[k]!, caught });
  }
  return false;
}
