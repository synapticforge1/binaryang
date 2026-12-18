# Open work

> Summary: the open items only, with the standing decisions ("Not tasks, by decision"). Every
> closed, done, superseded or fixed item and every dated "State" paragraph is in
> [archive/open-work-to-4.1.1.md](archive/open-work-to-4.1.1.md). Last verified 2026-11-27.

**The single list of what is outstanding.** A list split across three documents is a list nobody
reads, so this file holds only open items, each with a pointer to where its record lives. When an
item closes, its record goes to the topic file and its line leaves here.

**OPEN — the nesting limit, option 2 (owner, 2026-11-13: "I agree with option 1 now and then
option 2 in the stage by stage plan as described").** Option 1 is DONE on `security-r2`: one
limit, `MAX_NESTING_DEPTH` = 256 (`src/ir/nesting.ts`), measured iteratively and refused in one
message at every entry — the binary reader (bodies and constant expressions), the WAT parser (a
token pre-scan before it recurses, then the built tree exactly), the writers, the passes, the
interpreter and the bundler — and `tests/wabt-ts/parser/nesting_limit.test.ts` holds every stage
at exactly 256 and refuses 257 and 100,000, run locally on Bun 1.4.4, Node 22.18 / 24 / 26 and
Deno (2026-11-13), and in CI on both test legs. Option 1's gaps closed in **4.2.0**: the reader's and
folded parser's double count and every API entry (C-H2…C-H6, `fd51d4644`); an optimizer that
never builds past the limit (C48, `6c5e3c876`, `a388ebe82`). Why 256: the cold capacities measured that day
(Windows, a fresh process per probe) were 425 at the lowest on every V8 runtime (an operand
chain through `wat2wasm` and the writer; blocks through the interpreter ~490) and 5,794+ on Bun;
real code nests 25 (421 real-compiler modules) and 40 (spec). **Option 2, stage by stage, lowest
ceiling first** — each stage made iterative (an explicit stack), its cold capacity re-measured
on every runtime, and the limit raised only to what EVERY stage then holds with margin (the
test's `LOWEST_MEASURED_CAPACITY` and README move with it): (1) ✅ 2026-11-30 — the 425 was
NAME RESOLUTION on the write path, not the parser or writers ([hardening.md](hardening.md)
§ "Nesting option 2"): `resolveOperatorTree`, chain 424 → ~760 on V8; (2) ✅ 2026-11-30 the
interpreter (control stack + `execDeep`), and with it `ExprVisitor` and `Deriver.emit` (the
reader and interpreter ≥ 65,536 on Node 24); (3) ✅ the shared walkers; (4) ✅ for the traced
ceilings — the parser, `writeWasm`, the WAT writer, the CFG and five passes. On Node 24 every
stage and `-O` level now holds ≥ 4,608 on both probed shapes ([hardening.md](hardening.md)).
**Left before the limit can rise:** every runtime and the browsers
measured; more shapes probed (`if`, `try`, `br_table`, calls, GC) and the tools outside the
probed stages; then the new limit, `LOWEST_MEASURED_CAPACITY` and README together. **2026-12-06**
(owner: "finish the nesting limit items"; the limit by the 0.75 rule of the lowest STACK
capacity, rounded down to a multiple of 256): on mac-arm64 the four tool stages (objdump, strip,
ctor-eval, bundle) are probed, and the runtimes are measured on 8 shapes × 15 stages (in
progress; lowest so far `wasm2wat` nested `if`, 9,344 on V8 — [hardening.md](hardening.md));
the browsers (Chromium, Chrome, Firefox, WebKit) follow. ⚠️ **Before the number is set, the owner
sees the time finding:** the optimizer on nested calls takes over 120 s at ~7,000 levels (Bun,
Deno) and over 20 minutes at 32,768 (Node), so a limit near 7,000 lets a module hold -O2 for
minutes; the owner chooses the 0.75 rule as agreed or a lower limit that keeps that out of reach. **2026-12-07:** every shape not yet tested probed (47 more, 55 in all, and a `fold` stage); a
64 MB memory budget per stage (half a Cloudflare Worker's 128 MB); memory and time, not stack,
bind — the plan from here is item 60 ("The gated optimizer, then the nesting limit"), paused.

§ The dated State paragraphs and the security-review rounds 1–4 (2026-10-23 to 2026-11-18): moved to [archive/open-work-to-4.1.1.md](archive/open-work-to-4.1.1.md)

§ Closed items 33–50, 52–54 and the "(Item N closed …)" notes, "Conformance", "The wasmtk thread": moved to [archive/open-work-to-4.1.1.md](archive/open-work-to-4.1.1.md)

**Owner's order (2026-09-28):** defects and gaps first, then optimizer and IR, then re-evaluate.

## Defects and gaps — the owner's first

None open. (51, the last Deno uses on this machine, CLOSED 2026-12-07 with its `@deno/doc`
option dropped — [archive/open-work-to-4.1.1.md](archive/open-work-to-4.1.1.md) § "Closed
2026-12-07".)

## Optimizer and IR

60. ◐ **The gated optimizer, then the nesting limit (owner, 2026-12-07: "a gated solution … option 1
    where optimal and option 2 where necessary"; scoped and PAUSED the same day: "we will pick it
    back up later").** **Resumed (owner 2026-12-17): next after item 31's step 68, done before the
    4.3.0 release, on `fix/defects-gaps` once `opt/below-upstream` is merged into it; A1 re-run first (passes changed since 12-07: steps 47–68, item 63 group 1).**
    SimplifyLocals' `deepEffects` per set is now at `simplify-locals.ts:339`, `:481`. The probes found that memory and time, not stack, bound deep modules, and
    that the cost sits in a few superlinear passes (hardening.md § "Where -O's memory and time
    go"). **Option 1:** make a costly pass linear where the fix is local and the output stays the
    same. **Option 2, a gate:** a pass marked costly is skipped on any function nested deeper than
    a fixed depth: deterministic (the same output on every machine), and only hostile or
    pathological functions are optimized less. Tools, all in `scripts/nesting/`: `passes.ts`
    (each pass alone on its own snapshot: MB grown, ms), `capacity.ts` (`--budget-mb=64`),
    `check-shapes.ts` (run it before a long probe), `size-memory.ts`; logs of runs 1–3 in
    `cmem/local/nesting-runs/` (private). In order:
    - **A. Evidence.** (A1) `passes.ts` over every `-O` level (1, 2, 3, s, z) × the 55 shapes ×
      500 / 1,000 / 2,000 levels on Node 24, Bun for comparison: the list of passes whose memory
      or time grows ~4× per doubling. Known so far: RemoveUnusedBrs (fixed, B1), SimplifyLocals
      (time, nested calls), PrecomputePropagate (memory, nested calls), LocalCSE (time, SIMD;
      small). (A2) `size-memory.ts` on real modules (`benches/browser-opt/modules`, the corpus):
      memory by input size for the README (below).
    - **B. Option 1 where optimal.** (B1) ✅ 1271c3df7 (not pushed): RemoveUnusedBrs' label set is a
      shared chain (was copied per level): 4,000 nested `if` 482 → 35 MB, 2,000 89 → 9 MB; in the
      test clone fmt, lint, types, twins and the pass tests hold (873; the one failure is memory64
      off in a bare `bun test`, testing.md); the full gate 32 / 32 on win-x64 (2026-12-07). Its time is still superlinear (25 / 81 / 388 ms at 1,000 / 2,000 /
      4,000). (B2) the three recursive paths the shapes found: constant expressions in
      `wasm-objdump` (1,264, Node 22) and the validator (2,272), `i64.add128` in the optimizer
      (3,200) — make them iterative (stages 1–4's method). (B3) each pass from A1 whose fix is
      local. **A1 at -O2 done (2026-12-17, Node 24, 55 shapes):** MergeBlocks' `_liftFrom` ran out of
      stack at 2,000 on 12 shapes and copied `before` per level (×3–7 MB on 6): ✅ a loop, one
      shared list, output unchanged. ✅ SimplifyLocals' sink round: a set's height, flags and
      outside sinks gathered on the walk, effects worked out on demand (call 2,000: 482 ms / 352 MB
      → 26 ms / 14 MB); checked against the old values over the tests and corpus. ✅
      RemoveUnusedBrs' `_optimizeIf`: the cost check first, stopping at its limit (ifelse 2,000:
      1,745 → 73 ms). ✅ LocalCSE: keys interned,
      `_isRelevant` one operand, not a count (simdshuffle 2,000: 450 ms / 756 MB → 66 ms / 12 MB).
      Gate 32/32 at 9c25d94d1. -O2 re-run (24 shapes): all finish. ✅ LocalCSE scans only on a
      write or call, not a trap (simdload 2,000: 163 → 45 ms). Next: -Oz.
    - **C. Option 2 where necessary.** (C1) the gate: a pass declares itself costly; `PassRunner`
      measures each function's nesting (`nestingDepth`, already run for the re-check) and skips
      a costly pass on a function deeper than `GATE_DEPTH`; a README row ("Limits on untrusted
      input"); tests: a function at the gate is optimized, one level past it is left by the gated
      passes, output below the gate unchanged (gate, size ratchet). (C2) candidates (A1 -O2,
      after B3): RemoveUnusedBrs' jump threading on the brtable shape (2,000: ~1.2 s, ~240 MB):
      each level rebuilds the inner block down to a `br_table` naming every level, so a local
      fix still copies depth² nodes (upstream retargets in place; our IR is immutable).
      SimplifyLocals and PrecomputePropagate are no longer candidates.
      (C3) `GATE_DEPTH` from A1: every pass that still runs stays within the 64 MB budget and well
      under 120 s — the OWNER chooses it, with the figures.
    - **D. Re-measure, then the limit.** (D1) Bun's memory reading (peak process memory counts
      uncollected garbage: -O2 `simdload` at 256 Bun +109 MB vs Node +24 MB) — try `bun --smol`,
      JSC's `forceRAMSize` (`BUN_JSC_`), `bun:jsc` heap figures after a full collection; and
      `capacity.ts` must bisect BELOW 256 when its first probe fails (it reports `<256`). (D2)
      `capacity.ts --budget-mb=64` on all five runtimes (three probes at a time), then
      `browsers.ts` stack only, one browser at a time, Chromium's heap capped at 1 GB (not yet
      built: the flag and skipping figures already measured). (D3) the limit by the 0.75 rule on
      the lowest of stack, memory and time → the owner; `MAX_NESTING_DEPTH`,
      `LOWEST_MEASURED_CAPACITY` and the README in one commit.
    - **Later, agreed in direction (2026-12-07):** memory by INPUT SIZE is a separate limit no
      nesting work changes (Node 24: 167 KB → -O2 peak +175–182 MB; 614 KB → +522 MB; so a 128 MB
      Worker optimizes only modules under ~60–75 KB) — a README row, then profiling the IR's
      ~250 bytes per input byte; an explicit option to raise the limits on a large host; host
      detection (`--self-check`, failure messages) for advice only, never to change what is
      accepted.

31. ◐ **Below upstream: work the optimizer.md list with no threshold** (owner, 2026-10-15: "lets
    close out the optimizer.md items", then "Work the list to a target, but remove the 2% limit.
    Lets see how much more than upstream we can actually optimize."). The list is
    [optimizer.md](optimizer.md) § "Open-work 30: the gaps on real compiler output", "What is left"
    (re-ranked after each step), and item 2's "Not built". Method and gate as items 2 and 30: each
    step attributed first, gated and merged on its own, the behaviour gates unchanged, the
    real-compiler six AND the corpus measured. Start: six modules -Oz 145,859 (+4.9% over upstream
    133's 139,020), corpus -Oz 822,964 (+1.60% over 809,986). Progress: optimizer.md § "Open-work
    31". Steps 9–16 (released in 1.13.0 / 1.15.0): [archive](archive/open-work-to-4.1.1.md) § "Item 31,
    steps 9–16". Targets since 10-22: **output size and run speed** (optimizer time is not one); every
    step runs `real_compiler_behaviour.test.ts`. **Resumed 2026-12-07** (owner: before item 60, on its own branch
    `opt/below-upstream` from `fix/defects-gaps`; owner 12-17: merged into it after step 68, so
    4.3.0 ships it): the scripts committed
    as `scripts/gap/`; the first ranking on the rebuilt six puts local-cse (435) and
    constraint-analysis (245) first ([optimizer.md](optimizer.md) § "Resumed 2026-12-07").
    **Steps 17–30** (12-07/08; target binaryen 134 from 12-08): corpus -Oz 810,790 → 801,560, six
    -Oz 138,383 → 137,204 (archive § "Item 31, steps 17–30").
    **Steps 31–37:** constraint-analysis, inlining at `pop`s, DFE, RUME tables, directize,
    MergeBlocks, RUB, SSA numbering, RUB loops, ReorderLocals, loop tail, dead unreachable (optimizer.md;
    steps to 44); -Oz in 3+ rounds (12-11). **45:** equivalent locals — corpus 796,759 (−1.565%),
    six -Oz 136,304 (−0.761%). **46:** LocalCSE keys + tee fact (in place: corpus −108, six −6).
    **Owner 12-14:** port optimizer.md's "Not built" faithfully, steps 47–51 ("we won't know until
    we have a faithful port"). **47:** loop flip (0 bytes). **48:** CodeFolding's
    return_call tails, try item by item (corpus −2). **49:** MemoryPacking's
    segment splitting, our trap rules (MP1; 0 bytes). **50:** SimplifyGlobals (corpus −220).
    **51:** merge-blocks' rest (six -Oz −24, corpus −135). **Re-evaluated 12-14** (after 51): in place
    +18 six / +3 corpus (was 32 / 111); -O4 > -O3 six +288, corpus +4,931 (upstream's -O4 −57);
    ssa-nomerge 43; rse 30. **52** (owner: -O4 first): SimplifyLocals' if forms (one-armed too,
    owner: faithful, all levels) + RUB optimizeSetIf: corpus -O4 −2,787, six -Oz −11, corpus -Oz +3.
    **-O4's rest (12-14):** upstream's own -O4 is above its -O3 on the corpus too (+1,451; ours
    +1,710; ours 12,082 below upstream's -O4); six: ours +256, upstream −57 (ours +69 over its
    -O4). zig-debug's rest is CoalesceLocals' choice of locals: Flatten's shape gives three panic
    calls different locals, so CodeFolding cannot fold them (no rule missing). **53** (owner: nostructure next): its 82 was
    our sink refusing a value with control flow: six -Oz −93, -O2
    −121, corpus −1,509; nostructure 82 → 16. **54** (owner: upstream's slot): scheduled, six
    -Oz −13, -O2 +77, corpus −516 (not -O1, whose list has no SimplifyLocals); fixed Flatten sharing a `br_table`'s value. **55–60:** CoalesceLocals' value numbering,
    its slot order; rse; SL block return; RUB's dropped br_if; MergeLocals (six -O4 −635 vs upstream;
    every -Oz pass ≤ 0 on the six). **61–65:** item 63's group 1. **Re-ranked 12-16**
    (optimizer.md): coalesce-locals 40. **Next (owner 12-16, "yes and yes"):** **66**
    CoalesceLocals' choice of locals (closed: numbering, not a gap), **67** -O1 runs upstream's function passes
    (done: six -O1 165,752 → 148,280, upstream 148,194). **68** StackIR `removeUnneededBlocks` (done: corpus -Oz −352).

61. ⏸ **A wider corpus from `ProgrammingLanguageExamples` (owner, 2026-12-14: "when we have
    upstreams full pass port in place").** Build new wasm files from the examples in the sibling
    folder `../ProgrammingLanguageExamples` and check the optimizer on
    them, beside the six and the corpus. Waits on two things: the full upstream pass port, and the
    owner readying the examples ("not ready yet").
63. ◐ **Upstream's passes we lack (owner, 2026-12-16).** By name, 40 of upstream's 172 (and 8 test
    passes). Group 1, in upstream's -O pipelines for any module: `code-pushing`, `once-reduction`,
    `duplicate-import-elimination`, `reorder-globals`, `dae-optimizing` — **in this release (4.3.0)**.
    Group 2, feature-gated in the pipelines (multivalue: `tuple-optimization`; GC: `heap2local`,
    `optimize-casts`, `local-subtyping`, `heap-store-optimization`, `global-refining`, `gsi`; GC
    closed-world: 8 more), and group 3, the ~110 run only when named (lowering, JS/Emscripten,
    instrumentation, printing, strip, opt-in optimizers) — **in the next release, for the GC
    languages** (item 61). On the six and the corpus each scores 0 (no GC, no multivalue there).
    Group 1 as item 31's steps, each gated: **61** duplicate-import-elimination, **62**
    reorder-globals, **63** once-reduction, **64** code-pushing, **65** dae-optimizing.
62. ⏸ **Pass order by kind (owner, 12-14).** Precompute first; then, each step, the kind with the
    most bytes saved per compute cost, and so on, at every -O level. After 61's examples are ready.

## Quality passes — the lens plan (agreed 2026-09-02)

Each round adds a LENS and re-runs every lens below it. Each lens repeats until a pass turns up
nothing new; the re-runs are the point, since fixing a hardening issue can introduce a code issue.
The rounds were named for versions 1.5.6 / 1.5.7 before the releases overtook them, so they keep the
names as labels only.

- **round:** **1.5.5**
  - lenses, in order: code
  - state: ✅ passes 1–7, register empty, converged — [testing.md](testing.md) § "The 1.5.5 passes"
- **round:** **1.5.6**
  - lenses, in order: hardening → then code again
  - state: 13. ◐ passes 1 (the contract) and 2 (the weakest ceiling, ~384 → ~930) DONE 2026-10-09,
    and the fuel question answered by a sound HANG CHECK (2 s); the code lens pass 1 (C1–C17) MERGED
    and CLOSED 2026-10-15, its converging re-run adding no row; open: a hardening re-run until
    clean, then the code lens again; deeper ceilings are the owner's call —
    [hardening.md](hardening.md)
- **round:** **1.5.7**
  - lenses, in order: security → then hardening → then code again
  - state: 14. ⬚ not started

If a finding fits two lenses, file it under the **lowest** one that would have caught it:

| lens          | question                                    | examples from this codebase                                                                                                 |
| ------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **code**      | is it WRONG on valid input?                 | wrong bytes, dropped information, logic contradicting its own docs, one fact duplicated in two places that drifted          |
| **hardening** | does it survive HOSTILE or malformed input? | truncated binaries, absurd section counts, deep nesting, a panic where a typed error is the contract, unbounded work        |
| **security**  | can a consequence be EXPLOITED?             | unbounded allocation from an attacker-controlled length, path traversal in a CLI, ReDoS, integer overflow reaching an index |

⚠️ Converging means THESE invariants no longer discriminate, not that no issues remain. Keep a
per-pass record of what each pass looked for and found, or convergence cannot be told apart from
fatigue.

## Repo work

55. ⬚ **D1's rules say the encoding is the key** (workspace letter C52, wasmrt; answered
    2026-11-27). Add to `rules.encoding` in `src/definitions/opcodes.json`: "The entry's unique
    key; `name` is not unique". Data version 1.0.1 → 1.0.2 (rules text and `sha256` only, no
    entry); `bun run definitions` restamps. Promised for the next release.

56. ⬚ **wasmrt's Rust port: binaryang is the reference** (workspace letter C67, answered
    2026-12-04, owner: "yes answer as you proposed"). Promised there, in this order: (a) merge
    `fix/defects-gaps` and release — wasmrt measured that unreleased branch, and it changes
    output wasmrt copies (CL7 / CL8 text, the CFG `br_on_*` fix); (b) write the
    `binaryang.text-form` and `name` section formats down as a versioned specification in the
    repo, with a version marker carried in the section (`src/ir/text-form.ts` documents the forms
    today); (c) a letter to wasmrt naming the tag to pin. Reference command lines, confirmed:
    `wat2wasm --enable-all`, `wasm2wat` defaults, `wasm-opt -O<n>` (`getDefaultOptimizationPasses`).
    Standing rule from it: working-rules § Git, "Output changes are marked".

58. ⏸ **Workspace letter C59 — one licensor, "Jon Marcum"** (owner's decision 2026-12-02). Once
    the wasmtk commit binaryang copies from carries the name, update
    `tests/wabt-ts/wasmtk/PROVENANCE.md` and `cmem/licensing.md`. Waits on wasmtk. Answered "read" 2026-12-06.

59. ⬚ **"Tested on" on every release — missed in 4.1.2 and 4.2.0** (workspace `cmem/platforms.md`,
    the owner's interim rule; H37's answer of 2026-11-20: "binaryang adds it at its next
    release"). A line `Tested on: <OS and version> (<platform ID>)` per platform the full suite
    ran on, and "other platforms: not yet tested", in three places: the GitHub Release page
    (`scripts/release/github.ts` writes only GitHub's notes and the JSR link today), the
    release's `cmem/release.md` entry, and the README's platform section. Before 4.3.0 (C67).

Waiting, nothing for binaryang to do: **H12** (wasic → `./ts2wasm`, reserved; waits on wasmtk's
audit) and **H19** (the owner's GitHub Support request for commits served by hash; one request
can name both of binaryang's purges).

15. ⬚ **A2 — `wasm2ts` is a stub that throws.** The long-term goal is WASI Preview 1 capable
    TypeScript output. **Blocked, and not close:** as of 2026-09-02 the wasmtk side had a long way
    to go before there is anything to implement against.

## Not tasks, by decision

- **When to release is the owner's call, every time — a standing rule, not a task.** The pattern is
  settled ([publishing.md](publishing.md), current-state line). The bump is never made incidentally,
  because the version line arms a release.
- **`RELEASE_PAT` — not needed** (owner, 2026-09-29). The release pattern always pushes the tag
  itself (8 of 8 unaided). The PAT fixes only the `auto-tag` → dispatch path, which the pattern
  never takes ([publishing.md](publishing.md)).
- **Names under optimization — decided** (owner, 2026-09-29):
  - with `-g`, the local and label names the passes leave are KEPT (N4, DESIGN);
  - export and import names are inviolable, and minification is opt-in with a map;
  - the minified scheme is final: separate import/export sequences were rejected
    ([names.md](names.md)).
- **WASM kernels (binaryen-ts Phase 10) — parked** (owner, 2026-09-29: "we may reevaluate way down
  the road when we start talking about optimization and speed of processing").
  - The code stays as it is: `wasm-runtime.ts`, the demo kernel in `src/wasm/`, the
    published `./wasm` and `./wasm-runtime`. Only a test and a bench call them.
  - What was never built is kernel SELECTION: which optimizer operations are worth moving to wasm.
    The baseline is a ~2–3 ns boundary cost per call (`add_i32` ~3.6 ns as a kernel vs ~0.34 ns in
    TS), so only an operation doing much work per call can pay.
  - **Trigger to reopen:** work on the optimizer's processing speed. Profile the corpus first; a
    kernel is justified only by a hot operation the profile shows.
  - It is not part of the IR merge: the IR is the tree's shape, this is the passes' speed.
  - The doc mapping of `wasm/demo_bytes` to `./wasm` is correct: `./wasm` exports `DEMO_BYTES`
    (checked 2026-09-29).
- (29, npm as a second registry, was PARKED here from 2026-10-13; REOPENED 2026-10-20 — see item
  29 under "Repo work".)
- **`bun lint` / `bun format` in place of Biome / dprint — SHELVED** (owner, 2026-10-15: "We will
  shelve that decision until it become available in a later release"). Merged to Bun's main
  (oven-sh/bun PR #44805) and documented at bun.com/docs/lint, but NOT in Bun 1.4.3, the release
  CI and publish pin (`bun lint` there: `Script not found "lint"`); canary only.
  **Re-measured 2026-10-28 on Bun 1.4.4** (workspace correspondence C21, from s3d-reportcompiler):
  `bun fmt` EXISTS (Prettier-style, `--check`; s3d-reportcompiler adopted it) and `bun lint` still
  does not. The trigger below is unchanged — the lint half; whether the formatter half alone is
  worth deciding now (a `bun fmt` vs dprint byte comparison, below) is the owner's call. Still
  shelved.
  - **Trigger to reopen:** a Bun RELEASE that ships `bun lint` (check its release notes, then
    `bun lint --rules` outside the repo: our `lint` script shadows it inside).
  - **What deciding needs then**, the `bun check` method ([jsr-deno-exit-guide.md](jsr-deno-exit-guide.md)
    § "Type checking: `bun check`"): Biome's recommended preset minus `biome.jsonc`'s eight
    switched-off rules against `bun lint`'s defaults; the six canary rules map to `no-explicit-any`,
    `no-debugger`, `eqeqeq`, `require-await`, `no-var`, `prefer-const`; a run over the tree with
    every difference explained; the canary moved; config in `bunfig.toml`. `bun format` against
    dprint must be byte-identical over the formatted files (dprint reproduces `deno fmt`), or
    one deliberate reformat commit.
- **A local directory path in git history — leave it** (owner, 2026-09-14). The copies in
  `4da931fb7` and `29652f51e` name no account, token or secret, and are not worth a force push. Do
  not re-open.
- **JSR and GitHub descriptions on the predecessors — won't do** (owner, 2026-09-02); they are
  frozen.
- **Converging the two IRs further is not a release task.** It is open-ended by decision 1 and
  tracked by `deno task collisions` ([project.md](project.md)).
- ~~**D4 — never yank, ever**~~ — reversed by the owner 2026-10-26 for the predecessors'
  packages ([project.md](project.md)).
- ~~**The predecessors are frozen**: no change to `binaryen-ts` or `wabt-ts` on GitHub or JSR.~~
  **RETIRED 2026-10-26 (owner):** the local checkouts and the GitHub repos are deleted (404,
  checked 2026-10-28) and EVERY JSR version of both yanked, 1.5.1 included (measured 2026-10-28;
  [project.md](project.md), the reversed D4). Their history and notes
  are in binaryang's private bundles; the upstream reference clones are binaryang's `upstream/`.
