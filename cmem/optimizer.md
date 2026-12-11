# The size gap to upstream `wasm-opt -Oz` — open-work item 2, closed

The size gap to upstream `wasm-opt -Oz`: the method, the decisions kept, the browser measurement, the current baseline and the lessons.
Last verified 2026-12-09.

**Now (2026-12-09, branch `opt/below-upstream`, step 31): corpus -Oz 801,116 bytes, −1.026%,
BELOW binaryen 134's 809,424**; the six real-compiler modules -Oz 136,851 (−0.363%, below
upstream's 137,349), -O2 139,050 (−2.66%). Target: binaryen 134 since 2026-12-08 (owner); steps
before 30 were measured against 133. Shipped in 4.2.0: corpus 810,806 (+0.101%), six -Oz 138,410 (+0.573%). These are the size ratchet's
baseline (`scripts/optimize-size-baseline.json`, gate step `optimize-corpus`): growth fails, and
so does a gain until it is recorded (`--update-baseline`).

**Closed 2026-10-08 at 1.86%** — ours 825,077 bytes to upstream's 809,986 (binaryen 133) over
the 421 corpus modules at -Oz; the owner's "Done when" (2026-10-06) was ≤ 2%. Opened 2026-09-19
at **109.5 KB (13%)**, "mostly COVERAGE": passes we lacked. This file is the summary the cleanup
policy asks for ([INDEX.md](INDEX.md)); the full step-by-step record as it stood before the cut
is `git show 058d5ca6e:cmem/open-work.md` (item 2, lines 63–409).

§ What landed, in order, with its commit and corpus -Oz bytes: moved to [archive/optimizer-to-4.1.1.md](archive/optimizer-to-4.1.1.md)
§ Open-work 30: the gaps on real compiler output (2026-10-13 → closed 2026-10-15): moved to [archive/optimizer-to-4.1.1.md](archive/optimizer-to-4.1.1.md) (its "What is left" list too)
§ Open-work 31, steps 1–16 (step tables, rankings but the last), the 12-07 corpus rankings, steps 24–30: moved to [archive/optimizer-to-4.1.1.md](archive/optimizer-to-4.1.1.md)

## The method

- **The gap is measured on the same ORIGINAL modules**: `wasm2wat`'s bytes (no text-form
  section) through ours and through upstream, by section (`gap.ts`, scratch; its method: `wasm-opt`
  with the explicit `--enable-*` list, never `-all`, which turns on compact imports our reader
  refuses). Re-derived after every step.
- **What each upstream pass would still save**: the pass alone on OUR -Oz output, then our -Oz
  again — **against the proper control, upstream's bare read-and-write of our output then our
  -Oz**, which saved 4,400 on its own (ours run twice: 2,098). Every per-pass number carries
  that; the first re-rank (2026-09-30) and this round's both mis-ordered the work until it was
  subtracted. Per-opcode attribution of what a pass changes (`opdelta.ts`) is what turns a number
  into a shape to build: the bare re-encode's whole effect was −1,323 unnamed blocks (6a); the
  `precompute` 6.7 KB was mostly that re-encode and loop shapes, not evaluation.
- **Count the shapes before building** (`brshapes.ts`, `memshapes.ts`): 2,529 loops tested their
  exit with a leading `br_if` (6b); upstream's loop flip existed 4 times (not built); 421 / 421
  modules were eligible for packing, 1,381 segments → 390 (6e).
- **The small modules with the largest per-module gap are the cheapest to read** (`1_if-else`
  +1,180 → the immutable-global fold, 6d; `1_switch` +804 is unread).
- **Every step gated and merged on its own**: the corpus at every level, the behaviour gates
  (`spec-behaviour` 57,808 invocations / 0 DIVERGE, `direct-behaviour` 1,953 calls / 0 DIVERGE),
  a test per step that RUNS each case before and after, mutants inverted.

## Decisions kept

- **Done when ≤ 2% of upstream `-Oz` on the originals** (owner, 2026-10-06) — not "match
  upstream": upstream also keeps 6.5 KB of custom sections we drop and writes a DataCount we do
  not, and its writer emits an `unreachable` after every loop that never falls through.
- **Inlining only after the cleanups** (owner-agreed 2026-09-30): the 2026-09-30 probe grew -Oz
  by 0.5–4.4 KB; after steps 1–4 it paid (−4.8 KB at -Oz, −17% at -O3).
