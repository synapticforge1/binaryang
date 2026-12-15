# Unreleased on `main` — what the next release note must say

**As of 2026-11-25 (UTC): the last release is `v4.2.0`, on JSR AND npm, both with provenance**
([release.md](release.md) § "4.2.0"). (Check:
`git log --oneline v4.2.0..main -- src/ main.ts jsr.json README.md`.)

**Unreleased (branch `fix/defects-gaps`, 2026-11-30; CHANGELOG § Unreleased):**
- **Fixed, wrong output:** `passes/cfg.ts` gave a `br_on_*` no edge to its target, so -O2/-O3
  could rewrite a local read on the branch path (any GC module; `cfg_br_on.test.ts`).
- **Open-work 52's last part:** LowerBlockParams lowers a `br_on_*` / `try_table` catch to a
  parametrised loop through a landing block (it refused: `-O1`, `-O2`, `--vacuum` exit 1).
- **Open-work 50 / CL7:** `wasm-objdump -x` prints every section, upstream's lines; output
  starts with upstream's blank line and `module name:` line (in `-h` mode too). A MINOR by
  behaviour: the CLI's output and the library's `text` grow; no declaration changes.
- **CL8:** the `-h` table is upstream's line for line (names, widths, `start:`, customs).
- **Internal, no behaviour change (the limit stays 256):** nesting option 2 stages 1–4 — name
  resolution, the interpreter, `ExprVisitor`, type derivation, the parser, the writers, the CFG
  and the passes walk without recursion, with recursive twins for speed (hardening.md § "Nesting
  option 2"); `scripts/nesting/` probes 55 shapes × 16 stages (the tools included) on every
  runtime and browser, under a 64 MB memory budget. README: the interpreter's call depth no longer drops with nested blocks
  (2026-12-06). No release-note line until the limit itself rises.

**Unreleased (branch `opt/below-upstream`, from `fix/defects-gaps` 2026-12-07; merged AFTER
4.3.0, so at that merge its CHANGELOG line moves under the new § Unreleased, not § 4.3.0):**
- **Behaviour, output change (open-work 31 step 17):** Vacuum turns `drop(local.tee)` into
  `local.set` (upstream's `visitDrop`); six -Oz −27, corpus -Oz −16, -O2 unchanged, run speed
  unchanged (`vacuum_drop_tee.test.ts`).
- **Behaviour, output change (step 18, divergence CS1):** LocalCSE reuses size-2 expressions at
  -Os / -Oz too (upstream: size 3 when shrinking); six -Oz −320, corpus -Oz −145, -Os −145;
  run speed unchanged (`local_cse_size2.test.ts`).
- **Behaviour, output change + fix (step 19, divergence SL1):** SimplifyLocals sinks a `pop`'s
  set and a multi-value call's set by the stack's rules, and a bare `pop` no longer stops the
  walk; corpus -Oz 810,645 → 809,312 (−1,333; -O2 −1,329, -O3 −1,943, -Os −1,345), below
  binaryen's 809,986; six unchanged. Fixes a wrong-result sink of a multi-value call under an
  operand (pre-existing, hand-written stack code only) (`simplify_locals_stack.test.ts`).
- **Behaviour, output change (step 20, SL1 widened):** a two-value call read together moves to
  that read (`(… (pop) (call) …)`, no local), and a set's readers are counted in its window
  when a local is reused; corpus -Oz 809,312 → 809,018 (−294; -O2 −366, -O3 −294, -Os −298; first committed at
  808,945 with a wrong sink the gate caught, fixed by one sink per stretch per round);
  six unchanged.
- **Behaviour, output change (step 21):** Inlining takes upstream 133's
  `TrivialInstruction::Shrinks` (one instruction on the parameters in order, inlined at every
  level); corpus -Oz 809,018 → 807,938 (−1,080; -O2 −1,084, -Os −1,080, -O3 unchanged), six
  -Oz 138,063 → 138,057, -O2 139,865 → 139,851 (`inlining_trivial.test.ts`).
- **Behaviour, output change + fix (step 22, divergence RB1):** RemoveUnusedBrs ports
  upstream's `tablify`, `optimizeSwitch`'s end trims (leading only past their cost), and
  `visitIf`'s `if`→`br_if` (with a value; around a `br_if`); its `if`→`select` takes a condition
  holding its own `pop`s. Corpus -Oz 807,938 → 807,654 (−284; -O2 −284, -O3 −358, -Os −284,
  -O1 unchanged), six -Oz 138,057 → 137,988, -O2 139,851 → 139,780. Fixes an `if`→`select`
  whose condition left a value for later code (pre-existing, stack code only)
  (`remove_unused_brs_tables.test.ts`).
- **Behaviour, output change (step 23, RB1 widened):** RemoveUnusedBrs: the block around a loop
  whose exit `br_if` is partway down goes (`_leadingBrIfToIf`); `select` of any effect-free arms
  and nested `if`s joined, within a slice of upstream's cost below -Oz; `(br $self v)` ending a
  block; a one-entry `br_table` as a `br_if`; leading trims folding into an added constant.
  Corpus -Oz 807,654 → 806,577 (−1,077; -O2 −1,081, -O3 −1,196, -Os −1,077), six -Oz
  137,988 → 137,983, -O2 139,780 → 139,775; speed unchanged (V8, JSC).
- **Behaviour, output change (step 24, divergence OI1):** OptimizeInstructions ports upstream's
  `optimizeBoolean`, `optimizeSelect`'s 0 / 1 and boolean rules, the integer rules on a
  constant (`optimizeWithConstantOnRight`, `optimizeRelational`'s, the canonical comparisons,
  powers of two, signed → unsigned), `combineAnd` / `combineOr`, `eqz` / `wrap` / reinterpret
  pairs, `getMaxBits` with `LocalScanner`; a known result keeps its operand's effects and an
  `if` on that block hoists it. Corpus -Oz 806,577 → 804,436 (−2,141; -O2 −2,110, -O3 −2,238,
  -Os −2,113, -O1 unchanged), six -Oz 137,983 → 137,451 (below upstream's 137,621), -O2
  139,775 → 139,274; speed unchanged (V8, JSC) (`optimize_instructions_upstream.test.ts`).
- **Behaviour, output change (step 25, divergence PC1):** Precompute folds a unary, binary or
  `if` condition whose operands are constants behind local writes (`_settled`: a tee of one, a
  block of such sets ending in one), the writes kept first. Corpus -Oz 804,436 → 803,854
  (−582; -O2 −574, -O3 −844, -Os −582), six byte-identical (`precompute_through_writes.test.ts`).
- **Behaviour, output change (step 26):** RemoveUnusedModuleElements removes an imported
  function nothing references (it kept every import; upstream removes them). Corpus −666 at
  every level (-Oz 803,854 → 803,188), six unchanged (`remove_unused_imports.test.ts`).
- **Behaviour, output change (step 27):** LocalCSE keeps what an `if`'s condition computed
  available in its `then` arm (upstream's `connectAdjacentBlocks`; it cleared there). Corpus -Oz
  803,188 → 802,566 (−622; -O2 −748, -O3 −634, -Os −661), six -Oz 137,451 → 137,272, -O2
  139,274 → 139,108; speed unchanged (`local_cse_if_condition.test.ts`).
- **Behaviour, output change (step 28):** CodeFolding writes once the value all of a block's
  ways out carry (`foldBranchValues`); a first-operand block is hoisted before its statement.
  Corpus -Oz 802,566 → 802,356 (−210; -O2 −230, -O3 −210, -Os −210), six unchanged
  (`code_folding_branch_values.test.ts`).
- **Behaviour, output change (step 29):** Vacuum drops an empty `else`, inverts an empty
  `then`, reduces an armless `if` to its condition, and removes a `drop` of any one
  effect-free value (not a multi-value block's). Corpus -Oz 802,356 → 802,131 (−225), six -Oz
  137,272 → 137,232, -O2 139,108 → 139,070; speed unchanged (`vacuum_upstream_rules.test.ts`).
- **Behaviour, output change (step 30):** CoalesceLocals gives a local the body never names no
  slot (it took the lowest of its type, or a new one), so its declaration goes. Corpus -Oz
  802,131 → 801,560 (−571), six -Oz 137,232 → 137,204, -O2 139,070 → 139,050; speed unchanged
  (`coalesce_budget.test.ts`).
- **Behaviour, output change (step 31):** new pass ConstraintAnalysis (`--constraint-analysis`,
  -O3 / -Os / -Oz), upstream 134's whole (`constraint.ts`, `cfg-walker.ts`, `wto.ts`). Corpus -Oz
  801,560 → 801,116 (−444), six -Oz 137,204 → 136,851 (−353), -O2 unchanged; speed unchanged
  (`constraint_analysis.test.ts`).
- **Behaviour, output change (step 32):** Inlining spills a call's leading `pop`s to locals
  before its statement when the call will be inlined (`spillLeadingPops`; not when a later
  operand pushes the popped value). Corpus -Oz 801,116 → 800,993 (−123), -Os −123, -O2 −175,
  -O3 +786 (still −0.96% vs 134); the six unchanged (`inlining_pop_operands.test.ts`).
  Step 33: a call taking one multi-value call's results whole (`isTupleOperandCall`) inlines
  too: corpus -Oz 800,981 (−12), -O3 −13; the six unchanged.
- **Behaviour, output change (step 34):** new pass DuplicateFunctionElimination
  (`--duplicate-function-elimination`, every level, first and after inlining). Corpus -Oz
  800,981 → 800,091 (−890), six -Oz 136,851 → 136,730, -O2 139,050 → 138,925; speed unchanged
  (`duplicate_function_elimination.test.ts`).
- **Behaviour, output change (step 35):** RemoveUnusedModuleElements removes a closed table no
  live instruction names, with its active segments and the functions only they held
  (`_unusedTables`: segments that cannot trap, tables at the end only; not when that renumbers
  a segment an instruction names — spec `table_init.11`, found by the gate; nor while a
  `ref.func` names a function only those segments declare — spec `type-equivalence.7`). Corpus
  -Oz 800,091 → 799,941 (−150); the six unchanged (`rume_closed_tables.test.ts`).
- **Behaviour, output change (step 36):** new pass Directize (`--directize`; before each
  Inlining round, and last at -O1 and up). Corpus -Oz 799,941 → 799,700 (−241), -O3 −360; the six
  unchanged (`directize.test.ts`; `dead_function_removal`'s slot made non-constant).
- **Behaviour, output change (step 37):** new pass MergeBlocks (`--merge-blocks`, -O2 and up,
  after CodeFolding and after RemoveUnusedNames). Corpus -Oz 799,700 → 798,343 (−1,357), six -Oz
  136,730 → 136,646, -O2 138,925 → 138,855; speed unchanged; optimizer +1–4%
  (`merge_blocks.test.ts`).
- **Behaviour, output change (step 38):** RemoveUnusedBrs makes a `br_table` statement of
  none, one, or (shrinking, 13+ entries) first-and-last entries besides its default plain branches
  (`_expandSwitches`, upstream's `optimizeSwitch`). Corpus -Oz 798,343 → 798,265 (−78); the six
  unchanged (`remove_unused_brs_tables.test.ts`).
- **Behaviour, output change (step 39):** RemoveUnusedBrs's flowing-value rule (Case 1b) takes a
  `br` with several values too. Corpus -Oz 798,265 → 798,248 (−17); the six unchanged
  (`remove_unused_brs_flowing.test.ts`).
- **Behaviour, output change (step 40):** SSANoMerge numbers its new locals in the sets'
  post-order (`_postOrder`), as upstream's `FindAll`. Corpus -Oz 798,248 → 798,148 (−100), six
  -Oz 136,646 → 136,622; speed and optimizer time unchanged (`ssa_nomerge.test.ts`).
- **Behaviour, output change (step 41):** RemoveUnusedBrs ports `optimizeLoop` (`_optimizeLoop`;
  only past an arm that ENDS in a branch out, not a lone `br`) and sweeps again while it fires
  (`_again`, up to 8). Corpus -Oz 798,148 → 798,112 (−36), six -Oz 136,622 → 136,617, -O2
  138,855 → 138,850; speed and optimizer time unchanged (`remove_unused_brs_tables.test.ts`).
- **Behaviour, output change (step 42):** new pass ReorderLocals (`--reorder-locals`, after both
  CoalesceLocals at -O2 and up; at -O1 once, as upstream: −1,717): use count, first use (post-order), then grouped by type (upstream's
  writer's layout; ours merges only neighbours). Corpus -Oz 798,112 → 797,212 (−900), six -Oz
  136,617 → 136,543, -O2 138,850 → 138,790 (`reorder_locals.test.ts`).
- **Behaviour, output change (step 43):** MergeBlocks merges a loop's tail (`_loopTail`, upstream's
  loop-tail merge): six -Oz 136,543 → 136,541, -O2 138,790 → 138,788; the corpus unchanged
  (`merge_blocks.test.ts`).
- **Behaviour, output change (step 44):** RemoveUnusedBrs drops a dead `unreachable` after a loop
  that never falls through (`_deadUnreachable`). Six -Oz 136,541 → 136,519, -O2 138,788 → 138,766;
  the corpus unchanged (`remove_unused_brs_tables.test.ts`).
- **Behaviour, output change (-Oz rounds, owner 12-11 "run 3 times minimum"):** `wasm-opt` -Oz
  (default passes, shrink 2) = `optimizeToConvergence`, min = max = 3 (`OZ_ROUNDS`; owner: no 0.1% after), each
  round on the last round's bytes read back (`--converge` too; minify map carried). The API's
  `optimize()` and binaryen-compat's: 3 rounds IN PLACE (`optimizeRoundsInPlace`, owner 12-11;
  six 136,378, corpus 797,038: read-back's last 32 / 111 bytes not reached). `ConvergeOptions.minRounds`,
  `ConvergeResult.module` NEW. Six -Oz 136,519 → 136,346, corpus 797,212 → 796,927; speed same;
  -Oz time ×2.45 (`oz_rounds.test.ts`). The size ratchet measures -Oz the same way.
- **Behaviour, output change (structural keys):** `ir/structural-json.ts` (sorted fields) in 7
  passes; LocalCSE kept on plain JSON (its fix cost zig-debug fn 47 42 bytes later on; follow-up).
- **Behaviour, output change (-O4, owner 12-11 "add the -O4 cli option to match upstream"):**
  after each SSANoMerge, Flatten + SimplifyLocalsNoTeeNoStructure (NEW pass, upstream's notee-
  nostructure) + LocalCSE, as upstream 134. -O4 was -O3. Corpus -O4 804,167 (-O3 797,805), six
  +1,292 over -O3; speed same; time ×1.3; valid (`o4.test.ts`; optimize-corpus checks -O4 now).
  -O4's Flatten skips a function with try_table / br_on / catch_ref (`canFlatten`); upstream crashes.
- **Behaviour, output change (step 45):** SimplifyLocals' equivalent locals (upstream's late
  EquivalentOptimizer); six -Oz −42, -O2 −52, corpus −168, -O4 −1,633
  (`simplify_locals_equivalent.test.ts`).
- **Behaviour, output change (step 46):** LocalCSE keys by structure; ConstraintAnalysis's tee
  fact (`if (local.tee L cmp)`: cmp, and L==1 / L==0); in place -Oz six −6, corpus −108, six
  -O2 −7 (`local_cse_tee_condition.test.ts`).
- **Behaviour, output change (step 47):** RemoveUnusedBrs' `optimizeLoop` on a loop whose body is one
  named block, and its `br_if` out of that block made an `if`; 0 bytes on the six and corpus
  (`remove_unused_brs_loop_block.test.ts`).
- **Behaviour, output change (step 48):** CodeFolding folds `return_call` tails, and a `try` stops only
  what may throw (upstream's `canMove`); corpus −2 (`code_folding_upstream_rest.test.ts`).
- **Behaviour, output change (step 49):** MemoryPacking splits segments as upstream does where the
  image packing refuses (passive segments, segment instructions), keeping every trap (MP1); 0 bytes
  (`memory_packing_segments.test.ts`).
- **Behaviour, output change (step 50):** SimplifyGlobals and SimplifyGlobalsOptimizing, ported, run
  at -O1 and up after the shrink Vacuum; corpus -Oz −220, six 0 (`simplify_globals.test.ts`).
- **Behaviour, output change (step 51):** MergeBlocks' rest, as upstream's; six -Oz −24, -O2 −46,
  corpus −135 (`merge_blocks_upstream_rest.test.ts`).
- **Behaviour, output change (step 52):** SimplifyLocals' `if` results (both forms) and RUB's
  `optimizeSetIf`; six -Oz −11, corpus -Oz +3, corpus -O4 −2,787 (`simplify_locals_if_return.test.ts`).
- **Behaviour, output change (step 53):** SimplifyLocals sinks values holding control flow, as
  upstream's; new pass SimplifyLocalsNoStructure (not scheduled); six -Oz −93, -O2 −121, corpus
  -Oz −1,509 (`simplify_locals_structured_values.test.ts`).
- **Output change (step 54, owner):** SimplifyLocalsNoStructure scheduled at upstream's slot, -O2+;
  six -Oz −13, -O2 +77, corpus -Oz −516.
- **Fix (step 54):** Flatten's value `br_table` shared one value object among its targets' sets;
  at -O4 NS sank a call into it (spec left-to-right ran it twice; `flatten_switch_values_unshared`).
- **Output change (step 55, owner: -O4):** CoalesceLocals numbers values as upstream's (a tee
  copy, equal constants, a zero beside a default merge); six -O4 −1,684 back, −469 under binaryen;
  six -Oz −398, -O2 −170, corpus -Oz −510 (`coalesce_value_numbering.test.ts`).
- **Behaviour (wasm-opt CLI as upstream 134, owner 12-11):** -O flags are steps among named passes
  at their own levels (`passes` takes `-O1`…`-Oz`); -ol/-s levels only; --skip-pass; binaryen
  feature flags (input validation); `--x=v`; KEY@VALUE; --dae alias; unknown short + upstream-only
  options refused (`wasm_opt_upstream_flags.test.ts`). API additive: passesToSkip, features,
  resolvePassName, addDefaultOptimizationPasses(levels), ParsedArgs.quiet.
  Six -O2 138,766 → 138,743.
- **Behaviour fix (text reader):** an implicit function type is reused only from a final type
  with no supertype (`makeTypeInterner`); it reused an open `(sub (func))`. Found when wasm-tools
  1.264 fixed the same choice (gate step `wat2wasm`, type-subtyping.wast 15 and 16). Through
  4.2.0 (`implicit_type_final.test.ts`).
- **Repo only:** the size baseline is against binaryen 134 (was 133; owner 2026-12-08); WSL has
  binaryen 134.a and wasm-tools 1.264.0 since the same day (platforms.md), and the ratchet compares
  the release number (`binaryenRelease`): the Linux build prints `wasm-opt version 134`, untagged.
- **Repo only:** `scripts/gap/`, the open-work 31 measurement scripts (passrank, passfn, six,
  emit, speed, fnwat); `opt-size.ts` exports its feature list.

**Shipped in 4.2.0** (CHANGELOG § 4.2.0; kept here until the next release): the fixes batch,
reviewed in 11 rounds (the last with no items), gated on win-x64 and linux-x64. The API surface
gained `ExprVisitor`'s `dispatchNode`, `level` and `visitList` (`./ir`, hence the minor); what a
user sees:
- **CLI output:** a failed stdout write is one line and exit 1 on Bun, Node and Deno (EPIPE,
  ENOSPC); a closed stdout is detected on Bun/Linux only (Node and Deno reopen it as /dev/null,
  which no process can tell from a deliberate discard); `wat2wasm -o -` writes stdout, as wabt
  1.0.41 does (it wrote a file named `-`); every stdout status line and stderr message is escaped
  (`cliInfo`, `cliError`), one line where it is one message, at most 1,000 characters.
- **Output paths:** a FIFO with no reader is refused at once (it hung); on Windows a namespace
  allow-list (`\\?\X:\`, `\\?\UNC\`, `\\.\X:\`, a one-name `\\.\NAME`; everything else refused);
  no device reached through a `\\.\` path with a device name among its names, a UNC path's last
  name or a directory named `nul`; `\\?\` paths with `/`, `.`, `..`, empty segments or `:` refused.
- **Nesting (MAX_NESTING_DEPTH 256):** the unit is exact (regions are lists, so 129–256 nested
  loops/ifs/trys now read); every public entry and the WAT pre-scan refuse past it; the
  optimizer never builds past it (Inlining, SimplifyLocals' sink, the stack form,
  RemoveUnusedBrs' br_if merge stop short; the runner re-checks after each pass).
- **Resource bounds** (README "Limits on untrusted input", a row each): PrecomputePropagate's
  state and worklist, the LocalGraph (counts, word and work budgets), SSANoMerge past 20,000
  locals, SimplifyLocals' waiting sets, CoalesceLocals' liveness, Inlining's callee lookup;
  diagnostics bounded (100 printed, windows and parts cut).
- **Fixed:** `struct.new_desc` with a null descriptor kept as trapping; `ref.get_desc` typed as the
  engine types it; `printable` escapes U+061C, the tag block and lone surrogates.
- **Repo only:** gate steps `wat2wasm` (against real wabt) and the spec's own expected values;
  the optimizer checked at every level with import calls logged and floats by bits; a size
  ratchet against binaryen 133 (corpus -Oz 810,806, +0.101%); a failed gate step keeps its log.

**Repo-only since 2.2.0 (nothing in either package; no release-note line):** the benchmark
modules rebuilt with no machine path (open-work 44, the optimizer's six baseline moved —
[optimizer.md](optimizer.md) § "State 2026-10-26"); the upstream reference clones moved into the
repo's gitignored `upstream/` ([project.md](project.md) § "The predecessors' local checkouts");
the second history purge (open-work 46, [publishing.md](publishing.md) § "The second purge");
no installed Deno needed to develop or release (open-work 51, [bun-migration.md](bun-migration.md)
§ "B8", 2026-10-28: Deno from npm, `bun x deno@2.9.6`).

**Folded away** under the cleanup policy ([INDEX.md](INDEX.md)): every entry this file held since
1.5.4 shipped — in **1.6.0** (One front end, `./binary` and `./encoder` removed, the IR record
changes, the post-M8 and Q1–Q8 fixes, S7), **1.6.1** (the CLI from JSR), **1.7.0** (`./interop`
removed, wasmtk's items 1–5 with custom descriptors, `--converge`, the minify passes, Flatten
complete), **1.7.1** (u64 limits and the 1-byte-page cap), **1.7.2** (`wasm2wat` text as upstream /
wasm-tools: N10, W18, M2a; `array.new_default` defaultability) or **1.8.0** (diagnostics DG1–DG6,
the `wat2wasm` CLI validating by default, the reader stopping at its first error, Q10–Q13,
`LowerCustomPageSizes` with its `#pagesize=` exports, `wasm-opt` validating its input) or **1.8.1**
(wasmtk's § 20: L3 trap kind, L4 placeholder, C7 `getFunctionInfo` shape) or **1.9.0** (the
interpreter and its tools, `./definitions`, the optimizer within 2%) or **1.10.0** (`wasm-bundle`,
`(@reloc data)`, the `.wit` beside the bundle) or **1.11.0** (`./ir`, browser-loadable exports,
the enums as const objects, `Opcode` as the 582 instructions, the reserved-SIMD reader fix, the
Asyncify fix for TinyGo 0.43, the Bun toolchain) or **1.12.0** (the deprecated subpaths and type
names removed) or **1.12.1** (Asyncify restores a paused call's operands) or **1.13.0** (the code
lens C1–C17 — `wasmValidate`'s `result`, the reader's malformed heap types and runaway counts,
five more refusals, two where upstream wabt accepts; open-work 30 and 31 steps 1–15, the
optimizer within 0.7% of upstream -Oz on real compiler output and below it at -O2; the passes
`MergeLocals`, `PrecomputePropagate`, `MergeSimilarFunctions`; `Module.optimizeStack`; the
CodeFolding crash shipped 1.11.0 – 1.12.1; the browser recipe) or **1.13.1** (the repository moved
to `synapticforge1/binaryang`; docs only) or **1.13.2** (the README for both registries; on JSR
without provenance, its publish failed after the upload) or **1.13.3** (1.13.2 again, with
provenance on JSR and, the first workflow publish there, on npm) or **1.14.0** (`Memory64Lowering`
with table64 in the same pass, sound above 2^32 where upstream's wraps; the README's "Making a
module run on Safari and Bun"; the multi-memory limit corrected to 100) or **1.15.0** (`SSANoMerge`
first at -O3 / -Os / -Oz; the note that the history was rewritten, letter H19) or **1.16.0**
(`wasm-opt --target portable` and D4; `WideArithmeticLowering`, `RelaxedSimdLowering`; the README's
Breaking Changes table and Safari corrections; Binaryen attribution; the compatibility gate's
first release) or **1.16.1** (no package change: the release tooling checked on a real bump) or
**1.17.0** (every command's `--help`; `--memcpy-to-bulk-memory`; `saturating-float-to-int`, the old
spelling deprecated, D2 1.1.0; multi-value off enforced; the relaxed-SIMD cost in the README) or
**2.0.0** (BREAKING: `sat-float-to-int` removed with `cliAliases`, D2 2.0.0; the interpreter runs
shared memory and atomics) or **2.1.0** (every module with a function table valid under the
default features; `return_call_ref` under function references, D1 1.0.1; two validator feature
checks; D2 `requires` and `presets`, 2.1.0; tail calls portable, D4 1.1.0) or **2.2.0** (the
reference-type rule as wasm-tools has it; four validator gaps; D2 `typeRules` / `encodingRules`,
2.2.0) or **2.2.1** (`wasm-strip` copies the sections it keeps, as upstream; a partial strip of
a relocatable or DWARF module had left stale offsets) or **2.2.2** (the legacy `delegate`
checked; type-mismatch messages as upstream wabt's; the npm 12 install note) or **3.0.0** and **3.0.1**
(above, until 3.0.2 ships). The public summary of each is
`CHANGELOG.md` § that version; the full notes as gathered, BREAKING items field by field:
`git show 3bd64ece7:cmem/unreleased.md` (to 1.7.0), this file at `706dac230` (1.7.1 → 1.7.2), at
`575edc0fb` (1.8.0), at `a547a9533` (1.8.1), at `b536bc2be` (1.9.0), at `48586b485` (1.10.0), at
`fd5e96acf` (1.11.0), at `a86765385` (1.12.0), at `926d3e4e3` (1.12.1), at `9d065cf17`
(1.13.0), at `09e0c7d9d` (1.13.1), at `b86b1b66a` (1.13.2), at `5d812889a` (1.13.3), and at
`99c60dee0` (1.14.0), at `bc97aa573` (1.15.0), at `d81463f32` (1.16.0), at `e19525bb0`
(1.17.0), at `0ee193d95` (2.0.0), at `e3af69711` (2.1.0), at `7e1e272e8` (2.2.0), at `59ba8fde2` (2.2.1),
at `88a0e7c6f` (2.2.2), and at `1222e78d5` (3.0.0).

## How to use this file

Add an entry when a change on `main` is one a release note must carry — say which kind:

- ⚠️ **BREAKING** — a removed or renamed export, a changed IR field, a changed default. Under the
  workspace's SemVer rule a break is a MAJOR; the level is the OWNER's call (1.12.0 removed the
  deprecated subpaths as a minor, the owner's choice). `bun run bump minor` / `major` set it
  ([publishing.md](publishing.md) § "Version rule — sub-version capped at 9", now retired).
- **Behaviour** — output bytes move, or an input is accepted / refused that was not.
- **Silent fix** — was wrong without saying so; say what a user may have shipped.
- **NEW** — an export, a pass, a CLI flag.

⚠️ **wasmtk pins binaryang EXACTLY** and wants each release to say which of their reported items it
contains ([handoffs.md](handoffs.md)).

## Since 4.2.0

Nothing yet. `tests/accepted-changes.json` lists 1 entry since 4.2.0 (v4.1.2's
security_round2 test expecting a line break kept in a diagnostic; 5705f48b7 escapes it); it is
dropped at the next release.
