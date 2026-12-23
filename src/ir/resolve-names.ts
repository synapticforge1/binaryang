// Ported from WebAssembly/wabt (https://github.com/WebAssembly/wabt)
// Original source: include/wabt/resolve-names.h, src/resolve-names.cc
// Copyright 2016 WebAssembly Community Group participants
// Licensed under the Apache License, Version 2.0

/**
 * @module
 * Resolve symbolic name Vars to index Vars in the IR.
 *
 * The WAT parser emits `{ kind: 'name' }` Vars for symbolic references
 * (`$foo`, `$bar`). `resolveNames` walks the IR and resolves each name-based
 * Var to an `{ kind: 'index' }` Var by looking it up in the module's name
 * binding maps.
 *
 * Errors are accumulated in an {@link ErrorList} rather than thrown.
 */

import { retieCodeMetadata } from './code-metadata-ties.ts';
import { combineResults, Result } from '../core/result.ts';
import { ExternalKind } from '../core/binary.ts';
import { Type } from '../core/types.ts';
import { addError, makeErrorList, unknownLocation } from '../core/error.ts';
import { moduleLimitProblem } from './nesting.ts';
import type { ErrorList, Location } from '../core/error.ts';
import type {
  BlockParams,
  BlockResult,
  Expr,
  Func,
  FuncSignature,
  HeapTypeRef,
  Module,
  RegionExpr,
  StorageType,
  TableCatch,
  TypeUse,
  ValueType,
  Var,
} from './ir.ts';
import { isRefValueType, locOf, mapHeapVar, varIndex } from './ir.ts';
import { countImports } from './ir.ts';
import { visitChildren } from './walk.ts';

// ---------------------------------------------------------------------------
// Name binding map
// ---------------------------------------------------------------------------

/** A node resolved: what annotated `old` annotates the node built for it. */
function retied(old: Expr, done: [Result, Expr]): [Result, Expr] {
  retieCodeMetadata(old, done[1]);
  return done;
}

class NameScope {
  private readonly map = new Map<string, number>();

  bind(name: string, index: number): boolean {
    if (this.map.has(name)) return false;
    this.map.set(name, index);
    return true;
  }

  resolve(name: string): number | undefined {
    return this.map.get(name);
  }
}

// ---------------------------------------------------------------------------
// resolveNames — entry point
// ---------------------------------------------------------------------------

/**
 * Walk a {@link Module} and rewrite every name-form {@link Var}
 * (`{ kind: 'name', name: '$foo' }`) to its index-form (`{ kind: 'index',
 * value: N }`). The binary writer always expects index-form vars; name-form
 * vars left behind silently encode as index 0 (Bug G regression history).
 * Errors for unresolved names accumulate in `errors` rather than throwing.
 */
export function resolveNames(module: Module, errors: ErrorList = makeErrorList()): Result {
  // The one nesting limit, at this public entry too: a module built through the API never passed
  // the reader's or the parser's check, and this walk recurses once per level (C-H4).
  const over = moduleLimitProblem(module);
  if (over !== undefined) {
    addError(errors, unknownLocation(), over);
    return Result.Error;
  }
  const ctx = new ResolveContext(module, errors);
  return ctx.resolveModule();
}

// ---------------------------------------------------------------------------
// ResolveContext
// ---------------------------------------------------------------------------

/** The constructs with regions: each resolved whole by its own arm, labels in scope. */
const STRUCTURED: ReadonlySet<string> = new Set(['block', 'loop', 'if', 'try', 'try_table']);

class ResolveContext {
  private readonly module: Module;
  private readonly errors: ErrorList;
  private hadError = false;

  private funcScope = new NameScope();
  private globalScope = new NameScope();
  private tableScope = new NameScope();
  private memScope = new NameScope();
  private tagScope = new NameScope();
  private typeScope = new NameScope();
  private elemSegScope = new NameScope();
  private dataSegScope = new NameScope();

  // Note: no per-function `localScope` field — see resolveLocalVar. The WAT
  // parser resolves every declared local name at parse time and the binary
  // reader produces only index-vars, so a name-var left in a local ref names
  // no local: resolveLocalVar reports it.
  private labelStack: string[] = [];

  constructor(module: Module, errors: ErrorList) {
    this.module = module;
    this.errors = errors;
  }

  resolveModule(): Result {
    this.buildModuleScopes();
    let result: Result = Result.Ok;

    for (const g of this.module.globals) {
      result = combine(result, this.resolveConstExpr(g.init));
    }

    // Table initializer expressions (reference-types `(table … (init …))` /
    // the binary 0x40 form) carry name-bearing refs (e.g. `ref.func $f`) that
    // must be resolved, or the writer emits index 0 for them.
    for (const t of this.module.tables) {
      result = combine(result, this.resolveConstExpr(t.init));
    }

    // Concrete typed references — `(ref $T)` / `(ref null $T)` — carry a heap
    // type var wherever a value type can appear. Nothing resolved them, so
    // the binary writer hit its fail-loud guard on the first `$T`. Walk every
    // value-type slot in the module.
    this.resolveModuleValueTypes();

    for (const imp of this.module.imports) {
      if (imp.kind === ExternalKind.Func) {
        result = combine(result, this.resolveFunc(imp.func));
      }
    }
    for (const func of this.module.functions) {
      result = combine(result, this.resolveFunc(func));
    }

    for (const seg of this.module.elements) {
      // The active-segment table reference can be a named, non-zero table
      // (`(elem (table $t) …)`); resolve it or the writer emits index 0.
      seg.tableVar = this.resolveTableVar(seg.tableVar);
      result = combine(result, this.resolveConstExpr(seg.offset));
      for (const elemExpr of seg.elemExprs) {
        result = combine(result, this.resolveConstExpr(elemExpr));
      }
    }

    for (const seg of this.module.dataSegments) {
      // Likewise the active-segment memory reference (`(data (memory $m) …)`).
      seg.memoryVar = this.resolveByKind(seg.memoryVar, ExternalKind.Memory);
      result = combine(result, this.resolveConstExpr(seg.offset));
    }

    for (const exp of this.module.exports) {
      exp.var = this.resolveByKind(exp.var, exp.kind);
    }

    if (this.module.start !== undefined) {
      this.module.start = this.resolveFuncVar(this.module.start);
    }

    return combine(result, this.hadError ? Result.Error : Result.Ok);
  }

  private buildModuleScopes(): void {
    for (const [i, t] of this.module.types.entries()) {
      if (t.name) this.typeScope.bind(t.name, i);
    }

    let funcIdx = 0;
    for (const imp of this.module.imports) {
      if (imp.kind === ExternalKind.Func) {
        if (imp.func.name) this.funcScope.bind(imp.func.name, funcIdx);
        funcIdx++;
      }
    }
    const importedFuncs = countImports(this.module, ExternalKind.Func);
    for (const [i, f] of this.module.functions.entries()) {
      if (f.name) this.funcScope.bind(f.name, importedFuncs + i);
    }

    let globalIdx = 0;
    for (const imp of this.module.imports) {
      if (imp.kind === ExternalKind.Global) {
        if (imp.global.name) this.globalScope.bind(imp.global.name, globalIdx);
        globalIdx++;
      }
    }
    const importedGlobals = countImports(this.module, ExternalKind.Global);
    for (const [i, g] of this.module.globals.entries()) {
      if (g.name) this.globalScope.bind(g.name, importedGlobals + i);
    }

    let tableIdx = 0;
    for (const imp of this.module.imports) {
      if (imp.kind === ExternalKind.Table) {
        if (imp.table.name) this.tableScope.bind(imp.table.name, tableIdx);
        tableIdx++;
      }
    }
    const importedTables = countImports(this.module, ExternalKind.Table);
    for (const [i, t] of this.module.tables.entries()) {
      if (t.name) this.tableScope.bind(t.name, importedTables + i);
    }

    let memIdx = 0;
    for (const imp of this.module.imports) {
      if (imp.kind === ExternalKind.Memory) {
        if (imp.memory.name) this.memScope.bind(imp.memory.name, memIdx);
        memIdx++;
      }
    }
    const importedMemories = countImports(this.module, ExternalKind.Memory);
    for (const [i, m] of this.module.memories.entries()) {
      if (m.name) this.memScope.bind(m.name, importedMemories + i);
    }

    let tagIdx = 0;
    for (const imp of this.module.imports) {
      if (imp.kind === ExternalKind.Tag) {
        if (imp.tag.name) this.tagScope.bind(imp.tag.name, tagIdx);
        tagIdx++;
      }
    }
    const importedTags = countImports(this.module, ExternalKind.Tag);
    for (const [i, t] of this.module.tags.entries()) {
      if (t.name) this.tagScope.bind(t.name, importedTags + i);
    }

    for (const [i, s] of this.module.elements.entries()) {
      if (s.name) this.elemSegScope.bind(s.name, i);
    }
    for (const [i, s] of this.module.dataSegments.entries()) {
      if (s.name) this.dataSegScope.bind(s.name, i);
    }
  }