- **Constant propagation is item 2's, evaluation item 23's** (owner, 2026-10-06); the two share
  one evaluator and one fold rule ([interpreter.md](interpreter.md)).
- **`wasm-ctor-eval` is outside this gap** (opt-in; [interpreter.md](interpreter.md)).
- **Two guards unobservable through the runner are kept as defence**: CodeFolding's `pop` guard
  (the spill makes every stack value a local first) and 6b's block-parameter guard
  (`lowerBlockParams` runs first). A rule against branches to an arm's other labels was dropped
  as dead: a label is in scope only inside its own construct.
- **Not built**, each measured as small or absent on this corpus: upstream's loop flip (4 shapes),
  CodeFolding's tails before several `br`s to one block and `return` tails, MemoryPacking for
  passive or bulk-memory segments, `rse` (not in upstream's -Oz either), SimplifyGlobals (the
  immutable-global fold took its measurable part), merge-blocks' rest.

## Real compiler output, in three browsers (2026-10-13, open-work 28.6)

In [optimizer-browser.md](optimizer-browser.md): code bytes, optimize time and run speed of the six in Chrome, Firefox and Safari.

## Open-work 31: below upstream (from 2026-10-15)

The owner: "Work the list to a target, but remove the 2% limit. Lets see how much more than upstream
we can actually optimize." Start: six modules -Oz 145,859 (+4.9%), corpus -Oz 822,964 (+1.60%).

**The owner's targets, from step 16 (2026-10-22):** "I am not as concerned with the optimization
time cost as the wasm run time cost", then "The goal is smaller file and faster run". A step is
judged by output size AND output run speed; optimizer time is recorded, not a reason to refuse.
Run speed is measured by scratch `gap/speed.ts`: each of the six at -Oz from `main` (a `git
archive` of its `src/`) and from the tree, `run(900)` timed on V8 (Node 24) and JavaScriptCore
(Bun), the median of 21 calls, three trials A / B interleaved, results compared. The browser
benchmark (`measure.ts`) times in whole milliseconds on a 5–11 ms workload: it cannot tell
variants apart.
**After step 16** (`gap/passrank19.log`): ssa-nomerge 229 → 33; control 148 below ours
(139,709). Left: simplify-locals-nostructure 135 · simplify-locals 117 · remove-unused-brs 109 ·
vacuum 63 · local-cse 36 · precompute-propagate 35 · ssa-nomerge 33 · rse 32 · …;
optimize-instructions −118.

**State 2026-10-26 — the six REBUILT (open-work 44), the baseline re-derived.** Five of the
committed modules carried the build machine's paths (user profile, toolchains, project tree) in
their DWARF and in Rust's panic locations — public on GitHub — so they were replaced: the Rust
ones rebuilt with rustc's path remapping (nightly 2026-10-20; the original nightly was never
recorded, so the code moved), the Zig ones with their `.debug_*` sections removed byte for byte
(code bytes unchanged, 64,910 / 20,408 / 19,743), TinyGo untouched. Positive control first: the
OLD modules reproduced step 16's numbers exactly on today's tree (ours 139,857; upstream 133
`-Oz --strip-dwarf -all` 139,068). **New baseline, six -Oz: ours 138,410 vs upstream 137,621
(+0.57%); -O2: ours 139,865 vs upstream 142,855 (−2.1%)** — the gap is unchanged. Originals'
code bytes now rust-debug 50,286 (was 51,752), rust-release 19,856 (19,836); the four others as
before. The corpus was not re-measured (none of its modules changed; 811,071 is still step 16's
claim). **Item 31 resumes from 138,410, not 139,857.** `benches/browser-opt/build.ts` now
remaps, strips and SCANS, and refuses a module that carries a machine path.

**Resumed 2026-12-07 (owner: item 31 before item 60, on its own branch `opt/below-upstream`,
from `fix/defects-gaps`).** The scratch scripts were gone (never committed), so the ones needed
were rebuilt and COMMITTED in step 17: `scripts/gap/` (`passrank.ts`, `passfn.ts`, `six.ts`,
`emit.ts`, `speed.ts`, `fnwat.ts`; usage in each header). `passrank.ts` reproduces the old
figures where nothing moved (simplify-locals-nostructure 135 → 139, vacuum 63 → 63). Baselines
on that tree (gate 32 / 32, win-x64): six -Oz 138,410, -O2 139,865, corpus -Oz 810,806.
**The first ranking on the rebuilt six** (step 16's was taken before 2026-10-26; control 137
below ours, ours twice 53 below): local-cse 435 (zig-debug 346, 220 of it one function; rust-debug
89) · constraint-analysis 245 (debug builds only: a bounds check an earlier check already
decides, removed, then the address reused) · simplify-locals-nostructure 139 · simplify-locals
115 · remove-unused-brs 109 · vacuum 63 · rse 32 · ssa-nomerge 31 · merge-blocks 22 ·
duplicate-function-elimination 20 · reorder-locals 16 · merge-locals 4; optimize-instructions
−117, dae-optimizing −18. simplify-locals-nostructure by shape: a dropped tee (→ step 17), a
block value not sunk into a store operand (tinygo-optz), loop-head copies sunk to a tee at the
first use (zig-releasefast).

