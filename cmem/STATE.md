# STATE: binaryang

Updated: 2026-12-16, win-x64: item 63 step 62 (reorder-globals); 61 regated at 29d1e2536: 31/32, lts EBUSY (a Windows lock on the CLI rename), lts alone passes; 62 at bc85ddbba 30/32 (C9 spread), fixed; 62 pending

## Version
- Released: **4.2.0 on 2026-11-25** (JSR and npm, provenance on both; release.md § 4.2.0);
  publish.yml run 45712317393 green in every job, first attempt
- 4.1.2 on 2026-11-20, run 44782414500 green in every job, first attempt
- 4.1.1 on 2026-11-19 (release.md § 4.1.1), run 44639032099 green on the owner's re-run; 4.1.0 the same day, run 44621909375 green in every job
- Unreleased on main: nothing; on the branch: 4 changes (unreleased.md, CHANGELOG § Unreleased)
- Working branch: `fix/defects-gaps`, pushed 2026-12-07 (twice; the second carries open-work
  60's scope and tools and the RemoveUnusedBrs fix), not merged; gate 32 / 32 on win-x64
- Item 31 branch: `opt/below-upstream` (from `fix/defects-gaps` 3e69684a2; owner 2026-12-07),
  local only, merged AFTER 4.3.0; steps 17–46 (corpus and six -Oz below upstream, now binaryen 134), `scripts/gap/`

## Now
- 2026-11-30: open-work 52 (landing blocks), a CFG `br_on_*` edge defect found with it,
  50 / CL7, CL8; nesting stages 1–4, the traced tail too (hardening.md); see open-work
- Bun runs with memory64 on; the Bun known-differences list is EMPTY; no test skips anywhere
- H39 is merged and reviewed (`src/host.ts`, its gate, `--self-check`; `-o NUL` on Deno fixed)
- H38 is done in all seven steps (4–6 on 2026-11-20); `check-cmem`: all limits hold
- H49 (2026-12-11): THIRD-PARTY-NOTICES.md for committed test modules; all non-src .ts headed and audited (licensing.md)
- H43 (Tooling rule 15) recorded: working-rules (scratch bounded, "commit" empties it), review-process

## Review
- Last: the 4.2.0 release notes and accept list, 6 rounds (round 6 no findings), COMPLETE at
  36e6141c8 (`review:record`); before it the fixes batch, 11 rounds, the last with no items
- Platforms passed at 36e6141c8: win-x64 (gate 32/32, 7,189 Bun tests; gate --release 34/34 at
  the bump), linux-x64 (fresh WSL clone: every step incl. spec, wat2wasm, size ratchet,
  --self-check); pending: four

## Next
1. C67 (answered 2026-12-04): merge and release this branch (owner agreed 2026-12-04: a minor,
   4.3.0, after the nesting work in 2; not yet said "merge to main" / "release"), then the section spec, then a
   letter to wasmrt with the tag (open-work 56); CHANGELOG marks output changes (working-rules)
2. Item 31 FIRST (owner, 2026-12-07): steps 17–46, -Oz 3 rounds, -O4, wasm-opt CLI as upstream; corpus 796,759, six -Oz 136,304;
   gaps vs 134 closed: inlining (488 → 20), DFE, RUME, directize; 37 MergeBlocks (owner: "yes",
   prototyped first); 38–39 RUB, 40 SSA numbering, 41 RUB loops, 42 ReorderLocals, 43 loop tail, 44 dead unreachable, 45 equivalent locals, 46 LocalCSE keys + tee fact; 47–51 the "Not built" ports
3. Nesting: PAUSED 2026-12-07 (owner), scoped as open-work 60 — the gated optimizer (option 1
   where optimal, option 2 a depth gate), then re-measure and the limit; start at its A1
4. Item 63 (owner 12-16): group 1 in 4.3.0 (ported here, then onto fix/defects-gaps), groups 2–3 next. Letters: H37 + reflog drafted (handoffs.md); C59, H12, H19 wait; "Tested on" before 4.3.0

## Pushed
- `fix/defects-gaps` (letter H44: its own branch, read back each time): 2026-11-30 five pushes
  to 12a91d4a0; 2026-12-07 (owner: "push") to ef95f8f0a, then to this record's commit. `main` unchanged, 72fcae3e0.
- 2026-11-27: 58 merged local branches deleted (working-rules § Git), none unmerged; `main` at
  ff1178746 (the 4.2.0 record, run 46089585871 green); `fixes-batch-before-trailers` deleted.
- 2026-11-25: tag `v4.2.0` at 3d7046355 (read back); `release/4.2.0`, `accept-4.2.0` kept.
- 2026-11-19: rulesets read back — `main` (27683565: the default branch; deletion, force push)
  and a TAG ruleset (27687370, `refs/tags/v*`: deletion, force push, update; creation allowed,
  so CI tags). A history purge needs both switched off for it.

## Waiting on owner
- Note on issue #1 that the fixes shipped in 4.1.1 (closed already)
- Post the binaryen issue: OnceReduction nops a redundant return_call (owner: report it; draft cmem/local/)

## Read next
- design-decisions.md: Bun runs with memory64 on; engine limits; no skips
- release.md § 4.2.0: how this release went