  /**
   * Resolve the heap type inside every concrete typed reference in the
   * module's value-type slots: type-section signatures and struct/array
   * fields, function signatures and locals, globals, tables, and element
   * segment element types.
   */
  private resolveModuleValueTypes(): void {
    const vt = (t: ValueType): ValueType =>
      isRefValueType(t) ? { ...t, heapType: this.resolveHeapTypeVar(t.heapType) } : t;
    // A field's storage type: a packed `i8` / `i16` names nothing to resolve.
    const st = (t: StorageType): StorageType => (t === Type.I8 || t === Type.I16 ? t : vt(t));
    const sig = (s: FuncSignature): void => {
      s.params = s.params.map(vt);
      s.results = s.results.map(vt);
    };

    for (const t of this.module.types) {
      if (t.kind === 'func') sig(t.sig);
      else if (t.kind === 'struct') { for (const f of t.fields) f.type = st(f.type); }
      else if (t.kind === 'array') t.field.type = st(t.field.type);
      // `(sub $super …)` supertypes are type-index references like any other;
      // left unresolved they hit the writer's fail-loud guard.
      if (t.sub !== undefined) {
        t.sub.supertypes = t.sub.supertypes.map((v) => this.resolveTypeVar(v, t.loc));
      }
      // So are custom descriptors' `(describes $x)` and `(descriptor $y)`.
      if (t.describes !== undefined) t.describes = this.resolveTypeVar(t.describes, t.loc);
      if (t.descriptor !== undefined) t.descriptor = this.resolveTypeVar(t.descriptor, t.loc);
    }
    for (const imp of this.module.imports) {
      if (imp.kind === ExternalKind.Func) {
        sig(imp.func.sig);
        // `(import … (func (type $t)))` names a type. synthesizeTypes later
        // overwrites this with a matching index, which is why the pipeline
        // hid it — but resolveNames' own invariant is that no name-var
        // survives, and a caller that skips synthesizeTypes would emit 0.
        if (imp.func.typeVar !== undefined) {
          imp.func.typeVar = this.resolveTypeVar(imp.func.typeVar, locOf(imp.func));
        }
        this.resolveTypeUse(imp.func, locOf(imp.func));
      } else if (imp.kind === ExternalKind.Global) imp.global.type = vt(imp.global.type);
      else if (imp.kind === ExternalKind.Table) imp.table.elemType = vt(imp.table.elemType);
      else if (imp.kind === ExternalKind.Tag) {
        sig(imp.tag.sig);
        // `(tag (type $t))` names a type (Q9), as a function's type-use does.
        if (imp.tag.typeVar !== undefined) {
          imp.tag.typeVar = this.resolveTypeVar(imp.tag.typeVar, locOf(imp.tag));
        }
      }
    }
    for (const f of this.module.functions) {
      sig(f.sig);
      // `(func $f (type $t) …)` names a type. This used to be hidden because
      // synthesizeTypes overwrote `typeVar` with a structurally-matched index
      // afterwards; once that overwrite was correctly suppressed for an
      // explicit type-use, the name-var reached the binary writer.
      if (f.typeVar !== undefined) f.typeVar = this.resolveTypeVar(f.typeVar, locOf(f));
      this.resolveTypeUse(f, locOf(f));
      for (const l of f.locals) l.type = vt(l.type);
    }
    for (const t of this.module.tags) {
      sig(t.sig);
      if (t.typeVar !== undefined) t.typeVar = this.resolveTypeVar(t.typeVar, locOf(t));
    }
    for (const g of this.module.globals) g.type = vt(g.type);
    for (const t of this.module.tables) t.elemType = vt(t.elemType);
    for (const seg of this.module.elements) seg.elemType = vt(seg.elemType);
  }

  private resolveFunc(func: Func): Result {
    // The function frame is the outermost label; a tree made ready for the
    // passes names it (`bodyFrameLabel`), and a branch to it leaves the function.
    this.labelStack = func.bodyFrameLabel === undefined ? [] : [func.bodyFrameLabel];
    return this.resolveExprList(func.body.children);
  }

  /** A constant expression's instructions, where there is one (S6 step 5 item 6 (M2)). */
  private resolveConstExpr(r: RegionExpr | undefined): Result {
    return r === undefined ? Result.Ok : this.resolveExprList(r.children);
  }

  private resolveExprList(exprs: Expr[]): Result {
    let result: Result = Result.Ok;
    for (let i = 0; i < exprs.length; i++) {
      const e = exprs[i];
      if (e === undefined) continue;
      const [r, resolved] = this.resolveExpr(e);
      exprs[i] = resolved;
      result = combine(result, r);
    }
    return result;
  }

  /**
   * One node, resolved. A five-way DISPATCHER on purpose (open-work 13, pass 2):
   * V8 sizes a function's frame for every path through it, and the switch in
   * {@link resolveOperator} is 700 lines, so EVERY level of nesting paid its
   * whole frame — name resolution gave up near 400 nested blocks, the lowest
   * ceiling of any stage. The constructs that nest now recurse through small
   * frames: this one and `resolve<Kind>`. An operator no longer recurses at all:
   * {@link resolveOperatorTree} works its operands out first.
   */
  private resolveExpr(e: Expr): [Result, Expr] {
    const ready = this.ready.get(e);
    if (ready !== undefined) {
      this.ready.delete(e);
      return ready;
    }
    return STRUCTURED.has(e.kind) ? this.resolveStructured(e) : this.resolveOperatorTree(e);
  }

  /**
   * Results {@link resolveOperatorTree} worked out ahead, each waiting for the arm of
   * {@link resolveOperator} that asks for it — which then takes it instead of recursing.
   */
  private readonly ready = new Map<Expr, [Result, Expr]>();

  /**
   * An operator and its operand tree, resolved with NO recursion through
   * {@link resolveOperator} (nesting option 2, 2026-11-30). Every operand below `root` is
   * resolved first, bottom-up and left to right, by an explicit stack — a structured operand
   * (`block`, `if` …) through its own small arm — and held in {@link ready}; then each operator's
   * arm finds its operands there. That frame, sized by a 700-line switch, was the lowest ceiling
   * of any stage: 424 levels of operand chain on Node 22 / 24 / 26 (`wat2wasm` and every writer
   * call it), where the reader holds 780. The arms themselves are unchanged.
   */
  private resolveOperatorTree(root: Expr): [Result, Expr] {
    return runResolveSteps(this.operatorTreeSteps(root));
  }

