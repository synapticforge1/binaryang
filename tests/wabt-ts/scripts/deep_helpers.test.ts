// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

// The helpers that recursed once a level and use no host stack now (open-work 60 B2c). Each module
// is built to reach ONE of them, past where it ran out of stack on Node 24: 8,000 levels of
// operands, 2,000 of blocks and `if`s in the passes that take several frames a level. MAX_NESTING_DEPTH
// refuses such modules, so they run on a copy of `src/` with the limit lifted. The two at the end
// need no lifted limit: they were met by modules the optimizer accepts.

import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { expect } from '@std/expect';
import { loadLib } from '../../../scripts/nesting/probe.ts';
import { liftedCopy } from '../../../scripts/nesting/runtimes.ts';
import { allFeatures } from '../../../src/core/feature.ts';
import { deepFn } from '../../../src/ir/deep.ts';
import { readForPasses } from '../../../src/ir/prepare.ts';
import { PassRunner } from '../../../src/passes/index.ts';
import { varIndex } from '../../../src/ir/ir.ts';
import { walkExpression } from '../../../src/ir/walk.ts';
import { wat2wasm } from '../../../src/tools/wat2wasm.ts';

const DEEP = 8_000;
const BLOCKS = 2_000;

const nest = (open: string, inner: string, close: string, n: number) =>
  open.repeat(n) + inner + close.repeat(n);
const loads = (n: number) => nest('(i32.load ', '(local.get 0)', ')', n);
const moduleOf = (body: string, extra = '') =>
  `(module (type $s (struct (field (ref null $s)))) (import "m" "i" (func $imp (param i32) (result i32)))
    (memory 1) (tag $e) (global $g (mut i32) (i32.const 0)) (global $h (mut i32) (i32.const 0)) ${extra}
    (func (export "f") (param i32) (result i32) (local $x i32) ${body}))`;
const callee = (body: string) => `(func $u (param i32) (result i32) ${body})`;
const structs = (n: number) => nest('(struct.new $s ', '(ref.null $s)', ')', n);
const TAIL =
  '(global.set $g (i32.const 5)) (global.set $h (i32.add (global.get $h) (i32.const 77)))' +
  ' (global.set $h (i32.add (global.get $h) (i32.const 78)))';

/** [the helper, the pass that reaches it, the module]. */
const PASSES: readonly (readonly [string, string, string])[] = [
  ['Flatten: operands', 'Flatten', moduleOf(loads(DEEP))],
  ['Flatten: blocks', 'Flatten', moduleOf(nest('(block ', '', ')', BLOCKS) + '(i32.const 0)')],
  [
    'Asyncify: processFlow',
    'Asyncify',
    moduleOf(
      nest('(if (local.get 0) (then ', '(drop (call $imp (i32.const 1)))', '))', BLOCKS) +
        '(i32.const 0)',
    ),
  ],
  [
    'TranslateToExnref: scan and tx',
    'TranslateToExnref',
    moduleOf(nest('(try (do ', '', ') (catch_all))', BLOCKS) + '(i32.const 0)'),
  ],
  [
    'CodeFolding: rebuild (tails)',
    'CodeFolding',
    moduleOf(
      `(global.set $g ${loads(DEEP)})
      (block $b (if (local.get 0) (then (global.set $h (i32.const 1)) ${TAIL} (br $b)))
        (global.set $h (i32.const 3)) ${TAIL}) (i32.const 0)`,
    ),
  ],
  [
    'CodeFolding: rebuild (values)',
    'CodeFolding',
    moduleOf(
      `(global.set $g ${loads(DEEP)})
      (block $b (result i32)
        (if (local.get 0) (then (global.set $h (i32.const 1))
          (br $b (call $imp (i32.add (local.get 0) (i32.const 77))))))
        (global.set $h (i32.const 2)) (br $b (call $imp (i32.add (local.get 0) (i32.const 77)))))`,
    ),
  ],
  [
    'DeadArgumentElimination: reachesStack',
    'DAE',
    moduleOf(
      `(call $u (i32.const 1) ${loads(DEEP)}) (drop) (call $u (i32.const 2) ${loads(DEEP)})`,
      `(func $u (param i32 i32) (result i32)
        (if (local.get 0) (then (drop (call $u (i32.const 3) (i32.const 4)))))
        (call $imp (local.get 0)))`,
    ),
  ],
  [
    'Inlining: takesFromStack',
    'InliningOptimizing',
    moduleOf(`(call $u ${loads(DEEP)})`, callee('(i32.add (local.get 0) (i32.const 1))')),
  ],
  [
    'Inlining: tailCallUnderTry',
    'InliningOptimizing',
    moduleOf(
      '(call $u (local.get 0))',
      callee(
        `(try (do) (catch_all)) (if (local.get 0) (then (return_call $imp (i32.const 1)))) ${
          loads(DEEP)
        }`,
      ),
    ),
  ],
  [
    'OptimizeInstructions: _optimizeBoolean',
    'OptimizeInstructions',
    moduleOf(
      `(if (result i32) ${nest('(i32.or ', '(local.get 0)', ' (i32.load (local.get 0)))', DEEP)}
        (then (i32.const 1)) (else (i32.const 2)))`,
    ),
  ],
  [
    'OptimizeInstructions: _maxBits',
    'OptimizeInstructions',
    moduleOf(
      `(i32.and ${
        nest('(i32.or ', '(i32.load8_u (local.get 0))', ' (i32.load8_u (local.get 0)))', DEEP)
      } (i32.const 65535))`,
    ),
  ],
  [
    'Precompute: _settled',
    'Precompute',
    moduleOf(`(i32.eqz ${nest('(local.tee $x ', '(i32.const 3)', ')', DEEP)})`),
  ],
  [
    'SimplifyLocals: rebuild',
    'SimplifyLocals',
    moduleOf(
      `(global.set $g ${loads(DEEP)})
      (block $b (if (local.get 0) (then (local.set $x (i32.load (i32.const 8))) (br $b)))
        (local.set $x (i32.load (i32.const 4)))) (local.get $x)`,
    ),
  ],
  [
    'ConstraintAnalysis: a chain of eqz (it held 8,000)',
    'ConstraintAnalysis',
    moduleOf(
      `(if ${nest('(i32.eqz ', '(local.get 0)', ')', DEEP)} (then (global.set $g (i32.const 1))))
      (i32.const 0)`,
    ),
  ],
  [
    'elemFuncNames',
    'RemoveUnusedModuleElements',
    moduleOf('(i32.const 0)', `(elem (ref null $s) (item ${structs(DEEP)}))`),
  ],
];

