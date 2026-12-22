# The hardening round — open-work item 13

Summary: the contract every entry point keeps against hostile input, the instruments, and the standing ceilings and fuel decisions. Last verified 2026-11-27.
Pass-by-pass history: [archive/hardening-to-4.1.1.md](archive/hardening-to-4.1.1.md).

**The lens** ([open-work.md](open-work.md) § "Quality passes"): does it survive HOSTILE or
malformed input? Truncated binaries, absurd counts, deep nesting, a panic where a typed error is
the contract, unbounded work. Then the code lens again. The round repeats until a pass finds
nothing. Started 2026-10-09 (owner: "proceed", the agreed order after item 21).

**The contract every pass checks:** given hostile or malformed input, every entry point either
works or answers in its OWN typed way — the reader's `WasmBinaryError`, the writers'
`WasmEncodeError`, a tool's `{ errors, result }`, the interpreter's `Stop` / `Trap`, the bundler's
`BundleError`, the Linking codec's `LinkingFormatError` — and never lets a bare JavaScript error
(`RangeError`, `TypeError`, a plain `Error` in an internal stage's words) escape, or runs away.

**The instruments:** `deno task hostile <corpus dir> [stride]` (`scripts/check-hostile.ts`) — a
depth table (500 … 100,000 nested blocks through every stage) and a mutation fuzz (12 truncations
and 24 byte corruptions per module through the reader, the optimizer + writer, the interpreter, the
bundler and `compat/binaryen`). Reported, not gated; exit 1 on anything untyped or slow. Run it on
wasmtk's `tests/wasi/wasm_wasi` (404 real producer binaries: Rust, Zig, TinyGo, wasic) — the
corpus here is text.

## What the August sweep covered, and what it did not

wabt-ts swept the cheap axes in August (T13.29–T13.38, [wabt-ts.md](wabt-ts.md) § "Robustness and
hardening"): a truncate/corrupt fuzz of its five tools, huge declared counts, 100,000-deep nesting,
size amplification. It predates most of today's surface: the optimizer path (`readForPasses` →
passes → writers), the interpreter, `wasm-ctor-eval`, `wasm-interp`, `wasm-bundle` and its Linking
codec, `compat/binaryen`'s readers. And its depth result had DECAYED — the lesson it recorded
itself ("hardening's cheap axes decay too").

## Pass 2 — 2026-10-09: the weakest ceiling

**Changed:** `ResolveContext.resolveExpr` (`ir/resolve-names.ts`) is now a five-way DISPATCHER;
`block`, `loop`, `if`, `try`, `try_table` moved verbatim into `resolveBlock` … `resolveTryTable`,
and the 700-line switch became `resolveOperator`. Nesting now recurses through small frames.
`baseline` IDENTICAL, suite unchanged.

**Measured** (`scratch hostile/ceiling.ts`; warm = after JIT warm-up by a binary search, cold =
one fresh process per depth — the honest number for a real call):

| stage | before (warm) | after (warm) | before (cold) | after (cold) |
| --- | --- | --- | --- | --- |
| `writeWasm` / `writeWat` | ~384 | ~1,500 / ~1,600 | 300 ✓ 400 ✗ | 700 ✓ 1,000 ✗ |
| `wat2wasm` linear | ~384 | ~1,760 | 300 ✓ 400 ✗ | 700 ✓ 1,000 ✗ |
| `wat2wasm` folded | ~384 | ~930 | 300 ✓ 400 ✗ | 700 ✓ 1,000 ✗ |
| `readForPasses` | ~1,400 | ~1,400 | — | — |
| interpreter | ~1,000 | ~1,000 | — | — |
| `wasm2wat`, validator, optimizer | ~2,000–4,000 | unchanged (noise) | — | — |

The floor across all stages rose from ~384 to ~930 warm (to ~700 cold). Pinned at 600 nested
blocks, cold-safe, in `hostile_input.test.ts` (the unsplit resolver fails it).

**Stopped here, deliberately.** The next ceilings are the folded-text parser, the interpreter's
evaluator and the reader's preparation (`nameReferences` / `deriveTypes` through `ExprVisitor`) —
each its own restructuring of a large recursive function. Real modules peak at depth 25 today; a
large `switch` reaches hundreds. Whether to push every stage past a few thousand is the OWNER's
priority call, not a defect: every stage already refuses beyond its ceiling in its own words.

**The fuel question — answered by a HANG CHECK (owner, 2026-10-09).** The default fuel is
1,000,000,000 instructions; at ~760k instructions/s (a counted loop) or 63k–117k fuel/s (a bare
`(loop (br 0))`), an infinite loop under `wasm-interp` ran 22 minutes to 4 hours before fuel
stopped it. In general no interpreter can know a loop is infinite (the halting problem); a change
in values proves nothing (a counter changes every pass and may never exit). What CAN be proven: a
loop that comes back to its top with the same locals and operand stack, having run nothing that
could change anything else, repeats forever. The owner chose that, "after say 20s minimum
intervals ... the best of fuel and trust but verify": fuel stays the deterministic bound; the check
(`InterpreterOptions.hangCheck`, default 2,000 ms — see below; `wasm-interp --hang-check=SECONDS`,
`--no-hang-check`) samples one loop per interval and stops only on the proof — a `Stop` with the
new reason `hang`. Sound by construction (`HANG_SAFE` lists the instructions that cannot change
state outside the frame; anything else spoils the sample). Measured: 0–5% (noise) while no check is
due; a spin is caught on its second pass once one is; the clock is read every 65,536 instructions,
so a slow branch spin is noticed up to ~1 s late. Tests: `tests/binaryen-ts/interp/hang_check.test.ts`.

**The interval, set from a measurement (owner, 2026-10-09: "I agree" — 20 s → 2 s).** Every call
timed with the check off (scratch `runtime/`):

| workload | calls | mean | median | p99 | p99.9 | max | over 2 s |
| --- | --- | --- | --- | --- | --- | --- | --- |
| the spec testsuite (six corpora) | 58,371 | 0.30 ms | 0.002 ms | 0.13 ms | 7.5 ms | 1.36 s | 0 |
| wasmtk's producer programs (`tests/wasi/wasm_wasi`, every export, stand-in imports) | 588 | 7.0 ms | 0.09 ms | 92 ms | 446 ms | 0.45 s | 0 |

Two more calls ran to fuel (100M instructions, 11–17 s): the Zig `1_fib` programs' `_start` under
stand-in imports — a loop through a host call (likely a read or write retried against a host that
answers zero), which the check cannot prove by design; fuel stops it. **The interval is set from
the TAIL, not the mean:** it decides the check's cost (an interval shorter than a run samples during
ordinary work — at 0 a loop calling a function ran 16× slower) and how soon a stuck loop is
reported, never WHETHER a loop is judged stuck. 2 s sits just above the slowest real run, so no
ordinary run is ever sampled, and a stuck spin is reported in 2–3 s instead of 20.