  /**
   * {@link resolveOperatorTree} as steps: a structured operand is yielded to the driver (its own
   * steps), never resolved by a nested driver — a block in an operand in a block … (inlined calls)
   * was one host frame per level, ~1,420 on Node 22 at -O2.
   */
  private *operatorTreeSteps(root: Expr): ResolveSteps<[Result, Expr]> {
    const added: Expr[] = [];
    const stack: { e: Expr; expanded: boolean }[] = [{ e: root, expanded: false }];
    try {
      while (stack.length > 0) {
        const top = stack[stack.length - 1]!;
        if (!top.expanded) {
          top.expanded = true;
          if (STRUCTURED.has(top.e.kind)) continue; // resolved whole, by its own arm
          const kids: Expr[] = [];
          visitChildren(top.e, (c) => {
            if (c.kind !== 'region' && !this.ready.has(c)) kids.push(c);
          });
          for (let i = kids.length - 1; i >= 0; i--) stack.push({ e: kids[i]!, expanded: false });
          continue;
        }
        stack.pop();
        if (top.e === root) return retied(root, this.resolveOperator(root));
        if (this.ready.has(top.e)) continue; // one node reached twice (a shared operand)
        const done = STRUCTURED.has(top.e.kind)
          ? ((yield this.structuredSteps(top.e)) as [Result, Expr])
          : retied(top.e, this.resolveOperator(top.e));
        this.ready.set(top.e, done);
        added.push(top.e);
      }
      throw new Error('resolve-names: the operand walk lost its root');
    } finally {
      // Every arm takes what it asked for; nothing worked out here outlives this call.
      for (const e of added) this.ready.delete(e);
    }
  }

  /** A structured construct, through its own small arm — on the steps' driver, not the host stack. */
  private resolveStructured(e: Expr): [Result, Expr] {
    return runResolveSteps(this.structuredSteps(e));
  }

  private *structuredSteps(e: Expr): ResolveSteps<[Result, Expr]> {
    switch (e.kind) {
      case 'block':
        return retied(e, yield* this.resolveBlockSteps(e));
      case 'loop':
        return retied(e, yield* this.resolveLoopSteps(e));
      case 'if':
        return retied(e, yield* this.resolveIfSteps(e));
      case 'try':
        return retied(e, yield* this.resolveTrySteps(e));
      case 'try_table':
        return retied(e, yield* this.resolveTryTableSteps(e));
      default:
        return yield* this.operatorTreeSteps(e);
    }
  }

  /**
   * {@link resolveExpr} as steps: what an operand walk worked out ahead, else a structured
   * construct's own steps (nesting option 2, 2026-11-30: a block in a block in a block … was one
   * host frame per level, ~1,340 on V8, the ceiling of `wat2wasm` and every writer), else an
   * operator tree (`resolveOperatorTree`, itself iterative).
   */
  private *exprSteps(e: Expr): ResolveSteps<[Result, Expr]> {
    const ready = this.ready.get(e);
    if (ready !== undefined) {
      this.ready.delete(e);
      return ready;
    }
    if (STRUCTURED.has(e.kind)) return yield* this.structuredSteps(e);
    return yield* this.operatorTreeSteps(e);
  }

  /** `block` — split out of {@link resolveExpr}'s switch (open-work 13, pass 2). */
  private *resolveBlockSteps(e: Extract<Expr, { kind: 'block' }>): ResolveSteps<[Result, Expr]> {
    const loc = locOf(e);
    const type = this.resolveBlockResult(e.type, loc);
    const [rP, params] = (yield this.entryParamsSteps(e, loc)) as [
      Result,
      { params?: BlockParams },
    ];
    this.labelStack.push(e.label);
    const [r, children] = (yield this.arraySteps(e.children)) as [Result, Expr[]];
    this.labelStack.pop();
    return [combine(rP, r), { ...e, type, ...params, children }];
  }

  /** `loop` — split out of {@link resolveExpr}'s switch (open-work 13, pass 2). */
  private *resolveLoopSteps(e: Extract<Expr, { kind: 'loop' }>): ResolveSteps<[Result, Expr]> {
    const loc = locOf(e);
    const type = this.resolveBlockResult(e.type, loc);
    const [rP, params] = (yield this.entryParamsSteps(e, loc)) as [
      Result,
      { params?: BlockParams },
    ];
    this.labelStack.push(e.label);
    const [r, body] = (yield this.regionSteps(e.body)) as [Result, RegionExpr];
    this.labelStack.pop();
    return [combine(rP, r), { ...e, type, ...params, body }];
  }

  /** `if` — split out of {@link resolveExpr}'s switch (open-work 13, pass 2). */
  private *resolveIfSteps(e: Extract<Expr, { kind: 'if' }>): ResolveSteps<[Result, Expr]> {
    const loc = locOf(e);
    const type = this.resolveBlockResult(e.type, loc);
    const [rP, params] = (yield this.entryParamsSteps(e, loc)) as [
      Result,
      { params?: BlockParams },
    ];
    const [rC0, cond] = (yield this.exprSteps(e.condition)) as [Result, Expr];
    const rC = combine(rP, rC0);
    this.labelStack.push(e.label);
    const [rT, ifTrue] = (yield this.regionSteps(e.ifTrue)) as [Result, RegionExpr];
    const [rE, ifFalse] = e.ifFalse === null
      ? [Result.Ok, null]
      : ((yield this.regionSteps(e.ifFalse)) as [Result, RegionExpr]);
    this.labelStack.pop();
    return [combine(rC, combine(rT, rE)), {
      ...e,
      type,
      ...params,
      condition: cond,
      ifTrue,
      ifFalse,
    }];
  }

  /** `try` — split out of {@link resolveExpr}'s switch (open-work 13, pass 2). */
  private *resolveTrySteps(e: Extract<Expr, { kind: 'try' }>): ResolveSteps<[Result, Expr]> {
    const loc = locOf(e);
    const type = this.resolveBlockResult(e.type, loc);
    const [rP, params] = (yield this.entryParamsSteps(e, loc)) as [
      Result,
      { params?: BlockParams },
    ];
    this.labelStack.push(e.label);
    const [rB, body] = (yield this.regionSteps(e.body)) as [Result, RegionExpr];
    let result = combine(rP, rB);
    const newCatches = [];
    for (const c of e.catches) {
      const [rC, catchBody] = (yield this.regionSteps(c.body)) as [Result, RegionExpr];
      result = combine(result, rC);
      // Resolve the catch's tag reference ($name → tag index); the
      // binary writer / validator read c.tag as an index. catch_all
      // clauses carry no tag.
      newCatches.push(
        c.tag === undefined
          ? { ...c, body: catchBody }
          : { ...c, tag: this.resolveTagVar(c.tag, loc), body: catchBody },
      );
    }
    this.labelStack.pop();
    // `delegate $target` references an outer label scope (the try's own
    // label is not in scope for it), so resolve it after the pop.
    if (e.delegate !== undefined) {
      return [result, {
        ...e,
        type,
        ...params,
        body,
        catches: newCatches,
        delegate: this.resolveLabelVar(e.delegate, loc),
      }];
    }
    return [result, { ...e, type, ...params, body, catches: newCatches }];
  }

