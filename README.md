# binaryang

[![JSR](https://jsr.io/badges/@jrmarcum/binaryang)](https://jsr.io/@jrmarcum/binaryang)
[![JSR Score](https://jsr.io/badges/@jrmarcum/binaryang/score)](https://jsr.io/@jrmarcum/binaryang)
[![npm](https://img.shields.io/npm/v/@synapticforge1/binaryang)](https://www.npmjs.com/package/@synapticforge1/binaryang)
[![Release](https://github.com/synapticforge1/binaryang/actions/workflows/publish.yml/badge.svg)](https://github.com/synapticforge1/binaryang/actions/workflows/publish.yml)

A WebAssembly toolchain in TypeScript — a port of both
[Binaryen](https://github.com/WebAssembly/binaryen) and [WABT](https://github.com/WebAssembly/wabt)
in one package, with no binary dependency and no WASM blob to load.

Assemble and disassemble WAT, validate and inspect modules, build and optimise IR — from a single
source tree that runs on Deno, Node, Bun and modern browsers.

> Supersedes `@jrmarcum/binaryen-ts` and `@jrmarcum/wabt-ts`. If you are migrating from either, see
> [Migrating](#migrating) — it is a package rename plus two subpaths.

> **Moving to npm only.** 4.3.0 is the last version published to JSR (`@jrmarcum/binaryang`) and
> the last one tested on Deno. Later versions are published to npm only, as
> `@synapticforge1/binaryang`, and tested on Node, Bun and browsers. Versions already on JSR stay
> available but get no further fixes. To switch, change the package name in your imports: the
> code, the versions and the subpaths are the same on both registries.

## Install

Through 4.3.0 the same package is published to two registries, under two names; after 4.3.0, to
npm only. The code, the version and the subpaths are identical; only the package name in an import
differs.

| registry                                                                    | package name                | best for                                 |
| --------------------------------------------------------------------------- | --------------------------- | ---------------------------------------- |
| [npm](https://www.npmjs.com/package/@synapticforge1/binaryang) (from 1.13.1) | `@synapticforge1/binaryang` | Node, Bun, pnpm, yarn: no `.npmrc`, `npx` |
| [JSR](https://jsr.io/@jrmarcum/binaryang) (to 4.3.0, the last there)        | `@jrmarcum/binaryang`       | Deno; any runtime through `jsr add`      |

**From npm:**

```sh
npm install @synapticforge1/binaryang    # or: bun add / pnpm add / yarn add
```

```ts
import { wat2wasm } from '@synapticforge1/binaryang/wat2wasm';
```

**From JSR:**

```sh
npx  jsr add @jrmarcum/binaryang         # Node (npm)
bunx jsr add @jrmarcum/binaryang         # Bun
pnpm add jsr:@jrmarcum/binaryang         # pnpm 10.9+ (yarn 4.9+: yarn add jsr:@jrmarcum/binaryang)
deno add jsr:@jrmarcum/binaryang         # Deno
```

```ts
import { wat2wasm } from '@jrmarcum/binaryang/wat2wasm';
```

Only Deno can import JSR packages without installing them first. Node and Bun reject the `jsr:`
prefix, and so do `npm install` and `bun add`. `npx jsr add` / `bunx jsr add` record the package
as an `npm:@jsr/jrmarcum__binaryang` alias in `package.json` and write an `.npmrc` pointing the
`@jsr` scope at JSR's registry. Commit both. pnpm 10.9+ and yarn 4.9+ understand `jsr:` natively
and need no `.npmrc`. On Deno, `import … from 'jsr:@jrmarcum/binaryang/wat2wasm'` also works with
no install.

**npm 12** (the npm bundled with Node 24.21) refuses the alias that `npx jsr add` installs:
`Refusing to fetch "@jrmarcum/binaryang@https://npm.jsr.io/…tgz"`, because its `allow-remote`
setting no longer allows a package to resolve to another registry's tarball. npm 10 and 11 install
it. Allow it for the project by adding `allow-remote=all` to the `.npmrc` before `npx jsr add`, or
install from npm instead (above), which needs neither.

Either way, Node and Bun receive compiled JavaScript with type declarations, so no TypeScript setup
is needed. **The examples below use the JSR name; from npm, write `@synapticforge1/binaryang`
where they say `@jrmarcum/binaryang`.**

## Quick start

### Assemble and disassemble

```ts
import { wat2wasm } from '@jrmarcum/binaryang/wat2wasm';
import { wasm2wat } from '@jrmarcum/binaryang/wasm2wat';
import { formatErrors, Result } from '@jrmarcum/binaryang/ir';

const source = `
  (module
    (func (export "add") (param i32 i32) (result i32)
      (i32.add (local.get 0) (local.get 1))))
`;

const { binary, errors, result } = wat2wasm(source, { filename: 'add.wat' });
if (result !== Result.Ok) {
  console.error(formatErrors(errors));
} else {
  console.log(binary.length); // 41

  const { text } = wasm2wat(binary, {});
  console.log(text); // the module, back as WAT — in the form it was written (folded here)
  // ...or wasm2wat(binary, { fold: false }) for the flat stack-machine form throughout
}
```

Every tool returns its outcome as a `Result` with an `errors` list rather than throwing, so a
malformed input is a value you inspect. `formatErrors` renders it for humans.

### Build a module

```ts
import { BinaryOp, createModule, ValType } from '@jrmarcum/binaryang/api';

const mod = createModule((b, e) => {
  b.addFunction(
    'add',
    [ValType.I32, ValType.I32],
    [ValType.I32],
    e.binary(BinaryOp.AddI32, e.localGet(0, ValType.I32), e.localGet(1, ValType.I32)),
  );
  b.addExport('add', 'add');
});

const bytes = mod.toBinary();
console.log(mod.toWat());

const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes));
console.log((exports.add as (a: number, b: number) => number)(19, 23)); // 42
```

### Read a module's structure

```ts
import { readBinary } from '@jrmarcum/binaryang/compat/binaryen';

const mod = readBinary(bytes); // the upstream binaryen.js shape
console.log(mod.getNumExports(), mod._inner.functions.length); // `_inner` is the Binaryen IR
```

## Command line

One entry point, seven commands:

```sh
npx binaryang <command> [options]                                   # installed from npm
npx @synapticforge1/binaryang <command> [options]                   # from npm, no install
node node_modules/@jrmarcum/binaryang/main.js <command> [options]   # Node, installed from JSR
bun  node_modules/@jrmarcum/binaryang/main.js <command> [options]   # Bun, installed from JSR
deno run -A jsr:@jrmarcum/binaryang <command> [options]             # Deno, no install
```

| command                   | does                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wat2wasm <in.wat>`       | assemble and validate WAT to a WASM binary, as upstream · `-o <file>` (`-o -` is stdout, as upstream) · `--no-check` · `--enable-all`, `--enable-<feature>`, `--disable-<feature>` · `--no-text-form`¹                                                                                                                                                                                                       |
| `wasm2wat <in.wasm>`      | disassemble to WAT, every instruction in its written form¹ · `-o <file>` · `--linear` / `--fold` for one form throughout                                                                                                                                                                                                                                                     |
| `wasm-validate <in.wasm>` | validate · `--enable-all`, `--enable-<feature>`, `--disable-<feature>`                                                                                                                                                                                                                                                                                                       |
| `wasm-objdump <in.wasm>`  | dump sections                                                                                                                                                                                                                                                                                                                                                                |
| `wasm-strip <in.wasm>`    | remove custom sections · `-o <file>`, `-s <section>`                                                                                                                                                                                                                                                                                                                         |
| `wasm-opt <in>`           | optimise · `-O0`–`-O4`, `-Os`, `-Oz`, `-S` · `--target portable` (below)                                                                                                                                                                                                                                                                                                     |
| `wasm-ctor-eval <in>`     | run constructors at build time and write their memory and globals into the module · `--ctors=a,b`, `--kept-exports=a,b`, `--ignore-external-input`, `-o <file>`, `-S`                                                                                                                                                                                                        |
| `wasm-interp <in>`        | run exported functions on the interpreter and print each result · `--run-all-exports`, `--run-export=NAME`, `--argument=V`, `--dummy-import-func`                                                                                                                                                                                                                            |
| `wasm-bundle <in>...`     | bundle modules into one with ONE memory, each image relocated exactly through its `linking` / `reloc.*` sections (`wasm-ld --emit-relocs`, or `(@reloc data)` marks in WAT) · `-o <file>`, `--on-conflict=prefix\|alias\|exclude`, `--alias a.wasm=m`, `--unmarked=guess`, `--start=NAME`, `-S` · writes `<out>.wit` (the interface, from core signatures) unless `--no-wit` |
| `wasm2ts <in.wasm>`       | emit TypeScript — **not yet implemented**                                                                                                                                                                                                                                                                                                                                    |

Every command answers `--help` — what it does, examples, and every option it accepts, in upstream
wabt's layout — and `--version`:

```sh
npx binaryang wasm-opt --help
```

`binaryang --self-check` tries every file operation the tools use (write, replace whole, read
back, refuse a folder, one file by two names, a symbolic link, the null device) in a temp folder
it removes, and says what fails: run it once on an OS the project has not been tested on.

¹ `wat2wasm` → `wasm2wat` transpiles verbatim: `wat2wasm` records how each instruction was written —
bare or folded, and grouped how — in a `binaryang.text-form` custom section, and `wasm2wat` gives it
back that way: linear stays linear, folded stays folded, a mix stays the same mix (the plain nested
fold where nothing is recorded, as for any other tool's binary). `--no-text-form` omits the record —
upstream `wat2wasm`'s bytes exactly. Optimizing drops it, and so does `wasm-strip`.

```sh
npx binaryang wat2wasm add.wat -o add.wasm                                  # from npm
npx binaryang wasm-opt add.wasm -o add.min.wasm -Oz
node node_modules/@jrmarcum/binaryang/main.js wat2wasm add.wat -o add.wasm  # from JSR
```

The installed package is compiled JavaScript (`main.js`), so Node needs no flags. The npm package
declares `binaryang` as its command. JSR packages cannot (no `bin` entry), so after a JSR install
a `package.json` script gives the same short form:

```json
{ "scripts": { "binaryang": "node node_modules/@jrmarcum/binaryang/main.js" } }
```

```sh
npm run binaryang -- wat2wasm add.wat -o add.wasm
```

> Node needs no flag, for the installed package (compiled JavaScript) or for this repository's
> source (erasable TypeScript, which Node's default type stripping runs, from 22.18 through 26).

## What's in the package

Each import below is the JSR name; from npm, each starts with `@synapticforge1/binaryang` instead.

| import                                               | contents                                                                                                                                                               |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@jrmarcum/binaryang/wat2wasm` … `/wasm2ts`          | the six WABT tools, one subpath each                                                                                                                                   |
| `@jrmarcum/binaryang/ir`                             | the IR: its records, the expression factories, the module builder, the value and GC types, and the vocabulary tool results use (`Result`, `ErrorList`, `formatErrors`) |
| `@jrmarcum/binaryang/api`                            | high-level builder API                                                                                                                                                 |
| `@jrmarcum/binaryang/passes`                         | optimisation pass registry and runner                                                                                                                                  |
| `@jrmarcum/binaryang/wasm` · `/wasm-runtime`         | WASM helpers and a small runtime                                                                                                                                       |
| `@jrmarcum/binaryang/tools/wasm-opt`                 | `wasm-opt` as a library                                                                                                                                                |
| `@jrmarcum/binaryang/tools/wasm-ctor-eval`           | `wasm-ctor-eval` as a library (`ctorEval(module, options)`)                                                                                                            |
| `@jrmarcum/binaryang/tools/wasm-interp`              | `wasm-interp` as a library (`interpModule(module, options)`)                                                                                                           |
| `@jrmarcum/binaryang/tools/wasm-bundle`              | `wasm-bundle` as a library (`bundle(inputs, options)`, `wasmBundle(paths, options)`)                                                                                   |
| `@jrmarcum/binaryang/compat/binaryen`                | the upstream `npm:binaryen` API shape                                                                                                                                  |
| `@jrmarcum/binaryang/compat/wabt`                    | the upstream `wabt.js` API shape                                                                                                                                       |
| `@jrmarcum/binaryang/definitions`                    | shared data for other projects: the instructions (D1), features (D2), trap vocabulary (D3) and portability profiles (D4), with the JSON beside them                     |

**No external dependencies.** binaryang's reader, validator, writers, text tools and optimizer are
entirely its own TypeScript; it has no external dependencies beyond the standard Node and Deno
packages, and calls no external tool. Upstream tools (`wast2json`, `wat2wasm`, `wasm-tools`, upstream binaryen)
are used only by the repository's tests and its separate comparison suite — never by the published
package. The `compat/*` subpaths reproduce upstream's API _shapes_; they do not load upstream.

**One IR, one subpath.** The reader, writers and validator and the optimisation passes all work on
one IR, and `./ir` exports it under both WABT's names (`Expr`, `Module`) and Binaryen's
(`Expression`, `WasmModule`) — the same types. One name means one thing: `Type` is the value-type
enum (`Type.I32`); the type of a node's `type` field is `ExprType`.

## Runtime support

Runs on **Deno, Node.js, Bun and modern browsers** from a single source tree.

| runtime  | minimum     | tested before every release (`bun run gate`) | note                              |
| -------- | ----------- | -------------------------------------------- | --------------------------------- |
| Deno     | 2.x         | 2.9.6                                        |                                   |
| Node.js  | **22.18.0** | latest 22, 24, 26                            | no flags¹                         |
| Bun      | **1.5.0**   | 1.5.0                                        |                                   |
| browsers | modern      | Brave, Firefox, Firefox ESR, WebKit²         | library surface only, not the CLI |

¹ Node users receive compiled JavaScript: the npm package's, or JSR's own build. binaryang's
TypeScript **source** (a clone of this
repository) also runs on Node with no flag: it is ERASABLE TypeScript, with no `enum`s and no
constructor parameter properties, which Node's default type stripping accepts, Node 26 included.
The compiler option `erasableSyntaxOnly` keeps it that way.

² Every export is bundled for the browser target and must not import a Node builtin; the
library's command-line paths load Node's file system only when they run. The gate then RUNS the
library in each of these browsers, headless (WebKit is Safari's engine): every export loads, and
`wat2wasm` and `wasmOpt` give byte-identical output to Deno, Node and Bun on 421 modules, which each
browser's engine accepts. The browser recipe below runs there too. Brave is run for
every Chromium browser (Chrome, Edge, Opera: one engine, V8); those themselves are not run.

Version 4.3.0 was tested on:

- Tested on: Windows 11 Pro 10.0.26300 (win-x64)
- Tested on: Ubuntu 26.04.1 LTS, under WSL (linux-x64)
- Other platforms: not yet tested

The checks run on the maintainer's machine before each release (`bun run gate`, on Windows x64; the
Linux x64 run covers both test legs, the spec suite and the corpora, not the browsers); GitHub
Actions only publishes.
A failed gate step's whole output (it holds absolute paths, so your user name) is kept in a private
folder under the system temp directory, named on the failing row: at most 7 days, and at most the
5 newest failing runs (the one in progress counts).

### Making a module run on every widely used engine

`--target portable` makes the output run, with the same behaviour, on the engines most people run
WebAssembly on: wasmtime, wasmer, WasmEdge and wazero; Node, Deno and Bun; Chrome, Edge, Firefox
(release and ESR) and Safari's engine. What some of them refuse is rewritten into what all of them
run (the passes below), before any optimization. What nothing can rewrite is refused, every such
feature named with the engines that refuse it:

```sh
npx binaryang wasm-opt in.wasm --target portable -Oz -o out.wasm
```

```text
wasm-opt: --target portable: the module uses features no pass makes portable (engines measured 2026-10-24):
  gc — refused by wasmer, wazero
  multiMemory — refused by wazero
```

| the module uses | `--target portable` |
| --- | --- |
| Wasm 2.0, threads, standard exception handling, typed function references, tail calls, extended-const | keeps it |
| memory64, custom page sizes, wide arithmetic, relaxed SIMD, legacy exception handling | lowers it |
| GC, multi-memory, custom descriptors, `br_on_non_null` | refuses the module |

```ts
import { TargetError, wasmOpt } from '@jrmarcum/binaryang/tools/wasm-opt';
try {
  const out = await wasmOpt(bytes, { target: 'portable', optimizeLevel: 2, shrinkLevel: 2 });
} catch (e) {
  if (e instanceof TargetError) for (const f of e.findings) console.log(f.name, f.refusedBy);
}
```

The profile is data, measured: `@jrmarcum/binaryang/definitions` exports it as D4
(`PROFILE_DEFINITIONS`, and `profiles.json` for other languages), each feature with its tier, the
engines measured refusing it, and the builds measured. An engine that catches up moves a feature
when it is measured again. Safari's engine was measured as Playwright's WebKit build, which is newer
than any shipped Safari; for Safari itself, the profile follows MDN's compatibility data (memory64,
multi-memory and relaxed SIMD are Technology Preview only there, and the profile lowers or refuses
each). For projects that produce, run or load modules, the
[opcode guide](https://github.com/synapticforge1/binaryang/blob/main/docs/opcode-guide.md) sets out
the whole profile — every feature's tier, what a producer, a runtime and a loader should do with
it, and the behaviour that differs between engines.

### Making a module run on Safari and Bun

binaryang runs everywhere; a module you build may not. JavaScriptCore — the engine in Safari and in
Bun — refuses some features V8 (Chrome, Node, Deno) accepts. Two passes rewrite a module so it
runs there, with the same behaviour:

| the module uses | JavaScriptCore says | run |
| --------------- | ------------------- | --- |
| a 64-bit memory or table (memory64) | "Memory64 is not enabled" | `--memory64-lowering` |
| legacy exception handling (`try` … `delegate`) | "delegate target isn't a try block" | `--translate-to-exnref` |

```sh
npx binaryang wasm-opt in.wasm --memory64-lowering --translate-to-exnref -o out.wasm
```

```ts
import { wasmOpt } from '@jrmarcum/binaryang/tools/wasm-opt';
const out = await wasmOpt(bytes, { passes: ['memory64-lowering', 'translate-to-exnref'] });
```

**`--memory64-lowering` keeps the module's behaviour**, unlike Binaryen's pass of the same name: an
address, index or length of 2^32 or more still traps out of bounds (Binaryen's wraps it, so a
load reads the wrong bytes and a store overwrites them). A lowered memory holds at most 65,535
pages (4 GiB less one page) and a lowered table 2^32 − 2 elements; a module that starts larger is
refused with a message. An imported or exported 64-bit memory or table becomes a 32-bit one, so
the host supplies or receives a 32-bit one. Every spec module with a 64-bit memory or table is
checked lowered, against the original, on V8 and on JavaScriptCore (`bun run lowering`).
Multi-memory has no pass: Bun's JavaScriptCore runs it (up to 100 memories; V8 has no such limit),
but Safari ships it only in Technology Preview (MDN browser-compat-data, 2026-10), so a module for
Safari should use one memory — which is all any compiler measured emits.

### Making a module run without wide arithmetic

The wide-arithmetic instructions (`i64.add128`, `i64.sub128`, `i64.mul_wide_s`, `i64.mul_wide_u`)
run on Bun, Firefox and wasmtime, but V8 (Chrome, Edge, Node, Deno), Safari's engine, WasmEdge,
wasmer, wazero and Firefox ESR refuse them. `--wide-arithmetic-lowering` rewrites each to plain `i64`
arithmetic — exact for every input, a 128-bit result as the proposal defines it — through one small
helper function per instruction used:

```sh
npx binaryang wasm-opt in.wasm --wide-arithmetic-lowering -o out.wasm
```

### Making a module run without relaxed SIMD

The relaxed-SIMD instructions (`f32x4.relaxed_madd`, `i8x16.relaxed_swizzle`, the relaxed dot
products, …) let each engine pick the fastest answer its hardware gives, so **the same module
returns different results on different engines**. On 68 edge cases (NaN, -0, out-of-range floats,
swizzle indices of 16 or more, …), engines matched the specification's deterministic answer on
anywhere from 32 to 67 of them, depending on the engine. wasmer and
wazero refuse the instructions outright, and Safari ships them only in Technology Preview.
`--relaxed-simd-lowering` rewrites each one to plain SIMD-128 that computes the WebAssembly
specification's **deterministic profile**: the one answer the specification fixes for every
relaxed instruction, the same on every engine:

| relaxed | becomes |
| --- | --- |
| `relaxed_swizzle`, `relaxed_trunc_*`, `relaxed_min` / `max`, `relaxed_q15mulr_s` | the regular instruction |
| `relaxed_laneselect` | `v128.bitselect` |
| `relaxed_madd` / `relaxed_nmadd` | multiply, then add (unfused: two roundings) |
| `relaxed_dot_i8x16_i7x16_s` / `_add_s` | both operands signed, 16-bit sums wrapping |

```sh
npx binaryang wasm-opt in.wasm --relaxed-simd-lowering -o out.wasm
```

The hardware's fused multiply-add and single-instruction dot products are given up for
plain SIMD-128 instructions that every engine runs. **The cost, measured** on a loop of nothing
but the one instruction (each result feeding the next) on Node, Bun and wasmtime:

| instruction | lowered, time against the original |
| --- | --- |
| swizzle, laneselect | the same |
| madd / nmadd, q15mulr, the truncations | up to about 2.3× (Bun: the same, except nmadd 1.2×) |
| the dot products | about 1.7 – 4.3× |
| min / max | about 3.4 – 4.7× (a regular `min` / `max` is slower than the relaxed one everywhere) |

A real program spends a share of its time on these instructions, so its slowdown is that share
scaled by these factors. Lower only for an engine that cannot run relaxed SIMD, or where every
engine must give the same result.

### TinyGo's memcpy, as one instruction

TinyGo builds without bulk memory, so its modules carry wasi-libc's `memcpy` and `memmove` as
loops. `--memcpy-to-bulk-memory` replaces each with one `memory.copy` — about 1.1–1.5 KB, 9–11% of
a TinyGo module measured — and so does `--target portable` with an optimization level. Only a
function whose code is byte for byte a known wasi-libc one is replaced; anything else is left
alone. For every call with a defined result the bytes and return value are the same. Two calls
are not: a `memcpy` of OVERLAPPING ranges (undefined in C; `memory.copy` copies them correctly)
and a copy out of bounds (both trap, but the loop writes the bytes before the bad address first).

```sh
npx binaryang wasm-opt tinygo.wasm --memcpy-to-bulk-memory -Oz -o out.wasm
```

### Optimizing in the browser

A page can shrink a WebAssembly module it does **not** control (third-party, user-supplied, a
playground's) on the user's machine. Expect a **size** win, not speed. Measured in Chrome,
Firefox and Safari's engine on real compiler output (Rust, Zig, TinyGo; debug and release builds of
one compute workload): code bytes −0.1% to −27%, 60 ms to 1.7 s to optimize, and **no run-time
speedup**, not even on the debug builds; the engines' own optimizing tiers already did that work. A
site that builds its own module should optimize it at build time instead.

[`examples/browser-optimize`](https://github.com/synapticforge1/binaryang/tree/main/examples/browser-optimize)
is the recipe, two files to copy and bundle side by side. It runs `wasmOpt` in a Worker with a time
limit, keeps the original whenever the browser refuses the input, the optimizer fails or the result
is no smaller, and caches results by the input's SHA-256 (Cache API):

```ts
import { optimizeInBrowser } from './optimize.ts';

const original = new Uint8Array(await (await fetch(url)).arrayBuffer());
const { bytes, optimized, reason } = await optimizeInBrowser(original);
const { instance } = await WebAssembly.instantiate(bytes, imports);
```

**Node.js: every current LTS line is supported and tested** (Node 22 "Jod" and Node 24
"Krypton" as of 2026-10). Supported means not end-of-life: Node 18 ended 2025-04-30 and Node 20 on
2026-04-30, so neither is supported. Node 22 is in maintenance until 2027-04-30. The floor is
**22.18.0** rather than 22.0 because `import.meta.main` was backported to the v22 line in 22.18.0.

**Bun: the floor is the latest Bun release, 1.5.0 as of 2026-12-22**, and it moves up with each
new Bun the project adopts — the one place the runtimes are governed differently, said plainly
rather than buried. Bun 1.3 (the last before the Zig → Rust rewrite in 1.4.0) has never been
supported.

## Privacy

binaryang collects nothing. The library and the CLI make no network request (no telemetry, no
update check), read no environment variable, and read only the files you name. The CLI writes
only the output you ask for (`-o`), plus the `.wit` file beside a bundle's output; it writes
through a temporary file beside the output, removed when the write ends (a run killed mid-write
can leave one `<output>.<8 hex>.tmp` beside it, holding only that output). Nothing about you, your
machine or your paths is written into a module it produces. The one exception is
`binaryang --self-check`, run only when you ask: it finds the system's temp folder (which reads
`TMPDIR`, `TEMP` or `TMP`), writes a few test files in a new folder there, and removes it.

## Limits on untrusted input

binaryang reads modules from anyone, so what a small input may make it spend is bounded, by
name. Each limit refuses with a typed error or diagnostic; none is silent. (Security reviews,
2026-11-13.)

| What | Limit | Past it |
| --- | --- | --- |
| A file the CLI reads | 1 GiB (`MAX_INPUT_BYTES`); a pipe or device read only up to it | `tool: cannot read …` |
| Standard output the CLI writes | a failed write (a reader gone, a full disk) is one line and exit 1 on Bun, Node and Deno. A CLOSED standard output is caught on Bun on Linux only: Node and Deno reopen it as `/dev/null` before any program runs, Bun on macOS has no `/proc` to ask, and on Windows a closed handle arrives as `NUL`, so there the write succeeds into nothing | `tool: cannot write standard output: …` |
| A path the CLI writes, on Windows | written only in these forms: a plain or UNC path (`C:\…`, `\\server\share\…`; a device name as the last name of a UNC path is never taken for the device: written as that file on the share, or refused where the runtime cannot), `\\?\X:\…`, `\\?\UNC\server\share\…` (Bun 1.4 cannot open this form: `ENOENT`; Node can), `\\.\X:\…` (as the plain path), or a device-namespace path of ONE name, opened as the device it names where the runtime can open it (`\\.\NUL`; equally `\\.\C:` or `\\.\PhysicalDrive0`, a raw volume, if the process may: a caller passing untrusted paths through must refuse those itself). Every other `\\?\`, `\\.\`, `\??\` or `//?/` form is refused, and within the allowed ones a device name among a `\\.\` path's names or a last name ending in a dot or space, three or more leading separators, a `/` or a `.`/`..` segment in a `\\?\` path, and a `:` stream | one line naming why; nothing is written |
| Expression nesting: every expression node on a path counts (see below) | 256 levels (`MAX_NESTING_DEPTH`), the same on every runtime | "the module nests deeper than 256 levels, binaryang's limit on every runtime" |
| Any other one-line CLI message (an OS error echoing a path, an unknown option) | at most 1,000 characters printed in all (`MAX_CLI_LINE`; UTF-16 code units, before escaping): its start, then ` … (N characters) … `, then its last 200 | the marker says how long the message was |
| A diagnostics report (`formatErrors`, the CLI's stderr) | 100 diagnostics printed, then `... N more errors`; a source line over 200 characters is quoted as a 200-character window around the error; a file name or message over 1,000 characters, and a quoted piece over 200, is cut (the file name alone, so `:line:col` stays). The caps count characters BEFORE escaping, and an escaped character (ESC, a bidi mark) prints as six: the true worst case is 14,058 characters for one diagnostic and 1,405,800 for the 100 | the cut is marked `…`; the caret stays under its token |
| A module built through the API that reuses objects (a node, a list, bytes, a long string) | walked, copied or written per use: at most twice what it holds, plus 1,000,000 expression nodes / 8,000,000 entries; data nested at most 1,536 objects deep (`MAX_DATA_DEPTH`); no cycle, no sparse array, no number past 64 bits | "… shared by reference expand the module to …", "the module's data nests deeper than 1536 objects …", or the cycle's, the hole's or the number's own words |
| Locals in one function | 1,000,000 (`MAX_MATERIALIZED_LOCALS`) | decode error |
| Locals in a whole module, its functions' and imports' parameters included | 1,000,000 plus one per byte of a binary (`maxModuleLocals`); in text, the parameters alone, plus one per character, and then all of them when `wat2wasm` writes the binary | decode or parse error; `wat2wasm` refuses too. A module read within the limit and made smaller by the optimizer is written all the same, and may then be over the limit for its new size |
| Results of a module's functions and imports, with the parameters of its tags | the same number as the locals, counted apart from them | decode or parse error; `wat2wasm` refuses too |
| One type | 1,000 parameters, 1,000 results (wabt's limits too), 10,000 struct fields: the engines' limits | decode or parse error |
| Operands an instruction asks for that no instruction before it left (after an `unreachable`), a region's parameters, and all but the last result of each call or block | together, in a whole module: 100,000 plus one per byte of a binary or per token of a text (`FREE_PLACEHOLDERS`) | decode or parse error |
| The optimizer: values that branches carry and earlier instructions left on the stack | 250,000 in a whole module (`MAX_BRANCH_VALUES`) | "the module's branches carry more than 250000 values …" |
| CodePushing | looks at the 500 statements before each branch (`MAX_PUSHED_BACK`) | a `local.set` further back stays where it is (still correct) |
| `wasm-objdump`'s names | 16,777,216 characters plus 8 per byte of the input, printed in all | the names after that are cut |
| CoalesceLocals | colours a function of up to 20,000 referenced locals (`COALESCE_MAX_REFERENCED_LOCALS`) | that function is left as it is (still correct) |
| SSANoMerge, MergeLocals, the writer's Local2Stack | reaching-definitions bitsets of up to 2^25 words (128 MB; `LOCAL_GRAPH_MAX_WORDS`: about 11,000 sets and branches in one function), and the work of each set and read over one bitset (sets + reads) × words, up to four times that (about 60,000 sets of one local in one block) | that function is left as it is (still correct) |
| SSANoMerge | the locals it would leave the function with: at most `COALESCE_MAX_REFERENCED_LOCALS` (20,000), the number CoalesceLocals colours; past it the new locals would stay and SimplifyLocals and LocalCSE would pay for them | that function is left as it is (still correct) |
| CoalesceLocals | the liveness sets of its blocks: one entry per block and live local, up to 2^23 entries together (`COALESCE_MAX_LIVENESS_CELLS`: about 2 × blocks × live locals, so about 1,450 locals each live across 1,450 loops) | that function is left as it is (still correct) |
| ConstantPropagation, PrecomputePropagate | one lattice cell per block and per local the function SETS (a local nothing sets needs none): at most 2^25 cells (`CONSTANT_PROPAGATION_MAX_CELLS`: (blocks + 1) × set locals; about 3,000 set locals and 11,000 blocks) | that function is left as it is (still correct) |
| Interpreter: nested calls | 1,000 (`maxDepth`); on V8 (Node, Deno) the host's JavaScript stack can end a run first, measured at 130–440 calls | trap `call stack exhausted` at the limit; `Stop('unsupported')`, "ran out of its host's stack …", when the host's stack ends it first (no claim about the program). Blocks, loops, ifs and trys written as statements, and operands more than 32 levels deep, run on the interpreter's own stacks, so nesting them does not lower the depth of calls a function can reach. A call made inside a shallower operand, or inside a construct that is itself an operand, spends the host's stack for those levels too |
| Interpreter: locals of every active call | 4,000,000 (`maxStackLocals`) | trap `call stack exhausted` |
| Interpreter: fuel | unlimited by default; when set, charged per instruction AND per element, per 8 bytes and per local of bulk work | `Stop('fuel')` |
| Interpreter: a memory / a table / an array | 1 GiB / 10,000,000 / 10,000,000 elements | `Stop('unsupported')` |

**Memory grows with the input.** The live data is linear; the PEAK a process reaches is higher,
because the engine's garbage collector lags behind each pass's temporary work. Measured peaks:
1,000,000 empty functions (4 MB) took about 2 GB to validate, to read for the optimizer, or to
print as WAT — some 500 bytes per input byte (2026-11-13, Bun 1.4.4, Windows). The OPTIMIZER on
dense straight-line code costs more: 2.5–3.7 KB of peak per input byte at `-O2` (50,000 sets in
one function, 368 KB: 920 MB; 200,000 sets, 1.5 MB: 5 GB and minutes; review round 5, 2026-11-25,
Bun and Node 24). A service taking untrusted modules should cap their size, and run the
optimizer with a memory limit, before handing them over. **Nesting** is held to one number on every
runtime. **The unit:** the depth of the expression tree as the IR holds it. Every expression
node on the path from a function body (or a global, segment or element initialiser) down to a
node counts as one level — a `block`, `loop`, `if`, `try` and `try_table` each, and equally every
operand: `(i32.add (i32.add …))` nests as `(block (block …))` does, a condition is one level
under its `if`, a `(@metadata.code.…)` annotation is one level under the node that holds it.
What does NOT count: the function body itself, an arm of an `if` or the body of a `try` or
catch (a list, not a node), and how a level was written, so the folded `(block (block …))`,
the linear `block block … end end` and an operand chain written without parentheses
(`i32.const 1 … i32.add …`) are the same depth. The first instruction of a body is level 1:
`(drop (i32.add (i32.const 0) (i32.const 1)))` is 3 deep. The limit holds where a module meets
the recursive stages, not only where it is read: a pass that deepens a module (inlining puts a
callee's blocks inside the call site's) is refused after that pass, so the optimizer's sinks stay
inside it: SimplifyLocals and the writer's stack form (`-O3`, `-Os`, `-Oz`) leave a `local.set`
where it is rather than sink it into a read when the result would nest past 256 (a chain of 20,000
dependent sets once ran the optimizer out of memory; upstream Binaryen has no such bound),
RemoveUnusedBrs stops merging adjacent `br_if`s to one label into an `i32.or` chain where the
chain would pass 256 (a flat run of 255 once refused the module; the branches stay separate),
and a module built through
the API is refused by the writers, the passes, `resolveNames`, `validateModule`, `ExprVisitor`
and the interpreter. Through 4.2.0 the stages recursed once per level, so the depth they could reach
was the host's JavaScript stack: measured 2026-11-13 from a cold start, 425 levels at the lowest on Node 22.18,
24 and 26 and on Deno, 5,794 on Bun 1.4.4, and on Node one module at one depth was refused cold
and accepted once the JIT had warmed. 256 sits under the lowest of those, with room for a
caller's own stack, and is 6–10 times the deepest real module measured (25 levels in 421
real-compiler modules, 40 in the spec testsuite). It is measured without recursing, before any
stage recurses, so a module far deeper than any stack is the same refusal. The stages
now recurse for the first levels only and walk the rest on stacks of their own; the limit stays
256, the same for every stage and pass.

**What is untrusted.** The input binaryang defends against is bytes and text: what its readers and
parsers take. A module built or edited through the API is the caller's own code. The bounds and
refusals below hold for it too, so a mistake there is caught rather than run away with, but it
is not treated as an attacker: a caller who forges a module (a copy keeping its original's
location or id, getters, Proxies) can make binaryang do what that code asks.

**Reuse in an API-built module is bounded.** Each entry (the writers, the optimizer, the
interpreter, the bundler) measures every object a module holds before it starts, so reuse — a
binaryen.js `add(x, x)`, one type list under many blocks — costs what the module holds, however
it is shared. The bound is linear, not tight: names up to 64 KiB are not counted per use (text
that calls a long name many times holds every copy itself), so at the bound's edge a module of a
few dozen objects reused a million times prints each name once per use, as large as that makes
it (the binary writer writes names as indices). The optimizer and the bundler give each use of a
reused node, list or index its own copy before they rewrite in place (the optimizer in place, so
a handle you hold stays the live one); the tests pin a reused module against the same module
written out under SimplifyLocals and the default pipeline at -O3, and under each other pass that
once gave a different result (RemoveUnusedTypes, Flatten). A module OWNS its objects, as in binaryen: one object given to two
modules is changed for both when either is optimized; give each module its own. Two definitions
of one kind with one name (one function listed twice, a copy spread from one) are refused by
the writers and the bundler, since a reference by name could mean either; and the bundler refuses
a relocation whose location several differing nodes carry (a copy spread from a linked node and
edited keeps the original's `loc`) rather than guess which one moves. What the check cannot bound is code: an object whose getter makes a new object on
every read, or a `Proxy`, runs the caller's own code inside binaryang and can make any walk
endless, as a callback that loops can. Hand the API plain objects.

## Migrating

### ⚠️ Breaking Changes

Every release that removed or renamed something you could import. From the release after 1.15.0
on, a break is a **major** version, and the release tooling refuses a lower one (Semantic
Versioning, checked against a committed snapshot of the API); the three before 2.0.0 came out as
minors, before that rule.

| Version | What changed                                                                                                                                  | How to migrate                                                                                                                         |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 4.0.0   | Nothing removed or renamed: `readBinary` in `./compat/binaryen` gained an optional `{ validate }` (the gate counts a changed declaration as a break). Hostile input refused the same on every runtime: nesting deeper than 256, malformed UTF-8 in text, more locals than the limits | none in code; a module nested deeper than 256 levels, or text that is not UTF-8, is now refused (CHANGELOG § 4.0.0) |
| 3.0.0   | `./compat/binaryen`: the type IDs, `Features` bits, a new module's features (MVP) and the default shrink level (1) are binaryen.js 132's values; `i64.const(low, high)` throws (binaryen.js 132's message) where `high` was dropped. CLI: `wasm-objdump -d` is upstream's `--disassemble`, refused until binaryang has a disassembler (it printed the details). Bun 1.4.4 is the minimum | compare IDs and bits by NAME (`binaryen.i32`, `binaryen.Features.GC`), never by number; pass one `bigint` to `i64.const`; use `wasm-objdump -x` for the details; Bun 1.4.4 or later |
| 2.0.0   | `--enable-sat-float-to-int` / `--disable-sat-float-to-int` removed (deprecated in 1.17.0); `./definitions`: `FeatureDefinition.cliAliases` removed, D2 data version 2.0.0 | spell it as upstream wabt and wasm-tools do: `--enable-saturating-float-to-int` / `--disable-saturating-float-to-int` |
| 1.12.0  | `./ir/binaryen-ts`, `./ir/wabt-ts`, `./core/wabt-ts` removed (deprecated in 1.11.0); type names `Type` in `./api`, `Features` / `WasmModule` in `./compat/wabt` removed | import from `./ir`, which exports the same names from the same declarations; use `ExprType`, `WabtFeatures`, `WabtWasmModule` |
| 1.7.0   | `./interop` removed, with `Module.optimize(flags, hybridMode)`'s `hybridMode` and `wasm-opt --hybrid`                                         | run upstream `wasm-opt` directly to compare; the `compat/*` APIs are unchanged                                                         |
| 1.6.0   | `./binary` and `./encoder` removed; the Binaryen IR took wabt-ts's record shapes                                                              | read with `readBinary` from `./compat/binaryen`, write with `module.emitBinary()` or `toBinary()` from `./api`; CHANGELOG § 1.6.0 lists the renames |

### From the predecessors

From either predecessor, this is a package rename plus two subpaths.

| was                                                     | now                                   |
| ------------------------------------------------------- | ------------------------------------- |
| `@jrmarcum/binaryen-ts/compat`                          | `@jrmarcum/binaryang/compat/binaryen` |
| `@jrmarcum/wabt-ts/compat`                              | `@jrmarcum/binaryang/compat/wabt`     |
| `@jrmarcum/binaryen-ts/ir`                              | `@jrmarcum/binaryang/ir` ¹            |
| the WABT IR, via the `wabt-ts` package **root**         | `@jrmarcum/binaryang/ir`              |
| `Result`, `ErrorList`, `formatErrors`, via the **root** | `@jrmarcum/binaryang/ir`              |

¹ Binaryen's `Type` union is `ExprType` there. (Through 1.11.0 these three were also
`./ir/binaryen-ts`, `./ir/wabt-ts` and `./core/wabt-ts`, deprecated in 1.11.0 and removed after.)

Everything else keeps its name: `./api`, `./passes`, `./wasm`, `./wasm-runtime`, `./tools/wasm-opt`,
and the six WABT tool subpaths. (`./binary` and `./encoder` were removed at 1.6.0, and `./interop` —
the bridge to upstream binaryen.js — at 1.7.0.)

**If you imported from the `wabt-ts` package root, you need a named subpath now.** That package
shipped its IR and its core vocabulary through the root; binaryang's root is deliberately narrow,
because a root spanning both IRs would surface every colliding type name at one specifier.

```ts
// was
import { Result, wat2wasm } from 'jsr:@jrmarcum/wabt-ts';
// now
import { wat2wasm } from 'jsr:@jrmarcum/binaryang/wat2wasm';
import { Result } from 'jsr:@jrmarcum/binaryang/ir';
```

The six WABT tools were previously separate published entry points that self-executed. They are now
registered in one CLI dispatcher, which is what lets them run on Node and Bun rather than Deno
alone.

**Pinned to an old version? Nothing breaks.** `@jrmarcum/binaryen-ts` and `@jrmarcum/wabt-ts` each
get a final 1.5.1 release pointing here and are then archived. Every published version keeps
resolving — nothing is yanked.

## Contributing

Project memory lives in [`cmem/`](https://github.com/synapticforge1/binaryang/tree/main/cmem/) — start
with [`cmem/INDEX.md`](https://github.com/synapticforge1/binaryang/blob/main/cmem/INDEX.md). Two rules are
binding and enforced by the gate (`bun run gate`): upstream project names are reserved for upstream-compatibility paths,
and runtime portability is enforced (no Deno-specific globals in shipped source, and no top-level
import of a `node:` builtin anywhere in it, because those do not load in a browser; the CLI loads
Node's file system only when it runs, and every export is bundled for the browser).

## Licence

MIT, with Apache-2.0 available as an alternative. binaryang is a derivative of the Apache-2.0
WebAssembly/wabt and WebAssembly/binaryen projects and carries `LICENSE-APACHE`, `NOTICE.md` and
per-file attribution headers. See
[`cmem/licensing.md`](https://github.com/synapticforge1/binaryang/blob/main/cmem/licensing.md).
