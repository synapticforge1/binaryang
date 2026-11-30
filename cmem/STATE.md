# STATE: binaryang

Updated: 2026-11-30, nesting: 8 shapes, the try frames and a dozen more walks; pushed

## Version
- Released: **4.2.0 on 2026-11-25** (JSR and npm, provenance on both; release.md § 4.2.0);
  publish.yml run 45712317393 green in every job, first attempt
- 4.1.2 on 2026-11-20, run 44782414500 green in every job, first attempt
- 4.1.1 on 2026-11-19 (release.md § 4.1.1); run 44639032099 green on the owner's re-run
- 4.1.0 on 2026-11-19, run 44621909375 green in every job
- Unreleased on main: nothing; on the branch: 4 changes (unreleased.md, CHANGELOG § Unreleased)
- Working branch: `fix/defects-gaps`, pushed (see Pushed), not merged; `main` unchanged

## Now
- 2026-11-30: open-work 52 (landing blocks), a CFG `br_on_*` edge defect found with it,
  50 / CL7, CL8; nesting stages 1–4, the traced tail too (hardening.md); see open-work
- 2026-11-27: machine-only material pulled into cmem before the platform checks (hardening.md,
  `cmem/local/environment.md` § "What stays behind")
- Bun runs with memory64 on; the Bun known-differences list is EMPTY; no test skips anywhere
- H39 is merged and reviewed (`src/host.ts`, its gate, `--self-check`; `-o NUL` on Deno fixed)
- H38 is done in all seven steps (4–6 on 2026-11-20); `check-cmem`: all limits hold
- Letter H43 (Tooling rule 15) recorded: working-rules (scratch bounded, "commit" empties it,
  helper scripts TypeScript), review-process (reviewer folders, links removed first)

## Review
- Last: the 4.2.0 release notes and accept list, 6 rounds (round 6 no findings), COMPLETE at
  36e6141c8 (`review:record`); before it the fixes batch, 11 rounds, the last with no items
- Platforms passed at 36e6141c8: win-x64 (gate 32/32, 7,189 Bun tests; gate --release 34/34 at
  the bump), linux-x64 (fresh WSL clone: every step incl. spec, wat2wasm, size ratchet,
  --self-check); pending: four

## Next
1. Nesting: 8 shapes on Node 22 ≥ 9,344 but nested calls at -O2+ (running); next the browsers in
   full, then the owner's word on a limit; gate not run since the twins; open-work 55
2. Workspace: C48's "shipped in 4.2.0" bullet committed and pushed there (277b3f0, 2026-11-27,
   owner-directed); C48 stays open for wasmtk. C49's answer 71fea74. C52 answered (2c9c272,
   owner-directed): D1's names intended, the encoding the key — open-work 55 for the next release

## Pushed
- 2026-11-30: `fix/defects-gaps` pushed five times (letter H44: its own branch, read back each time):
  b40e614ea, 7d8236404 (stage 2), 60d58c969 (tail), b86518847 (twins), then the shapes; `main` unchanged at 72fcae3e0. H44 answered.
- 2026-11-27: local branches cleaned on the owner's rule (working-rules § Git): 58 merged ones
  deleted, none unmerged, so no `wip/` branch; only `main` is local. Remote branches untouched.
- 2026-11-27: `main` at ff1178746 (the 4.2.0 record, run 46089585871 green: not a release);
  the backup branch `fixes-batch-before-trailers` deleted (owner).
- 2026-11-25: `main` at 3d7046355 (`bump to v4.2.0`), tag `v4.2.0` (read back); `main` at
  5b4388137 unbumped before it (run 45709775698 green); `release/4.2.0`, `accept-4.2.0`.
- 2026-11-20: `main` at cb857e212 (`bump to v4.1.2`), tag `v4.1.2` (read back).
- 2026-11-19: rulesets read back — `main` (27683565: the default branch; deletion, force push)
  and a TAG ruleset (27687370, `refs/tags/v*`: deletion, force push, update; creation allowed,
  so CI tags). A history purge needs both switched off for it.

## Waiting on owner
- Note on issue #1 that the fixes shipped in 4.1.1 (closed already)

## Read next
- design-decisions.md: Bun runs with memory64 on; engine limits; no skips
- release.md § 4.2.0: how this release went