  /** `try_table` — split out of {@link resolveExpr}'s switch (open-work 13, pass 2). */
  private *resolveTryTableSteps(
    e: Extract<Expr, { kind: 'try_table' }>,
  ): ResolveSteps<[Result, Expr]> {
    const loc = locOf(e);
    // The catch clauses' tag and branch target were never resolved at all,
    // so a `try_table (catch $e $l)` emitted tag 0 and label 0 — silently
    // dispatching the wrong tag to the wrong block.
    //
    // Resolve the targets in the ENCLOSING scope, with the try_table's own
    // label NOT yet pushed: `(block $h (try_table (catch $e $h) …))`
    // encodes `$h` as depth 0. Verified against V8 by emitting depths
    // 0/1/2 for that exact shape — only 0 is accepted. (An earlier pass
    // here pushed first, which reads naturally from the spec's
    // "C, label [t*] ⊢ catch*" rule but is off by one in the encoding.)
    // Two arms because a `catch_all` clause OMITS the tag key
    // (`exactOptionalPropertyTypes`); the spread carries `isRef` through.
    const catches: TableCatch[] = e.catches.map((c) => {
      const target = this.resolveLabelVar(c.target, loc);
      return c.tag === undefined
        ? { ...c, target }
        : { ...c, tag: this.resolveTagVar(c.tag, loc), target };
    });
    const [rP, params] = (yield this.entryParamsSteps(e, loc)) as [
      Result,
      { params?: BlockParams },
    ];
    this.labelStack.push(e.label);
    const [r, body] = (yield this.regionSteps(e.body)) as [Result, RegionExpr];
    this.labelStack.pop();
    return [combine(rP, r), {
      ...e,
      type: this.resolveBlockResult(e.type, loc),
      ...params,
      catches,
      body,
    }];
  }

