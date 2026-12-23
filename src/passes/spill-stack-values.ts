// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * @module passes/spill-stack-values
 *
 * Makes the value a `pop` stands for EXPLICIT wherever a pass could lose it —
 * One front end, stage 2, inventory row R11'.
 *
 * The wabt-ts reader is byte-faithful, so where the binary leaves a value on the
 * operand stack and a later INSTRUCTION takes it, the reader keeps the producer
 * where it was and gives the consumer a `pop`. What connects the two is the wasm
 * stack itself: nothing in the tree says which node the `pop` will find. That is
 * right for fidelity and wrong for optimization — a pass only has to put a BLOCK
 * BOUNDARY between them and the value is out of reach:
 *
 *     local.get 0          ⟶  local.get 0
 *     return (pop)             (block (local.set 3 (pop)) …)   ← invalid
 *
 * which is what `Inlining` did at -O3 to `spec/nop/nop.0.wasm` and
 * `spec/br/br.0.wasm`: "not enough arguments on the stack for local.set". A block
 * body cannot consume the enclosing frame's stack.
 *
 * binaryen-ts's decoder (deleted at 1.6.0) never had the problem because it
 * spilled while decoding (`wasm-parser.ts`'s `pop`): the value goes into a fresh local AT ITS ORIGINAL
 * POSITION and the consumer reads that local. This does the same to a finished
 * tree, so route B reaches the passes in the shape they were written for, while
 * the reader's own output stays byte-exact — a `pop` writes nothing, and this runs
 * only when a pass is going to run.
 *
 * **Which values.** Only those a pass can separate: a value produced by one
 * region-level INSTRUCTION and consumed by a later one. Everything else is left
 * exactly as it is, because binaryen-ts's decoder leaves it too and the two routes
 * must agree:
 *
 * - a value produced by a SIBLING OPERAND of the same node — `i32.sub(pop, call)`,
 *   where the call's first result is the `pop` — stays. The two live in one node;
 *   there is nothing between them to move.
 * - an ENTRY value (a carrier's parameter, a `catch` handler's payload, R13 / R14)
 *   stays a `pop`: no instruction produced it. `lowerBlockParams` is what turns a
 *   carrier's into locals.
 * - a MULTI-result producer stays: its values are spread across the tree (the node
 *   for its last, sibling `pop`s for the earlier ones), so no one node is "the
 *   value" to spill and one local cannot hold a tuple. The decoder's own rule is
 *   the same — "a `Pop` must be consumed in place, never spilled".
 * - a value that stands UNDER a `br_on_*` on its way to its consumer stays. A
 *   `br_on` carries the stack beneath its operands to its label when it branches
 *   and LEAVES it there when it falls through; the reader keeps those values as
 *   preceding statements (`values` empty) because the fall-through consumes them
 *   later. Spilled, the branch finds only its own operands: `(block (result i32
 *   i32 eqref) i32.const 1 i32.const 2 (call $f (br_on_cast_desc_eq 0 …)) …)`
 *   came out "expected 3 elements on the stack for branch, found 1" at every
 *   optimization level (`proposals/custom-descriptors`, 2026-09-29, the first
 *   run of the proposals behaviour gate).
 *
 * **Which rewrite.** `local.set $t` where the producer stood and `local.get $t` at
 * the `pop` — except when the consumer is the very NEXT instruction, where the
 * producer simply moves into the `pop`'s place, as the decoder does when the value
 * is still on top of its list. A `pop` that finds NOTHING (stack-polymorphic code)
 * becomes `unreachable`: that is the phantom value wasm gives it, and unlike a
 * `pop` it is self-contained.
 *
 * **Values NOTHING takes** (open-work 13, the code lens). Where an
 * `unreachable`-typed instruction made the stack polymorphic, the values still on
 * it are discarded — valid wasm, kept by the reader as written. Left so, a pass
 * that wraps the code after them in a block leaves them on a stack that is no
 * longer polymorphic, and the module is invalid (`Inlining` did it).
 *
 * So such a value standing as a STATEMENT is dropped where it stands, as binaryen's reader reads it.
 * One the reader made an OPERAND — `(i64.add (i32.shl …) (… (unreachable)))`, where the add really
 * takes the bottom value — means its consumer never runs, and what never runs is cut first
 * ({@link cutDeadCode}).
 *
 * Which values nothing takes is the derivation's to say ({@link Discarded}), like
 * the `pop` origins.
 *
 * ⚠️ Which node a `pop` will find is not something to re-derive here: it takes
 * every arity rule in the language (a `br_if`'s target, a multi-value call, a
 * polymorphic stack). `deriveTypes` already simulates exactly that to type the
 * `pop`s, so it records the origins on request (`PopSources`) and this step only
 * decides what to do with them. A second copy of the simulation is what the first
 * attempt at this file was, and it mistook `i32.sub(pop, call)` for a `pop` with
 * nothing behind it — 10 multi-value tests, and the trees it produced TRAPPED.
 */

import {
  type BreakExpr,
  type Expression,
  ExpressionKind,
  type IfExpr,
  makeDrop,
  makeLocalGet,
  makeLocalSet,
  makePop,
  makeUnreachable,
  type RegionExpr,
  type SwitchExpr,
  typeOf,
} from '../ir/expressions.ts';
import { deriveTypes, type Discarded, type PopSources, slots } from '../ir/derive-types.ts';
import type { ValueType } from '../ir/gc-types.ts';
import { Unreachable } from '../ir/types.ts';
import type { WasmFunction, WasmModule } from '../ir/module.ts';
import { mapExpression, mapWithSequences, visitChildren, walkExpression } from '../ir/walk.ts';
import { isTransfer, operandsInOrder } from '../ir/phantoms.ts';
import { varIndex } from '../ir/ir.ts';
import { NestingLimitError } from '../ir/nesting.ts';
import { pushAll } from '../core/arrays.ts';

/**
 * The values left on the stack that the branches of one module may carry and still be optimized:
 * each is a node every pass then walks, and a `br_if` of 1,000 asks for them in two bytes. 🔧 Past
 * 100,000 the branches were left as they stood, and the module came out invalid (the 4.3.0 review).
 */
export const MAX_BRANCH_VALUES = 250_000;

/** Every sequence of instructions in `e`'s subtree, each with its own stack. */
function regionsIn(e: Expression): { children: readonly Expression[] }[] {
  const out: { children: readonly Expression[] }[] = [];
  // On an explicit stack of tasks (nesting option 2, 2026-11-30): a region is recorded, then its
  // instructions walked; a node's regions, then its operands. Each node's tasks are pushed in
  // reverse, so they run in that order and `out` lists the regions as the recursion did, which
  // held ~2,550 nested blocks on V8 at -O1.
  type Task = { add: { children: readonly Expression[] } } | { walk: Expression };
  const tasks: Task[] = [{ walk: e }];
  const schedule = (list: Task[]) => {
    for (let i = list.length - 1; i >= 0; i--) tasks.push(list[i]!);
  };
  while (tasks.length > 0) {
    const t = tasks.pop()!;
    if ('add' in t) {
      out.push(t.add);
      schedule(t.add.children.map((c) => ({ walk: c })));
      continue;
    }
    const n = t.walk;
    const next: Task[] = [];
    let operands = true;
    switch (n.kind) {
      case ExpressionKind.Region: // a function body, or one reached on its own
        next.push({ add: n as RegionExpr });
        operands = false;
        break;
      case ExpressionKind.Block:
        next.push({ add: n });
        operands = false;
        break;
      case ExpressionKind.Loop:
      case ExpressionKind.TryTable:
        next.push({ add: n.body });
        operands = false;
        break;
      case ExpressionKind.If: {
        next.push({ add: (n as IfExpr).ifTrue });
        if ((n as IfExpr).ifFalse !== null) next.push({ add: (n as IfExpr).ifFalse! });
        break; // the condition and the parameters belong to the enclosing stack
      }
      case ExpressionKind.Try:
        next.push({ add: n.body });
        for (const c of n.catches) next.push({ add: c.body });
        break;
      default:
        break;
    }
    // Operands can hold carriers of their own: `(i32.add (block …) …)`.
    if (operands) { for (const c of operandsIn(n)) next.push({ walk: c }); }
    schedule(next);
  }
  return out;
}

/** `e`'s operands — its children other than the instruction sequences it owns. */
function operandsIn(e: Expression): Expression[] {
  const out: Expression[] = [];
  if ('params' in e && e.params) pushAll(out, e.params.values);
  switch (e.kind) {
    case ExpressionKind.Block:
    case ExpressionKind.Loop:
    case ExpressionKind.TryTable:
    case ExpressionKind.Try:
      return out;
    case ExpressionKind.If:
      out.push((e as IfExpr).condition);
      return out;
    default: {
      // Everything else holds only operands. DIRECT children only: the callers
      // walk themselves, and `mapExpression` here (which recurses the whole
      // subtree) made the walk re-enter every descendant until the stack blew.
      visitChildren(e, (c) => {
        if (c.kind === ExpressionKind.Region) {
          // A construct with instructions of its own that the switch above does
          // not list — a new kind. Refuse rather than treat them as operands.
          throw new Error(
            `spill-stack-values: ${String(e.kind)} holds a region it did not declare`,
          );
        }
        out.push(c);
      });
      return out;
    }
  }
}

/** How many values `e` leaves on the stack. */
function producedCount(e: Expression): number {
  return slots(typeOf(e)).length;
}

/**
 * Makes every stack-held value explicit in `module`, in place. Returns how many
 * functions were rewritten.
 */
export function spillStackValues(module: WasmModule): number {
  // Nothing to make explicit unless the tree HOLDS a `pop`, or a value left on
  // the stack. Worth checking first
  // rather than deriving types to find out: a module built by hand or by a pass
  // has none, and asking `deriveTypes` about one costs a full walk — and can
  // fail, since a hand-built module may name a function it does not contain
  // (6 tests did exactly that when this ran unconditionally).
  if (!module.functions.some((f) => holdsStackValue(f.body as unknown as Expression))) return 0;
  const sources: PopSources = new Map();
  const discarded: Discarded = new Set();
  try {
    deriveTypes(module, sources, discarded);
  } catch {
    // The stack cannot be simulated, so which value each `pop` takes is unknown
    // and there is nothing safe to rewrite. Route B's trees always come through
    // `prepareForPasses`, which derives types already, so this is a tree from
    // somewhere else — left exactly as it was, which is what it got before.
    return 0;
  }
  const changed = new Set<WasmFunction>();
  const named = { values: 0 };
  for (const f of module.functions) {
    if (nameBranchValues(f, named)) changed.add(f);
    if (!holdsDeadCode(f)) continue;
    cutDeadCode(f);
    changed.add(f);
  }
  if (changed.size > 0) {
    // `sources` and `discarded` name nodes by identity, and the cut rebuilt them.
    sources.clear();
    discarded.clear();
    try {
      deriveTypes(module, sources, discarded);
    } catch {
      return changed.size; // as above: nothing more is safe to rewrite
    }
  }
  for (const f of module.functions) {
    let rewrote = false;
    for (const region of regionsIn(f.body as unknown as Expression)) {
      if (rewriteRegion(region, f, sources, discarded)) rewrote = true;
    }
    if (rewrote) changed.add(f);
  }
  return changed.size;
}

/**
 * Gives each `br`, `br_if` and `br_table` of `f` a `pop` for every value it carries that an earlier
 * statement left; whether there was one. The reader leaves those out, and no pass could tell such a
 * branch from one that carries nothing: RemoveUnusedBrs took a `br_if` of an `i32` for one, and its
 * block came out without its result (random programs, 2026-12-23).
 *
 * @throws {NestingLimitError} past {@link MAX_BRANCH_VALUES} in the module, counted in `named`.
 */
function nameBranchValues(f: WasmFunction, named: { values: number }): boolean {
  const carried = new Map<string, readonly ValueType[] | undefined>();
  const branches = new Set<BreakExpr | SwitchExpr>();
  const label = (name: string | null | undefined, types: readonly ValueType[]) => {
    if (!name) return;
    const known = carried.get(name);
    // Two of one name: known only when they are alike.
    if (carried.has(name) && known?.length !== types.length) carried.set(name, undefined);
    else carried.set(name, types);
  };
  label(f.bodyFrameLabel, f.sig.results);
  walkExpression(f.body, (e) => {
    if (e.kind === ExpressionKind.Break || e.kind === ExpressionKind.Switch) branches.add(e);
    else if (e.kind === ExpressionKind.Loop) label(e.label, e.params?.types ?? []);
    else if ('label' in e) label(e.label as string | null, slots(typeOf(e)));
  });
  let any = false;
  for (const b of branches) {
    const to = b.kind === ExpressionKind.Break ? b.target : b.defaultTarget;
    const types = to.kind === 'name' ? carried.get(to.name) ?? [] : [];
    const n = types.length - b.values.length;
    if (n <= 0) continue;
    named.values += n;
    if (named.values > MAX_BRANCH_VALUES) {
      throw new NestingLimitError(
        'optimizer',
        `the module's branches carry more than ${MAX_BRANCH_VALUES} values that earlier ` +
          'instructions left on the stack, the most this optimizer names',
      );
    }
    (b as { values: Expression[] }).values = [...types.slice(0, n).map(makePop), ...b.values];
    any = true;
  }
  return any;
}

/** Whether a list goes on past a transfer in `f`, or a transfer is an operand. */
export function holdsDeadCode(f: WasmFunction): boolean {
  let found = false;
  walkExpression(f.body, (e) => {
    if (found) return;
    found = e.kind === ExpressionKind.Region || e.kind === ExpressionKind.Block
      ? e.children.slice(0, -1).some(isTransfer) || operandsInOrder(e).some(isTransfer)
      : operandsInOrder(e).some(isTransfer);
  });
  return found;
}

/**
 * {@link cutDeadCode} in each function of `module` that holds some and a `pop`: the `pop` may be a
 * phantom, since a pass cut the instruction that left its value. `(call $two (pop) (block (result i32
 * i32) … (unreachable)))`, its block made the bare `unreachable`, was inlined with the `pop` as code
 * that runs (the 4.3.0 review). Asked after every pass.
 */
export function cutPhantoms(module: WasmModule): void {
  for (const f of module.functions) {
    let holdsPop = false;
    walkExpression(f.body, (e) => {
      if (e.kind === ExpressionKind.Pop) holdsPop = true;
    });
    if (holdsPop && holdsDeadCode(f)) cutDeadCode(f);
  }
}

/** {@link cutDeadCode} in each function of `module` that holds some; whether one did. */
export function cutDeadCodeIn(module: WasmModule): boolean {
  const holding = module.functions.filter(holdsDeadCode);
  holding.forEach(cutDeadCode);
  return holding.length > 0;
}

/**
 * Cuts, in `f`, what never runs since control has left before it: an instruction one of whose
 * operands is a transfer (`br`, `return`, `throw`, `unreachable` …), at any depth, becomes the
 * operands before that one, evaluated in order, and the transfer; and a list ends at a transfer.
 *
 * No pass was written for such code: its operands may be phantoms, or values the instruction does
 * not take. One of them was made an `unreachable` that ran before a call and a throw, a local was
 * typed `unreachable`, blocks were given types the code around them did not fit. Each was mended
 * where it showed, until the 4.3.0 review found five more at once.
 */
export function cutDeadCode(f: WasmFunction): void {
  (f as { body: RegionExpr }).body = mapWithSequences(f.body as RegionExpr, (n) => {
    if (isTransfer(n)) return { sequence: [n] }; // in a list, itself; else its consumer goes
    if (n.kind !== ExpressionKind.Region && n.kind !== ExpressionKind.Block) return n;
    const end = n.children.findIndex(isTransfer);
    // A phantom before the transfer that made it one stands for nothing.
    const children = (end < 0 ? n.children : n.children.slice(0, end + 1))
      .filter((c) => c.kind !== ExpressionKind.Pop || typeOf(c) !== Unreachable);
    return children.length === n.children.length ? n : { ...n, children };
  });
}

/** One sequence: spill what a pass could separate, drop what nothing takes, leave the rest. */
function rewriteRegion(
  holder: { children: readonly Expression[] },
  f: WasmFunction,
  sources: PopSources,
  discarded: Discarded,
): boolean {
  const children = holder.children;
  const indexOf = new Map<Expression, number>();
  children.forEach((c, i) => indexOf.set(c, i));
  /** The statement whose operands hold a node (not an owned sequence's): where a nested producer's extra values come from. */
  const statementOf = new Map<Expression, number>();
  /** Each child's `pop`s, in its own operands (not in a sequence it owns), in `operandsIn`'s order. */
  const popsAt: Expression[][] = [];
  /** Whether each child is, or its own operands hold, a `br_on_*`. */
  const brOnAt: boolean[] = [];
  // One walk for the three, on a worklist and not the host stack (open-work 60 B2): a node, then
  // each operand's whole subtree in order.
  children.forEach((c, i) => {
    const pops: Expression[] = [];
    let brOn = false;
    const work = [c];
    while (work.length > 0) {
      const n = work.pop()!;
      statementOf.set(n, i);
      if (n.kind === ExpressionKind.BrOn) brOn = true;
      if (n.kind === ExpressionKind.Pop && n !== c) pops.push(n);
      const ops = operandsIn(n);
      for (let k = ops.length - 1; k >= 0; k--) work.push(ops[k]!);
    }
    popsAt.push(pops);
    brOnAt.push(brOn);
  });
  /** The last child up to each that holds a `br_on_*`, or -1. */
  const lastBrOn: number[] = [];
  brOnAt.forEach((has, j) => lastBrOn.push(has ? j : lastBrOn[j - 1] ?? -1));
  /** A `br_on` runs after producer `i` and no later than consumer `j`: it reads `i`'s value. */
  const underBrOn = (i: number, j: number): boolean => lastBrOn[j]! > i;

  const replacement = new Map<Expression, Expression>();
  const spilled = new Map<number, number>(); // producer index -> local slot
  const nested = new Set<number>(); // producer indices moved into their consumer
  /** The children, with what was moved into them, that keep a `pop`: they take from the stack. */
  const taking = new Set<number>();
  for (const j of children.keys()) {
    const pops = popsAt[j]!;
    /**
     * Whether `pop` must stay a `pop` — its value stays on the stack: an entry
     * value, a tuple's value, one a `br_on` carries. A phantom is not one (it
     * becomes `unreachable`, which pushes nothing and ends the stack).
     */
    const stays = (pop: Expression): boolean => {
      const from = sources.get(pop);
      if (from === undefined) return false;
      if (from === 'entry') return true;
      // What a `br_on` leaves are the values it carries, not a value of its own: moved into its
      // consumer, it ran where they were gone (the 4.3.0 review).
      if (from.kind === ExpressionKind.BrOn) return true;
      const s = statementOf.get(from);
      if (s === undefined || s >= j) return false; // a sibling operand: produced in place
      // A value an earlier statement left: a tuple's, a nested producer's
      // extra result, one a `br_on` carries — or a statement's own, which is
      // spilled below unless it, too, is kept.
      return indexOf.get(from) === undefined || producedCount(from) !== 1 || underBrOn(s, j);
    };
    // 🔧 The pops of one statement are consumed in evaluation order, the
    // deeper stack slot first. A `local.get` (or a nested producer) put in for
    // an EARLIER pop pushes its value on top of what a LATER one that stays
    // was to take, and the later one takes the wrong value — `i32.add (pop)
    // (… (local.tee (pop)) …)` over `i32.const 4; call $two_results;
    // local.set`: the first pop became `local.get`, the `local.tee` took that
    // i32 for its f64. So once any pop stays, every pop before it stays too
    // (found by E4: upstream's `wasm-ctor-eval` output, -Oz, V8 refused it).
    const lastStay = pops.reduce((last, pop, k) => (stays(pop) ? k : last), -1);
    if (lastStay >= 0) taking.add(j);
    for (const [k, pop] of pops.entries()) {
      const from = sources.get(pop);
      if (from === undefined) {
        // Nothing behind it: stack-polymorphic code, where the phantom value is
        // of the bottom type. `unreachable` IS that value.
        replacement.set(pop, makeUnreachable());
        continue;
      }
      if (k <= lastStay) continue; // it, or a pop after it, keeps the stack
      if (from === 'entry') continue; // a parameter or a caught payload
      const i = indexOf.get(from);
      if (i === undefined || i >= j) continue; // a sibling operand, not a statement
      if (producedCount(from) !== 1) continue; // a tuple: no one node to spill
      if (underBrOn(i, j)) continue; // a `br_on` carries it too: it must stay on the stack
      // 🔧 Not one that takes from the stack itself, after an operand that no longer does: that
      // one's `local.get` would stand on what it takes. `(call $pair (pop) (i32.xor (pop) (pop)))`
      // on a `try` of two results gave the first's value to the `xor` (random programs, the 4.3.0
      // review; in 4.2.0 too).
      const covered = taking.has(i) && k - 1 > lastStay;
      if (i === j - 1 && !covered && !nested.has(i) && !spilled.has(i)) {
        if (taking.has(i)) taking.add(j);
        nested.add(i);
        replacement.set(pop, from);
        continue;
      }
      let local = spilled.get(i);
      if (local === undefined) {
        local = f.locals.length; // params come first in the one index space
        f.locals.push({ type: typeOf(from) as ValueType });
        spilled.set(i, local);
      }
      replacement.set(pop, makeLocalGet(varIndex(local), typeOf(from) as ValueType));
    }
  }
  // A statement whose value NOTHING takes — still on the stack when a
  // polymorphic point discarded it (`local.get 0; i32.const 8; unreachable`) —
  // is dropped where it stands, as binaryen's reader reads it. Left bare, it is
  // valid only while the code after it stays polymorphic at this level, and a
  // pass that wraps that code in a block ends that: `Inlining` turned a call
  // with an `unreachable` operand into a typed block, and the `then` arm ended
  // with two values on its stack (open-work 13, the code lens; a valid mutant
  // of a wasmtk producer binary). Evaluated as before, so nothing changes at
  // run time.
  // A `br_on` is not one: it leaves its carried values AND its reference, and
  // its node type is the reference alone, so a `drop` would leave the rest.
  const dead = new Set<number>();
  children.forEach((c, j) => {
    if (
      discarded.has(c) && producedCount(c) === 1 && c.kind !== ExpressionKind.BrOn &&
      !spilled.has(j) && !nested.has(j)
    ) {
      dead.add(j);
    }
  });
  if (replacement.size === 0 && dead.size === 0) return false;

  // A producer moved into its consumer is rewritten TOO: it may be the consumer
  // of the statement before it. 🔧 It was inserted as it stood, so in a chain —
  // `block`, `array.get (pop)`, `return (pop)` — the `return` got the ORIGINAL
  // `array.get`, whose `pop` still waited for a `block` that was no longer
  // anywhere: the block was deleted and the module invalid, or, where the types
  // allowed it, silently wrong. Found by the block-parameter lowering (R15),
  // which leaves such chains wherever it splits a statement. A producer always stands BEFORE its
  // consumer, so in statement order it is done by the time it is needed: resolved from the
  // consumer back, a chain cost one host frame a link (open-work 60 B2b).
  const moved = new Map<Expression, Expression>();
  const resolve = (n: Expression): Expression => {
    const r = replacement.get(n);
    return r === undefined ? n : moved.get(r) ?? r;
  };
  const rebuilt: Expression[] = [];
  for (const [j, child] of children.entries()) {
    if (nested.has(j)) { // moved into its consumer
      moved.set(child, mapExpression(child, resolve));
      continue;
    }
    const local = spilled.get(j);
    const held = local !== undefined
      ? makeLocalSet(varIndex(local), child)
      : dead.has(j)
      ? makeDrop(child)
      : child;
    rebuilt.push(mapExpression(held, resolve));
  }
  (holder as { children: Expression[] }).children = rebuilt;
  return true;
}

/**
 * Whether `e`'s subtree holds a `pop`, a statement that leaves a value on its
 * sequence's stack before the end, or a node that never returns INSIDE a
 * statement's operands (where an earlier operand's value may be one nothing
 * takes) — something for this step to make explicit.
 */
function holdsStackValue(e: Expression): boolean {
  let found = false;
  walkExpression(e, (n) => {
    if (n.kind === ExpressionKind.Pop) found = true;
  });
  if (found) return true;
  // Some operand anywhere under `n` is typed unreachable — asked of a worklist, not the host stack
  // (nesting option 2, 2026-11-30: recursing, it held ~2,660 levels of operand chain at -O3).
  const neverReturnsIn = (n: Expression): boolean => {
    const work = operandsIn(n);
    while (work.length > 0) {
      const o = work.pop()!;
      if (typeOf(o) === Unreachable || isTransfer(o)) return true;
      pushAll(work, operandsIn(o));
    }
    return false;
  };
  for (const region of regionsIn(e)) {
    const c = region.children;
    for (let i = 0; i < c.length - 1; i++) if (producedCount(c[i]!) > 0) return true;
    if (c.some(neverReturnsIn) || c.slice(0, -1).some(isTransfer)) return true;
  }
  return false;
}
