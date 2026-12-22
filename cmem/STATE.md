# STATE: binaryang

Updated: 2026-12-22, win-x64: Bun 1.5.0 is every pin and the floor (gate 32/32 at edef97058); `bun lint` replaced Biome; letter C73 filed; item 60 B2, B2b, B2c done

## Version
- Released: **4.2.0 on 2026-11-25** (JSR and npm, provenance on both; release.md § 4.2.0);
  publish.yml run 45712317393 green in every job, first attempt
- 4.1.2 on 2026-11-20, run 44782414500 green in every job, first attempt
- 4.1.1 on 2026-11-19 (release.md § 4.1.1), run 44639032099 green on the owner's re-run; 4.1.0 the same day, run 44621909375 green in every job
- Unreleased on main: nothing; on the branch: 4 changes (unreleased.md, CHANGELOG § Unreleased)
- Working branch, the only one: `fix/defects-gaps` (pushed 2026-12-18, all of it). Owner
  12-17: `opt/below-upstream` (item 31, steps 17–68) merged into it, so 4.3.0 ships it; item 60 here

## Now
- 2026-11-30: open-work 52 (landing blocks), a CFG `br_on_*` edge defect found with it,
  50 / CL7, CL8; nesting stages 1–4, the traced tail too (hardening.md); see open-work
- 2026-12-16: owner posted binaryen#9540 (OnceReduction nops a redundant return_call; ours keeps it; optimizer.md 63)
- Bun runs with memory64 on; the Bun known-differences list is EMPTY; no test skips anywhere
- 2026-12-22: `bun lint` (bunfig.toml) replaced Biome, 30 findings settled (bun-migration-tooling.md); local, not pushed
- H39 is merged and reviewed (`src/host.ts`, its gate, `--self-check`; `-o NUL` on Deno fixed)
- H49 (2026-12-11): THIRD-PARTY-NOTICES.md for committed test modules; all non-src .ts headed and audited (licensing.md)
- H43 (Tooling rule 15) recorded: working-rules (scratch bounded, "commit" empties it), review-process

## Review
- Last: the 4.2.0 release notes and accept list, 6 rounds (round 6 no findings), COMPLETE at
  36e6141c8 (`review:record`); before it the fixes batch, 11 rounds, the last with no items
- Platforms passed at 36e6141c8: win-x64 (gate 32/32, 7,189 Bun tests; gate --release 34/34 at
  the bump), linux-x64 (fresh WSL clone: every step incl. spec, wat2wasm, size ratchet,
  --self-check); pending: four

## Next
1. C67: merge and release this branch as 4.3.0 after the nesting work (owner 12-04; not yet "merge to main" / "release"),
   then the section spec, then a letter to wasmrt with the tag (open-work 56); CHANGELOG marks output changes (working-rules)
2. Item 31 FIRST (owner, 2026-12-07): steps 17–46, -Oz 3 rounds, -O4, wasm-opt CLI as upstream; corpus 796,759, six -Oz 136,304;
   gaps vs 134 closed: inlining (488 → 20), DFE, RUME, directize; 37 MergeBlocks (owner: "yes",
   prototyped first); 38–39 RUB, 40 SSA numbering, 41 RUB loops, 42 ReorderLocals, 43 loop tail, 44 dead unreachable, 45 equivalent locals, 46 LocalCSE keys + tee fact; 47–51 the "Not built" ports
3. Nesting, open-work 60: RESUMED (owner 12-17): next after step 68, before 4.3.0. The gated optimizer
   (option 1 where optimal, option 2 a depth gate), then re-measure and the limit; A1 -O2 done (5 fixes); -Oz: 3 fixed (MSF, RUB, CA); gated 32/32; B2–B2c done 12-22 (not gated yet); next C, D
4. Item 63 (owner 12-16): group 1 done (opt's copy kept at the 12-17 merge; DAE guard 290bc83ba); 2–3 next release. Letters: H37, reflog; ours open: C73; C59, H12, H19 wait; "Tested on" before 4.3.0
5. After 4.3.0 is officially published (owner 12-18): npm only; remove every Deno tie (design-decisions.md § npm only); `bun fmt` replaces dprint

## Pushed
- `fix/defects-gaps` (letter H44: its own branch, read back each time): 2026-11-30 five pushes
  to 12a91d4a0; 2026-12-07 (owner: "push") to 3e69684a2; 2026-12-18 (owner: "push") to this record's
  commit, a fast-forward (the 12-17 merge, item 60). `main` unchanged, 72fcae3e0.
- 2026-11-27: 58 merged local branches deleted (working-rules § Git), none unmerged; `main` at
  ff1178746 (the 4.2.0 record, run 46089585871 green); `fixes-batch-before-trailers` deleted.
- 2026-11-25: tag `v4.2.0` at 3d7046355 (read back); `release/4.2.0`, `accept-4.2.0` kept.
- 2026-11-19: rulesets read back — `main` (27683565: the default branch; deletion, force push)
  and a TAG ruleset (27687370, `refs/tags/v*`: deletion, force push, update; creation allowed,
  so CI tags). A history purge needs both switched off for it.

## Waiting on owner
- Note on issue #1 that the fixes shipped in 4.1.1 (closed already)
- Delete the merged `opt/below-upstream` label (all in `fix/defects-gaps` since ca30f5015; check `--merged`)

## Read next
- design-decisions.md: Bun runs with memory64 on; engine limits; no skips
- release.md § 4.2.0: how this release went