  private resolveOperator(e: Expr): [Result, Expr] {
    // INTENT OF EVERY ARM BELOW: this switch must be TOTAL on two independent
    // axes, and an arm has to satisfy both.
    //
    //   1. every `Var`-typed field on the node is resolved;
    //   2. every `Expr`-typed field on the node is RECURSED into.
    //
    // A missing var silently becomes index 0 in the writer (Bug G, the atomic
    // `memidx`); a missing sub-expression leaves a name-var alive that the
    // fail-loud writer then rejects, so valid WAT fails to encode (T13.11).
    //
    // Both axes must be checked when adding or editing an arm — the `Var`
    // audit came back clean across all 64 interfaces while an `Expr` gap was
    // live. And a `case` sharing a label with a genuine LEAF is the specific
    // trap: `table.get` inherited `table.size`'s body that way and stopped
    // walking its own operand. The mechanical form of both checks is in
    // cmem/wabt-ts.md § "The audit definition".
    const loc = locOf(e);

    switch (e.kind) {
      case 'local.get':
        return [Result.Ok, { ...e, var: this.resolveLocalVar(e.var, loc) }];
      case 'local.set': {
        const [r, val] = this.resolveExpr(e.value);
        return [r, { ...e, var: this.resolveLocalVar(e.var, loc), value: val }];
      }
      case 'local.tee': {
        const [r, val] = this.resolveExpr(e.value);
        return [r, { ...e, var: this.resolveLocalVar(e.var, loc), value: val }];
      }
      case 'global.get':
        return [Result.Ok, { ...e, var: this.resolveGlobalVar(e.var, loc) }];
      case 'global.set': {
        const [r, val] = this.resolveExpr(e.value);
        return [r, { ...e, var: this.resolveGlobalVar(e.var, loc), value: val }];
      }
      case 'call': {
        const [r, args] = this.resolveExprArray(e.operands);
        return [r, { ...e, func: this.resolveFuncVar(e.func, loc), operands: args }];
      }
      case 'call_indirect': {
        const [rA, args] = this.resolveExprArray(e.operands);
        const [rC, callee] = this.resolveExpr(e.callee);
        return [combine(rA, rC), {
          ...e,
          table: this.resolveTableVar(e.table, loc),
          ...(e.typeVar !== undefined ? { typeVar: this.resolveTypeVar(e.typeVar, loc) } : {}),
          // 🔧 The INLINE signature's value types name heap types too:
          // `(call_indirect $tab (result (ref null $t)) …)` kept `$t` as a name,
          // and the writer refused it ("type "$$t" is not resolved"), which is
          // the whole main module of `return_call_indirect.wast` (wasmtk,
          // 2026-09-28). `resolveModuleValueTypes` walks declarations only.
          sig: {
            ...e.sig,
            params: e.sig.params.map((vt) => this.resolveValueTypeRef(vt, loc)),
            results: e.sig.results.map((vt) => this.resolveValueTypeRef(vt, loc)),
          },
          operands: args,
          callee,
        }];
      }
      case 'call_ref': {
        // `sigType` is the function-type immediate (`(call_ref $T …)`); it must
        // be resolved like `call_indirect`'s `typeVar`, or a named type that
        // isn't index 0 is left unresolved and the binary writer emits index 0.
        // The args + callee subtrees must be walked too.
        const [rA, args] = this.resolveExprArray(e.operands);
        const [rC, callee] = this.resolveExpr(e.callee);
        return [combine(rA, rC), {
          ...e,
          sigType: this.resolveTypeVar(e.sigType, loc),
          operands: args,
          callee,
        }];
      }
      case 'ref.func':
        return [Result.Ok, { ...e, func: this.resolveFuncVar(e.func, loc) }];
      case 'br': {
        // `br`'s optional carried value can be a full sub-expression (e.g. the
        // flat-form `br $l (call $f …)` or an operand routed here by the
        // linear parser's br value slot). It must be name-resolved too, or any
        // func/global/local name inside it is left unresolved and the writer
        // emits index 0.
        const target = this.resolveLabelVar(e.target, loc);
        const [rv, values] = this.resolveExprArray(e.values);
        // A `br` carrying a condition is `br_if`; the carried value can be a
        // real sub-expression, so both it and the condition need resolving.
        if (e.condition === undefined) return [rv, { ...e, target, values }];
        const [rc, condition] = this.resolveExpr(e.condition);
        return [combine(rc, rv), { ...e, target, condition, values }];
      }
      case 'br_table': {
        // `value` is the i32 index operand and can be any sub-expression
        // (e.g. `(call $f)`). The visitor walks it, so the writer reaches it,
        // but this case never recursed — leaving names inside it unresolved
        // and the writer emitting index 0 or throwing. Same class as the
        // br_if.value fix (Bug F).
        const [r, value] = this.resolveExpr(e.condition);
        const [rv, values] = this.resolveExprArray(e.values);
        return [combine(r, rv), {
          ...e,
          targets: e.targets.map((t) => this.resolveLabelVar(t, loc)),
          defaultTarget: this.resolveLabelVar(e.defaultTarget, loc),
          condition: value,
          values,
        }];
      }
      // ⚠️ Two arms, not one: `block` holds `children` and `loop` holds `body`
      // (stage (d1)). A shared arm returning `{ ...e, body }` type-checks for a
      // block — the spread adds a stray key — and leaves `children` unresolved.
      case 'throw': {
        const [r, args] = this.resolveExprArray(e.operands);
        return [r, { ...e, tag: this.resolveTagVar(e.tag, loc), operands: args }];
      }
      case 'memory.init': {
        const [rD, dest] = this.resolveExpr(e.dest);
        const [rS, src] = this.resolveExpr(e.source);
        const [rZ, size] = this.resolveExpr(e.size);
        return [combine(rD, combine(rS, rZ)), {
          ...e,
          segment: this.resolveDataSegVar(e.segment, loc),
          memidx: this.resolveMemoryVar(e.memidx, loc),
          dest,
          source: src,
          size,
        }];
      }
      case 'data.drop':
        return [Result.Ok, { ...e, segment: this.resolveDataSegVar(e.segment, loc) }];
      case 'elem.drop':
        return [Result.Ok, { ...e, segment: this.resolveElemSegVar(e.segment, loc) }];
      case 'table.init': {
        const [rD, dest] = this.resolveExpr(e.dest);
        const [rS, src] = this.resolveExpr(e.source);
        const [rZ, size] = this.resolveExpr(e.size);
        return [combine(rD, combine(rS, rZ)), {
          ...e,
          segment: this.resolveElemSegVar(e.segment, loc),
          table: this.resolveTableVar(e.table, loc),
          dest,
          source: src,
          size,
        }];
      }
      case 'table.copy': {
        const [rD, dest] = this.resolveExpr(e.dest);
        const [rS, source] = this.resolveExpr(e.source);
        const [rZ, size] = this.resolveExpr(e.size);
        return [combine(rD, combine(rS, rZ)), {
          ...e,
          destTable: this.resolveTableVar(e.destTable, loc),
          sourceTable: this.resolveTableVar(e.sourceTable, loc),
          dest,
          source,
          size,
        }];
      }
      // --- Expression kinds with sub-expressions but no Var fields ---
      //
      // These previously fell through to `default: return e` unchanged,
      // which left every nested expression's name-vars unresolved. wasmtk
      // hit this with `(drop (call $f))` / `(select (call $f) ...)`: the
      // inner `call $f` kept its name var, the binary writer fell back to
      // index 0, and the produced binary called the wrong function.
      // Surfaced 2026-05-25.
      case 'drop': {
        const [r, val] = this.resolveExpr(e.value);
        return [r, { ...e, value: val }];
      }
      case 'select': {
        const [r1, val1] = this.resolveExpr(e.val1);
        const [r2, val2] = this.resolveExpr(e.val2);
        const [r3, cond] = this.resolveExpr(e.condition);
        // The `(result …)` annotation carries VALUE types, and a
        // `(ref $t)` among them holds a name-var like any other.
        // `resolveModuleValueTypes` only walks declarations, so this one was
        // missed — invisible until the writer stopped casting the annotation
        // to a byte and its fail-loud guard fired.
        const resultType = e.resultType.map((t) =>
          isRefValueType(t) ? { ...t, heapType: this.resolveHeapTypeVar(t.heapType) } : t
        );
        // The side table has to move WITH the node. It records what was written,
        // and what was written holds `$t` name-vars this pass has just resolved;
        // the writer reads the table, so leaving it behind would hand the encoder
        // an unresolved name. Any wabt-ts pass that rewrites a value the table
        // also holds owes it this update.
        if (e.nodeId !== undefined) {
          this.module.fidelity.set(e.nodeId, { selectResultType: resultType });
        }
        return [combine(r1, combine(r2, r3)), { ...e, val1, val2, condition: cond, resultType }];
      }
      case 'return': {
        if (e.values.length === 0) return [Result.Ok, e];
        let result: Result = Result.Ok;
        const values: Expr[] = [];
        for (const v of e.values) {
          const [r, resolved] = this.resolveExpr(v);
          result = combine(result, r);
          values.push(resolved);
        }
        return [result, { ...e, values }];
      }
      case 'unary': {
        const [r, operand] = this.resolveExpr(e.value);
        return [r, { ...e, value: operand }];
      }
      case 'binary': {
        const [rL, left] = this.resolveExpr(e.left);
        const [rR, right] = this.resolveExpr(e.right);
        return [combine(rL, rR), { ...e, left, right }];
      }
      case 'simd.ternary': {
        const [rA, a] = this.resolveExpr(e.a);
        const [rB, b] = this.resolveExpr(e.b);
        const [rC, c] = this.resolveExpr(e.c);
        return [combine(rA, combine(rB, rC)), { ...e, a, b, c }];
      }
      case 'quaternary': {
        const [rA, a] = this.resolveExpr(e.a);
        const [rB, b] = this.resolveExpr(e.b);
        const [rC, c] = this.resolveExpr(e.c);
        const [rD, d] = this.resolveExpr(e.d);
        return [combine(rA, combine(rB, combine(rC, rD))), { ...e, a, b, c, d }];
      }
      case 'load':
      case 'atomic.load':
      case 'simd.load': {
        const [r, address] = this.resolveExpr(e.address);
        return [r, { ...e, memidx: this.resolveMemoryVar(e.memidx, loc), address }];
      }
      case 'store':
      case 'atomic.store':
      case 'atomic.rmw': {
        const [rA, address] = this.resolveExpr(e.address);
        const [rV, value] = this.resolveExpr(e.value);
        return [combine(rA, rV), {
          ...e,
          memidx: this.resolveMemoryVar(e.memidx, loc),
          address,
          value,
        }];
      }
      case 'atomic.cmpxchg': {
        const [rA, address] = this.resolveExpr(e.address);
        const [rE, expected] = this.resolveExpr(e.expected);
        const [rR, replacement] = this.resolveExpr(e.replacement);
        return [combine(rA, combine(rE, rR)), {
          ...e,
          // `memidx`, like every other atomic memory op. Omitting it here left
          // a named multi-memory operand unresolved, and `writeMemoryVarUnlessZero`
          // then wrote index 0 — so the instruction silently hit the WRONG
          // memory. Bug G's shape: a case that resolves some of its Vars.
          memidx: this.resolveMemoryVar(e.memidx, loc),
          address,
          expected,
          replacement,
        }];
      }
      case 'atomic.wait': {
        const [rA, address] = this.resolveExpr(e.address);
        const [rE, expected] = this.resolveExpr(e.expected);
        const [rT, timeout] = this.resolveExpr(e.timeout);
        return [combine(rA, combine(rE, rT)), {
          ...e,
          memidx: this.resolveMemoryVar(e.memidx, loc),
          address,
          expected,
          timeout,
        }];
      }
      case 'atomic.notify': {
        const [rA, address] = this.resolveExpr(e.address);
        const [rC, count] = this.resolveExpr(e.count);
        return [combine(rA, rC), {
          ...e,
          memidx: this.resolveMemoryVar(e.memidx, loc),
          address,
          count,
        }];
      }
      case 'memory.size':
        // A leaf (no sub-expressions), so it used to fall through to the
        // "nothing to resolve" default — but it still carries a memidx.
        return [Result.Ok, { ...e, memidx: this.resolveMemoryVar(e.memidx, loc) }];
      case 'memory.grow': {
        const [r, delta] = this.resolveExpr(e.delta);
        return [r, { ...e, memidx: this.resolveMemoryVar(e.memidx, loc), delta }];
      }
      case 'memory.copy': {
        const [rD, dest] = this.resolveExpr(e.dest);
        const [rS, src] = this.resolveExpr(e.source);
        const [rZ, size] = this.resolveExpr(e.size);
        return [combine(rD, combine(rS, rZ)), {
          ...e,
          destMemidx: this.resolveMemoryVar(e.destMemidx, loc),
          srcMemidx: this.resolveMemoryVar(e.srcMemidx, loc),
          dest,
          source: src,
          size,
        }];
      }
      case 'memory.fill': {
        const [rD, dest] = this.resolveExpr(e.dest);
        const [rV, value] = this.resolveExpr(e.value);
        const [rZ, size] = this.resolveExpr(e.size);
        return [combine(rD, combine(rV, rZ)), {
          ...e,
          memidx: this.resolveMemoryVar(e.memidx, loc),
          dest,
          value,
          size,
        }];
      }
      case 'table.size':
        return [Result.Ok, { ...e, table: this.resolveTableVar(e.table, loc) }];
      case 'table.get': {
        // `table.get` is NOT a leaf: it carries the element `index` as a
        // sub-expression, so grouping it with `table.size` left any name-var
        // inside that index unresolved — `(table.get $t (global.get $g))` and
        // `(table.get $t (call $f))` both failed to encode outright. Its
        // sibling `table.set` two cases down resolved both of its operands;
        // this is the same asymmetry-in-a-family shape as the atomic `memidx`
        // gap. Invisible to every corpus: `table.get` does not appear in the
        // wasmtk corpus at all, and no spec-testsuite module pairs it with a
        // named operand.
        const [r, index] = this.resolveExpr(e.index);
        return [r, { ...e, table: this.resolveTableVar(e.table, loc), index }];
      }
      case 'table.set': {
        const [rI, index] = this.resolveExpr(e.index);
        const [rV, value] = this.resolveExpr(e.value);
        return [combine(rI, rV), { ...e, table: this.resolveTableVar(e.table, loc), index, value }];
      }
      case 'table.grow': {
        const [rI, initValue] = this.resolveExpr(e.value);
        const [rD, delta] = this.resolveExpr(e.delta);
        return [combine(rI, rD), {
          ...e,
          table: this.resolveTableVar(e.table, loc),
          value: initValue,
          delta,
        }];
      }
      case 'table.fill': {
        const [rS, start] = this.resolveExpr(e.dest);
        const [rV, value] = this.resolveExpr(e.value);
        const [rN, size] = this.resolveExpr(e.size);
        return [combine(rS, combine(rV, rN)), {
          ...e,
          table: this.resolveTableVar(e.table, loc),
          dest: start,
          value,
          size,
        }];
      }
      case 'ref.is_null':
      case 'ref.as':
      case 'ref.i31':
      case 'any.convert_extern':
      case 'extern.convert_any': {
        const [r, value] = this.resolveExpr(e.value);
        return [r, { ...e, value }];
      }
      case 'i31.get': {
        const [r, i31] = this.resolveExpr(e.i31);
        return [r, { ...e, i31 }];
      }
      case 'ref.eq': {
        const [rl, left] = this.resolveExpr(e.left);
        const [rr, right] = this.resolveExpr(e.right);
        return [combineResults(rl, rr), { ...e, left, right }];
      }
      case 'struct.new': {
        const [r, operands] = this.resolveExprArray(e.operands);
        const [rd, desc] = this.resolveDesc(e.desc);
        return [combineResults(r, rd), {
          ...e,
          typeVar: this.resolveTypeVar(e.typeVar, loc),
          operands,
          ...desc,
        }];
      }
      case 'ref.get_desc': {
        const [r, ref] = this.resolveExpr(e.ref);
        return [r, { ...e, typeVar: this.resolveTypeVar(e.typeVar, loc), ref }];
      }
      case 'struct.get': {
        const [r, ref] = this.resolveExpr(e.ref);
        const tv = this.resolveTypeVar(e.typeVar, loc);
        return [r, { ...e, typeVar: tv, fieldVar: this.resolveFieldVar(tv, e.fieldVar, loc), ref }];
      }
      case 'struct.set': {
        const [rr, ref] = this.resolveExpr(e.ref);
        const [rv, value] = this.resolveExpr(e.value);
        const tv = this.resolveTypeVar(e.typeVar, loc);
        return [
          combineResults(rr, rv),
          { ...e, typeVar: tv, fieldVar: this.resolveFieldVar(tv, e.fieldVar, loc), ref, value },
        ];
      }
      case 'array.new': {
        const [rl, length] = this.resolveExpr(e.length);
        const typeVar = this.resolveTypeVar(e.typeVar, loc);
        // The default form has no initialiser to resolve, and must not gain one
        // (`exactOptionalPropertyTypes` forbids an explicit undefined).
        if (e.init === undefined) return [rl, { ...e, typeVar, length }];
        const [ri, init] = this.resolveExpr(e.init);
        return [combineResults(ri, rl), { ...e, typeVar, init, length }];
      }
      case 'array.new_fixed': {
        const [r, operands] = this.resolveExprArray(e.operands);
        return [r, { ...e, typeVar: this.resolveTypeVar(e.typeVar, loc), operands }];
      }
      case 'array.new_data': {
        const [ro, offset] = this.resolveExpr(e.offset);
        const [rl, length] = this.resolveExpr(e.length);
        return [combineResults(ro, rl), {
          ...e,
          typeVar: this.resolveTypeVar(e.typeVar, loc),
          dataVar: this.resolveDataSegVar(e.dataVar, loc),
          offset,
          length,
        }];
      }
      case 'array.new_elem': {
        const [ro, offset] = this.resolveExpr(e.offset);
        const [rl, length] = this.resolveExpr(e.length);
        return [combineResults(ro, rl), {
          ...e,
          typeVar: this.resolveTypeVar(e.typeVar, loc),
          elemVar: this.resolveElemSegVar(e.elemVar, loc),
          offset,
          length,
        }];
      }
      case 'array.get': {
        const [rr, ref] = this.resolveExpr(e.ref);
        const [ri, index] = this.resolveExpr(e.index);
        return [combineResults(rr, ri), {
          ...e,
          typeVar: this.resolveTypeVar(e.typeVar, loc),
          ref,
          index,
        }];
      }
      case 'array.set': {
        const [rr, ref] = this.resolveExpr(e.ref);
        const [ri, index] = this.resolveExpr(e.index);
        const [rv, value] = this.resolveExpr(e.value);
        return [combineResults(rr, combineResults(ri, rv)), {
          ...e,
          typeVar: this.resolveTypeVar(e.typeVar, loc),
          ref,
          index,
          value,
        }];
      }
      case 'array.fill': {
        const [rr, ref] = this.resolveExpr(e.ref);
        const [ro, offset] = this.resolveExpr(e.offset);
        const [rv, value] = this.resolveExpr(e.value);
        const [rs, size] = this.resolveExpr(e.size);
        return [
          combineResults(combineResults(rr, ro), combineResults(rv, rs)),
          { ...e, typeVar: this.resolveTypeVar(e.typeVar, loc), ref, offset, value, size },
        ];
      }
      case 'array.copy': {
        const [r1, destRef] = this.resolveExpr(e.destRef);
        const [r2, destOffset] = this.resolveExpr(e.destOffset);
        const [r3, srcRef] = this.resolveExpr(e.srcRef);
        const [r4, srcOffset] = this.resolveExpr(e.srcOffset);
        const [r5, size] = this.resolveExpr(e.size);
        return [
          combineResults(combineResults(combineResults(r1, r2), combineResults(r3, r4)), r5),
          {
            ...e,
            destTypeVar: this.resolveTypeVar(e.destTypeVar, loc),
            srcTypeVar: this.resolveTypeVar(e.srcTypeVar, loc),
            destRef,
            destOffset,
            srcRef,
            srcOffset,
            size,
          },
        ];
      }
      case 'array.init_data':
      case 'array.init_elem': {
        const [rr, ref] = this.resolveExpr(e.ref);
        const [rd, destOffset] = this.resolveExpr(e.destOffset);
        const [rs, srcOffset] = this.resolveExpr(e.srcOffset);
        const [rz, size] = this.resolveExpr(e.size);
        // The segment var lives in the data or elem index space depending on
        // which instruction this is.
        const segment = e.kind === 'array.init_data'
          ? this.resolveDataSegVar(e.segment, loc)
          : this.resolveElemSegVar(e.segment, loc);
        return [
          combineResults(combineResults(rr, rd), combineResults(rs, rz)),
          {
            ...e,
            typeVar: this.resolveTypeVar(e.typeVar, loc),
            segment,
            ref,
            destOffset,
            srcOffset,
            size,
          },
        ];
      }
      case 'array.len': {
        const [r, ref] = this.resolveExpr(e.ref);
        return [r, { ...e, ref }];
      }
      case 'ref.null':
        // `ref.null H` carries a HEAP type, not an item reference: abstract
        // keywords pass through for the writer to encode as a single negative
        // byte, `$T` resolves against the type scope. Before this case existed
        // the parser's name-var survived into the binary writer, which
        // rejected every `ref.null` as an unresolved name-var.
        return [Result.Ok, { ...e, refType: this.resolveHeapTypeVar(e.refType, loc) }];
      case 'ref.test': {
        // The heapType var either names a user-defined heap type (resolve via
        // typeScope) or names an abstract heap type keyword ("any" / "i31" /
        // etc.) — leave abstract keywords as-is.
        const [r, ref] = this.resolveExpr(e.ref);
        return [r, { ...e, heapType: this.resolveHeapTypeVar(e.heapType, loc), ref }];
      }
      case 'ref.cast': {
        // As ref.test, plus `ref.cast_desc_eq`'s descriptor operand.
        const [r, ref] = this.resolveExpr(e.ref);
        const [rd, desc] = this.resolveDesc(e.desc);
        return [combineResults(r, rd), {
          ...e,
          heapType: this.resolveHeapTypeVar(e.heapType, loc),
          ref,
          ...desc,
        }];
      }
      case 'throw_ref': {
        const [r, exnref] = this.resolveExpr(e.exnref);
        return [r, { ...e, exnref }];
      }
      case 'rethrow':
        // Legacy EH: `rethrow $label` / `rethrow N` targets an enclosing
        // try's catch. The depth is a label reference, so resolve it the
        // same way as a `br` target (numeric depths pass through unchanged).
        return [Result.Ok, { ...e, target: this.resolveLabelVar(e.target, loc) }];
      case 'br_on': {
        const [r, ref] = this.resolveExpr(e.ref);
        const [rv, values] = this.resolveExprArray(e.values);
        const [rd, desc] = this.resolveDesc(e.desc);
        const target = this.resolveLabelVar(e.target, loc);
        // The cast variants have three name-bearing immediates, not one: the
        // label AND both heap types. An abstract keyword stays a name-var; a
        // `$T` resolves against the type scope.
        if (e.from === undefined || e.to === undefined) {
          return [combine(r, rv), { ...e, target, ref, values }];
        }
        return [combine(combine(r, rv), rd), {
          ...e,
          target,
          from: { ...e.from, heapType: this.resolveHeapTypeVar(e.from.heapType, loc) },
          to: { ...e.to, heapType: this.resolveHeapTypeVar(e.to.heapType, loc) },
          ref,
          values,
          ...desc,
        }];
      }
      case 'simd.extract': {
        const [r, vec] = this.resolveExpr(e.vec);
        return [r, { ...e, vec }];
      }
      case 'simd.replace': {
        const [r, vec] = this.resolveExpr(e.vec);
        // The replaced scalar can be a name-bearing sub-expr (`(global.get $g)`),
        // and globals are NOT resolved at parse time -- only locals are -- so
        // skipping it left `$g` as a name-var and the writer emitted index 0.
        const [rv, value] = this.resolveExpr(e.value);
        return [combine(r, rv), { ...e, vec, value }];
      }
      case 'simd.shuffle': {
        const [rL, left] = this.resolveExpr(e.left);
        const [rR, right] = this.resolveExpr(e.right);
        return [combine(rL, rR), { ...e, left, right }];
      }
      case 'simd.load_store_lane': {
        const [rA, address] = this.resolveExpr(e.address);
        const [rV, vec] = this.resolveExpr(e.vec);
        return [combine(rA, rV), {
          ...e,
          memidx: this.resolveMemoryVar(e.memidx, loc),
          address,
          vec,
        }];
      }
      // INTENT: reached only by nodes with NO `Var` field and NO `Expr` field.
      // That is the entry condition, not a description of what happens to land
      // here — anything else arriving is a missing arm, and it fails silently
      // because returning `e` unchanged is indistinguishable from correctly
      // resolving a leaf. Do not add a node here to make a compile error go
      // away; give it an arm above.
      // A region reached as an expression: its instructions. Not a leaf — the
      // `default` below would return it unresolved.
      case 'region':
        return this.resolveRegion(e);
      default:
        return [Result.Ok, e];
    }
  }

