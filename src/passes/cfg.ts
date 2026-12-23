// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/cfg/cfg-traversal.h, src/cfg/liveness-traversal.h
// Copyright 2016, 2017 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/cfg
 *
 * Control-flow graph construction + backward-flow liveness over the
 * binaryen-ts IR. Used by passes that need precise interference information,
 * principally {@link CoalesceLocalsPass}.
 *
 * The CFG models structured wasm control flow at the granularity of a
 * "basic block": a sequence of liveness-relevant actions (`local.get` /
 * `local.set` / `local.tee`) with single-entry / single-exit semantics.
 * Branches, returns, and unreachable terminate a block; if / loop / block
 * introduce edges between blocks; named loop labels carry a back-edge from
 * any `br` inside the body to the loop entry.
 *
 * Backward worklist liveness then computes, for each block:
 * - `start` — locals live on entry (live-in)
 * - `end`   — locals live on exit (live-out)
 *
 * The interference computation in CoalesceLocals walks each block forward
 * tracking `live`: at each effective `local.set`, all currently live locals
 * other than the one being written interfere with it.
 *
 * **Scope notes**:
 * - MVP + tail-call control flow is modelled precisely.
 * - Exception handling: a `try` pushes its catch entries onto a handler stack
 *   while its BODY is visited. Throwing instructions inside the body —
 *   `throw` / `throw_ref` / `rethrow`, and `call` / `call_indirect` — add an
 *   exceptional edge to those catch entries (all enclosing scopes, conservative)
 *   so the handler's live-in reaches the exact throw point. A throwing `call`
 *   also splits the block, so a wrapping `local.set` lands after the exceptional
 *   edge and its kill of the old value can't strip a local that is live on the
 *   handler path (e.g. `let r=-1; try { r=mayThrow() } catch {} return r` keeps
 *   `r`'s `-1`). Catch bodies are visited with their own try's scope popped, so a
 *   throw inside a catch transfers to the ENCLOSING handler (rethrow semantics).
 *   `throw` / `throw_ref` / `rethrow` terminate the current block for normal flow.
 * - Calls do not split blocks. They do not appear as `LivenessAction`s
 *   either — their effect on locals is captured by the surrounding
 *   `local.get` / `local.set` actions for any value they consume / produce.
 *
 * Reference: `WebAssembly/binaryen/src/cfg/cfg-traversal.h`, `WebAssembly/binaryen/src/cfg/liveness-traversal.h`
 *
 * @license Apache-2.0
 */

import { type Expression, ExpressionKind, labelName } from '../ir/expressions.ts';
import { visitChildren } from '../ir/walk.ts';
import { type Caught, hasTry } from '../ir/effects.ts';
import { requireIndex } from '../ir/ir.ts';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A liveness-relevant operation observed at one point in a basic block. */
export interface LivenessAction {
  /** `"get"` for `local.get`, `"set"` for `local.set` / `local.tee`. */
  kind: 'get' | 'set';
  /** Local index touched. */
  index: number;
  /** The originating IR node — used by CoalesceLocals to mark effective sets. */
  origin: Expression;
}

/** A single-entry / single-exit straight-line region of the CFG. */
export interface BasicBlock {
  /** Block index assigned at construction time (stable, dense, starts at 0). */
  id: number;
  /** Liveness-relevant operations in execution order. */
  actions: LivenessAction[];
  /** Predecessor blocks (filled in during construction). */
  in: BasicBlock[];
  /** Successor blocks (filled in during construction). */
  out: BasicBlock[];
  /** Locals live on entry. Set by {@link computeLiveness}. */
  start: Set<number>;
  /** Locals live on exit. Set by {@link computeLiveness}. */
  end: Set<number>;
  /**
   * Call sites within this block, in execution order. `pos` is the number of
   * {@link actions} recorded before the call executes (so the locals live
   * *just after* the call = the live set reached by processing `actions[pos..]`
   * backward from {@link end}). Purely additive metadata — the get/set liveness
   * consumers (CoalesceLocals, {@link computeLiveness}) ignore it. Used by the
   * Asyncify pass to compute the locals that must be saved across a suspend.
   *
   * `start` is the number of actions recorded before the call's OPERANDS (and a
   * `call_indirect`'s table index) were read: a rewind re-executes the call,
   * so what they read must be live there too. It is 0 when the operands began
   * in an earlier block (they do not, in flat IR).
   */
  callPoints: Array<{ pos: number; start: number; call: Expression }>;
}

/** Result of {@link buildCFG} — entry plus the dense block list. */
export interface CFG {
  /** First block executed when the function is called. */
  entry: BasicBlock;
  /** All blocks in construction order. Block `id` == index here. */
  blocks: BasicBlock[];
  /**
   * Each loop's top block, in construction order. Its `in[0]` is the edge that enters the loop
   * (when anything reaches it); the rest are back edges — upstream's `loopTops`.
   */
  loopTops: BasicBlock[];
  /** The blocks a throw inside a `try` may go to: the handlers that some throwing code reaches. */
  handlers: ReadonlySet<BasicBlock>;
}

// ---------------------------------------------------------------------------
// CFG construction
// ---------------------------------------------------------------------------

/**
 * Builds a CFG for a function body. The returned CFG has empty `start`/`end`
 * sets — call {@link computeLiveness} to populate them.
 *
 * @param body - The function body expression.
 * @param bodyLabel - The function frame's label (`bodyFrameLabel`), if it has
 *   one: a branch to it is an exit. Any other label no construct declares is
 *   refused.
 * @returns A CFG with all blocks linked.
 */
export function buildCFG(body: Expression, bodyLabel?: string): CFG {
  const builder = new _CFGBuilder();
  builder.bodyLabel = bodyLabel;
  builder.current = builder.newBlock();
  const entry = builder.current;
  builder.visit(body);
  return { entry, blocks: builder.blocks, loopTops: builder.loopTops, handlers: builder.handlers };
}

/**
 * The most entries {@link handlerLocals}' live sets may hold together. Under CoalesceLocals' bound:
 * SimplifyLocals asks again after each round, and past it only loses some sinking.
 */
const HANDLER_MAX_LIVENESS_CELLS = 1 << 21;

/**
 * The locals a handler of the function may read, before it writes them, once a throw has reached it:
 * those live where one starts. A write to any other local may change places with a call that throws
 * (`invalidates`, ir/effects.ts). `false`: no code here can throw to a handler; `true`: any local may
 * be read (too large to work out).
 *
 * It holds for the body as it stands. Moving code along a straight line, with no label, loop or
 * edge of a `try` between, keeps it: every way from a handler to a read's new place still passes its
 * old one. Adding a read (an `else` made to read the local) does not.
 */
export function handlerLocals(body: Expression, bodyLabel?: string): Caught {
  if (!hasTry(body)) return false;
  const cfg = buildCFG(body, bodyLabel);
  if (cfg.handlers.size === 0) return false;
  if (!computeLiveness(cfg, HANDLER_MAX_LIVENESS_CELLS)) return true;
  const live = new Set<number>();
  for (const h of cfg.handlers) for (const x of h.start) live.add(x);
  return live;
}

/**
 * Kinds with no children that `visitSteps` has no case for: its default arm visits children,
 * so for these it does nothing, and the driver skips them without a generator — half of all
 * nodes, and most of the cost a generator per node added (the optimizer at -Oz, 2026-11-30).
 */
/** Levels the recursive twin (`visitRecursive`) walks before the steps take over. */
const CFG_RECURSIVE_LEVELS = 200;

const CFG_INERT_LEAVES: ReadonlySet<string> = new Set([
  ExpressionKind.Nop,
  ExpressionKind.Pop,
  ExpressionKind.Const,
  ExpressionKind.GlobalGet,
  ExpressionKind.RefNull,
  ExpressionKind.RefFunc,
  ExpressionKind.MemorySize,
  ExpressionKind.TableSize,
  ExpressionKind.DataDrop,
  ExpressionKind.ElemDrop,
  ExpressionKind.AtomicFence,
]);

class _CFGBuilder {
  blocks: BasicBlock[] = [];
  /** Each loop's top block (see {@link CFG.loopTops}). */
  loopTops: BasicBlock[] = [];
  /** See {@link CFG.handlers}. */
  handlers = new Set<BasicBlock>();
  current: BasicBlock | null = null;
  /** Stack of label scopes: label name → destination block. */
  private labelStack: Array<{ name: string; target: BasicBlock }> = [];
  /**
   * Stack of active exception-handler scopes. Each entry is the list of
   * catch-entry blocks for an enclosing `try` whose BODY we are currently
   * inside. A throwing instruction (explicit `throw`/`rethrow`, or a `call` /
   * `call_indirect` that may throw) links to these so the handler's live-in is
   * correctly propagated to the throw point. Catch bodies are visited with
   * their own try's scope POPPED, so a throw inside a catch transfers to the
   * ENCLOSING handler (matching wasm's rethrow semantics).
   */
  private handlerStack: { entries: BasicBlock[]; dispatch: BasicBlock | undefined }[] = [];

  /** Link `current` to every active handler catch-entry (all enclosing scopes —
   *  a conservative over-approximation that never strips a live local: if the
   *  innermost catch doesn't match the thrown tag, an outer one might).
   *
   *  Through one empty block per scope, made at its first throw, which goes on to the scope's
   *  entries and to the block of the scope around it. 🔧 Each throwing instruction was linked to
   *  each entry itself: 4,000 calls under 4,000 catches took 16 million edges (the 4.3.0 review). */
  private linkToHandlers(): void {
    if (this.current === null) return;
    let from = this.current;
    for (let i = this.handlerStack.length - 1; i >= 0; i--) {
      const scope = this.handlerStack[i]!;
      if (scope.entries.length === 0) continue;
      if (scope.dispatch !== undefined) {
        this.link(from, scope.dispatch);
        return; // and from there outwards, linked when it was made
      }
      scope.dispatch = this.newBlock();
      this.link(from, scope.dispatch);
      for (const h of scope.entries) {
        this.link(scope.dispatch, h);
        this.handlers.add(h);
      }
      from = scope.dispatch;
    }
  }

  /**
   * Model a `call`/`call_indirect` inside a try body: it may throw (→ handlers,
   * with the live state BEFORE any wrapping `local.set`) or return normally.
   * The exceptional edge is added from the current block, then a fresh block is
   * started for the normal continuation — so a wrapping `local.set` lands AFTER
   * the exceptional edge and its kill of the old value can't strip a local that
   * is live on the exceptional (handler) path. No-opcode outside a try body.
   */
  private throwingCallContinuation(): void {
    if (this.handlerStack.length === 0 || this.current === null) return;
    this.linkToHandlers();
    const cont = this.newBlock();
    this.link(this.current, cont);
    this.current = cont;
  }

  newBlock(): BasicBlock {
    const b: BasicBlock = {
      id: this.blocks.length,
      actions: [],
      in: [],
      out: [],
      start: new Set(),
      end: new Set(),
      callPoints: [],
    };
    this.blocks.push(b);
    return b;
  }

  link(from: BasicBlock | null, to: BasicBlock): void {
    if (from === null) return;
    if (!from.out.includes(to)) {
      from.out.push(to);
      to.in.push(from);
    }
  }

  pushLabel(name: string, target: BasicBlock): void {
    this.labelStack.push({ name, target });
  }

  popLabel(): void {
    this.labelStack.pop();
  }

  /** The function body's own label: a branch to it RETURNS. */
  bodyLabel: string | undefined;

  resolveLabel(name: string): BasicBlock | null {
    for (let i = this.labelStack.length - 1; i >= 0; i--) {
      const entry = this.labelStack[i]!; // bounded by the loop header
      if (entry.name === name) return entry.target;
    }
    if (name === this.bodyLabel || name === '') return null; // the function frame: an exit
    // ⚠️ It used to return null for ANY label it did not know, reading it as an
    // exit. That is how a branch to an `if` (Q1) silently became a return; a
    // new kind with a label would fail the same way. Refuse instead.
    throw new Error(`cfg: branch to "${name}", which no enclosing construct declares`);
  }

  /**
   * Visits `e` and everything under it on an explicit stack (nesting option 2, 2026-11-30): each
   * node's steps yield the child to visit next. The blocks and edges come out as the recursion
   * made them — its state changes run in the same order — and the recursion held ~950 levels of
   * operand chain on V8, the ceiling of every pass built on the local graph at -O3.
   */
  visit(root: Expression): void {
    this.visitChild(root);
  }

  /** How many levels deep the recursive twin is; past CFG_RECURSIVE_LEVELS, the steps. */
  private recursion = 0;

  /** One node: a leaf at once, the first levels by the recursive twin, deeper by the steps. */
  private visitChild(e: Expression): void {
    if (CFG_INERT_LEAVES.has(e.kind) || this.visitLeaf(e)) return;
    if (this.recursion >= CFG_RECURSIVE_LEVELS) {
      this.visitIteratively(e);
      return;
    }
    this.recursion++;
    try {
      this.visitRecursive(e);
    } finally {
      this.recursion--;
    }
  }

  // <recursive-twin cfg> generated by scripts/nesting/twins.ts — do not edit
  private visitRecursive(e: Expression): void {
    switch (e.kind) {
      // -------------------------------------------------------------------
      // Locals — record the action
      // -------------------------------------------------------------------
      case ExpressionKind.LocalGet:
        this.visitLeaf(e);
        return;

      case ExpressionKind.LocalSet:
      case ExpressionKind.LocalTee:
        this.visitChild(e.value);
        if (this.current) {
          this.current.actions.push({
            kind: 'set',
            index: requireIndex(e.var, 'local.set'),
            origin: e,
          });
        }
        return;

      // -------------------------------------------------------------------
      // Block — children execute in order; named blocks accept forward
      // branches into a merge block after the last child.
      // -------------------------------------------------------------------
      case ExpressionKind.Block: {
        const merge = this.newBlock();
        if (e.label) this.pushLabel(e.label, merge);
        for (const child of e.children) this.visitChild(child);
        if (e.label) this.popLabel();
        this.link(this.current, merge);
        this.current = merge;
        return;
      }

      // -------------------------------------------------------------------
      // Region — a body's instructions, in order. No label, so nothing can
      // branch to its end and it needs no merge block. (The `default` arm
      // would visit the children the same way; this is explicit so a change
      // there cannot quietly change how every body is modelled.)
      // -------------------------------------------------------------------
      case ExpressionKind.Region:
        for (const child of e.children) this.visitChild(child);
        return;

      // -------------------------------------------------------------------
      // Loop — labelled body. A `br $name` inside loops back to the top.
      // Control falls through the loop body once otherwise.
      // -------------------------------------------------------------------
      case ExpressionKind.Loop: {
        const loopTop = this.newBlock();
        this.loopTops.push(loopTop);
        this.link(this.current, loopTop);
        this.current = loopTop;
        this.pushLabel(e.label, loopTop);
        this.visitChild(e.body);
        this.popLabel();
        // current naturally falls through; the merge happens at whatever
        // wraps the loop. No explicit post-loop block needed.
        return;
      }

      // -------------------------------------------------------------------
      // If — condition then split + merge.
      // -------------------------------------------------------------------
      case ExpressionKind.If: {
        this.visitChild(e.condition);
        const pre = this.current;
        const merge = this.newBlock();
        // 🔧 An `if` is a branch TARGET — `br` to its label leaves it, like a
        // block's. Upstream binaryen has no labels on `if` (its reader wraps one
        // in a block), so the port pushed none, and a branch to one resolved as
        // an unknown label: "exits the function". Every local read after the
        // `if` then looked dead from that branch, and CoalesceLocals turned the
        // `local.set` before it into a `drop` — `spec/if/if.0.wasm`'s `effects`
        // returned −2 instead of −14 at -O2 and up (Q1).
        if (e.label) this.pushLabel(e.label, merge);

        const thenBlock = this.newBlock();
        this.link(pre, thenBlock);
        this.current = thenBlock;
        this.visitChild(e.ifTrue);
        this.link(this.current, merge);

        if (e.ifFalse) {
          const elseBlock = this.newBlock();
          this.link(pre, elseBlock);
          this.current = elseBlock;
          this.visitChild(e.ifFalse);
          this.link(this.current, merge);
        } else {
          // else-less if: the false path bypasses the body
          this.link(pre, merge);
        }

        if (e.label) this.popLabel();
        this.current = merge;
        return;
      }

      // -------------------------------------------------------------------
      // Branches — wasm spec evaluation order is value, then condition.
      // -------------------------------------------------------------------
      case ExpressionKind.Break: {
        for (const v of e.values) this.visitChild(v);
        if (e.condition) this.visitChild(e.condition);
        const target = this.resolveLabel(labelName(e.target));
        if (target) this.link(this.current, target);
        if (e.condition) {
          // br_if: fall through if condition is zero
          const fall = this.newBlock();
          this.link(this.current, fall);
          this.current = fall;
        } else {
          // unconditional br: rest is unreachable until the next merge
          this.current = null;
        }
        return;
      }

      case ExpressionKind.Switch: {
        for (const v of e.values) this.visitChild(v);
        this.visitChild(e.condition);
        const seen = new Set<string>();
        for (const name of [...e.targets, e.defaultTarget].map(labelName)) {
          if (seen.has(name)) continue;
          seen.add(name);
          const target = this.resolveLabel(name);
          if (target) this.link(this.current, target);
        }
        this.current = null;
        return;
      }

      // A `br_on_*` is a conditional branch, as `br_if` is: its operands in
      // order (carried values, the ref, a descriptor), an edge to its target,
      // and a fallthrough. 🔧 It fell to the `default` arm — straight-line code
      // with NO edge — so a set reaching the target only through it was
      // invisible: PrecomputePropagate folded a loop's carried value to its
      // first one at -O2 (open-work 52's landing blocks, 2026-11-30).
      case ExpressionKind.BrOn: {
        for (const v of e.values) this.visitChild(v);
        this.visitChild(e.ref);
        if (e.desc !== undefined) this.visitChild(e.desc);
        const target = this.resolveLabel(labelName(e.target));
        if (target) this.link(this.current, target);
        const fall = this.newBlock();
        this.link(this.current, fall);
        this.current = fall;
        return;
      }

      case ExpressionKind.Return: {
        for (const v of e.values) this.visitChild(v);
        this.current = null;
        return;
      }

      case ExpressionKind.Unreachable:
        this.visitLeaf(e);
        return;

      // -------------------------------------------------------------------
      // Exception handling — see scope note in module header.
      // -------------------------------------------------------------------
      case ExpressionKind.Throw: {
        for (const opcode of e.operands) this.visitChild(opcode);
        this.linkToHandlers(); // exceptional transfer to enclosing catch handler(s)
        this.current = null;
        return;
      }

      case ExpressionKind.ThrowRef: {
        this.visitChild(e.exnref);
        this.linkToHandlers();
        this.current = null;
        return;
      }

      case ExpressionKind.Rethrow:
        this.visitLeaf(e);
        return;

      case ExpressionKind.Try: {
        const merge = this.newBlock();
        const bodyEntry = this.newBlock();
        this.link(this.current, bodyEntry);

        // Conservative entry edge: even the first action in the body could throw.
        const catchEntries = e.catches.map(() => this.newBlock());
        for (const ce of catchEntries) this.link(bodyEntry, ce);

        // While inside the body, throwing instructions (throw/rethrow, call/
        // call_indirect) transfer to THESE catch entries — pushed so the live
        // state at each throw point reaches the handler (see linkToHandlers /
        // throwingCallContinuation).
        // Same as try_table above: the try's own label targets its end.
        if (e.label) this.pushLabel(e.label, merge);
        this.current = bodyEntry;
        this.handlerStack.push({ entries: catchEntries, dispatch: undefined });
        this.visitChild(e.body);
        this.handlerStack.pop();
        this.link(this.current, merge);

        // Catch bodies run with this try's scope popped — a throw inside a catch
        // transfers to the ENCLOSING handler (rethrow semantics), not back to
        // this try's own catch.
        // `catchEntries` is built one-per-clause directly above, so the two are
        // the same length by construction.
        for (const [i, c] of e.catches.entries()) {
          this.current = catchEntries[i]!;
          this.visitChild(c.body);
          this.link(this.current, merge);
        }

        if (e.label) this.popLabel();
        this.current = merge;
        return;
      }

      case ExpressionKind.TryTable: {
        const merge = this.newBlock();
        const bodyEntry = this.newBlock();
        this.link(this.current, bodyEntry);
        // Each catch clause names a destination label, so the throw edge is
        // modelled as: throw-point → target-of(catch.dest). If no matching
        // catch resolves, the throw exits the function (we drop the edge).
        const targets: BasicBlock[] = [];
        for (const cc of e.catches) {
          const target = this.resolveLabel(labelName(cc.target));
          if (target) {
            this.link(bodyEntry, target); // conservative entry edge
            targets.push(target);
          }
        }
        // A try_table's own label targets its END, like a block's. Without this,
        // `resolveLabel` misses and `Break` documents a miss as "exiting the
        // function" — so a `br $tt` out of the body is modelled as a return and
        // the edge to `merge` is lost. No miscompile was reproducible from it
        // today, but an under-approximated CFG edge is a latent one: unreachable
        // is a property of today's code, not of the defect.
        if (e.label) this.pushLabel(e.label, merge);
        this.current = bodyEntry;
        // The entry edge alone is NOT sufficient, and that gap is the defect
        // wasmtk reported on 2026-08-27: `-Oz` dropping a pre-try store.
        //
        // A throw can happen at ANY point in the body, not only at its entry.
        // With only `bodyEntry → handler`, liveness sees the body's own writes as
        // having already happened by the time the handler is reached, so a local
        // written INSIDE the body kills the incoming live range and the
        // initialising store BEFORE the try_table looks dead:
        //
        //   local.set $r 41                  <- eliminated, wrongly
        //   try_table (catch $tag $h)
        //     local.set $r (call $mayThrow)  <- never lands; the call throws
        //   $h: ... $r is read later and must still be 41
        //
        // Legacy `try` already handles this by pushing its catch entries onto the
        // handler stack, so every throwing instruction in the body links to them
        // (see linkToHandlers). `try_table` did not — purely because its catches
        // are branch targets rather than inline handlers. The shape differs; the
        // liveness requirement does not.
        this.handlerStack.push({ entries: targets, dispatch: undefined });
        this.visitChild(e.body);
        this.handlerStack.pop();
        if (e.label) this.popLabel();
        this.link(this.current, merge);
        this.current = merge;
        return;
      }

      // -------------------------------------------------------------------
      // call_indirect — wasm evaluation order is operands FIRST, then the
      // table index (`target`) LAST. The generic `visitChildren` helper visits
      // `target` before `operands` (fine for a pre-order walk, wrong for
      // liveness): it would record the index's `local.get`s before the
      // operands' `local.set`/`local.tee`s, so a `local.tee` in an operand
      // whose value is consumed ONLY by the index expression looks dead. The
      // dead-set elimination in CoalesceLocals then drops that write, and the
      // index reads a stale slot → `call_indirect` dispatches to the wrong
      // (wrong-signature) function at runtime. Visit in true execution order.
      // `call_ref` is the same shape — arguments, then the reference — and a call
      // that may throw like the others (S6 step 5 item 5 (5)).
      case ExpressionKind.CallIndirect:
      case ExpressionKind.CallRef: {
        const before = this.current;
        const startAt = before?.actions.length ?? 0;
        for (const opcode of e.operands) this.visitChild(opcode);
        this.visitChild(e.callee);
        if (this.current) {
          const start = this.current === before ? startAt : 0;
          this.current.callPoints.push({ pos: this.current.actions.length, start, call: e });
        }
        this.throwingCallContinuation(); // may throw → enclosing handler (if in a try)
        return;
      }

      // -------------------------------------------------------------------
      // call — operands in order, then (if inside a try) an exceptional edge
      // to the enclosing handler plus a normal-continuation split.
      // -------------------------------------------------------------------
      case ExpressionKind.Call: {
        const before = this.current;
        const startAt = before?.actions.length ?? 0;
        for (const opcode of e.operands) this.visitChild(opcode);
        if (this.current) {
          const start = this.current === before ? startAt : 0;
          this.current.callPoints.push({ pos: this.current.actions.length, start, call: e });
        }
        this.throwingCallContinuation();
        return;
      }

      // -------------------------------------------------------------------
      // Everything else — straight-line evaluation, walk children in order.
      // -------------------------------------------------------------------
      default:
        {
          const kids: Expression[] = [];
          visitChildren(e, (c) => kids.push(c));
          for (const c of kids) this.visitChild(c);
        }
        return;
    }
  }
  // </recursive-twin cfg>

  private visitIteratively(root: Expression): void {
    const open: Generator<Expression, void, void>[] = [this.visitSteps(root)];
    while (open.length > 0) {
      const step = open[open.length - 1]!.next();
      if (step.done) open.pop();
      // A leaf no case of `visitSteps` names does nothing there: no generator for it.
      else if (!CFG_INERT_LEAVES.has(step.value.kind) && !this.visitLeaf(step.value)) {
        open.push(this.visitSteps(step.value));
      }
    }
  }

  /**
   * A childless node with work of its own, done at once — no generator (the commonest node,
   * `local.get`, is one). Whether `e` was one; `visitSteps`' arms for these come here too.
   */
  private visitLeaf(e: Expression): boolean {
    switch (e.kind) {
      case ExpressionKind.LocalGet:
        if (this.current) {
          this.current.actions.push({
            kind: 'get',
            index: requireIndex(e.var, 'local.get'),
            origin: e,
          });
        }
        return true;
      case ExpressionKind.Unreachable:
        this.current = null;
        return true;
      case ExpressionKind.Rethrow:
        this.linkToHandlers();
        this.current = null;
        return true;
      default:
        return false;
    }
  }

  private *visitSteps(e: Expression): Generator<Expression, void, void> {
    switch (e.kind) {
      // -------------------------------------------------------------------
      // Locals — record the action
      // -------------------------------------------------------------------
      case ExpressionKind.LocalGet:
        this.visitLeaf(e);
        return;

      case ExpressionKind.LocalSet:
      case ExpressionKind.LocalTee:
        yield e.value;
        if (this.current) {
          this.current.actions.push({
            kind: 'set',
            index: requireIndex(e.var, 'local.set'),
            origin: e,
          });
        }
        return;

      // -------------------------------------------------------------------
      // Block — children execute in order; named blocks accept forward
      // branches into a merge block after the last child.
      // -------------------------------------------------------------------
      case ExpressionKind.Block: {
        const merge = this.newBlock();
        if (e.label) this.pushLabel(e.label, merge);
        for (const child of e.children) yield child;
        if (e.label) this.popLabel();
        this.link(this.current, merge);
        this.current = merge;
        return;
      }

      // -------------------------------------------------------------------
      // Region — a body's instructions, in order. No label, so nothing can
      // branch to its end and it needs no merge block. (The `default` arm
      // would visit the children the same way; this is explicit so a change
      // there cannot quietly change how every body is modelled.)
      // -------------------------------------------------------------------
      case ExpressionKind.Region:
        for (const child of e.children) yield child;
        return;

      // -------------------------------------------------------------------
      // Loop — labelled body. A `br $name` inside loops back to the top.
      // Control falls through the loop body once otherwise.
      // -------------------------------------------------------------------
      case ExpressionKind.Loop: {
        const loopTop = this.newBlock();
        this.loopTops.push(loopTop);
        this.link(this.current, loopTop);
        this.current = loopTop;
        this.pushLabel(e.label, loopTop);
        yield e.body;
        this.popLabel();
        // current naturally falls through; the merge happens at whatever
        // wraps the loop. No explicit post-loop block needed.
        return;
      }

      // -------------------------------------------------------------------
      // If — condition then split + merge.
      // -------------------------------------------------------------------
      case ExpressionKind.If: {
        yield e.condition;
        const pre = this.current;
        const merge = this.newBlock();
        // 🔧 An `if` is a branch TARGET — `br` to its label leaves it, like a
        // block's. Upstream binaryen has no labels on `if` (its reader wraps one
        // in a block), so the port pushed none, and a branch to one resolved as
        // an unknown label: "exits the function". Every local read after the
        // `if` then looked dead from that branch, and CoalesceLocals turned the
        // `local.set` before it into a `drop` — `spec/if/if.0.wasm`'s `effects`
        // returned −2 instead of −14 at -O2 and up (Q1).
        if (e.label) this.pushLabel(e.label, merge);

        const thenBlock = this.newBlock();
        this.link(pre, thenBlock);
        this.current = thenBlock;
        yield e.ifTrue;
        this.link(this.current, merge);

        if (e.ifFalse) {
          const elseBlock = this.newBlock();
          this.link(pre, elseBlock);
          this.current = elseBlock;
          yield e.ifFalse;
          this.link(this.current, merge);
        } else {
          // else-less if: the false path bypasses the body
          this.link(pre, merge);
        }

        if (e.label) this.popLabel();
        this.current = merge;
        return;
      }

      // -------------------------------------------------------------------
      // Branches — wasm spec evaluation order is value, then condition.
      // -------------------------------------------------------------------
      case ExpressionKind.Break: {
        for (const v of e.values) yield v;
        if (e.condition) yield e.condition;
        const target = this.resolveLabel(labelName(e.target));
        if (target) this.link(this.current, target);
        if (e.condition) {
          // br_if: fall through if condition is zero
          const fall = this.newBlock();
          this.link(this.current, fall);
          this.current = fall;
        } else {
          // unconditional br: rest is unreachable until the next merge
          this.current = null;
        }
        return;
      }

      case ExpressionKind.Switch: {
        for (const v of e.values) yield v;
        yield e.condition;
        const seen = new Set<string>();
        for (const name of [...e.targets, e.defaultTarget].map(labelName)) {
          if (seen.has(name)) continue;
          seen.add(name);
          const target = this.resolveLabel(name);
          if (target) this.link(this.current, target);
        }
        this.current = null;
        return;
      }

      // A `br_on_*` is a conditional branch, as `br_if` is: its operands in
      // order (carried values, the ref, a descriptor), an edge to its target,
      // and a fallthrough. 🔧 It fell to the `default` arm — straight-line code
      // with NO edge — so a set reaching the target only through it was
      // invisible: PrecomputePropagate folded a loop's carried value to its
      // first one at -O2 (open-work 52's landing blocks, 2026-11-30).
      case ExpressionKind.BrOn: {
        for (const v of e.values) yield v;
        yield e.ref;
        if (e.desc !== undefined) yield e.desc;
        const target = this.resolveLabel(labelName(e.target));
        if (target) this.link(this.current, target);
        const fall = this.newBlock();
        this.link(this.current, fall);
        this.current = fall;
        return;
      }

      case ExpressionKind.Return: {
        for (const v of e.values) yield v;
        this.current = null;
        return;
      }

      case ExpressionKind.Unreachable:
        this.visitLeaf(e);
        return;

      // -------------------------------------------------------------------
      // Exception handling — see scope note in module header.
      // -------------------------------------------------------------------
      case ExpressionKind.Throw: {
        for (const opcode of e.operands) yield opcode;
        this.linkToHandlers(); // exceptional transfer to enclosing catch handler(s)
        this.current = null;
        return;
      }

      case ExpressionKind.ThrowRef: {
        yield e.exnref;
        this.linkToHandlers();
        this.current = null;
        return;
      }

      case ExpressionKind.Rethrow:
        this.visitLeaf(e);
        return;

      case ExpressionKind.Try: {
        const merge = this.newBlock();
        const bodyEntry = this.newBlock();
        this.link(this.current, bodyEntry);

        // Conservative entry edge: even the first action in the body could throw.
        const catchEntries = e.catches.map(() => this.newBlock());
        for (const ce of catchEntries) this.link(bodyEntry, ce);

        // While inside the body, throwing instructions (throw/rethrow, call/
        // call_indirect) transfer to THESE catch entries — pushed so the live
        // state at each throw point reaches the handler (see linkToHandlers /
        // throwingCallContinuation).
        // Same as try_table above: the try's own label targets its end.
        if (e.label) this.pushLabel(e.label, merge);
        this.current = bodyEntry;
        this.handlerStack.push({ entries: catchEntries, dispatch: undefined });
        yield e.body;
        this.handlerStack.pop();
        this.link(this.current, merge);

        // Catch bodies run with this try's scope popped — a throw inside a catch
        // transfers to the ENCLOSING handler (rethrow semantics), not back to
        // this try's own catch.
        // `catchEntries` is built one-per-clause directly above, so the two are
        // the same length by construction.
        for (const [i, c] of e.catches.entries()) {
          this.current = catchEntries[i]!;
          yield c.body;
          this.link(this.current, merge);
        }

        if (e.label) this.popLabel();
        this.current = merge;
        return;
      }

      case ExpressionKind.TryTable: {
        const merge = this.newBlock();
        const bodyEntry = this.newBlock();
        this.link(this.current, bodyEntry);
        // Each catch clause names a destination label, so the throw edge is
        // modelled as: throw-point → target-of(catch.dest). If no matching
        // catch resolves, the throw exits the function (we drop the edge).
        const targets: BasicBlock[] = [];
        for (const cc of e.catches) {
          const target = this.resolveLabel(labelName(cc.target));
          if (target) {
            this.link(bodyEntry, target); // conservative entry edge
            targets.push(target);
          }
        }
        // A try_table's own label targets its END, like a block's. Without this,
        // `resolveLabel` misses and `Break` documents a miss as "exiting the
        // function" — so a `br $tt` out of the body is modelled as a return and
        // the edge to `merge` is lost. No miscompile was reproducible from it
        // today, but an under-approximated CFG edge is a latent one: unreachable
        // is a property of today's code, not of the defect.
        if (e.label) this.pushLabel(e.label, merge);
        this.current = bodyEntry;
        // The entry edge alone is NOT sufficient, and that gap is the defect
        // wasmtk reported on 2026-08-27: `-Oz` dropping a pre-try store.
        //
        // A throw can happen at ANY point in the body, not only at its entry.
        // With only `bodyEntry → handler`, liveness sees the body's own writes as
        // having already happened by the time the handler is reached, so a local
        // written INSIDE the body kills the incoming live range and the
        // initialising store BEFORE the try_table looks dead:
        //
        //   local.set $r 41                  <- eliminated, wrongly
        //   try_table (catch $tag $h)
        //     local.set $r (call $mayThrow)  <- never lands; the call throws
        //   $h: ... $r is read later and must still be 41
        //
        // Legacy `try` already handles this by pushing its catch entries onto the
        // handler stack, so every throwing instruction in the body links to them
        // (see linkToHandlers). `try_table` did not — purely because its catches
        // are branch targets rather than inline handlers. The shape differs; the
        // liveness requirement does not.
        this.handlerStack.push({ entries: targets, dispatch: undefined });
        yield e.body;
        this.handlerStack.pop();
        if (e.label) this.popLabel();
        this.link(this.current, merge);
        this.current = merge;
        return;
      }

      // -------------------------------------------------------------------
      // call_indirect — wasm evaluation order is operands FIRST, then the
      // table index (`target`) LAST. The generic `visitChildren` helper visits
      // `target` before `operands` (fine for a pre-order walk, wrong for
      // liveness): it would record the index's `local.get`s before the
      // operands' `local.set`/`local.tee`s, so a `local.tee` in an operand
      // whose value is consumed ONLY by the index expression looks dead. The
      // dead-set elimination in CoalesceLocals then drops that write, and the
      // index reads a stale slot → `call_indirect` dispatches to the wrong
      // (wrong-signature) function at runtime. Visit in true execution order.
      // `call_ref` is the same shape — arguments, then the reference — and a call
      // that may throw like the others (S6 step 5 item 5 (5)).
      case ExpressionKind.CallIndirect:
      case ExpressionKind.CallRef: {
        const before = this.current;
        const startAt = before?.actions.length ?? 0;
        for (const opcode of e.operands) yield opcode;
        yield e.callee;
        if (this.current) {
          const start = this.current === before ? startAt : 0;
          this.current.callPoints.push({ pos: this.current.actions.length, start, call: e });
        }
        this.throwingCallContinuation(); // may throw → enclosing handler (if in a try)
        return;
      }

      // -------------------------------------------------------------------
      // call — operands in order, then (if inside a try) an exceptional edge
      // to the enclosing handler plus a normal-continuation split.
      // -------------------------------------------------------------------
      case ExpressionKind.Call: {
        const before = this.current;
        const startAt = before?.actions.length ?? 0;
        for (const opcode of e.operands) yield opcode;
        if (this.current) {
          const start = this.current === before ? startAt : 0;
          this.current.callPoints.push({ pos: this.current.actions.length, start, call: e });
        }
        this.throwingCallContinuation();
        return;
      }

      // -------------------------------------------------------------------
      // Everything else — straight-line evaluation, walk children in order.
      // -------------------------------------------------------------------
      default:
        {
          const kids: Expression[] = [];
          visitChildren(e, (c) => kids.push(c));
          for (const c of kids) yield c;
        }
        return;
    }
  }
}

// ---------------------------------------------------------------------------
// Liveness analysis (backward-flow worklist)
// ---------------------------------------------------------------------------

/**
 * Computes live-in (`start`) and live-out (`end`) for every block in `cfg`
 * via a standard backward-flow worklist. Initial sets are empty; each
 * iteration only adds locals, so the analysis monotonically converges.
 *
 * @param cfg - The CFG to annotate. `start` and `end` are populated in place.
 * @param maxCells - Give up once the blocks' `start` and `end` sets hold more entries than
 *   this together (they are blocks × live locals: gigabytes on a hostile function). Default: never.
 * @returns `false` when it gave up, leaving the sets half-filled: the caller must not use them.
 */
export function computeLiveness(cfg: CFG, maxCells = Infinity): boolean {
  // Initial: scan each block once with end = empty to get a starting `start`.
  // We then re-flow until convergence. A block's end is the union of its
  // successors' starts. The last block first: liveness flows backward.
  const queue: BasicBlock[] = [];
  const queued = new Set<number>();
  for (let i = cfg.blocks.length - 1; i >= 0; i--) {
    queue.push(cfg.blocks[i]!);
    queued.add(cfg.blocks[i]!.id);
  }
  /** Entries held by every block's `start` and `end` right now: the sets are blocks × live locals. */
  let cells = 0;

  // A head index, not `shift()`: that moves the whole array each time.
  for (let head = 0; head < queue.length; head++) {
    const b = queue[head]!;
    queued.delete(b.id);

    // new_end = ⋃ successors' starts
    const newEnd = new Set<number>();
    for (const s of b.out) {
      for (const x of s.start) newEnd.add(x);
    }

    // new_start = scan actions backward
    const newStart = scanBackward(b.actions, newEnd);

    const startChanged = !setsEqual(newStart, b.start);

    cells += newStart.size - b.start.size + newEnd.size - b.end.size;
    b.start = newStart;
    b.end = newEnd;
    if (cells > maxCells) return false;

    if (startChanged) {
      // Predecessors depend on our start; re-flow them. (An `end` change that
      // doesn't move `start` can't affect any predecessor, so no wake-up.)
      for (const p of b.in) {
        if (!queued.has(p.id)) {
          queue.push(p);
          queued.add(p.id);
        }
      }
    }
  }
  return true;
}

/**
 * Returns `live_before_first_action` given `actions` and `live_after_last_action`.
 * Scans actions from end to start, updating `live`: each `get` adds the index,
 * each `set` removes it. The input set is not mutated.
 */
function scanBackward(
  actions: LivenessAction[],
  liveAtEnd: ReadonlySet<number>,
): Set<number> {
  const live = new Set(liveAtEnd);
  for (let i = actions.length - 1; i >= 0; i--) {
    const a = actions[i]!; // bounded by the loop header
    if (a.kind === 'get') {
      live.add(a.index);
    } else {
      // set / tee — kills the previous value (whatever flows in from
      // beyond this point is no longer live at the point before the set).
      live.delete(a.index);
    }
  }
  return live;
}

function setsEqual(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}