**Step 17 (2026-12-07): Vacuum, a drop of a tee is a set** (upstream `Vacuum::visitDrop`). Nine
`(drop (local.tee …))` survived our -Oz of the six (in the IR, not the stack writer: the same
nine with `optimizeStack` off). Six -Oz 138,410 → **138,383** (−27), corpus -Oz 810,806 →
**810,790** (−16), -O2 unchanged (139,865). Run speed (`speed.ts`, `run(300)`, V8 and JSC):
unchanged — the three modules with byte-identical output moved up to 3.3% between runs, the
changed ones at most 2.0%; every checksum the original's. Test `vacuum_drop_tee.test.ts` (each
case RUN before and after; with the rule removed, the two drop cases fail and the kept tee
passes). The size baseline is recorded in its own commit, after this one (precedent 41b90441c).

**Step 18 (2026-12-07): LocalCSE reuses size 2 when shrinking (divergence CS1).** local-cse's 435
was upstream's SPEED rule: `passrank.ts` runs a pass at wasm-opt's default levels (shrink 0),
where upstream's `isRelevant` takes size ≥ 2; at `--shrink-level=2` the same pass finds 51. The
shape: a debug build's frame reads, `(i32.load offset=N (local.get $sp))`, repeated with no write
between (zig-debug #5, #42). Our rule is now size ≥ 2 at every level: six -Oz 138,383 →
**138,063** (−320; +0.321% over upstream), corpus -Oz 810,790 → **810,645** (−145; +0.081%),
-Os −145 / −259, -O2 unchanged; the four release builds unchanged, all of it in the two debug
builds. Run speed unchanged (identical pairs moved up to 3.1%, the changed ones −3.6% to
+1.5%); every checksum the original's. Tests: `local_cse_size2.test.ts` (reuse and a store
refusing it; with size 3 restored the reuse case fails, the refusal passes), `passes.test.ts`'s
C1 case moved. **Next:** constraint-analysis (245), then the simplify-locals shapes, then
local-cse's remaining 51 at shrink 2 (re-rank first).

**Step 19 (2026-12-07): SimplifyLocals moves the stack's values (divergence SL1).** The 2,357
was multi-value calls: our reader keeps one as the node for its LAST value with sibling `pop`s,
and the walk never moved a `pop`. Now a set of a `pop` sinks into its local's first get (a tee
when read again), the call's set into its one get, when only `pop`s run before (`_stackSinks`);
a bare `pop` stops nothing. Corpus -Oz 810,645 → **809,312** (-O3 −1,943); six unchanged.
Found: the walk sank a multi-value call over an operand pushed before (hand-written stack code
only). Tests: `simplify_locals_stack.test.ts`.

**Re-ranked on the corpus after step 19 (2026-12-07), and a FLOOR found.** 23 passes that do
nothing here (gsi, once-reduction, …) each scored exactly 848: upstream `wasm-opt` with ANY
pass at `--optimize-level=2` also runs its StackIR optimizer before writing, and the control
(a bare read-and-write) does not. So every corpus figure at -Oz's levels carries those 848, and
the earlier corpus figures did too. (That ranking: archive.) **The floor is a target of its
own: 848 that upstream's StackIR passes find in our output.**

**Step 20 (2026-12-07): the call goes where its two values are read (SL1 widened).**
`_pairSink`: `(local.set $l (call)) (local.set $f (pop))` and a later consumer reading
`$f $l` become `(… (pop) (call) …)` when the call may pass what lies between. Reused locals
(coalescing) count readers in a WINDOW, up to the next top-level set, where every get lies in
one. Corpus -Oz → **809,018** (−294). 🔧 First committed at 808,945: direct-behaviour caught
38_MathHyperbolic writing other memory (a `pop` sunk as a tee while a pair sink moved its call
in the same round); now one sink per stretch per round (`fence`). Windows only for locals a
stack value is set to (30,000 sets took 7.7 s). Open: `(block (pop) (local.set 0 (call))
(local.get 0))` in a consumer.

