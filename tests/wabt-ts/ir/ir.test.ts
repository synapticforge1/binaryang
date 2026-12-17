// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

import { describe, it } from 'node:test';
import { assertEquals, assertExists } from '@std/assert';

import { Type } from '../../../src/core/types.ts';
import { Result } from '../../../src/core/result.ts';
import { Opcode } from '../../../src/core/opcode.ts';
import { unknownLocation } from '../../../src/core/error.ts';
import { hasErrors, makeErrorList } from '../../../src/core/error.ts';

import {
  BLOCK_TYPE_VOID,
  blockTypeFuncType,
  blockTypeValue,
  constF32,
  constF64,
  constI32,
  constI64,
  isVarIndex,
  isVarName,
  makeModule,
  region,
  sigEquals,
  totalFuncs,
  totalGlobals,
  varIndex,
  varName,
} from '../../../src/ir/ir.ts';
import type { BinaryExpr, ConstExpr, Expr, Func } from '../../../src/ir/ir.ts';

import { ExprVisitor, NopDelegate } from '../../../src/ir/expr-visitor.ts';
import type { ExprVisitorDelegate } from '../../../src/ir/expr-visitor.ts';

import { generateNames, indexToAlphaName, NameOpts } from '../../../src/ir/generate-names.ts';
import { resolveNames } from '../../../src/ir/resolve-names.ts';
import { countImports } from '../../../src/ir/ir.ts';
import { ExternalKind } from '../../../src/core/binary.ts';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const LOC = unknownLocation();

function makeConst(value: number): ConstExpr {
  return { kind: 'const', value: constI32(value), loc: LOC };
}

function makeAdd(left: Expr, right: Expr): BinaryExpr {
  return { kind: 'binary', opcode: Opcode.I32Add, left, right, loc: LOC };
}

function makeFuncBody(body: Expr[], name = ''): Func {
  return {
    name,
    loc: LOC,
    typeVar: varIndex(0),
    sig: { params: [Type.I32, Type.I32], results: [Type.I32] },
    locals: [],
    body: region(body, LOC),
  };
}

// ---------------------------------------------------------------------------
// Var
// ---------------------------------------------------------------------------

describe('Var', () => {
  it('varIndex creates index var', () => {
    const v = varIndex(42);
    assertEquals(v.kind, 'index');
    assertEquals(isVarIndex(v), true);
    if (v.kind === 'index') assertEquals(v.value, 42);
  });

  it('varName creates name var', () => {
    const v = varName('foo');
    assertEquals(v.kind, 'name');
    assertEquals(isVarName(v), true);
    if (v.kind === 'name') assertEquals(v.name, 'foo');
  });

  it('isVarIndex is false for name var', () => {
    assertEquals(isVarIndex(varName('x')), false);
  });

  it('isVarName is false for index var', () => {
    assertEquals(isVarName(varIndex(0)), false);
  });
});

// ---------------------------------------------------------------------------
// BlockType
// ---------------------------------------------------------------------------

describe('BlockType', () => {
  it('BLOCK_TYPE_VOID has kind void', () => assertEquals(BLOCK_TYPE_VOID.kind, 'void'));
  it('blockTypeValue wraps a value type', () => {
    const bt = blockTypeValue(Type.I32);
    assertEquals(bt.kind, 'value');
    if (bt.kind === 'value') assertEquals(bt.type, Type.I32);
  });
  it('blockTypeFuncType wraps a type index', () => {
    const bt = blockTypeFuncType(3);
    assertEquals(bt.kind, 'func_type');
    if (bt.kind === 'func_type') assertEquals(bt.typeIdx, 3);
  });
});

// ---------------------------------------------------------------------------
// Const factories
// ---------------------------------------------------------------------------