**Noted, not fixed:** a bare `(loop (br 0))` runs ~10× slower per instruction than a counted loop —
every branch is a thrown JavaScript exception. A speed item for the interpreter, not hardening.

§ "Code lens, pass 2", § "Code lens, pass 3", § "2026-10-12 — open-work 27": moved to [archive/hardening-to-4.1.1.md](archive/hardening-to-4.1.1.md).

## Peak memory on linux-x64 — the 2026-11-24 hardening probes

Measured by a reviewer in WSL (Ubuntu, Bun 1.4.4 and Node 24, `/usr/bin/time` max RSS, one
`main.ts` run each); the generator, probes and logs are kept in the gitignored
`cmem/local/probes/rv4-2026-11-24/`. They agree with README's "Memory grows with the input" and
add what it does not state: on Linux the peaks run above the 2026-11-13 Windows ones.

| input | tool | time | peak RSS |
| --- | --- | --- | --- |
| 1,000,000 empty functions (4 MB) | `wasm-validate` | 7.7 s | 2.7 GB |
| the same | `wasm2wat` | 10.7 s | 3.0 GB |
| the same | `wasm-opt --vacuum` | 45.6 s | 7.5 GB |
| 1,000,000 empty functions (6 MB, another shape) | `wasm-opt --vacuum` | 95.6 s | 9.6 GB |
| an 80,000-link chain (1 MB) | `wasm-opt -O2` | 19.5 s | 1.1 GB |
| 200,000 sinkable sets (1.4 MB) | `wasm-opt -O2` | 12.2 s | 2.1 GB |

