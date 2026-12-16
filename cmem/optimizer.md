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
§ Open-work 31, steps 1–16 (step tables, rankings but the last), the 12-07 corpus rankings, steps 17–30: moved to [archive/optimizer-to-4.1.1.md](archive/optimizer-to-4.1.1.md)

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
- **Not built** until step 57: `rse`. 🔁 2026-12-15: this said "not in upstream's -Oz either";
  upstream runs it at -O2+ / -Os+, after its late propagation, before the final vacuum. The rest
  of this list was ported faithfully in steps 47–51 (owner 12-14), below.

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

**Steps 17–23** (2026-12-07/08; corpus -Oz 810,790 → 806,577), with the corpus FLOOR (848, upstream's StackIR): archive.
**Steps 24–34** (to 2026-12-09; corpus -Oz 806,577 → 800,091): moved to the archive.
**Steps 35–42** (to 2026-12-11; corpus -Oz 800,091 → 797,212): moved to the archive.
**-Oz rounds (12-11; owner "run 3 times minimum"):** fixed point at 3; read back between rounds
beat in memory (a pass's nodes keyed by field ORDER: `structural-json.ts`, not LocalCSE, +42). Six
-Oz **136,346**, corpus **796,927**, six -O2 138,743; speed same; -Oz time ×2.45.
**-O4 (12-11, owner):** upstream's Flatten + SimplifyLocalsNoTeeNoStructure + LocalCSE after each
SSANoMerge (was -O3). Corpus +0.8% over -O3, six +0.07%; speed same; time ×1.3.
**Steps 45–54** (to 2026-12-14; SimplifyLocals, LocalCSE, the "Not built" ports 47–51, -O4 rebuilt, NS sinks control flow): moved to the archive.
**55** (owner: -O4): step 54 cost six -O4 +1,684 (gap to upstream's -O4 16 → 1,700; -O4 was
not measured at 54). Flatten's copy `a = t`, once NS sinks `t`'s value, is `a = (tee t …)`; our
CoalesceLocals counted only a bare get as a copy, so both stayed. Ported upstream's
`calculateInterferences` value numbering (a get or tee copies its source's number, a constant its
literal's, a variable starts at its zero; reference constants unique here) and its set-of-tee
collapse: six -O4 137,408 (−469 under upstream's 137,877), -O3 −320, -Os −308, ratchet six -Oz
**135,765** (−398), -O2 **138,413** (−170), corpus -Oz **793,870** (−510); -O1 unchanged. Speed: no
change past the noise (an identical pair swings ±20%). Lesson: a pass-order step measures -O4 too.
**43:** MergeBlocks' loop tail: upstream merge-blocks' six gap 33 → 3, but ours −2 only (reached otherwise).
**44:** a dead `unreachable` after a loop that never falls through (RUB zig-debug): six **136,519** (−22).
**56** (owner: ssa-nomerge): its 25 (step 55; was 43) were all zig-debug #29, and OUR SSANoMerge
found them too, run on our -Oz output — through a write and read, whose type grouping renumbers
the locals. CoalesceLocals' slots hung on index order: ported upstream's `pickIndices` (copy
weights: 2 a copy, a back edge +1, an `if` arm that is a get counts; most-copied first; the
slot with the most copy weight; natural and reverse orders, the one removing more copies). Six
-Oz **135,689** (−76), -O2 **138,225** (−188), -O3 −139, -Os −191, -O4 +19 (still −450 under
upstream's); corpus -Oz **793,795** (−75), -O4 −243. ssa-nomerge and coalesce-locals now 0. Speed
unchanged (tinygo-optz on JSC flips sign run to run). Kept: upstream's new-slot count reads the
slot's number as a local's (`getCopies(found, actual)`), and its one-byte slot sums wrap.
Not practical (before 56): ssa-nomerge's 47 (one zig-debug function; its SSA/coalesce choices fold panic tails);
rse 34 (copy value numbering, a 487-line CFG port; corpus 4) — ported in step 57.
**57** (owner: rse): its 28 (zig-releasefast #1 20, rust 8) were upstream's whole pass, which we
lacked. Ported RedundantSetElimination (`--rse`): values flow over the CFG to a fixed point (a
constant by its literal, a copy as its source's fallthrough, a merge of different values a new
one; upstream's unique deferred queue), and a set of the value already held goes (a drop; a tee
its value). At upstream's slot, just before the final Vacuum; bounded by locals × blocks as
CoalesceLocals. Not ported: its GC re-pointing of a ref get to a refined local (no subtype check
in the passes). Shared now: `passes/value-numbering.ts` (cached by expression) and
`ir/fallthrough.ts` (ConstraintAnalysis' helper, with upstream's non-throwing `try` and its
`canReorder` for `br_if`; six unchanged by these). Six -Oz **135,661** (−28), -O2 **138,197**
(−28), -O3, -Os −28, -O4 −60 (510 under upstream's); corpus -Oz **793,793** (−2), -O2 −4, -Os +3.
rse 28 → 0. Speed unchanged.
**58** (owner 12-15: nostructure, then re-rank): nostructure's 6 was already 0 (steps 55–57).
Re-ranked (one round, six 135,832): simplify-locals 64, merge-locals 8, the rest ≤ 0. The 64 was
upstream's `optimizeBlockReturn`, which takes the sinkables at each way out and at the end (we
took only a set right before a plain `br`, and last) and takes `br_if`s (a tee, the branch
dropped). Ported. Our extension (a block that never falls through, from its ways alone) is kept
for plain `br`s only: with `br_if`s, zig-debug +222 (30 dropped result blocks: the tee and the
block's set wrote one local twice, CoalesceLocals dropped the set, and MergeBlocks takes no tee
out of a branch, nor does upstream's). Held to upstream: six −51, not −75. Six -Oz **135,586**
(−75), -O2 **138,120** (−77), -O3, -Os −77, -O4 −83 (593 under upstream's); corpus -Oz
**793,760** (−33). Speed unchanged (an A/A pair on JSC swings −6 % to +8 %). Re-ranked after:
remove-unused-brs 13, merge-locals 8, the rest ≤ 0.
**59** (owner: RUB's 13): net of zig-releasefast #1's 20 (−7 elsewhere), and step 58's: its
`br_if` form leaves `(local.set $x (block $b (drop (br_if $b (local.get $x) c)) …))`. Upstream's
`restructureIf` for a dropped `br_if` with a value (ours had only the value-less form): an `if`
with the value as an arm when it has no side effects and may pass the condition, else a `select`
when the rest has none; `optimizeSetIf` (step 52) then sets in one arm. Six -Oz **135,543** (−43),
-O2 **138,101** (−19), -O3, -Os −43, -O4 −2 (595 under upstream's); corpus -Oz **793,713** (−47),
-O2 −45, -O3 −132, -O4 −20, -Os −64. Speed unchanged. RUB 13 → −14; left: merge-locals 8.
**60** (owner: merge-locals' 8): ours had only upstream's second way, read by read. Upstream first
moves the reads of the copied local that only the copy point reaches to the copy; failing that,
when the source is still read after it, the copy's reads to the source; a copy whose moves do not
all hold keeps none. Ported step for step (one graph, the trivial tees, a second graph). Six -Oz
**135,504** (−39; one round −2, so the gain is in later rounds), -O3 −2, -O4 −40 (635 under
upstream's); -O2, -Os unchanged (not run there); corpus -Oz **793,500** (−213), -O3 −213, -O4
−235. Speed unchanged. merge-locals 8 → 0: every upstream -Oz pass now finds ≤ 0 on the six.
**61** (open-work 63, group 1): DuplicateImportElimination, upstream's, after the second DFE at
every level; DFE's redirecting moved into `replace-functions.ts` (upstream's
`OptUtils::replaceFunctions`), which both use. Declared types compare by reference, narrower
than upstream's canonical types (fewer merges, never a wrong one). Six and corpus unchanged.

**62** (open-work 63, group 1): ReorderGlobals and ReorderGlobalsAlways, upstream's, after the
last RUME from -O2 or -Os. Its four orders (none, counts, counts plus the dependents' counts,
counts plus 0.095 of the dependents'), each a minimal topological sort; the one with the fewest LEB
bytes wins. Matches wasm-opt on upstream's 18 lit modules and 40 random ones. Below 128 globals
nothing moves, so six and corpus unchanged.

**63** (open-work 63, group 1): OnceReduction, upstream's, after the first RUME from -O2, on our
CFG walker and dominator tree (step 31). Matches wasm-opt on 32 of upstream's lit modules (one
with legacy `pop` unread). Not ported: `@binaryen.idempotent`. Kept, where upstream's differs: a
`return_call` to a once function (upstream nops it and loses the return; the owner reported it
as binaryen#9540, 2026-12-16, with a fix; when upstream fixes it, match the fix). Six and corpus unchanged.

**64** (open-work 63, group 1): CodePushing, upstream's, in the function passes after the first
PrecomputePropagate and OptimizeInstructions, from -O2 or -Oz. `effects.ts` gains upstream's
`transfersControlFlow`, `mayNotReturn` and `hasUnremovableSideEffects`. Differs from wasm-opt
only where our effects do: no `call.without.effects`, and calls never throw, so a set moves past
a call in a `try` where upstream's stays (safe: a read a throw reaches comes later in the walk,
or before the set, which makes the local ineligible). six -Oz 135,504 → 135,484 (−20), -O2 138,101 → 137,945 (−156), corpus -Oz 793,500 → 793,499 (−1).

**65** (open-work 63, group 1): DeadArgumentElimination made upstream's whole pass: unused
results removed (the returns' values dropped), operands with effects localized (ChildLocalizer;
an unreachable one stands as a block of the callee's result type), upstream's unprofitable rule,
and `dae-optimizing`, which re-optimizes what changed. A bug found by the ratchet: removing a
result trusted a body's cached type, stale once the function passes dropped a final `return`;
the last child decides now. In our pre slot (step 4b) it is dae-optimizing; one round of the six,
-Oz / -O2: that slot −14 / +1, upstream's slot +103 / +106 (MergeSimilarFunctions on rust-debug),
both slots +81 / +84. Owner accepted the +1 (12-16). Six -Oz 135,484 → 135,470 (−14), -O2
137,945 → 137,946 (+1), corpus -Oz 793,499 → 793,430 (−69). Speed unchanged on V8 and JSC.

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