**Step 21 (2026-12-07): upstream 133's trivial-instruction inlining.** inlining-optimizing's
2,240 led with four tiny `core_*Comparison` modules: `(f64.gt (local.get 0) (local.get 1))`
called with constants. 133's `worthFullInlining` inlines at every level a body that is ONE
non-construct instruction on `local.get 0, 1, …` in order; ported as is. Corpus -Oz →
**807,938** (−1,080; -O3 unchanged), six -Oz → 138,057. Test: `inlining_trivial.test.ts`.

**Tried and dropped (2026-12-07): inlining a call whose first arguments are `pop`s.** The other
937 was one-caller functions called as `(call $f (pop) (local.get 1))` — a multi-value call's
first value — which our inliner refuses (a `pop` cannot enter the wrapper block). Spilling the
leading `pop`s to locals before the statement let them inline: the gap went 937 → 27, but corpus
-Oz only −73 (-O2 −137), -O3 +837, and a first cut wrote invalid -O3 modules (a `pop` standing
for a later operand's multi-value node). **The bytes were never the inlining:**
`inlining-optimizing` re-optimizes every function it inlined into, and on 22_ConstEnumFolding…
that took 216 where our pipeline after our own inlining takes 9; single upstream passes then
find ~100 of it (precompute-propagate 81). The lever is what runs after inlining, not inlining.

**Step 22 (2026-12-08): five of upstream's RemoveUnusedBrs rules** (gap 1,850): `tablify`,
`optimizeSwitch`'s end trims (RB1), `visitIf`'s `if`→`br_if`, and `if`→`select` over a
condition with its own `pop`s (`_sealed`; it exposed a wrong `select`). Corpus -Oz →
**807,654** (−284), six -Oz → 137,988. Test: `remove_unused_brs_tables.test.ts`.

**Step 23 (2026-12-08): remove-unused-brs finished (RB1).** Most of the 1,591 left was 8
bytes in dozens of modules: `(block $out (loop $in A (br_if $out c) B (br $in)))` → `(loop $in A
(if !c (then B (br $in))))`, one rule in `_leadingBrIfToIf` (−910; upstream gets there in rounds).
With it: `selectify` on effect-free arms and `if (if)` joined, below -Oz within a slice of
upstream's `CostAnalyzer` (`_tooCostly`; a height limit lost six -O2 11 bytes); `(br $self v)`;
a one-entry `br_table` as a `br_if`. Corpus -Oz → **806,577** (−1,077). Dropped: porting
`optimizeLoop` (+267), a second round (six -O2 +70), splicing an unbranched first block (+49).
Left: 200 (1_fib-rs 66). Test: `remove_unused_brs_tables.test.ts` (28).

**Steps 24–30** (2026-12-08; corpus -Oz 806,577 → 801,560): moved to the archive.

**Step 31 (2026-12-09): constraint-analysis, a full port** (owner: three stages): `constraint.ts`
(gtest ported), the CFGWalker block for block (`cfg-walker.ts`), WTO (`wto.ts`), the pass after
the last remove-unused-names at -O3/-Os/-Oz. Vs 134's lit files: 144 / 152 functions equal, the
rest this IR's. Found: labels may shadow (keyed by scope). Corpus -Oz
**801,116** (−444), six -Oz **136,851** (−353); speed unchanged; optimizer rust-debug +4–8%.

**Steps 32–34 (2026-12-09).** 32: `(call $f (pop) (pop) (local.get $l))` inlines, the pops
spilled first (`spillLeadingPops`); 🔧 not when a LATER operand pushes the popped value (`(call
$h (pop) (f64.add (call $pair …)))`: 12 modules invalid at -O3). -Oz **800,993**; -O3 +786
(helpers inline there too; −0.96% vs 134). 33: `(call $h (call $g …))` inlines
(`isTupleOperandCall`) **800,981**; upstream's inlining-optimizing then finds 20 (copies of a
two-value result; a re-encoding): closed. 34: DFE ported (we had none), first and after inlining;
hashed first (`deepKey` for all: +10% optimizer time). **800,091**, six -Oz **136,730**; left 0.
**35:** RUME drops a closed table nothing live names, its segments and functions: **799,941**; left 0.
🔧 Not when that renumbers a segment an instruction names (the gate: spec `table_init.11`).
**36:** Directize ported (we had none), before each Inlining and last; plain function types only.
🔧 Equal-but-named ref types made traps (spec `type-equivalence`). **799,700** (−241); left 0.
**37:** MergeBlocks (we had none): a block evaluated first gives its head to the list; prototyped
on our output first (1,496). **798,343** (−1,357), six -Oz **136,646**; optimizer +1–4%.
**38:** RUB `optimizeSwitch`'s three expansions (229 → 161 left): **798,265** (−78). Tried and dropped:
`optimizeLoop` (161 → 130 left, but corpus +270: our pipeline lacks the cleanups after it; the
`br_if` swap alone +2). 🔧 The gate: C9 (no `push(...x)` in src/). **39:** Case 1b takes several values:
**798,248** (−17). Left: loops (need the cleanups upstream runs after `optimizeLoop`).
**40:** ssa-nomerge's 98 (six 45) was its new locals' numbering (by old local; upstream: post-order),
which CoalesceLocals follows: **798,148** (−100), six -Oz **136,622**. Note: our -Oz run twice saves 220 on the six.
**41:** `optimizeLoop` + re-sweep: **798,112** (−36), six 136,617. Past a trapping arm (Zig panics) +75 on the six,
and `sinkBlocks` +30 in every form: both left out. 🔧 The gate: a loop WITH a result lost its value (a lowered
`br_table` trampoline): such loops are left alone; sizes unchanged.
**42:** ReorderLocals ported (we had none; ranked 27 on the six) + type grouping (upstream's WRITER does it):
**797,212** (−900), six -Oz **136,543**. Speed: noisy machine, no consistent move; recheck.

**Re-ranked vs 134 (2026-12-09; corpus, less the 871 floor):** inlining-optimizing 488 (20 after
steps 32–33), remove-unused-brs 219, DFE 189 (0: step 34), RUME 162 (0: step 35), directize 102 (340
by 2026-12-10; 0: step 36).

**Measuring note (step 4):** a first "stack-IR prize" of 5 KB on the corpus was upstream's
compact-imports encoding, which `--all-features` switches on (20 bytes on a typical module's import
section). Item 2's rule stands: never `-all` against the corpus; `--disable-compact-imports` with it.
The six real-compiler modules are unaffected (no import-section difference).

## Lessons

- **Removing a numbered element renumbers the ones after it** (step 35): `table.init`,
  `elem.drop` and `array.new_elem` name a segment by index; dropping an unused table's segment
  broke the spec's `table_init.11` at every level. The corpus has no such module: only the
  gate's spec-behaviour step ran it. Before removing any numbered kind, list what numbers it.
- **A size measured without validating counts invalid output** (step 32): a scratch -O3 figure
  for five modules included invalid ones; the corpus run validates every output, so measure there.

- **A written estimate that adds two measurements is wrong** — "propagation ~7.7 KB" assumed
  `precompute-propagate` − `precompute`; they do not add (2026-10-07).
- **A per-pass number without its control is the control**: upstream's reader and writer reshape
  our code on the way through, and later passes exploit it; measure the bare round trip first.
- **A guard the pipeline makes unreachable still documents a hazard for a direct caller**; say
  so in the test instead of pretending the mutant can be caught.
- **Removing a branch is not free when values are on the stack** (step 13): a `br` or `return`
  discards what earlier statements left; falling through keeps it for the `end`. `_tailReturn`
  learned it from `unwind.wast` in item 2 and the new flowing-branch walk had to again, three
  levels down. Any rule that turns "branch to X" into "fall to X" checks every list on the way.
- **A fixture shaped to dodge one rule breaks when the next rule arrives** (step 14): three
  tests used a second, adjacent `br_if` only to keep a block from becoming an `if`, and the new
  merge took it. Say in the fixture what each extra statement is there FOR, so the next change
  can keep the test on its subject instead of rewriting its assertion.
- **Take instrumentation out by what it IS, not by what it holds** (step 15): MergeLocals' tee
  was found by its inner read, and a bottom-up walk then found the copy (also a tee) holding the
  same read once the instrumentation was gone. The test had a tee copy only where every read
  moved, so the copy's loss changed nothing it ran; a refused read is the case that shows it.
  Test each rewrite with a case where it is REFUSED next to the one where it applies.
- **A measured input must also be RUN** (steps 4–15): the six real-compiler modules were this
  item's yardstick for eleven steps, and every measurement only compiled them. The wrong output
  was in them from step 4; the first thing that ran them, the release's browser benchmark, found
  it. When a module set becomes a target, its workload joins the tests the same day.
- **A rewrite judged after a walk that assumed it** (step 4): a simulation that goes on as if a
  candidate were taken must decide the candidate where it takes it. Filtering afterwards leaves
  every later decision resting on a state that the filter undid.
- **A bitwise result is signed; a `Uint32Array` element is not** (step 15): comparing `(a | b)`
  with the stored word never held once bit 31 was set, and `localGraph`'s worklist never ended
  (exit 127, out of memory, no message). `>>> 0` before comparing.
- **A shape that exists only mid-schedule needs a test through `wasmOpt`** (steps 10, 13): the
  pass alone receives the module already spilled (a value left on the stack arrives `drop`ped),
  so a test of the pass in isolation cannot reach it. Test the spec's own function, every level.
- **Labels are compared by position, never by name**, when two subtrees are asked whether they
  are the same code: the reader names every block and `if` it reads.
- **A helper's branch no test reached is a shipped bug waiting for a wider caller** (open-work 30):
  `deepKey`'s `catches` branch had never run, until whole function bodies were keyed — and its
  first caller could reach it too. Before reusing a helper on a bigger scope, run its every branch.
- **A tree node may sit in two places** (open-work 31 step 5): `mapExpression` hands its callback
  a REBUILT parent, so a rewrite keyed by a parent node's identity never fires — and keying by a
  leaf instead (a constant) hit a constant shared by two writes, and a needed write went. Every
  corpus behaviour gate passed; the -Oz fuzz (`optimize_fuzz.test.ts`) caught it. Rewrite
  top-down with `mapChildrenShallow` when matching nodes the analysis saw. 🔁 **It recurred in
  step 12**: a `mapExpression` that changed NOTHING still rebuilt the tree, and the index built
  before it named nodes no longer there (core_SwitchCase invalid; the corpus caught it). Any
  `mapExpression` between an index and the edits it drives invalidates the index.
- **A construct given a result leaves the passes that only take void ones** (step 12): upstream's
  `if`-result fold is right in upstream's pipeline and cost 1.1 KB in ours, because CodeFolding's
  arms, Vacuum's heads and the branch-tail fold all require `type === None`. Measure a fold that
  changes a construct's TYPE on the whole schedule, not on its own pass.
- **Run the optimizer on its own output before ranking anyone else's pass** (open-work 31, step
  8): passrank's control row (our -Oz again, after upstream's bare round trip) was 1.1 KB below a
  single run, and that was most of every "prize" in the table. A pipeline that is not idempotent
  says its schedule stops short; the second run's diff names where (here: a constant tree made
  after the last Precompute, a function inlinable only once the round before shrank it).