These six exited 0; the README's advice (cap the size, run with a memory limit) covers them, and
the peak is mostly the collector's lag (letter C48's follow-up, `ebc9539e6`). Of the 103 runs, 94
exited 0. Eight exited 1: five 255-deep `nest` / `brtable` modules refused at the 256 limit (the
reader's double count, fixed in 4.2.0, C-H2…C-H6) and three `csedeep` (7.5 MB) refused while
reading, "local variable out of range (max 1)" after 12–17 s and 2.8–4.7 GB — most likely the
generator's module, NOT checked. One timed out: `straight` 100,000 sets, Bun `-O2`, killed at 150 s
(1.2 GB), measured before the 2026-11-25 pass bounds; not re-run on 4.2.0.

## Nesting option 2 — the cold capacities, measured 2026-11-30

Each figure is the deepest nesting a FRESH process completes (win-x64, bisected to 2%), with
`MAX_NESTING_DEPTH` lifted in a scratch copy of `src/` (the limit refuses at 256 first). Shapes:
an operand chain (`i32.add` over `i32.add` …) and nested `block`s, from the same bytes; stages:
`wat2wasm` (folded text), `read` (`readBinaryIr`), `validate`, `wasm2wat`, `write`
(`readForPasses` + `writeWasm`), `interp` (runs the export), `opt` (-O1 and write).

- **V8 (Node 22.23 / 24.21 / 26.12, Deno 2.9.6), before:** chain — `wat2wasm`, `write`, `opt`
  424–440; `interp` 544–552; `read`, `validate`, `wasm2wat` 752–800. Blocks — `interp` 480–488;
  the rest 656–704.
- **Bun 1.4.5:** 6,080 (`write`, blocks) at the lowest; 10,000–18,700 elsewhere.
- 🔑 **The 424 was name resolution, not the parser or the writers** (open-work's stage list said
  "folded-WAT parsing and the writers' operand recursion"): a stack trace at 600 showed only
  `ResolveContext.resolveExpr` ↔ `resolveOperator`, whose 700-line switch sizes every frame.
  `writeWasm` runs it, so every writer and `wat2wasm` inherited it. **Fixed (stage 1):**
  `resolveOperatorTree` resolves an operator's operand tree bottom-up by an explicit stack and
  hands each arm its operands ready-made — the arms unchanged. After: chain `write` / `opt` /
  `wat2wasm` 744–776 on Node 22 and 24, level with the reader.
- **Stage 2, the interpreter:** `block` / `loop` / `if` run on a control stack
  (`runStructured`; a branch unwinds it, as `scope` and the loop arm did), and an operand tree
  deeper than 32 runs by `execDeep` (operands run ahead, post-order; the arm reads them as
  `pending`, one map per activation). Every arm of `exec` unchanged. Checked with the pre-pass
  forced onto EVERY statement: the interp corpus 57,678 pass, 0 fail, 40 stopped, as before.
- **The visitor and type derivation:** the reader's ~690 was `ExprVisitor`'s recursion (the
  reader, validator, writers and `wasm2wat` all walk with it). `dispatchGen` is the old
  `dispatchNode` mechanically (`this.dispatch(x)` → `yield x`), run by one loop; `Deriver.emit`
  likewise (`emitGen`). Byte baseline identical.
- **After stages 1–2 + visitor + derive (Node 24):** `read`, `interp` ≥ 65,536 (both shapes);
  `validate` 2,688 / 7,040; `wasm2wat` 1,312 / 2,688; `write` 1,344 / 1,552; `opt` (-O1)
  1,184 / 1,632; `wat2wasm` 848 / 2,080 (blocks / chain).
- **Stages 3–4, the tail (each traced, then converted, the same day):** the WAT parser's
  instruction cycle (`runParseSteps`), `mapExpression` (recursive to 200, then
  `mapIteratively`) and `walkExpression`, `writeWasm`'s `copy` and three passes (`rewriteDeep`),
  name resolution's block arms, the WAT writer's folded output and `canFold`, the validator's
  `blockTypesIn`, the CFG builder, DCE, spill-stack-values, remove-unused-brs, ssa-nomerge.
  Each by trace → convert → baseline identical → its tests; parse time +1.6%.
- **After (Node 24, 2026-11-30):** every stage and every `-O` level ≥ 65,536 on both shapes,
  except `validate` 4,608 / 9,472, `-O1` chain 5,504 and `wasm2wat` 23,040 / 16,128 (blocks /
  chain). Only two shapes are probed: other constructs (nested `if`, `try`, `br_table`, calls,
  GC) and the tools outside these stages (bundle, ctor-eval, objdump) are not measured. The limit
  can rise only on the owner's word, after every runtime and the browsers are measured.
- **Every runtime (2026-11-30, after the speed work):** Bun, Node 22.23 / 24.21 / 26.12 and
  Deno 2.9.6 — `read`, `interp`, `write`, `wat2wasm`, -O3 and -Oz ≥ 65,536 on both shapes
  everywhere. The floors: `validate` 2,496 / 4,992 on Node 22 (4,224–4,608 blocks on the
  others, 11,776 on Bun); -O1 chain 3,264 on Node 22 (5,504–6,208 elsewhere, 21,248 on Bun);
  `wasm2wat` 23,040 / 16,128 on every V8 line. So today's lowest stage on any runtime is the
  validator on Node 22, 2,496 nested blocks: under the 0.75 rule a limit up to ~1,870 —
  pending the browsers and more shapes. (Superseded 2026-12-06: the 8-shape conversions took the
  validator past 65,536; the lowest is now `wasm2wat`, below.)
- **More shapes (2026-11-30):** `stages.ts` holds 8 — chain, blocks, if, loop, trytable, call
  (nested through an identity function), tee, select. They found more: the interpreter's `try`
  / `try_table` (272 on Node 22: now on the control stack, `handle`), local-cse, simplify-locals
  (walk and rebuild), remove-unused-types, the validator's `branchOffsets`, constant-propagation,
  code-folding's `deepKey`, merge-locals, `_mapSeq`, `deepEffects`, stack-ir, `expressionHeight`,
  and name resolution's operand walk meeting a block (inlined calls) — each converted (twins
  where hot). **Node 22 then, 83 of 88 (shape × stage) measured:** none runs out of stack below
  9,344 (`wasm2wat`, `if`); everything else ≥ 65,536 but nested `if` at -O2+ (13,568) and
  `try_table` at -Oz (25,600), both OUT OF MEMORY (~4 GB), not stack. Nested calls at -O2+
  were still being measured (6,000 passed).
