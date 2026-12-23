# STATE: binaryang

Updated: 2026-12-23, win-x64: Bun 1.5.0 is every pin and the floor (gate 32/32 at c0f5f965f); item 60 done; 4.3.0 in its release review, round 5, one agent type at a time

## Version
- Released: **4.2.0 on 2026-11-25** (JSR and npm, provenance on both; release.md § 4.2.0);
  publish.yml run 45712317393 green in every job, first attempt
- 4.1.2 on 2026-11-20, 4.1.1 and 4.1.0 on 2026-11-19: release.md
- Unreleased on main: nothing; on the branch: 4.3.0's, review next (unreleased.md, CHANGELOG § Unreleased)
- Working branch, the only one: `fix/defects-gaps` (pushed 2026-12-22 to 03bfdff3c). Owner
  12-17: `opt/below-upstream` (item 31, steps 17–68) merged into it, so 4.3.0 ships it (its label deleted 2026-12-22, owner)

## Now
- 2026-11-30: open-work 52 (landing blocks), a CFG `br_on_*` edge defect found with it,
  50 / CL7, CL8; nesting stages 1–4, the traced tail too (hardening.md); see open-work
- 2026-12-16: owner posted binaryen#9540 (OnceReduction nops a redundant return_call; ours keeps it; optimizer.md 63)
- Bun runs with memory64 on; the Bun known-differences list is EMPTY; no test skips anywhere
- 2026-12-22: `bun lint` (bunfig.toml) replaced Biome, 30 findings settled (bun-migration-tooling.md)
- H39 is merged and reviewed (`src/host.ts`, its gate, `--self-check`; `-o NUL` on Deno fixed)
- H49 (2026-12-11): THIRD-PARTY-NOTICES.md for committed test modules; all non-src .ts headed and audited (licensing.md)
- H43 (Tooling rule 15) recorded: working-rules (scratch bounded, "commit" empties it), review-process

## Review
- Last: the 4.2.0 release notes and accept list, 6 rounds (round 6 no findings), COMPLETE at
  36e6141c8 (`review:record`); before it the fixes batch, 11 rounds, the last with no items
- Platforms passed at 36e6141c8: win-x64 (gate 32/32, 7,189 Bun tests; gate --release 34/34 at
  the bump), linux-x64 (fresh WSL clone: every step incl. spec, wat2wasm, size ratchet,
  --self-check); pending: four
- 4.3.0: first review since 2026-12-22 (review-issues.md): basic and hardening done, every finding fixed (hardening-growth.md)
- 2026-12-23: result fidelity in the gate (owner; `bun run fidelity`, testing.md); licensing, security, privacy done; fix re-reviews
  1–4 fixed (d1fc283e8). Round 5, ONE AGENT TYPE AT A TIME (owner; review-process.md): reader / parser runs 1–8 found 4, 2, 8, 7, 1, 3, 3, 3
  low (two from my fixes, the rest in 4.2.0 too), all fixed (review_round5.test.ts). PAUSED here 12-23: run 9 next, on HEAD; then the optimizer agent again (its 2 low: fixed, b85bb0766). When both are
  clean: full checks once, the gate on Windows and Linux, `review:record`. No letter to wasmtk: the owner tells them

## Next
1. C67: merge and release this branch as 4.3.0 after the nesting work (owner 12-04; not yet "merge to main" / "release"),
   then the section spec, then a letter to wasmrt with the tag (open-work 56); CHANGELOG marks output changes (working-rules)
2. Item 31 FIRST (owner, 2026-12-07): steps 17–46, -Oz 3 rounds, -O4, wasm-opt CLI as upstream; now: corpus -Oz 793,072, six -Oz 135,477, six -O2 137,940;
   gaps vs 134 closed: inlining (488 → 20), DFE, RUME, directize; 37 MergeBlocks (owner: "yes",
   prototyped first); 38–39 RUB, 40 SSA numbering, 41 RUB loops, 42 ReorderLocals, 43 loop tail, 44 dead unreachable, 45 equivalent locals, 46 LocalCSE keys + tee fact; 47–51 the "Not built" ports
3. Nesting, open-work 60: RESUMED (owner 12-17): next after step 68, before 4.3.0. The gated optimizer
   (option 1 where optimal), ✅ A–D done 12-22, gate 32/32 at c0f5f965f; 256 stands for every pass (owner)
4. Item 63 (owner 12-16): group 1 done (opt's copy kept at the 12-17 merge; DAE guard 290bc83ba); 2–3 next release. Letters: H37, reflog; ours open: C73; H12 waits; 55, 59 ("Tested on") done
5. After 4.3.0 is officially published (owner 12-18): npm only; remove every Deno tie (design-decisions.md § npm only); `bun fmt` replaces dprint

## Pushed
- `fix/defects-gaps` (letter H44: its own branch, read back each time): 2026-11-30 five pushes
  to 12a91d4a0; 2026-12-07 (owner: "push") to 3e69684a2; 2026-12-18 to fd982534a;
  2026-12-22 (owner: "yes") to 03bfdff3c, a fast-forward; every commit after it is LOCAL. `main` unchanged, 72fcae3e0.
- 2026-11-27: 58 merged local branches deleted (working-rules § Git); `main` at ff1178746 (the 4.2.0 record); tag `v4.2.0` at 3d7046355; `release/4.2.0`, `accept-4.2.0` kept.
- 2026-11-19: rulesets read back — `main` (27683565: the default branch; deletion, force push)
  and a TAG ruleset (27687370, `refs/tags/v*`: deletion, force push, update; creation allowed,
  so CI tags). A history purge needs both switched off for it.

## Waiting on owner
- Nothing open. (Issue #1: posted and closed, owner 2026-12-22; release.md § 4.1.1)

## Read next
- design-decisions.md: Bun runs with memory64 on; engine limits; no skips. release.md § 4.2.0: how this release went