  /**
   * A custom-descriptors `desc` operand, resolved, as a spread: `{}` when the
   * node has none (an absent field stays absent, never `desc: undefined`).
   */
  private resolveDesc(desc: Expr | undefined): [Result, { desc?: Expr }] {
    if (desc === undefined) return [Result.Ok, {}];
    const [r, d] = this.resolveExpr(desc);
    return [r, { desc: d }];
  }

  /** A region's instructions, resolved; the region itself carries no name. */
  private resolveRegion(r: RegionExpr): [Result, RegionExpr] {
    return runResolveSteps(this.regionSteps(r));
  }

  private *regionSteps(r: RegionExpr): ResolveSteps<[Result, RegionExpr]> {
    const [result, children] = (yield this.arraySteps(r.children)) as [Result, Expr[]];
    return [result, { ...r, children }];
  }

  private resolveExprArray(exprs: Expr[]): [Result, Expr[]] {
    return runResolveSteps(this.arraySteps(exprs));
  }

  private *arraySteps(exprs: Expr[]): ResolveSteps<[Result, Expr[]]> {
    let result: Result = Result.Ok;
    const out: Expr[] = [];
    for (const e of exprs) {
      const [r, resolved] = (yield this.exprSteps(e)) as [Result, Expr];
      result = combine(result, r);
      out.push(resolved);
    }
    return [result, out];
  }

