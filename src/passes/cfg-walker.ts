// Based on WebAssembly/binaryen (https://github.com/WebAssembly/binaryen)
// Original source: src/cfg/cfg-traversal.h (version_134)
// Copyright 2015, 2016, 2026 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module passes/cfg-walker
 *
 * Upstream's `CFGWalker`: a function body's basic blocks, built while walking it, block for block
 * and edge for edge as binaryen builds them (open-work 31 step 31, stage 2). An analysis that
 * flows values around the CFG in a fixed order (ConstraintAnalysis) gets upstream's result only
 * on upstream's graph, so this is a port, not `cfg.ts` (whose graph, made for liveness, orders
 * and merges blocks differently, and which CoalesceLocals' output depends on).
 *
 * What upstream guarantees, and so this does:
 *
 * - `blocks` are in REVERSE POSTORDER: a block after every block that dominates it (wto.ts relies
 *   on it). A synthetic exit, when several blocks leave the function, comes last.
 * - A block's FIRST successor is the one reached without branching (an `if`'s true arm, a
 *   `br_if`'s fall-through); branch targets are linked later, when their construct ends.
 * - Code after an unconditional transfer is in no block (`current` is null) until a construct
 *   ends; its blocks may be unreachable, and stay in the list.
 *
 * Where this IR differs from binaryen's, it is read as binaryen reads it: a label on an `if`,
 * `try` or `try_table`, and the function frame's label, are a block wrapped around the construct
 * (binaryen's reader makes one). `rethrow` is a throw (its label names a `try`, not a branch).
 * A `try … delegate` to a label that is not a `try` goes to the tries outside that label.
 *
 * Hooks see the walk: `visit` each node after its children (upstream's PostWalker visit; not an
 * `if` or a `try`, which upstream's walker never visits), `startIfTrue` after an `if`'s
 * condition, `endBranch` after a branch's children. Each receives the CURRENT block (null in
 * unreachable code) BEFORE the walker acts on the node.
 *
 * Iterative, on an explicit task stack like upstream's walker: no host frame per level.
 *
 * @license Apache-2.0
 */

import { type Expression, ExpressionKind, labelName } from '../ir/expressions.ts';
import { Unreachable } from '../ir/types.ts';
import { visitChildren } from '../ir/walk.ts';
import type { WTOBlock } from './wto.ts';

/** A basic block: user contents, successors (fall-through first) and predecessors. */
export interface CFGBlock<C> extends WTOBlock {
  contents: C;
  in: CFGBlock<C>[];
  out: CFGBlock<C>[];
}

/** The walk's callbacks. */
export interface CFGWalkerHooks<C> {
  /** Contents for a new block. */
  contents(): C;
  /** A node, after its children. */
  visit?(e: Expression, current: CFGBlock<C> | null): void;
  /** An `if`, after its condition and before its arms. */
  startIfTrue?(e: Expression, current: CFGBlock<C> | null): void;
  /** A branch (`br`, `br_if`, `br_table`, `br_on_*`), after its children. */
  endBranch?(e: Expression, current: CFGBlock<C> | null): void;
}

/** Options as upstream's walker has them. */
export interface CFGWalkerOptions {
  /**
   * Do not end a block at a call outside any `try` (upstream `ignoreBranchesOutsideOfFunc`): a
   * user that only reads locals does not care that a call may leave the function.
   */
  readonly ignoreBranchesOutsideOfFunc?: boolean;
  /** The module has exception handling (upstream checks the feature before modelling a throw). */
  readonly exceptionHandling?: boolean;
  /** The function frame's label, if it has one: a branch to it leaves the function. */
  readonly bodyLabel?: string | undefined;
}

/** The CFG of a function. */
export interface WalkedCFG<C> {
  readonly entry: CFGBlock<C>;
  /** Where the function exits normally: the one exiting block or a synthetic one; may be null. */
  readonly exit: CFGBlock<C> | null;
  /** Every block, in reverse postorder. */
  readonly blocks: CFGBlock<C>[];
  /** The top of every loop (one with no back edge included). */
  readonly loopTops: CFGBlock<C>[];
}

/** The most edges from one try's throwing blocks to its catches before they share a block. */
const MAX_THROW_EDGES = 4096;

/** The key under which branches to the function frame collect. */
const FRAME = '\u0000frame';

type Task = () => void;

/** Build a function body's CFG as upstream's `CFGWalker` does. */
export function walkCFG<C>(
  body: Expression,
  hooks: CFGWalkerHooks<C>,
  options: CFGWalkerOptions = {},
): WalkedCFG<C> {
  const ignoreOutside = options.ignoreBranchesOutsideOfFunc ?? false;
  const eh = options.exceptionHandling ?? true;
  const blocks: CFGBlock<C>[] = [];
  const loopTops: CFGBlock<C>[] = [];
  const branches = new Map<string, (CFGBlock<C> | null)[]>();
  const ifLastBlockStack: (CFGBlock<C> | null)[] = [];
  const loopLastBlockStack: (CFGBlock<C> | null)[] = [];
  const tryLastBlockStack: (CFGBlock<C> | null)[] = [];
  /** Per enclosing try / try_table: the blocks holding a throwing instruction. */
  const throwingInstsStack: (CFGBlock<C> | null)[][] = [];
  /** The enclosing tries, matching throwingInstsStack. */
  const tryStack: Expression[] = [];
  const processCatchStack: (CFGBlock<C> | null)[][] = [];
  const catchIndexStack: number[] = [];
  /**
   * Each enclosing label: its scope's own key (this IR may reuse a name in a nested scope, which
   * binaryen's never does, so branches collect by scope, not by name) and how many tries enclosed
   * its construct (for `delegate`).
   */
  const labelScopes: { name: string; id: string; tryDepth: number; isTry: boolean }[] = [];
  /** Per entry of tryStack: how many label scopes were open outside it (`delegate` looks there). */
  const tryScopeBase: number[] = [];
  let scopeIds = 0;
  let current: CFGBlock<C> | null = null;
  let exit: CFGBlock<C> | null = null;
  let hasSyntheticExit = false;

  const makeBlock = (): CFGBlock<C> => ({
    contents: hooks.contents(),
    in: [],
    out: [],
    index: 0,
    inQueue: false,
  });
  const startBasicBlock = (): CFGBlock<C> => {
    current = makeBlock();
    blocks.push(current);
    return current;
  };
  const link = (from: CFGBlock<C> | null, to: CFGBlock<C> | null): void => {
    if (from === null || to === null) return;
    from.out.push(to);
    to.in.push(from);
  };
  /** The innermost open scope named `name` among the first `below`. */
  const resolve = (name: string, below = labelScopes.length) => {
    for (let j = below - 1; j >= 0; j--) {
      if (labelScopes[j]!.name === name) return labelScopes[j]!;
    }
    return undefined;
  };
  /** Where branches to `name` collect: its scope, or the frame when no construct declares it. */
  const key = (name: string, below?: number): string =>
    name === '' ? FRAME : resolve(name, below)?.id ?? FRAME;
  const addBranch = (name: string, from: CFGBlock<C> | null, below?: number): void => {
    // Upstream records the current block even when it is null (unreachable): link ignores it,
    // but the target still starts a new block.
    const k = key(name, below);
    let list = branches.get(k);
    if (list === undefined) {
      list = [];
      branches.set(k, list);
    }
    list.push(from);
  };

  /** A labelled construct's end: its scope closes, and branches to it arrive at a new block. */
  const endScope = (name: string): void => {
    if (name === '') return;
    const k = labelScopes.pop()!.id;
    const origins = branches.get(k);
    if (origins === undefined) return;
    branches.delete(k);
    const last = current;
    startBasicBlock();
    link(last, current); // fall-through
    for (const origin of origins) link(origin, current);
  };

  const doEndReturn = (): void => {
    const last = current;
    current = null;
    if (exit === null) {
      exit = last;
    } else if (!hasSyntheticExit) {
      const lastExit = exit;
      exit = makeBlock();
      link(lastExit, exit);
      link(last, exit);
      hasSyntheticExit = true;
    } else {
      link(last, exit);
    }
  };

  const doEndThrowingInst = (): void => {
    for (let i = throwingInstsStack.length - 1; i >= 0;) {
      const t = tryStack[i]!;
      if (t.kind === ExpressionKind.Try && t.delegate !== undefined) {
        const target = labelName(t.delegate);
        // The label is one outside this try; none (the frame) delegates to the caller.
        const scope = resolve(target, tryScopeBase[i]!);
        if (scope === undefined) break;
        // Skip to the tries outside the target label (to the target try itself, if it is one).
        const next = scope.isTry ? scope.tryDepth : scope.tryDepth - 1;
        if (next >= i) {
          throw new Error(`cfg-walker: delegate to "${target}" does not leave its try`);
        }
        i = next;
        continue;
      }
      throwingInstsStack[i]!.push(current);
      if (t.kind === ExpressionKind.Try && t.catches.some((c) => c.tag === undefined)) break;
      if (t.kind === ExpressionKind.TryTable && t.catches.some((c) => c.tag === undefined)) break;
      i--;
    }
  };

  /**
   * The blocks that throw to the innermost try's `catches` catches. Where that makes many edges, one
   * empty block they all go to: 4,000 calls under 4,000 catches took 16 million (upstream's too).
   */
  const throwers = (catches: number): (CFGBlock<C> | null)[] => {
    const preds = throwingInstsStack[throwingInstsStack.length - 1]!;
    if (catches < 2 || preds.length * catches <= MAX_THROW_EDGES) return preds;
    const dispatch = makeBlock();
    blocks.push(dispatch);
    for (const pred of preds) link(pred, dispatch);
    return [dispatch];
  };

  const doEndCall = (): void => {
    doEndThrowingInst();
    if (throwingInstsStack.length > 0 || !ignoreOutside) {
      const last = current;
      link(last, startBasicBlock());
    }
  };

  const tasks: Task[] = [];
  const pushLabel = (name: string, isTry: boolean): void => {
    if (name !== '') {
      labelScopes.push({ name, id: String(scopeIds++), tryDepth: tryStack.length, isTry });
    }
  };
  const popLabel = (name: string): void => {
    if (name !== '') labelScopes.pop();
  };

  const scan = (e: Expression): void => {
    switch (e.kind) {
      case ExpressionKind.Block: {
        tasks.push(() => {
          endScope(e.label);
        });
        scanChildren(e);
        tasks.push(() => pushLabel(e.label, false));
        return;
      }
      case ExpressionKind.Region:
        // An unnamed block in binaryen: its type never starts unreachable code.
        scanChildren(e);
        return;
      case ExpressionKind.If: {
        // A label on an `if` is a block around it.
        tasks.push(() => {
          endScope(e.label);
        });
        tasks.push(() => {
          // doEndIf
          const last = current;
          startBasicBlock();
          link(last, current);
          if (e.ifFalse !== null) {
            link(ifLastBlockStack[ifLastBlockStack.length - 1]!, current);
            ifLastBlockStack.pop();
          } else {
            link(ifLastBlockStack[ifLastBlockStack.length - 1]!, current);
          }
          ifLastBlockStack.pop();
        });
        if (e.ifFalse !== null) {
          const ifFalse = e.ifFalse;
          tasks.push(() => scan(ifFalse));
          tasks.push(() => {
            // doStartIfFalse
            ifLastBlockStack.push(current);
            link(ifLastBlockStack[ifLastBlockStack.length - 2]!, startBasicBlock());
          });
        }
        tasks.push(() => scan(e.ifTrue));
        tasks.push(() => {
          // doStartIfTrue
          hooks.startIfTrue?.(e, current);
          const last = current;
          link(last, startBasicBlock());
          ifLastBlockStack.push(last);
        });
        tasks.push(() => scan(e.condition));
        tasks.push(() => pushLabel(e.label, false));
        return;
      }
      case ExpressionKind.Loop: {
        tasks.push(() => {
          // doEndLoop
          const last = current;
          link(last, startBasicBlock());
          if (e.label !== '') {
            const loopStart = loopLastBlockStack[loopLastBlockStack.length - 1]!;
            const k = key(e.label);
            for (const origin of branches.get(k) ?? []) link(origin, loopStart);
            branches.delete(k);
          }
          loopLastBlockStack.pop();
          popLabel(e.label);
        });
        scanChildren(e);
        tasks.push(() => {
          // doStartLoop
          pushLabel(e.label, false);
          const last = current;
          startBasicBlock();
          loopTops.push(current!);
          link(last, current);
          loopLastBlockStack.push(current);
        });
        return;
      }
      case ExpressionKind.Call:
      case ExpressionKind.CallIndirect:
      case ExpressionKind.CallRef: {
        if (e.isReturn === true) tasks.push(doEndReturn);
        else if (eh) tasks.push(doEndCall);
        scanChildren(e);
        return;
      }
      case ExpressionKind.Return:
        tasks.push(doEndReturn);
        scanChildren(e);
        return;
      case ExpressionKind.Try: {
        tasks.push(() => {
          endScope(e.label);
        });
        tasks.push(() => {
          // doEndTry
          startBasicBlock();
          for (const last of processCatchStack[processCatchStack.length - 1]!) link(last, current);
          link(tryLastBlockStack[tryLastBlockStack.length - 1]!, current);
          tryLastBlockStack.pop();
          processCatchStack.pop();
          catchIndexStack.pop();
        });
        for (const c of e.catches) {
          tasks.push(() => {
            // doEndCatch
            processCatchStack[processCatchStack.length - 1]![
              catchIndexStack[catchIndexStack.length - 1]!
            ] = current;
            catchIndexStack[catchIndexStack.length - 1]!++;
          });
          tasks.push(() => scan(c.body));
          tasks.push(() => {
            // doStartCatch
            current = processCatchStack[processCatchStack.length - 1]![
              catchIndexStack[catchIndexStack.length - 1]!
            ]!;
          });
        }
        tasks.push(() => {
          // doStartCatches
          // 🔧 In its catches the try is over: a `delegate` there to its label goes past it.
          if (e.label !== '') labelScopes[labelScopes.length - 1]!.isTry = false;
          tryLastBlockStack.push(current);
          const last = current;
          const entries: (CFGBlock<C> | null)[] = [];
          for (let i = 0; i < e.catches.length; i++) entries.push(startBasicBlock());
          processCatchStack.push(entries);
          current = last;
          for (const pred of throwers(entries.length)) {
            for (const entry of entries) link(pred, entry);
          }
          throwingInstsStack.pop();
          tryStack.pop();
          tryScopeBase.pop();
          catchIndexStack.push(0);
        });
        tasks.push(() => scan(e.body));
        tasks.push(() => {
          // doStartTry
          tryScopeBase.push(labelScopes.length);
          pushLabel(e.label, true);
          throwingInstsStack.push([]);
          tryStack.push(e);
        });
        return;
      }
      case ExpressionKind.TryTable: {
        tasks.push(() => {
          endScope(e.label);
        });
        tasks.push(() => {
          // doEndTryTable: each catch's destination is reached from every throwing block.
          const preds = throwers(e.catches.length);
          const seen = new Set<string>();
          for (const c of e.catches) {
            const target = labelName(c.target);
            if (seen.has(target)) continue;
            seen.add(target);
            // A catch names a label outside the try_table: its own scope does not count.
            const below = labelScopes.length - (e.label === '' ? 0 : 1);
            for (const pred of preds) addBranch(target, pred, below);
          }
          throwingInstsStack.pop();
          tryStack.pop();
          tryScopeBase.pop();
        });
        scanChildren(e);
        tasks.push(() => {
          // doStartTryTable (the label's scope opens with it, so a `delegate` sees this try_table
          // as not a `try`, as binaryen's wrapper block)
          tryScopeBase.push(labelScopes.length);
          pushLabel(e.label, false);
          throwingInstsStack.push([]);
          tryStack.push(e);
        });
        return;
      }
      case ExpressionKind.Throw:
      case ExpressionKind.Rethrow:
      case ExpressionKind.ThrowRef:
        tasks.push(() => {
          doEndThrowingInst();
          current = null;
        });
        scanChildren(e);
        return;
      case ExpressionKind.Break:
      case ExpressionKind.Switch:
      case ExpressionKind.BrOn:
        tasks.push(() => {
          hooks.endBranch?.(e, current);
          const targets = e.kind === ExpressionKind.Switch
            ? [...new Set([...e.targets.map(labelName), labelName(e.defaultTarget)])]
            : [labelName(e.target)];
          for (const target of targets) addBranch(target, current);
          if (e.type !== Unreachable) {
            const last = current;
            link(last, startBasicBlock()); // we might fall through
          } else {
            current = null;
          }
        });
        scanChildren(e);
        return;
      default:
        if (e.type === Unreachable) {
          tasks.push(() => {
            current = null;
          });
        }
        scanChildren(e);
        return;
    }
  };

  /** Upstream's PostWalker scan: the visit after the children, the children in order. */
  const scanChildren = (e: Expression): void => {
    if (hooks.visit !== undefined && e.kind !== ExpressionKind.Region) {
      const visit = hooks.visit;
      tasks.push(() => visit(e, current));
    }
    const kids: Expression[] = [];
    visitChildren(e, (k) => kids.push(k));
    for (let i = kids.length - 1; i >= 0; i--) {
      const k = kids[i]!;
      tasks.push(() => scan(k));
    }
  };

  startBasicBlock();
  const entry = current!;
  tasks.push(() => scan(body));
  while (tasks.length > 0) tasks.pop()!();
  // Binaryen's reader wraps a body that branches to the function frame in a named block.
  const frameOrigins = branches.get(FRAME);
  if (frameOrigins !== undefined) {
    branches.delete(FRAME);
    const last = current;
    startBasicBlock();
    link(last, current);
    for (const origin of frameOrigins) link(origin, current);
  }
  if (current !== null) doEndReturn();
  if (hasSyntheticExit) blocks.push(exit!);
  if (branches.size > 0) {
    throw new Error(
      `cfg-walker: branch to "${[...branches.keys()][0]}", which no construct declares`,
    );
  }
  return { entry, exit, blocks, loopTops };
}