describe('Const', () => {
  it('constI32', () => {
    const c = constI32(7);
    assertEquals(c.type, Type.I32);
    if (c.type === Type.I32) assertEquals(c.value, 7);
  });
  it('constI64', () => {
    const c = constI64(9999999999n);
    assertEquals(c.type, Type.I64);
    if (c.type === Type.I64) assertEquals(c.value, 9999999999n);
  });
  it('constF32 stores raw bits', () => {
    const c = constF32(0x3f800000);
    assertEquals(c.type, Type.F32);
    if (c.type === Type.F32) assertEquals(c.bits, 0x3f800000);
  });
  it('constF64 stores raw bits as bigint', () => {
    const c = constF64(0x3ff0000000000000n);
    assertEquals(c.type, Type.F64);
    if (c.type === Type.F64) assertEquals(c.bits, 0x3ff0000000000000n);
  });
});

// ---------------------------------------------------------------------------
// FuncSignature equality
// ---------------------------------------------------------------------------

describe('sigEquals', () => {
  it('equal sigs', () =>
    assertEquals(
      sigEquals({ params: [Type.I32], results: [Type.I64] }, {
        params: [Type.I32],
        results: [Type.I64],
      }),
      true,
    ));
  it('different params', () =>
    assertEquals(
      sigEquals({ params: [Type.I32], results: [] }, { params: [Type.I64], results: [] }),
      false,
    ));
  it('different param count', () =>
    assertEquals(
      sigEquals({ params: [Type.I32, Type.I32], results: [] }, { params: [Type.I32], results: [] }),
      false,
    ));
  it('different results', () =>
    assertEquals(
      sigEquals({ params: [], results: [Type.F32] }, { params: [], results: [Type.F64] }),
      false,
    ));
});

// ---------------------------------------------------------------------------
// makeModule
// ---------------------------------------------------------------------------

describe('makeModule', () => {
  it('produces a zero-filled module', () => {
    const m = makeModule();
    assertEquals(m.types.length, 0);
    assertEquals(m.functions.length, 0);
    assertEquals(m.imports.length, 0);
    assertEquals(m.exports.length, 0);
    assertEquals(countImports(m, ExternalKind.Func), 0);
    assertEquals(m.start, undefined);
  });

  it('totalFuncs = imports + defined', () => {
    const m = makeModule();
    for (const name of ['$i0', '$i1']) {
      m.imports.push({
        kind: ExternalKind.Func,
        module: 'env',
        field: name,
        func: makeFuncBody([], name),
      });
    }
    m.functions.push(makeFuncBody([]));
    assertEquals(totalFuncs(m), 3);
  });

  it('totalGlobals = imports + defined', () => {
    const m = makeModule();
    m.imports.push({
      kind: ExternalKind.Global,
      module: 'env',
      field: 'g0',
      global: { name: '$g0', loc: LOC, type: Type.I32, mutable: false },
    });
    m.globals.push({ name: 'g', loc: LOC, type: Type.I32, mutable: false });
    assertEquals(totalGlobals(m), 2);
  });
});

// ---------------------------------------------------------------------------
// ExprVisitor — visitor traversal order
// ---------------------------------------------------------------------------