- **Browsers:** `scripts/nesting/browsers.ts` (a page per probe, Playwright on Node through
  `browser-driver.ts`, the browsers `check-browsers.ts` finds). Chromium 153 and Firefox 155:
  `read`, `write`, `validate` ≥ 65,536. Not yet shown to report a failure in a page (no stage
  left low enough to try); every stage and shape in every browser still to run.
- **The optimizer's speed** (owner: "recover the optimizer speed"): -Oz over the 421 corpus
  modules, Node 24, best of 3 — 13.1 s before the nesting work, 18.1 s after, 13.8 s now
  (+5%). Recovered by profile: `walkExpression` recursive to 200 levels (it cost 1.2 s); no
  generator for a leaf (the visitor's `leafResult`, the CFG's `visitLeaf` and inert set,
  remove-unused-brs' `FLOW_LEAVES`); then (owner: "add the recursive fast paths if it gains
  more speed") RECURSIVE TWINS for the visitor, the CFG builder and remove-unused-brs — each
  generated from its generator's text by `scripts/nesting/twins.ts` (`--write`), held to it by
  `recursive_twins.test.ts`, run for the first 200 levels; capacities unchanged (Node 22
  re-measured). Left (+5%): DCE, ssa-nomerge's rebuild, type derivation — small, not twinned.
  ⚠️ A `yield*` chain resumes through every level on the host stack: a recursive call must
  become a step the driver runs, never a `yield*` (each `yield*` here is a constant depth).
  ⚠️ **Private members are API surface** (`surface:check`): renaming or removing one reads as
  MAJOR. The first visitor version did both and failed the gate; the kept one leaves every
  member's name and signature as it was (`dispatch(e)`, `dispatchNode(e)` now the leaf path,
  `visitEntryValues` run by the driver) and puts the new steps at module level (`nodeSteps`,
  `listSteps`). Do the same in every later stage.