  // --- Var resolution helpers ---

  private resolveVar(v: Var, scope: NameScope, kind: string, loc: Location): Var {
    if (v.kind === 'index') return v;
    const idx = scope.resolve(v.name);
    if (idx === undefined) {
      addError(this.errors, loc, `undefined ${kind} "${v.name}"`);
      this.hadError = true;
      return v;
    }
    return varIndex(idx);
  }

  private resolveFuncVar(v: Var, loc: Location = unknownLocation()): Var {
    return this.resolveVar(v, this.funcScope, 'func', loc);
  }
  private resolveGlobalVar(v: Var, loc: Location = unknownLocation()): Var {
    return this.resolveVar(v, this.globalScope, 'global', loc);
  }
  private resolveTableVar(v: Var, loc: Location = unknownLocation()): Var {
    return this.resolveVar(v, this.tableScope, 'table', loc);
  }
  private resolveTagVar(v: Var, loc: Location = unknownLocation()): Var {
    return this.resolveVar(v, this.tagScope, 'tag', loc);
  }
  private resolveTypeVar(v: Var, loc: Location = unknownLocation()): Var {
    return this.resolveVar(v, this.typeScope, 'type', loc);
  }
  /**
   * Resolve the name-var inside a {@link TypeUse}, if it holds one.
   *
   * `typeUse` is settled by `synthesizeTypes`, which runs after this
   * pass — but resolveNames' own invariant is that NO name-var survives it,
   * and the standing guard in `tests/wabt-ts/ir/encode_correctness.test.ts` enforces
   * that across the whole spec testsuite. Leaving it unresolved here would
   * also mean a caller that skips synthesizeTypes silently gets index 0.
   */
  private resolveTypeUse(item: { typeUse?: TypeUse }, loc: Location) {
    if (typeof item.typeUse !== 'object') return; // undefined / 'resolved' / 'inline'
    item.typeUse = this.resolveTypeVar(item.typeUse, loc);
  }

  /**
   * Resolve a heap-type var as used by `ref.test` / `ref.cast`. The var can
   * be either an abstract-heap-type keyword (`"any"` / `"eq"` / `"i31"` / etc.)
   * or a user-defined type name (`"$T"`). Abstract keywords pass through
   * unchanged; everything else is looked up in the typeScope.
   */
  /**
   * A block type's single `(ref $t)` result holds a name-var like any other
   * value type.
   *
   * 🔧 W5: a typed-ref block result used to be interned as a FUNCTION type, and
   * `resolveModuleValueTypes` resolved it there, among the declarations. Written
   * inline now — as the spec and wasm-tools encode it — it sits on the node, and
   * nothing resolved it until this. Like `select`'s annotation, the side table
   * moves with the node: the writer reads the declared block type from there.
   */
  /**
   * A carrier's entry values, resolved in the ENCLOSING label scope — they run
   * before the construct opens. Returned as a spread, so a carrier with none
   * gains no `params` key.
   */
  private *entryParamsSteps(
    e: { readonly params?: BlockParams },
    loc: Location,
  ): ResolveSteps<[Result, { params?: BlockParams }]> {
    if (e.params === undefined) return [Result.Ok, {}];
    const [r, values] = (yield this.arraySteps(e.params.values)) as [Result, Expr[]];
    const types = e.params.types.map((vt) => this.resolveValueTypeRef(vt, loc));
    return [r, { params: { types, values } }];
  }