describe('ExprVisitor', () => {
  it('visits const leaf', () => {
    const visited: string[] = [];
    const delegate: ExprVisitorDelegate = {
      onConstExpr(_e) {
        visited.push('const');
        return Result.Ok;
      },
    };
    const v = new ExprVisitor(delegate);
    v.visitExpr(makeConst(1));
    assertEquals(visited, ['const']);
  });

  it('visits binary in post-order (children before parent)', () => {
    const visited: string[] = [];
    const delegate: ExprVisitorDelegate = {
      onConstExpr(e) {
        const val = e.value.type === Type.I32 ? e.value.value : '?';
        visited.push(`const:${val}`);
        return Result.Ok;
      },
      onBinaryExpr(_e) {
        visited.push('binary');
        return Result.Ok;
      },
    };
    const v = new ExprVisitor(delegate);
    v.visitExpr(makeAdd(makeConst(1), makeConst(2)));
    assertEquals(visited, ['const:1', 'const:2', 'binary']);
  });

  it('visits block body between Begin/End', () => {
    const visited: string[] = [];
    const delegate: ExprVisitorDelegate = {
      beginBlockExpr(_e) {
        visited.push('begin_block');
        return Result.Ok;
      },
      onConstExpr(_e) {
        visited.push('const');
        return Result.Ok;
      },
      endBlockExpr(_e) {
        visited.push('end_block');
        return Result.Ok;
      },
    };
    const block: Expr = {
      kind: 'block',
      label: '',
      type: 'none',
      children: [makeConst(42)],
      loc: LOC,
    };
    const v = new ExprVisitor(delegate);
    v.visitExpr(block);
    assertEquals(visited, ['begin_block', 'const', 'end_block']);
  });

  it('if: visits cond, beginIf, then body, afterIfTrue, else body, endIf', () => {
    const visited: string[] = [];
    const delegate: ExprVisitorDelegate = {
      onConstExpr(e) {
        const val = e.value.type === Type.I32 ? e.value.value : '?';
        visited.push(`const:${val}`);
        return Result.Ok;
      },
      beginIfExpr(_e) {
        visited.push('beginIf');
        return Result.Ok;
      },
      afterIfTrueExpr(_e) {
        visited.push('afterIfTrue');
        return Result.Ok;
      },
      endIfExpr(_e) {
        visited.push('endIf');
        return Result.Ok;
      },
    };
    const ifExpr: Expr = {
      kind: 'if',
      label: '',
      type: 'none',
      condition: makeConst(0),
      ifTrue: region([makeConst(1)], LOC),
      ifFalse: region([makeConst(2)], LOC),
      loc: LOC,
    };
    const v = new ExprVisitor(delegate);
    v.visitExpr(ifExpr);
    assertEquals(visited, ['const:0', 'beginIf', 'const:1', 'afterIfTrue', 'const:2', 'endIf']);
  });

  it('abort: delegate returning Error stops traversal', () => {
    let count = 0;
    const delegate: ExprVisitorDelegate = {
      onConstExpr(_e) {
        count++;
        return Result.Error;
      },
    };
    const v = new ExprVisitor(delegate);
    const r = v.visitExprList([makeConst(1), makeConst(2), makeConst(3)]);
    assertEquals(r, Result.Error);
    assertEquals(count, 1);
  });

  it('visitFunc visits function body', () => {
    const visited: string[] = [];
    const delegate: ExprVisitorDelegate = {
      onConstExpr(_e) {
        visited.push('const');
        return Result.Ok;
      },
    };
    const func = makeFuncBody([makeConst(5), makeConst(6)]);
    const v = new ExprVisitor(delegate);
    v.visitFunc(func);
    assertEquals(visited, ['const', 'const']);
  });

  it('NopDelegate completes without error', () => {
    const v = new ExprVisitor(new NopDelegate());
    const r = v.visitExpr(makeAdd(makeConst(1), makeConst(2)));
    assertEquals(r, Result.Ok);
  });
});

// ---------------------------------------------------------------------------
// generateNames
// ---------------------------------------------------------------------------