- **A pass ranked alone runs at wasm-opt's DEFAULT levels** (open-work 31, step 18): `--<pass>`
  with no `-O` is shrink 0, so a pass whose rules depend on the level (local-cse's `isRelevant`)
  is ranked by its speed rule — 435 there, 51 at `--shrink-level=2`. Before building toward a
  pass's figure, rank it again at the level being matched.
- **Split a round trip by level before blaming a pass** (open-work 31, step 9): upstream's bare
  read-and-write at -O0, -O2 and -Oz (no passes) told the WRITER (StackIR) from the reader in
  three runs: 0, −321, −405 on zig-debug. Then `wasm-tools print` (not `wasm-dis`, which reads into
  Binaryen IR and hides the stack form) on one function showed the shape.
- **A walker that recurses only through control nodes misses control inside OPERANDS** (step 9):
  DCE's `default: return expr` never saw `(local.tee (block …))`, which stack code read back is
  full of. It cost 798 bytes on one module and no test failed. Any pass with a hand-written
  `switch` over control kinds should `mapChildrenShallow` in its default case, or say why not.
- **A void statement is not always stack-neutral** (step 10): after `spillStackValues`, a
  multi-value call's results can be set one statement at a time, the later ones through `pop`.
  Moving any statement across a block boundary must keep a `pop` with its producer; the corpus
  caught it, the behaviour gates would have too, the hand-written test did not reach it (a bare
  `PassRunner` lacks `wasmOpt`'s presets: test through `wasmOpt` when the shape comes from there).
- **Read a field's convention from its WRITER before building one** (`Func.locals` holds the
  parameters first; the writer skips `params.length` of them): it bit twice in one item.