  /** A typed reference's heap type, resolved; any other value type as it is. */
  private resolveValueTypeRef(vt: ValueType, loc: Location): ValueType {
    return isRefValueType(vt) ? { ...vt, heapType: this.resolveHeapTypeVar(vt.heapType, loc) } : vt;
  }

  /**
   * A carrier's declared results, typed references resolved (stage (c2)).
   *
   * 🔧 Only a SINGLE result was resolved here, because only that one lived on the
   * node: two or more were reachable only through the type-section entry the
   * header named, which `resolveModuleValueTypes` resolves. The node holds every
   * result now, and the validator compares them with that entry — an
   * unresolved `(ref $t)` against the resolved `(ref 0)` would not match.
   */
  private resolveBlockResult(t: BlockResult, loc: Location): BlockResult {
    if (t === 'none') return t;
    return Array.isArray(t)
      ? t.map((vt) => this.resolveValueTypeRef(vt, loc))
      : this.resolveValueTypeRef(t, loc);
  }

  private resolveHeapTypeVar(
    h: HeapTypeRef,
    loc: Location = unknownLocation(),
  ): HeapTypeRef {
    // An abstract heap type is not a name in any index space, so there is
    // nothing to resolve. Discovering that used to need a keyword-table
    // lookup — the arm states it, so the table is no longer consulted here.
    if (h.kind === 'abstract' || h.kind === 'index') return h;
    // `(exact $t)` resolves its type and stays exact.
    if (h.kind === 'exact') {
      return mapHeapVar(h, (v) => v.kind === 'index' ? v : this.resolveTypeVar(v, loc));
    }
    return this.resolveTypeVar(h, loc);
  }
  /**
   * Resolve a `$fieldName` within a struct type. The field's index space is
   * scoped to the containing struct (unlike funcs / globals / etc. which are
   * module-global). Caller must pass the already-resolved type var so we can
   * look the struct up.
   */
  private resolveFieldVar(typeVar: Var, fieldVar: Var, loc: Location): Var {
    if (fieldVar.kind === 'index') return fieldVar;
    if (typeVar.kind !== 'index') {
      addError(this.errors, loc, `cannot resolve field "${fieldVar.name}" on unresolved type`);
      this.hadError = true;
      return fieldVar;
    }
    const typeEntry = this.module.types[typeVar.value];
    if (typeEntry === undefined || typeEntry.kind !== 'struct') {
      addError(
        this.errors,
        loc,
        `field "${fieldVar.name}" references non-struct type ${typeVar.value}`,
      );
      this.hadError = true;
      return fieldVar;
    }
    for (let i = 0; i < typeEntry.fields.length; i++) {
      if (typeEntry.fields[i]!.name === fieldVar.name) return varIndex(i);
    }
    addError(
      this.errors,
      loc,
      `undefined field "${fieldVar.name}" on struct type ${typeVar.value}`,
    );
    this.hadError = true;
    return fieldVar;
  }
  /**
   * Resolves a `local.get` / `local.set` / `local.tee` var. Index-vars pass
   * through unchanged. Name-vars produce a directive error: the IR has no
   * slot for param/local names (FuncSignature.params is Type[], LocalDecl is
   * { type, count }), so there's nowhere for resolveNames to look the name up.
   * The WAT parser resolves every local name the function DECLARES; the binary
   * reader produces only index-vars. So a name-var reaching here is a name no
   * local has — from text (`local.get $nope`) or hand-built IR — and the
   * message is upstream wabt's for it. 🔧 It said "cannot be resolved at IR
   * level — wabt-ts's IR has no slot for param/local names…", a library's
   * internals, to a user who misspelled a local (code lens pass 3, 2026-10-28).
   */
  private resolveLocalVar(v: Var, loc: Location = unknownLocation()): Var {
    if (v.kind === 'index') return v;
    addError(this.errors, loc, `undefined local variable "${v.name}"`);
    this.hadError = true;
    return v;
  }
  /**
   * Resolve a memory index immediate (`i32.load $mem`, `memory.size $mem`, …).
   *
   * Every memory-op IR node has carried a `memidx: Var` all along, but nothing
   * ever resolved it — so a NAMED memory on any instruction reached the binary
   * writer as a name-var and hit its fail-loud guard. Same Bug G class as
   * `call_indirect`'s typeVar: an immediate that names something must be
   * walked here, or the writer either throws or silently emits index 0.
   */
  private resolveMemoryVar(v: Var, loc: Location = unknownLocation()): Var {
    return this.resolveVar(v, this.memScope, 'memory', loc);
  }

  private resolveElemSegVar(v: Var, loc: Location = unknownLocation()): Var {
    return this.resolveVar(v, this.elemSegScope, 'elem segment', loc);
  }
  private resolveDataSegVar(v: Var, loc: Location = unknownLocation()): Var {
    return this.resolveVar(v, this.dataSegScope, 'data segment', loc);
  }

  /**
   * CHECK a label reference; do not rewrite it.
   *
   * 🔧 This used to return `varIndex(depth)`, and that rewrite destroyed which
   * spelling the source used: `br 1` and `br $b` both became `{kind:'index'}`,
   * after which an index-form target meant three different things — the author
   * wrote a number, a name was resolved here, or a binary handed us a depth —
   * and no later reader could tell them apart. (`TypeUse` exists to break the
   * same ambiguity for type references: "index 0 is ambiguous between 'no
   * annotation' and 'the source really wrote `(type 0)`'".)
   *
   * A label is the one reference that needs no rewriting: unlike a func or
   * global, its target is not an entry in a module-level index space that has
   * to be counted, but a position on the block stack the WRITER already walks.
   * So the binary writer resolves it (`writeLabelVar`), and the name survives
   * to the text unchanged.
   */
  private resolveLabelVar(v: Var, loc: Location = unknownLocation()): Var {
    if (v.kind === 'index') return v;
    if (this.labelStack.lastIndexOf(v.name) === -1) {
      addError(this.errors, loc, `undefined label "${v.name}"`);
      this.hadError = true;
    }
    return v;
  }

  private resolveByKind(v: Var, kind: ExternalKind): Var {
    switch (kind) {
      case ExternalKind.Func:
        return this.resolveFuncVar(v);
      case ExternalKind.Global:
        return this.resolveGlobalVar(v);
      case ExternalKind.Table:
        return this.resolveTableVar(v);
      case ExternalKind.Memory:
        return this.resolveVar(v, this.memScope, 'memory', unknownLocation());
      case ExternalKind.Tag:
        return this.resolveTagVar(v);
    }
  }
}

function combine(a: Result, b: Result): Result {
  return a === Result.Error || b === Result.Error ? Result.Error : Result.Ok;
}

// ---------------------------------------------------------------------------
// Structured constructs, resolved without recursion (nesting option 2, 2026-11-30)
// ---------------------------------------------------------------------------

/** A resolution step: it yields the (unstarted) steps it needs resolved, and gets their result. */
type ResolveSteps<R> = Generator<ResolveSteps<unknown>, R, unknown>;

/** Runs `steps` and everything it yields on an explicit stack, not the host's. */
function runResolveSteps<R>(steps: ResolveSteps<R>): R {
  const open: ResolveSteps<unknown>[] = [steps];
  let input: unknown;
  for (;;) {
    const top = open[open.length - 1]!;
    const step = top.next(input);
    if (step.done) {
      open.pop();
      if (open.length === 0) return step.value as R;
      input = step.value;
    } else {
      open.push(step.value);
      input = undefined;
    }
  }
}
