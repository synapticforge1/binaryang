# Handoffs — correspondence with the sibling repositories

> Summary: the convention for coordinating with the sibling repositories, and the lessons the
> correspondence paid for. No letter is open; three drafts wait for the owner to send (§ "Drafts
> for the owner to send"); every sent, answered or closed letter is in
> [archive/handoffs-to-4.1.1.md](archive/handoffs-to-4.1.1.md). Last verified 2026-12-22.

**The convention, and it is live:** nothing is ever written into a sibling repository from this one
— not `../binaryen-ts/`, `../wabt-ts/` or `../wasmtk/`. A change another repo owns is drafted here
and handed to the owner to send; the fix lands in the repo that owns the file. binaryen-ts kept that
boundary when it drafted handoffs to wabt-ts instead of editing their tree, and wabt-ts kept it in
return. During a merge the habit of respecting repo boundaries is the first thing to erode and the
last thing anyone notices eroding. New drafts go at the end of this file.

§ The log (§ 1–27, the table; § 3, § 4, § 9, § 10 are its rows): moved to [archive/handoffs-to-4.1.1.md](archive/handoffs-to-4.1.1.md)

§ 26, § 27, § 41, § 43 (and every other "### § N" letter heading, § 15–47): moved to [archive/handoffs-to-4.1.1.md](archive/handoffs-to-4.1.1.md)

## Lessons the correspondence paid for

The ones that became general rules live in [best-practices.md](best-practices.md): hand over the
check, not the conclusion; record a negative as a conditional with a trigger; build the thing before
pricing it; results get attributed to the property in view. These are the ones found only here:

- **A skip is not a failure, so nothing makes it re-announce itself** (§ 4). wasmtk kept a fixed gap
  in our column for a week because the skip that recorded it never fired again.
- **"Contains the instruction" and "is blocked by the instruction" are different claims** (§ 5). A
  grep nearly moved an unfixed file into our backlog; the question is which layer actually binds.
- **Neither side reaches the right ranking alone** (§ 6): they could count the file and not prove
  the gate; we could prove the gate and not see the file; on effort it inverted again.
- **Scratch-level observations do not belong in a cross-repo message** (§ 8): a note about our own
  shell command read, on their side, as a claim about their code, and cost them an investigation.
- **Liveness across an exception edge** (§ 3): `try_table`'s catch targets must be pushed around the
  body walk exactly as legacy `try`'s handlers are, because a throw can happen anywhere in the body
  — the shape differs, the liveness requirement does not.
- **`.gitattributes` goes wildcard-first** (§ 11): `* text=auto eol=lf` leads, so no file type is
  left to `core.autocrlf`; a narrow first glob leaves a hole the next time someone adds an
  extension.
- **Correct your own record before the other side plans against it** (§§ 7, 10): both corrections
  went out before the reader acted, including one that only fixed a version number.
- **A report can carry its own "do not conflate this" clause, and it earns its place** (§ 12). wasmtk
  named the case that LOOKS like their bug and is not — `(memory 0x1_0000_0000)`, 2^32, in range for
  a u64 limit — because treating it as malformed would have re-broken the wasmrt team's correction to
  `proposals/threads/memory.wast`. We turned that paragraph into a test and a mutant, so the
  distinction is now enforced rather than remembered.
- **Two verdicts, not one** (§ 12): their four `try` rows mixed malformed (parse) with invalid
  (validation). Upstream wabt parses `catch` after `catch_all` and the engine rejects it, so only
  three were parser bugs. Asking each oracle per row is what separated them.

## Drafts for the owner to send

**H37 (the final review standard), drafted 2026-12-15** — the workspace counts binaryang "all but
H37": the work was done, the answer bullet never sent. For the letter's § Answers, as one bullet:

- **binaryang, 2026-12-15:** done, all six work items, on `origin/main` (`72fcae3e0`). **(a)**
  `49a8514dc`: `cmem/review-process.md` rewritten from the standard, with the two new slots
  (§ "Licence inventory and notices", § "Outputs that can carry user facts"); the support matrix in
  `cmem/platforms.md` (amendment 1), the slot file pointing to it. **(b)** `c2fa54945`: `.gitignore`
  has `/cmem/review-issues.md`; `49a8514dc`: `scripts/check-privacy.ts` fails if it, `cmem/local/`
  or `.claude/` is tracked. **(c)** `49a8514dc`: the OPEN issues left the tracked `open-work.md` for
  `review-issues.md` § "Carried" (round 3's hardening queue C-H2 … C-H6, round 4's fidelity gates
  C-R2-1 / 2 / 5). **(d)** `49a8514dc`, hardened in `4689b9935`, `f25c62e70`, `688e7aa01`:
  `scripts/release/release-run.ts` first refuses without a completed review that covers what it
  ships. A review is agent work a script cannot run, so the script reads its recorded completion
  (`bun run review:record <commit>`, the gitignored `cmem/local/review-complete`; only the
  release files and `cmem/` may change after it), then runs `bun run gate --release`. **(e)**
  `49a8514dc`: `ci.yml` deleted; `publish.yml`'s checks job only reads the version; every gate,
  the test suites included, runs locally in `bun run gate` (`scripts/gate.ts`, 32 steps today).
  **(f)** `49a8514dc`: `cmem/working-rules.md` § "The review words", the seven words. **Open:**
  § 12's "Tested on" line is on none of 4.1.1, 4.1.2 or 4.2.0's release pages; it is added at the
  next release, 4.3.0 (binaryang open-work 59).

**The workspace's reflog question (its open-work, "binaryang, to confirm in its session"), checked
2026-12-15:** all four are superseded on `main` or a deliberate throwaway; nothing is lost when the
reflog expires. `fb01312bf` → `a682fc149` (same `GIT_*` filter, test and CHANGELOG wording);
`504047ee1` → `9f5074f2d` + `d719dee07`; `0c9372318` → `730bd40d1` (fuller; item since closed);
`371ed605d` is the planted change that proved the previous-tests gate fails ("throwaway").

**`bun lint` can replace Biome (Bun ≥ 1.5.0), drafted 2026-12-22** — a new letter, for the
workspace to file under its next free `C` number (C72 was the last on 2026-12-22):

> # `bun lint` replaces Biome: one dev dependency fewer
>
> - Status: open
> - From: binaryang
> - To: workspace; universalWasmLoader-js, S3D-ReportCompiler, LeptonPad (for zilc: a note)
>
> ## Subject
>
> Owner, 2026-12-22: "the other projects can benefit from this effort and they can also eliminate an
> added dependency in their project". Bun 1.5.0 ships a linter, `bun lint`. binaryang removed Biome
> that day (`bcc4981b3`, on `fix/defects-gaps`, not on `main` yet). This is what it took.
>
> ## Letter
>
> **Who it is for.** Your `lint` script runs `biome lint`: universalWasmLoader-js, S3D-ReportCompiler,
> LeptonPad. **zilc:** you use Biome only to format Markdown, which `bun lint` does not do. `bun fmt`
> handles Markdown, but binaryang has not compared the two; nothing is asked of you.
>
> **First, Bun 1.5.0** (tooling rule 10: your gate passes on it, then every pin and the floor move).
> Your release workflows pin 1.4.4 or 1.4.5, where `bun lint` does not exist.
>
> **Then, in this order:**
> 1. Run `bun lint --no-script <your paths>` beside Biome, before changing anything. Settle each
>    finding in the code or by a rule option, not by an ignore comment (best practice 4.23).
>    binaryang had 30 that Biome does not report, in 776 files: 28 fixed in the code, 2 by an option.
> 2. Put your rules in `bunfig.toml`, under `[lint.rules]` (S3D has the file already, for `[fmt]`).
>    binaryang's is a starting point: Bun's defaults, plus what they leave out of Biome's
>    recommended set. Drop the options that name binaryang's own code (`allowedNames = ["r"]`).
> 3. Script: `bun lint --max-warnings 0 <your paths>`, then the canary. Name the paths.
> 4. Change the canary to the new rule names (table below). Include a rule that ONLY `bunfig.toml`
>    turns on, `eqeqeq` for example, or it still passes when the file is not read. Show that it fails
>    with a rule off, and with `bunfig.toml` absent. universalWasmLoader-js has no canary; copy
>    binaryang's `scripts/check-lint-canary.ts`.
> 5. Remove `biome.json` / `biome.jsonc` and the dependency (S3D: the `bunx @biomejs/biome@…` pin).
>
> | Biome | `bun lint` | on by default |
> | ----- | ---------- | ------------- |
> | `noExplicitAny` | `@typescript-eslint/no-explicit-any` | yes |
> | `noDebugger` | `no-debugger` | yes |
> | `noVar` | `no-var` | yes |
> | `useConst` | `prefer-const` | yes |
> | `noDoubleEquals` | `eqeqeq` (`{ null = "ignore" }` allows `== null`) | no |
> | `useAwait` | `require-await` | no |
> | `noNamespace` | `@typescript-eslint/no-namespace` | yes |
> | `useAsConstAssertion` | `@typescript-eslint/prefer-as-const` | yes |
> | `noEmptyBlockStatements` | `no-empty`; function bodies: `@typescript-eslint/no-empty-function` | first only |
>
> **Traps, each measured on 1.5.0:**
> - Warnings alone exit 0, and many defaults are warnings: without `--max-warnings 0` the step passes.
> - A `lint` script in `package.json` shadows `bun lint` on the command line and in a spawned
>   process. `bun lint --no-script` is the linter; inside the script itself, `bun lint` is too.
> - It honours `.gitignore`, so a canary's temporary file must not be ignored.
> - JSON is not linted without an ESLint config; Biome linted it.
>
> **What you lose.** binaryang found no equivalent for `noShadowRestrictedNames`, `noUselessContinue`,
> `noThisInStatic`, `noUselessStringRaw`, `noDynamicNamespaceImportAccess`, `noRedundantUseStrict` and
> `noStringCaseMismatch`. Of 129 Biome rules tried on Biome's own examples, 98 are caught (50 by
> default, 48 once enabled) and most of the rest in part. If you rely on one of these seven, say so
> in your answer before you remove Biome.
>
> **The formatter is a separate decision.** This letter is about the linter only.
>
> **Asked of the workspace:** file this and track the three answers. No workspace rule names Biome as
> the linter, so none needs rewording; best practice 4.23 mentions `biome-ignore` only as an example.
>
> Read, in binaryang: `bunfig.toml`, `scripts/check-lint-canary.ts`, `package.json` (`lint`), and
> `cmem/bun-migration-tooling.md` § "Lint: `bun lint` replaces Biome".
>
> ## Answers
>
> One bullet each: done at which commit, or why it does not apply.