- **mac-arm64 (Apple M6, 32 GB), 2026-12-06 — every stage, every shape, every runtime** (owner:
  "finish the nesting limit items"; fnm and the Playwright browsers installed for it, owner's
  yes). Four tool stages added to `stages.ts`: `objdump` (`-x`), `strip`, `ctoreval` (`f`
  evaluated, kept, written) and `bundle` (one input, written); `capacity.ts` now defaults to all
  15 stages and 8 shapes. Bun 1.4.5, Deno 2.9.8, Node 22.23 / 24.23 / 26.14 — **COMPLETE on
  every runtime, 600 (runtime × stage × shape) figures**: every tool stage ≥ 65,536 everywhere;
  Node 24 and 26 identical to Deno and Node 22 stage for stage (V8). **Stack figures under
  65,536:** `wasm2wat` only — V8 (Deno, Node 22, 24) 9,344 `if`, 13,312 `select`, 16,128 chain,
  23,040 the rest; Bun 18,688 `if` up to 46,080. The validator's 2,496 (Node 22, Windows) is gone:
  ≥ 65,536 on every shape. **Not stack:** nested `if` at -O2+ OUT OF MEMORY at 13,312–13,568 on
  V8 (~4 GB heap; Bun 25,344–32,256), `try_table` -Oz 25,344–25,600; nested calls at -O2+ hit the
  probe's 120 s TIMEOUT (time, not stack or memory): Bun 7,040–8,192, Deno 6,784–8,064, Node 22
  6,528–8,064, Node 24 6,016–7,424, Node 26 6,080–7,552 — the lowest of any limit-shaped figure. Bun and
  Deno: the four tool stages ≥ 65,536 on every shape. ⚠️ **On Node the timeout never fired:**
  `capacity.ts` killed `fnm exec` and left `node` running, holding the pipe — seven nested-call
  probes at -O2+ and depth 32,768 ran 10–22 minutes. Fixed the same day: each probe is its own
  process group, killed whole (`taskkill /T` on Windows), and a timeout reports as time. So
  ⚠️ **the optimizer's time on nested calls grows faster than the depth** (over 120 s at ~7,000 on
  Bun and Deno; over 20 minutes at 32,768 on Node): a limit near 7,000 lets a hostile module
  hold -O2 for minutes, where 256 cannot — to weigh with the limit (README's memory advice).
  **Browsers (in progress; 61 of 120 each for Chromium and Chrome at this update, Firefox and
  WebKit queued behind them):** Chromium 153 and Chrome 158 match V8 exactly — `wasm2wat` 9,344
  (`if`) to 23,040, every other stage through -O1 ≥ 65,536; nested `if` at -O2 crashed the page
  (memory) at 14,848. Nested calls at -O2+ are slow there too (the driver allows 10 minutes a
  probe), so each of those bisections takes about an hour.
- **Every IR kind that nests (mac-arm64, 2026-12-06/07; owner: "probe all shapes that have not
  been tested yet, before we settle on a final limit").** `scripts/nesting/more-shapes.ts` adds 47
  shapes to the first eight (55): the regions (`block (result)`, `else` arms, legacy `try` in its
  body and in `catch_all`, `delegate`, `br_table` over every level), value-carrying `br_if` and
  `br_on_null`, `i32.eqz`, load, `memory.grow`, `table.grow`/`get`, `call_indirect`, `call_ref`,
  five atomics, six SIMD forms, `i64.add128`, every struct/array constructor and accessor, `i31`,
  the extern/any conversions, `ref.cast`/`test`/`eq`/`as_non_null`, `ref.get_desc`, constant
  expressions in a global (`i32.add`, `struct.new`) and flat text (chain, blocks, `if`). Left out:
  kinds that cannot chain into themselves (void ones and leaves; a region holds them). A 16th
  stage, `fold`: `wasm2wat`'s folded printer. Each shape is checked at depths 1–5 (bytes and text
  give the same module, it validates, every stage runs it to its expected value). Not measurable
  at any depth, so skipped (`notMeasurable`): `wasm-bundle` with shared memory or GC types, the
  interpreter and ctor-eval on `ref.get_desc`, ctor-eval keeping a GC global. 🔧 The probe's
  `interp` stage read through the internal `readBinaryIr`, whose labels stay indices, so any
  TAKEN branch threw; it now reads as the CLI (`readForPasses`) — not a library defect
  (`readBinaryIr` is not public), and the first eight shapes take no branch.
  **Stack figures (run 2, stopped at ~89% of the runtimes and ~20–70% of Chromium/Chrome):**
  three paths stages 1–4 never reached still recursed: constant expressions in `wasm-objdump`
  (1,264 Node 22) and the validator (2,272), `i64.add128` in the optimizer (3,200). ✅ Loops since
  2026-12-22 (open-work 60 B2; add128 was spill-stack-values), each ≥ 65,536 on Bun, Node 22 / 24.
  **Three more that no shape reached** (B2b: a scan for functions that call themselves, then 12
  modules; Node 24, held / failed): lower-block-params (2,000 / 3,000), pick-load-signs (3,000 /
  4,000), non-nullable-locals (4,000 / 6,000). ✅ Loops the same day, with shapes `loopparam`,
  `overparam`, `signedload`, `nonnull` (59 now); `overparam` found a 4th, spill-stack-values'
  chain of moved statements (2,048). Whole optimizer (-O3 / -Oz) ≥ 65,536 on
  all four, Bun, Node 22 and 24. Still recursive, not shown to be reached: `takesFromStack`, `reachesStack`, `rebuild` (CodeFolding, SimplifyLocals),
  OptimizeInstructions' `_isPure` / `_maxBits`, Flatten, Asyncify, translate-eh. Next lowest: `if` in
  `else` arms, `wasm2wat` and `fold` 7,296 on every V8 runtime and both browsers; `ref.eq` 8,064
  (2 nodes a level). Logs kept outside the repo until recorded in full.
- **Memory: the 64 MB budget (owner, 2026-12-07).** Run 2 reached 15 GB on this machine (six
  probes and two browser pages, each free to grow to V8's ~4 GB; an "out of application memory"
  warning). The owner's reasoning, agreed: a desktop OS sets no per-app limit, but the published
  per-app limits are small (Cloudflare Workers 128 MB an isolate, Deno Deploy 512 MB; iOS kills a
  tab near 1–1.5 GB, unpublished), and a host past its limit kills the process with no clean
  error; swap does not raise an engine's heap ceiling and distorts time figures. So a stage may
  ADD at most **64 MB** (half a Worker: the rest holds the engine, binaryang's code, the module
  and the caller's code) to what it starts from. `capacity.ts --budget-mb=64` (default): the
  stage's baseline heap measured after a one-level warm-up; V8 (Node, Deno) runs with
  `--max-old-space-size` = baseline + 64 and `--max-semi-space-size=4`, so the engine refuses;
  Bun (no heap flag) is judged on peak process memory over the budget (counts uncollected
  garbage: errs safe). A 1 GB watchdog kills a runaway probe; three probes at a time. A
  `RangeError` is stack only when it says "call stack" (a capped V8 throws RangeError for a
  refused allocation). Each figure names its cause (stack, memory, time). Check before the run,
  Node 24 / Deno / Bun: -O2 nested `if` 1,664 / 1,632 / 664, `read` chain 46,080 / 43,008 /
  31,744 — every one bound by memory, so **memory, not stack, may set the limit** (-O2 on nested
  `if` grows 27 MB at 256 levels, 255–509 MB at 2,000). Run 3 (all runtimes, 55 shapes × 16
  stages, budget 64) started 2026-12-07 07:27; the browsers follow, stack only, one at a time.
  **Run 3, Bun done (775 figures, 769 bound by memory, 2 by stack):** -O2+ on the six SIMD shapes
  and `table.get` report `<256` — over 64 MB below the CURRENT limit. ⚠️ **That is Bun's
  measurement, not the stage:** at 256, -O2 `simdload` grows Bun's process 109 MB but Node 24's
  24 MB, and under the V8 cap (baseline 19 + 64) the stage passes, growing 9 MB; `table.get` 74
  vs 29 MB. Peak process memory counts what JavaScriptCore has not collected yet, so Bun's figures
  measure its collector's laziness. **Before Bun's figures count:** a better Bun reading (e.g.
  `bun --smol`, JSC's `forceRAMSize` through `BUN_JSC_`, or `bun:jsc` heap figures after a full
  collection), and the search must bisect BELOW 256 when its first probe fails (it reports
  `<256` and stops). V8 runtimes in progress; peak probe memory on this machine ~60 MB.
- **Run 3 stopped (owner, 2026-12-07, to scope the gated optimizer — open-work 60):** Bun
  complete (862 figures, judged on peak process memory: not yet usable), Node 22 at 483 of 862,
  Node 24 / 26 and Deno not started. Logs of runs 1–3: `cmem/local/nesting-runs/` (private).
- **Where -O's memory and time go (mac-arm64, Node 24, 2026-12-07; `scripts/nesting/passes.ts`:
  each pass alone on a snapshot taken just before it in the -O2 pipeline).** Every pass but a few
  grows ≤ 12 MB at 2,000 levels. The few, each superlinear (~4× per doubling):
  **RemoveUnusedBrs** on nested `if` — 14 / 28 / 89 / 482 MB at 500 / 1,000 / 2,000 / 4,000: the
  flowing-branch rewrite copied its label `Set` at every void `block` / `if` (n²/2 entries); a
  shared chain (`Reach`, one link a level) brings it to 9 MB at 2,000 and 35 MB at 4,000 (1271c3df7,
  open-work 60 B1); its time stays superlinear (25 / 81 / 388 ms at 1,000 / 2,000 /
  4,000). **SimplifyLocals** on nested calls — 88 / 350 / 1,370 ms a run at 500 / 1,000 / 2,000,
  three runs at -O2: inlining turns each call into a `local.set` of the call below, and each set
  takes `deepEffects` of its value and walks it again (`simplify-locals.ts:280-288`); the CPU
  profile is walk and effects functions. **PrecomputePropagate** on nested calls — one run 16 /
  51 / 134 MB. **LocalCSE** on SIMD — ~170 ms a run at 1,000, 13 MB (not a problem). Bun's
  `<256` on -O2 SIMD is its collector, not the passes (Node at 256: +24 MB; capped V8: passes).
  **By input size, not depth** (`size-memory.ts`, Node 24): zlib.wasm 167 KB → IR 30 MB, -O2 peak
  +175–182 MB; libwabt.wasm 614 KB → IR 155 MB, peak +522 MB (~250 bytes of IR per input byte).
- **Interpreter calls vs blocks (mac-arm64, 2026-12-06):** recursion inside 0, 100 or 240 nested
  blocks ends at the same depth — on Node 22 143–155 calls, on Node 24 162–177 (a `Stop`, as
  designed), on Bun all 990 run. Since stage 2 only calls spend the host's stack; README's
  "the depth that ends a run is the two added" was stale and is corrected. On Node 24 one process
  that failed at 300 then ran 600 and 990: the JIT's warm frames are smaller (the cold/warm
  difference option 1 recorded) — the `Stop` stays honest either way.
- Measured by `bun scripts/nesting/capacity.ts` (`--stages=`, `--runtimes=`): one stage at one depth in a
  fresh process, against a temp copy of `src/` with the limit lifted (removed after); a stage's own
  "too deeply nested" report counts as running out.