const assemble = (text: string, lib: { wat2wasm: typeof wat2wasm }) => {
  const { binary, errors } = lib.wat2wasm(text, { textForm: true, features: allFeatures() });
  expect(errors.map((e) => e.message.slice(0, 200))).toEqual([]);
  return binary;
};

describe('deep helpers: past where they ran out of stack', () => {
  const copy = liftedCopy();
  after(() => copy.remove());
  const lib = loadLib(copy.root);
  const src = (file: string) => import(pathToFileURL(`${copy.root}/src/${file}`).href);

  for (const [helper, pass, text] of PASSES) {
    it(helper, async () => {
      const w = await src('tools/wat2wasm.ts');
      const m = (await lib).readForPasses(assemble(text, w));
      const { PassRunner: Runner } = await src('passes/index.ts');
      new Runner(m, { optimizeLevel: 2, shrinkLevel: 2 }).add(pass).run();
    });
  }

  for (
    const [helper, text, options] of [
      ['recorded forms, operands', moduleOf('local.get 0 drop ' + loads(DEEP)), {}],
      [
        'recorded forms, blocks',
        moduleOf('local.get 0 drop ' + nest('(block ', '', ')', DEEP) + '(i32.const 0)'),
        {},
      ],
      [
        'a table initializer',
        moduleOf('(i32.const 0)', `(table 1 (ref null $s) ${structs(4 * DEEP)})`),
        {},
      ],
      ['--generate-names', moduleOf(nest('(block ', '', ')', DEEP) + '(i32.const 0)'), {
        generateNames: true,
      }],
    ] as const
  ) {
    it(`wasm2wat: ${helper}`, async () => {
      const { wasm2wat } = await src('tools/wasm2wat.ts');
      const r = wasm2wat(assemble(text, await src('tools/wat2wasm.ts')), options);
      expect(r.errors).toEqual([]);
    });
  }

  it('wasm-validate without multi-value: refuseIndexedBlockTypes', async () => {
    const { wasmValidate } = await src('tools/wasm-validate.ts');
    const text = `(module (memory 1) (func (param i32) (result i32) ${loads(2 * DEEP)}))`;
    const binary = assemble(text, await src('tools/wat2wasm.ts'));
    const r = wasmValidate(binary, { features: { ...allFeatures(), multiValue: false } });
    expect(r.errors).toEqual([]);
  });
});