describe('generateNames', () => {
  it('generates numeric names by default (with leading $)', () => {
    const m = makeModule();
    m.functions.push(makeFuncBody([]));
    m.functions.push(makeFuncBody([]));
    generateNames(m);
    assertEquals(m.functions[0]?.name, '$f0');
    assertEquals(m.functions[1]?.name, '$f1');
  });

  it('names a label NESTED inside a block, and every construct between', () => {
    // S6 step 5 (d1): a block's list is `children`, a loop's is `body`. A walk
    // reading only `body` still named the outer block — and nothing inside it,
    // silently; no other test nests an unlabelled construct in a block.
    const nop: Expr = { kind: 'nop', loc: LOC };
    const inner: Expr = { kind: 'block', label: '', type: 'none', children: [nop], loc: LOC };
    const loop: Expr = {
      kind: 'loop',
      label: '',
      type: 'none',
      body: region([inner], LOC),
      loc: LOC,
    };
    const outer: Expr = { kind: 'block', label: '', type: 'none', children: [loop], loc: LOC };
    const m = makeModule();
    m.functions.push(makeFuncBody([outer]));
    generateNames(m);
    const labels = [outer, loop, inner].map((e) => (e as { label: string }).label);
    // Each kind its own prefix, one counter, as upstream (open-work 50, CL6): the loop is `$L`.
    assertEquals(labels, ['$B0', '$L1', '$B2']);
  });

  it('names a label nested in EITHER if arm (the arms are regions, S6 step 5 (d2))', () => {
    const inThen: Expr = { kind: 'block', label: '', type: 'none', children: [], loc: LOC };
    const inElse: Expr = { kind: 'block', label: '', type: 'none', children: [], loc: LOC };
    const ife: Expr = {
      kind: 'if',
      label: '',
      type: 'none',
      condition: makeConst(1),
      ifTrue: region([inThen], LOC),
      ifFalse: region([inElse], LOC),
      loc: LOC,
    };
    const m = makeModule();
    m.functions.push(makeFuncBody([ife]));
    generateNames(m);
    const labels = [ife, inThen, inElse].map((e) => (e as { label: string }).label);
    // The `if` is `$I`, as upstream (CL6).
    assertEquals(labels, ['$I0', '$B1', '$B2']);
  });

  it('leaves pre-existing names unchanged', () => {
    const m = makeModule();
    const f = makeFuncBody([]);
    f.name = 'my_func';
    m.functions.push(f);
    generateNames(m);
    assertEquals(m.functions[0]?.name, 'my_func');
  });

  it('generates global names', () => {
    const m = makeModule();
    m.globals.push({ name: '', loc: LOC, type: Type.I32, mutable: false });
    generateNames(m);
    assertEquals(m.globals[0]?.name, '$g0');
  });

  it('alpha names: indexToAlphaName base cases', () => {
    assertEquals(indexToAlphaName(0), 'a');
    assertEquals(indexToAlphaName(25), 'z');
    assertEquals(indexToAlphaName(26), 'aa');
    assertEquals(indexToAlphaName(27), 'ba');
  });

  it('AlphaNames option uses alpha scheme (with $ + namespace prefix)', () => {
    const m = makeModule();
    m.functions.push(makeFuncBody([]));
    generateNames(m, NameOpts.AlphaNames);
    // Upstream's form: `_` between prefix and letters (generate-names.cc; CL6). It was `$fa`.
    assertEquals(m.functions[0]?.name, '$f_a');
  });
});

// ---------------------------------------------------------------------------
// resolveNames
// ---------------------------------------------------------------------------

describe('resolveNames', () => {
  it('resolves named func var in call', () => {
    const m = makeModule();
    const callee = makeFuncBody([]);
    callee.name = 'add';
    m.functions.push(callee);

    const callExpr: Expr = {
      kind: 'call',
      func: varName('add'),
      operands: [],
      loc: LOC,
    };
    const caller = makeFuncBody([callExpr]);
    m.functions.push(caller);

    const errors = makeErrorList();
    const r = resolveNames(m, errors);
    assertEquals(r, Result.Ok);
    assertEquals(hasErrors(errors), false);

    const resolved = m.functions[1]?.body.children[0];
    assertExists(resolved);
    if (resolved.kind === 'call') {
      assertEquals(resolved.func.kind, 'index');
      if (resolved.func.kind === 'index') assertEquals(resolved.func.value, 0);
    }
  });

  it('reports error for undefined name', () => {
    const m = makeModule();
    const callExpr: Expr = {
      kind: 'call',
      func: varName('nonexistent'),
      operands: [],
      loc: LOC,
    };
    m.functions.push(makeFuncBody([callExpr]));

    const errors = makeErrorList();
    const r = resolveNames(m, errors);
    assertEquals(r, Result.Error);
    assertEquals(hasErrors(errors), true);
    assertEquals(errors[0]?.message.includes('nonexistent'), true);
  });

  it('index vars pass through unchanged', () => {
    const m = makeModule();
    m.functions.push(makeFuncBody([]));
    const callExpr: Expr = {
      kind: 'call',
      func: varIndex(0),
      operands: [],
      loc: LOC,
    };
    m.functions.push(makeFuncBody([callExpr]));

    const errors = makeErrorList();
    const r = resolveNames(m, errors);
    assertEquals(r, Result.Ok);
    const resolved = m.functions[1]?.body.children[0];
    assertExists(resolved);
    if (resolved.kind === 'call' && resolved.func.kind === 'index') {
      assertEquals(resolved.func.value, 0);
    }
  });
});