describe('deep helpers: modules the optimizer accepts', () => {
  const optimize = (text: string, pass: string) => {
    const m = readForPasses(assemble(text, { wat2wasm }));
    new PassRunner(m, { optimizeLevel: 2, shrinkLevel: 2 }).add(pass).run();
    return m;
  };

  // Refused as "nests deeper than this tool can follow" from ~4,000 statements at -Oz (Node 24), in
  // 4.2.0 too, though nothing here nests: the search went one call deeper per statement shared.
  for (const ender of ['unreachable', 'return']) {
    it(`CodeFolding: two flat tails of 20,000 equal statements, then ${ender}`, () => {
      const tail = '(global.set $h (i32.const 7))'.repeat(20_000) + `(${ender})`;
      const m = optimize(
        `(module (global $h (mut i32) (i32.const 0)) (func (export "f") (param i32)
          (if (local.get 0) (then (global.set $h (i32.const 1)) ${tail})) ${tail}))`,
        'CodeFolding',
      );
      let sets = 0;
      for (const e of m.functions[0]!.body.children) if (e.kind === 'global.set') sets++;
      expect(sets).toBe(20_000); // written once, after the block both places branch out of
    });
  }

  // Each level of nested conditions doubled the time: 22 took 24 s, so 60 would never end.
  it('SimplifyGlobals: 60 nested conditions that only decide a write', () => {
    let c = '(i32.eqz (global.get $g))';
    for (let i = 0; i < 60; i++) {
      c = `(block (result i32) (if ${c} (then (global.set $g (i32.const 1))))
        (i32.eqz (global.get $g)))`;
    }
    optimize(
      `(module (global $g (mut i32) (i32.const 0)) (func (export "f") (result i32)
        (if ${c} (then (global.set $g (i32.const 1)))) (global.get $g)))`,
      'SimplifyGlobals',
    );
  });
});

describe('CodePushing reads nested sets once', () => {
  it('a block with nothing to push past does not look into its sets', () => {
    // How often the pass reads the innermost node: once a level around it, before.
    const reads = (depth: number): number => {
      const body = nest(
        '(block (result i32) (local.set $x ',
        '(i32.const 7)',
        ') (local.get $x))',
        depth,
      );
      const m = readForPasses(assemble(
        `(module (func (export "f") (result i32) (local $x i32) ${body}))`,
        { wat2wasm },
      ));
      // Each level its own local, set once: what the pass may push.
      const fn = m.functions[0]!;
      let count = 0;
      let next = 0;
      walkExpression(fn.body, (e) => {
        if (e.kind === 'block') {
          const [set, get] = e.children as unknown as { var: unknown }[];
          set!.var = varIndex(next);
          get!.var = varIndex(next++);
        } else if (e.kind === 'const') {
          Object.defineProperty(e, 'kind', {
            enumerable: true,
            get: () => {
              count++;
              return 'const';
            },
          });
        }
      });
      while (fn.locals.length < next) fn.locals.push({ ...fn.locals[0]! });
      count = 0;
      new PassRunner(m, { optimizeLevel: 2 }).add('CodePushing').run();
      return count;
    };
    const few = reads(10);
    expect(few).toBeGreaterThan(0);
    expect(reads(90)).toBe(few); // two nodes a level: under the 200 where the walks use a list
  });
});

describe('deepFn', () => {
  type Node = { v: number; kids: Node[] };
  const chain = (n: number, wide = 1): Node => {
    let at: Node = { v: 1, kids: [] };
    for (let i = 1; i < n; i++) {
      at = { v: 1, kids: [at, ...Array.from({ length: wide - 1 }, () => ({ v: 1, kids: [] }))] };
    }
    return at;
  };
  const sum = deepFn<Node, number>((n, of) => n.v + n.kids.reduce((s, k) => s + of(k), 0), () => 0);

  it('gives the recursive answer on both sides of the switch to a list', () => {
    for (const n of [1, 199, 200, 201, 202, 50_000]) expect(sum(chain(n))).toBe(n);
    expect(sum(chain(1_000, 3))).toBe(1 + 999 * 3);
  });

  it('a step that stops early is not misled by the guess', () => {
    const has = (guess: boolean) =>
      deepFn<Node, boolean>((n, of) => n.v === 9 || n.kids.some((k) => of(k)), () => guess);
    const deep = chain(1_000, 2);
    for (const guess of [true, false]) expect(has(guess)(deep)).toBe(false);
    let at = deep;
    while (at.kids.length > 0) at = at.kids[0]!;
    at.v = 9;
    for (const guess of [true, false]) expect(has(guess)(deep)).toBe(true);
  });

  it('recurses again after a step throws', () => {
    const fails = deepFn<Node, number>((n, of) => {
      if (n.kids.length === 0) throw new Error('leaf');
      return of(n.kids[0]!);
    }, () => 0);
    for (let i = 0; i < 3; i++) expect(() => fails(chain(150))).toThrow('leaf');
  });
});
