// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import * as fsx from '../../test_fs.ts';
import {
  exitText,
  fetchAdvice,
  READ_ONLY_GIT,
  runRelease,
} from '../../../scripts/release/release-run.ts';
import { cannotLint } from '../../../scripts/check-lint-canary.ts';
import { RELEASE_FILES } from '../../../scripts/release/release-guard.ts';
import {
  JSR_WAIT,
  POLL_READ_TIMEOUT_MS,
  PROVENANCE_POLL,
} from '../../../scripts/release/registry.ts';
import {
  parseReviewRecord,
  readReviewRecord,
  resolveCommit,
  writeReviewRecord,
} from '../../../scripts/release/review-record.ts';
import { releaseBaseProblem } from '../../../scripts/release/version.ts';

// T13.44, then review round 1 (2026-11-13). `release_guard.test.ts` proves `releaseBlockers`
// returns the right answer; it does not prove the release ASKS. That gap is how T13.43 happened:
// two documents described a dirty-tree refusal and the script did not do it. Until 2026-11-13 this
// file read `publish.ts`'s SOURCE for the guards' positions, and removing most refusals left it
// green. Now the release is `runRelease` (scripts/release/release-run.ts) with git, the registries
// and the checks handed in, and these tests RUN every refusal: each must exit 1 and run NO git
// command that changes anything. `publish.ts` only wires in the real ones.

const PUBLISH = await fsx.readTextFile('scripts/release/publish.ts');
const GUARD = await fsx.readTextFile('scripts/release/release-guard.ts');

/** A scripted world for one release: what git, the registries and the checks answer. */
interface World {
  porcelain: string;
  branch: string;
  fetchFails: boolean;
  /** git's exit status for a failed fetch: 1 = a tag it will not clobber, 128 = offline etc. */
  fetchStatus?: number;
  containsOriginMain: boolean;
  localTag: 0 | 1 | 128;
  remoteTag: string;
  lsRemoteTagsFails: boolean;
  jsr: boolean;
  npm: 'free' | 'published' | 'burned';
  cold: boolean;
  check: boolean;
  entry: string[];
  /** The release files differ from HEAD (a bump not yet committed). */
  bumpPending: boolean;
  head: string;
  originMain: string;
  pushFails: boolean;
  /** What origin's main reads back as after the push (undefined: HEAD). */
  readBack?: string;
  /** The commit a completed review covers (null: none recorded). */
  reviewed: string | null;
  /** `reviewedCommit()` throws this message (a malformed newest review line). */
  reviewThrows?: string;
  /** `git diff --name-only <reviewed>`: the files changed since the review. */
  changedSinceReview: string;
  /** README.md's "Tested on" lines for the version. */
  tested: string[];
  /** Every gate passed. */
  gates: boolean;
}

const READY: World = {
  porcelain: ' M jsr.json\n M main.ts\n',
  branch: 'main',
  fetchFails: false,
  containsOriginMain: true,
  localTag: 1,
  remoteTag: '',
  lsRemoteTagsFails: false,
  jsr: false,
  npm: 'free',
  cold: true,
  check: true,
  entry: [],
  bumpPending: true,
  head: 'a'.repeat(40),
  originMain: 'b'.repeat(40),
  pushFails: false,
  reviewed: 'e'.repeat(40),
  changedSinceReview: 'jsr.json\nmain.ts\ncmem/release.md\n',
  tested: ['Tested on: Windows 11 (win-x64)'],
  gates: true,
};

/** Runs a release in `world`; the exit code, every git command, and what was printed. */
async function release(over: Partial<World> = {}) {
  const w: World = { ...READY, ...over };
  const calls: string[][] = [];
  const out: string[] = [];
  let committed = false;
  const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
  const fail = (status = 1) => ({ status, stdout: '', stderr: 'scripted failure' });
  const code = await runRelease({
    version: '9.9.9',
    git(args) {
      calls.push(args);
      const [sub, a1] = args;
      switch (sub) {
        case 'status':
          return ok(w.porcelain);
        case 'rev-parse':
          if (a1 === '--abbrev-ref') return ok(`${w.branch}\n`);
          if (a1 === '-q') return w.localTag === 0 ? ok('t\n') : fail(w.localTag);
          if (a1 === 'origin/main') return ok(`${w.originMain}\n`);
          return ok(`${committed ? 'c'.repeat(40) : w.head}\n`);
        case 'fetch':
          return w.fetchFails ? fail(w.fetchStatus ?? 128) : ok();
        case 'merge-base':
          return w.containsOriginMain ? ok() : fail();
        case 'ls-remote':
          if (a1 === '--tags') return w.lsRemoteTagsFails ? fail(128) : ok(w.remoteTag);
          return ok(`${w.readBack ?? (committed ? 'c'.repeat(40) : w.head)}\trefs/heads/main\n`);
        case 'diff':
          // `diff --name-only <reviewed>`: what changed since the review.
          if (a1 === '--name-only') return ok(w.changedSinceReview);
          // `diff --quiet HEAD -- files` (the bump pending) and `diff --cached --quiet` (staged).
          return w.bumpPending ? fail(1) : ok();
        case 'add':
          return ok();
        case 'commit':
          committed = true;
          return ok();
        case 'push':
          return w.pushFails ? fail() : ok();
      }
      throw new Error(`unscripted git ${args.join(' ')}`);
    },
    jsrHas: () => Promise.resolve(w.jsr),
    npmState: () => Promise.resolve(w.npm),
    coldDryRun: () => w.cold,
    typeCheck: () => w.check,
    entryProblems: () => Promise.resolve(w.entry),
    reviewedCommit: () => {
      if (w.reviewThrows !== undefined) throw new Error(w.reviewThrows);
      return w.reviewed;
    },
    testedOn: () => w.tested,
    runGates: () => w.gates,
    log: (l) => out.push(l),
    error: (l) => out.push(l),
  });
  const mutated = calls.filter((c) => !READ_ONLY_GIT.has(c[0]!)).map((c) => c[0]);
  return { code, calls, mutated, out: out.join('\n') };
}

describe('the release: every refusal runs, and changes nothing', () => {
  it('a ready tree: commits the bump, pushes main ONLY, reads it back; no tag anywhere', async () => {
    const r = await release();
    expect(r.code).toBe(0);
    expect(r.mutated).toEqual(['add', 'commit', 'push']);
    expect(r.calls).toContainEqual(['add', ...RELEASE_FILES]);
    expect(r.calls).toContainEqual(['commit', '-m', 'bump to v9.9.9']);
    expect(r.calls.filter((c) => c[0] === 'push')).toEqual([['push', 'origin', 'main']]);
    expect(r.calls.some((c) => c[0] === 'tag' || c.includes('v9.9.9') && c[0] === 'push'))
      .toBe(false);
    expect(r.calls.at(-1)).toEqual(['ls-remote', 'origin', 'refs/heads/main']);
  });

  it('the review set runs FIRST: before the tree, the fetch or any registry is read', async () => {
    const r = await release();
    // `--no-renames`: a rename into cmem/ must list its SOURCE too (review H-1, 2026-11-18).
    expect(r.calls[0]).toEqual(['diff', '--name-only', '--no-renames', 'e'.repeat(40)]);
    expect(r.out).toContain('Releasing v9.9.9');
  });

  it('a file moved from reviewed code into cmem/ is still unreviewed (real git)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-rename-'));
    try {
      const g = (...a: string[]) => {
        const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
        expect(r.status, `git ${a.join(' ')}: ${r.stderr}`).toBe(0);
        return r.stdout;
      };
      g('init', '-q');
      mkdirSync(join(dir, 'src'));
      writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1;\n'.repeat(20));
      g('add', '-A');
      // A `noreply@` address: the privacy scan refuses any other in a committed file (RP-1).
      const who = ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid'];
      g(...who, 'commit', '-qm', 'reviewed');
      const reviewed = g('rev-parse', 'HEAD').trim();
      mkdirSync(join(dir, 'cmem'));
      g('mv', 'src/a.ts', 'cmem/a.ts');
      g(...who, 'commit', '-qm', 'moved');
      // Rename detection hides the source; the guard's flags do not.
      expect(g('diff', '--name-only', reviewed).split('\n')).not.toContain('src/a.ts');
      expect(g('diff', '--name-only', '--no-renames', reviewed).split('\n')).toContain('src/a.ts');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fetches GitHub's main AND its tags (CI makes the tags) before reading any tag", async () => {
    const r = await release();
    const fetch = r.calls.findIndex((c) => c[0] === 'fetch');
    // Not `-q`: without it git says why a fetch is refused (round 2, 2026-11-13).
    expect(r.calls[fetch]).toEqual(['fetch', '--tags', 'origin', 'main']);
    expect(fetch).toBeLessThan(r.calls.findIndex((c) => c[0] === 'rev-parse' && c[1] === '-q'));
  });

  const refusals: [string, Partial<World>, string][] = [
    // The review set first (letter H37; owner, 2026-11-18).
    ['no completed review recorded', { reviewed: null }, 'no completed review is recorded'],
    // Re-review 1 of review-line: a named refusal, not a stack trace.
    [
      'a malformed newest review line',
      { reviewThrows: 'the last review line in cmem/review-issues.md is malformed: "x"' },
      'Refusing to release v',
    ],
    [
      'code changed since the reviewed commit',
      { changedSinceReview: 'jsr.json\nsrc/x.ts\n' },
      'changed since the reviewed commit',
    ],
    ['a README without "Tested on" for the version', { tested: [] }, 'what 9.9.9 was tested on'],
    ['a failed gate', { gates: false }, 'a gate failed'],
    ['an untracked file', { porcelain: '?? new.ts\n M jsr.json\n' }, 'not clean'],
    ['a modified file outside the release files', { porcelain: ' M src/x.ts\n' }, 'not clean'],
    ['a branch other than main', { branch: 'feature' }, "not 'main'"],
    ['a detached HEAD', { branch: 'HEAD' }, "not 'main'"],
    // …and says what fits: the network for exit 128 (round 4: the tag advice followed every
    // failure), the local tag for exit 1, git's "would clobber" (round 3).
    ['a failed fetch (offline)', { fetchFails: true }, 'Check the network'],
    ['a fetch refusing to move a local tag', { fetchFails: true, fetchStatus: 1 }, 'git tag -d'],
    ['a main that lacks origin/main', { containsOriginMain: false }, 'does not contain'],
    ['a local tag', { localTag: 0 }, 'LOCAL tag'],
    ['an unreadable local tag list', { localTag: 128 }, 'could not read the local tags'],
    ['a tag on origin', { remoteTag: 'x\trefs/tags/v9.9.9\n' }, 'already exists on origin'],
    ["a failed read of origin's tags", { lsRemoteTagsFails: true }, "could not read origin's tags"],
    ['a version JSR has', { jsr: true }, 'JSR has it'],
    ['a version npm serves', { npm: 'published' }, 'npm published'],
    ['a number npm burned', { npm: 'burned' }, 'npm burned'],
    ['a failed cold dry run', { cold: false }, 'cold publish dry run failed'],
    ['a failed type check', { check: false }, 'type check failed'],
    ['a root that is not a CLI', { entry: ['--help printed nothing'] }, 'not a working CLI'],
    [
      'nothing to push (the bump committed and already on GitHub)',
      { porcelain: '', bumpPending: false, head: 'b'.repeat(40) },
      'nothing to push',
    ],
  ];
  for (const [what, world, says] of refusals) {
    it(`refuses ${what}, changing nothing`, async () => {
      const r = await release(world);
      expect(r.code).toBe(1);
      expect(r.mutated).toEqual([]);
      expect(r.out).toContain(says);
    });
  }

  it('a refused push, or a push that does not read back, is a failure, not a release', async () => {
    expect((await release({ pushFails: true })).code).toBe(1);
    const r = await release({ readBack: 'd'.repeat(40) });
    expect(r.code).toBe(1);
    expect(r.out).toContain('did not read back');
  });

  it('a bump committed but not yet pushed is released without a second commit', async () => {
    const r = await release({ porcelain: '', bumpPending: false });
    expect(r.code).toBe(0);
    expect(r.mutated).toEqual(['add', 'push']);
  });
});

// The record of the latest completed review (owner, 2026-11-19, option C of the review-line
// finding): one hash in its own file, written by `bun run review:record`, read strictly.
describe('the review record: one hash, written by a script, read strictly', () => {
  const a = 'a'.repeat(40);
  const bytes = (...parts: (string | number[])[]) =>
    Buffer.concat(
      parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p))),
    );
  const inTemp = (body: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'binaryang-record-'));
    try {
      body(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('40 lowercase hex, with or without one LF, is the commit', () => {
    expect(parseReviewRecord(bytes(a))).toBe(a);
    expect(parseReviewRecord(bytes(`${a}\n`))).toBe(a);
  });
  it('anything else is refused, naming the record — never read loosely', () => {
    const utf16 = Buffer.from(`${a}\n`, 'utf16le');
    for (
      const refused of [
        bytes(''),
        bytes(`${a}\r\n`),
        bytes([0xef, 0xbb, 0xbf], a),
        bytes([0xff, 0xfe], [...utf16]),
        bytes(a.toUpperCase()),
        bytes(a.slice(1)),
        bytes(`${a} `),
        bytes(`${a}\n\n`),
        bytes(`${a}\n${a}\n`),
        bytes(`review-complete: ${a}`),
        bytes(a.slice(0, 20), [0xd0, 0xb0], a.slice(21)),
      ]
    ) {
      expect(() => parseReviewRecord(refused)).toThrow('cmem/local/review-complete');
    }
  });
  it('no record file: null (the release refuses: no completed review)', () => {
    inTemp((dir) => expect(readReviewRecord(join(dir, 'review-complete'))).toBe(null));
  });
  it('the writer writes the hash and one LF, replaces the old record whole, leaves no temp file', () => {
    inTemp((dir) => {
      const path = join(dir, 'review-complete');
      writeReviewRecord('b'.repeat(40), path);
      writeReviewRecord(a, path);
      expect(readFileSync(path, 'latin1')).toBe(`${a}\n`);
      expect(readReviewRecord(path)).toBe(a);
      expect(readdirSync(dir)).toEqual(['review-complete']);
    });
  });
  it('the writer refuses anything but a 40-hex hash and leaves the old record', () => {
    inTemp((dir) => {
      const path = join(dir, 'review-complete');
      writeReviewRecord(a, path);
      for (const bad of ['', 'HEAD', a.toUpperCase(), a.slice(1), `${a}\n`]) {
        expect(() => writeReviewRecord(bad, path)).toThrow('not a 40-hex commit hash');
      }
      expect(readReviewRecord(path)).toBe(a);
      expect(readdirSync(dir)).toEqual(['review-complete']);
    });
  });
  // Re-review 3 (B-3 and its siblings).
  // Re-review 4: Bun on Windows threw EEXIST for `mkdirSync('.')`, so a bare name failed there.
  it('a bare file name (its folder is the working directory) is written', () => {
    inTemp((dir) => {
      const back = process.cwd();
      process.chdir(dir);
      try {
        writeReviewRecord(a, 'review-complete');
        expect(readReviewRecord('review-complete')).toBe(a);
      } finally {
        process.chdir(back);
      }
    });
  });
  // Re-review 5: a file in the folder's place was refused only by the OS's ENOENT / ENOTDIR.
  it('a file where the record folder should be is refused by name; nothing is written', () => {
    inTemp((dir) => {
      const local = join(dir, 'local');
      writeFileSync(local, 'not a folder');
      expect(() => writeReviewRecord(a, join(local, 'review-complete'))).toThrow(
        `${local} is not a folder`,
      );
      expect(readFileSync(local, 'utf8')).toBe('not a folder');
      expect(readdirSync(dir)).toEqual(['local']);
    });
  });
  it('the writer makes a missing folder (a fresh clone has no cmem/local/)', () => {
    inTemp((dir) => {
      const path = join(dir, 'local', 'review-complete');
      writeReviewRecord(a, path);
      expect(readReviewRecord(path)).toBe(a);
    });
  });
  it('a folder, or a file over 41 bytes, is refused by name before it is read', () => {
    inTemp((dir) => {
      const folder = join(dir, 'review-complete');
      mkdirSync(folder);
      expect(() => readReviewRecord(folder)).toThrow(`${folder} is not a file`);
      const big = join(dir, 'big');
      writeFileSync(big, `${a}\n\n`);
      expect(() => readReviewRecord(big)).toThrow(`${big} is 42 bytes`);
      const named = join(dir, 'named');
      writeFileSync(named, a.toUpperCase());
      expect(() => readReviewRecord(named)).toThrow(`${named} is not one 40-hex`);
    });
  });
  it('a commit is resolved to its full hash; a name that is no commit is null', () => {
    expect(resolveCommit('HEAD')).toMatch(/^[0-9a-f]{40}$/);
    expect(resolveCommit('no-such-revision-anywhere')).toBe(null);
  });
});

describe('publish.ts wires in the real checks', () => {
  // The cold type check (2026-09-28): publish.yml checks with no cache, so a stale local cache
  // passed what CI then failed — after the tag was public (binaryen-ts v1.2.4). It must run in a
  // FRESH `DENO_DIR`, with the parent environment spread in, and never with `--no-check`.
  it('the cold dry run: a fresh DENO_DIR, the environment kept, never --no-check', () => {
    expect(PUBLISH).toContain("denoCommand(['publish', '--dry-run', '--allow-dirty'])");
    expect(PUBLISH).toContain('env: { ...process.env, DENO_DIR: coldDir }');
    expect(PUBLISH).toContain('mkdtempSync(');
    expect(PUBLISH).not.toContain("'--no-check'");
    expect(PUBLISH).toContain("spawnSync('bun', ['run', 'check']");
    expect(PUBLISH).toContain('checkEntry(process.cwd())');
    expect(PUBLISH).toContain('runRelease({');
    // publish.ts itself runs no git command of its own.
    expect(PUBLISH).not.toMatch(/\[\s*'(add|commit|push|tag)'/);
    // git's stdin and stderr pass through, live (round 2, 2026-11-13).
    expect(PUBLISH).toContain("stdio: ['inherit', 'pipe', 'inherit']");
    // …so "(printed above)" only when git printed: not when it did not start or was killed.
    expect(PUBLISH).toMatch(/r\.error\s+\? String\(r\.error\)\s+: r\.signal/);
  });

  // The property that made `publish.ts` untestable in the first place. If the guard module ever
  // gains a side effect, importing it from a test starts doing something.
  it('keeps release-guard.ts free of side effects', () => {
    expect(GUARD).not.toContain('Deno.Command');
    expect(GUARD).not.toContain('Deno.exit');
    expect(GUARD).not.toContain('child_process');
    expect(GUARD).not.toContain('process.exit');
    expect(/^await /m.test(GUARD)).toBe(false);
    expect(/^const \w+ = await/m.test(GUARD)).toBe(false);
  });

  it('keeps scripts/ inside the gate', () => {
    // T13.43 found `scripts/` type-checked, linted and formatted by nothing -- including the file
    // that publishes immutable artifacts. Each config's scope must name scripts/.
    const jsonc = (path: string) =>
      JSON.parse(
        fsx.readTextFileSync(path).replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1'),
      );
    const { scripts } = jsonc('package.json') as { scripts: { lint: string } };
    // The canary FIRST: it refuses a Bun without `bun lint`, where that command, in a script named
    // `lint`, is the script again, without end (seen on 1.4.5, 2026-12-22).
    expect(scripts.lint).toMatch(
      /^bun scripts\/check-lint-canary\.ts && bun lint --max-warnings 0 [^&]*\bscripts\b/,
    );
    expect(cannotLint('1.4.5')).toContain('needs Bun 1.5.0 or later');
    expect(cannotLint(undefined)).toContain('bun run lint');
    for (const v of ['1.5.0', '1.5.1', '1.10.0', '2.0.0']) expect(cannotLint(v)).toBe(undefined);
    const dprint = jsonc('dprint.json') as { includes: string[] };
    expect(dprint.includes).toContain('scripts/**');
    const ts = jsonc('tsconfig.json') as { include: string[] };
    expect(ts.include).toContain('scripts/**/*.ts');
  });

  it('documents where the guards live, so the docs cannot drift silently', async () => {
    // The release process half of publishing.md (split by subject, H38 step 5, 2026-11-20).
    const doc = await fsx.readTextFile('cmem/publishing-release-flow.md');
    expect(doc).toContain('release-guard.ts');
  });
});

// The bump's base (review round 1, 2026-11-13): CI makes the tags, so a clone that has not fetched
// them would gate a bump against an older release.
describe('the bump gates against the release jsr.json names', () => {
  it('the base must be v<current>; anything else is a refusal that says why', () => {
    expect(releaseBaseProblem('v3.0.4', '3.0.4')).toBe(null);
    expect(releaseBaseProblem('v3.0.3', '3.0.4')).toContain('fetch the tags');
    expect(releaseBaseProblem('', '3.0.4')).toContain('(none)');
  });

  it('bump_version.ts fetches the tags, finds the base, refuses a wrong one, THEN the floor', () => {
    const bump = fsx.readTextFileSync('scripts/release/bump_version.ts');
    const fetch = bump.indexOf("['fetch', '--tags', 'origin']");
    const tag = bump.indexOf('ref = lastReleaseTag();');
    const base = bump.indexOf('releaseBaseProblem(ref, current)');
    const floor = bump.indexOf('floorSinceRelease(ref)');
    expect([fetch, tag, base, floor].every((i) => i > -1)).toBe(true);
    expect(fetch < tag && tag < base && base < floor).toBe(true);
    expect(bump.slice(fetch, tag)).toContain('process.exit(1)');
    expect(bump.slice(base, floor)).toContain('process.exit(1)');
    // No release tag reachable (round 2): lastReleaseTag throws; that is a refusal, not a crash —
    // and git's own words go with it (round 3: a corrupt repository read as "no release").
    expect(bump.slice(tag, base)).toMatch(/catch \(e\)/);
    expect(bump.slice(base, floor)).toContain('git describe: ');
    expect(bump.slice(base, floor)).toContain('describeError');
    expect(bump).not.toContain("'-q', '--tags'");
    // A fetch that fails says why (git did not start, or was killed — rounds 3–4) and gives the
    // advice for its exit status, as the release does.
    expect(bump.slice(fetch, tag)).toContain('fetched.error');
    // The CONDITION, not just the word (round 4: the word also sits inside the message text).
    expect(bump.slice(fetch, tag)).toMatch(/:\s*fetched\.signal\s*\?\s*`/);
    expect(bump.slice(fetch, tag)).toContain('fetchAdvice(fetched.status)');
  });

  it('fetch advice fits the exit status: a refused ref update, the network, git not running', () => {
    // Exit 1 (round 5, run): a clobbered tag, a held or stale lock, a non-fast-forward.
    const one = fetchAdvice(1).join(' ');
    for (const cause of ['would clobber existing tag', 'cannot lock ref', 'non-fast-forward']) {
      expect(one).toContain(cause);
    }
    expect(one).toContain('its reason is above');
    // Round 6: a lock is removed only when no git process runs; the force fetch is spelt out.
    expect(one).toContain('only once NO git process');
    expect(one).toContain('`git fetch --force origin main`');
    expect(fetchAdvice(128).join(' ')).toContain('Check the network');
    expect(fetchAdvice(128).join(' ')).not.toContain('git tag -d');
    // No status: git did not start or was killed — not a network problem (round 5).
    expect(fetchAdvice(null).join(' ')).toContain('did not run to completion');
    expect(fetchAdvice(null).join(' ')).not.toContain('network');
    // `(exit N: why)` — or "git's reason above" when it was printed live, never nested text.
    expect(exitText({ status: 1, stdout: '', stderr: '' })).toBe("(exit 1; git's reason above)");
    expect(exitText({ status: null, stdout: '', stderr: 'Error: spawn git ENOENT' })).toBe(
      '(exit null: Error: spawn git ENOENT)',
    );
    expect(fsx.readTextFileSync('scripts/release/publish.ts')).not.toContain('(printed above)');
    // No review notes in the text a maintainer reads.
    expect(fsx.readTextFileSync('scripts/release/release-run.ts')).not.toMatch(
      /'[^'\n]*\(review round \d[^'\n]*'/,
    );
  });
});

// The release path off Deno (Bun migration B6, 2026-10-13). Provenance is the reason for the shape:
// `deno publish` must be called DIRECTLY by publish.yml (an indirection such as `bunx jsr publish`,
// which downloads Deno and runs it as a subprocess, is the kind this repo has lost provenance
// through), and everything before it is the CI gate's tooling, so a release is judged as CI is.
describe('the release workflows, off Deno except for the publish itself', () => {
  const PUBLISH_YML = fsx.readTextFileSync('.github/workflows/publish.yml');
  const INSTALLER = fsx.readTextFileSync('.github/actions/install-pinned/action.yml');
  /**
   * `run:` commands, in order — a block scalar (`run: |`) expanded into each of its lines, so
   * nothing in a block escapes the checks below (review round 1, 2026-11-13: a block read as the
   * one token `|`, and `curl … | sh` inside the `jsr` job's block passed the credential test).
   */
  const runs = (yml: string): string[] => {
    const out: string[] = [];
    const lines = yml.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(lines[i]!);
      if (!m) continue;
      const value = m[2]!.trim();
      if (!/^[|>][+-]?$/.test(value)) {
        out.push(value);
        continue;
      }
      const indent = m[1]!.length;
      for (i++; i < lines.length; i++) {
        const l = lines[i]!;
        if (l.trim() !== '' && l.length - l.trimStart().length <= indent) break;
        if (l.trim() !== '' && !/^\s*#/.test(l)) out.push(l.trim());
      }
      i--;
    }
    return out;
  };

  it('reads a run: block line by line (the parser the credential checks rely on)', () => {
    const yml =
      '      - run: |\n          a b\n          # c\n\n          d\n      - run: e\n    f:\n';
    expect(runs(yml)).toEqual(['a b', 'd', 'e']);
  });
  /** The lines that are not YAML comments. */
  const code = (yml: string) => yml.split('\n').filter((l) => !/^\s*#/.test(l));

  it('publishes with deno publish, directly, from jsr.json', () => {
    // Bare since B7: with no deno.json, Deno finds jsr.json itself, and a `--config` naming any
    // other file would publish from it. The one other form is the checks job's dry run.
    expect(runs(PUBLISH_YML)).toContain('deno publish');
    expect(
      runs(PUBLISH_YML).filter((r) =>
        /^deno publish\b/.test(r) && r !== 'deno publish' && r !== 'deno publish --dry-run'
      ),
    ).toEqual([]);
    expect(code(PUBLISH_YML).filter((l) => /\b(bunx|npx) jsr\b/.test(l))).toEqual([]);
    expect(code(PUBLISH_YML).filter((l) => /\b(deno task|bun run) release\b/.test(l))).toEqual([]);
  });

  // 🔒 Letter H37 (2026-11-17; owner: "We want the CI to verify the version, then tag, create the
  // release page and publish, and skip any version already published"): CI runs NO check. The
  // checks run locally — `bun run release` runs the gate first — and `checks` verifies the version.
  it('CI runs no check: the checks job only verifies the version', () => {
    expect(runs(jobs['checks']!)).toEqual([
      'bun scripts/release/workflow.ts release-state',
      'bun scripts/release/registry.ts free "$VERSION"',
    ]);
    for (const cmd of ['bun run check', 'bun run test', 'bun run test:bun', 'bun run audit']) {
      expect(runs(PUBLISH_YML), cmd).not.toContain(cmd);
    }
  });

  it('the local gate runs what CI ran: the type check, both test legs, the JSR dry run', () => {
    const gate = fsx.readTextFileSync('scripts/gate.ts');
    for (const step of ["bun('run', 'check')", "bun('run', 'test')", "bun('run', 'test:bun')"]) {
      expect(gate, step).toContain(step);
    }
    expect(gate).toContain("['publish:dry', bun('run', 'publish:dry')]");
  });

  // Workspace letter H6, rule 2: the compatibility gate runs before anything is published — now in
  // the release's local gate (`--release`), on the bumped version, against the previous tag.
  it('runs the compatibility gate in the release gate, BEFORE the bump is pushed', () => {
    const gate = fsx.readTextFileSync('scripts/gate.ts');
    expect(gate).toContain("bun('scripts/release/api-surface.ts', '--release-check')");
    expect(gate).toContain("if (process.argv.includes('--release'))");
    expect(PUBLISH).toContain("spawnSync('bun', ['run', 'gate', '--release']");
    // GitHub's tags BEFORE the previous release is read (CI makes the tags; review B-2), and a
    // failed fetch fails both release steps.
    const fetch = gate.indexOf("['fetch', '--tags', 'origin']");
    expect(fetch).toBeGreaterThan(gate.indexOf("if (process.argv.includes('--release'))"));
    expect(fetch).toBeLessThan(gate.indexOf("'describe', '--tags'"));
    expect(gate.match(/'FETCH-FAILED'/g)?.length).toBe(3);
    // The surface check reads the previous tag from HEAD: the bump is not committed yet.
    const surface = fsx.readTextFileSync('scripts/release/api-surface.ts');
    expect(surface).toContain(
      "['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', 'HEAD'],",
    );
  });

  // 🔒 The owner's order (2026-11-10, workspace letter H33, D1): "the CI to check first, then push
  // the tag, and then create the release page from the tag, then publish the package to the
  // registry". publish.yml runs on a push of `main` (never on a tag), CI makes the tag, and
  // auto-tag.yml — which tagged from a separate run — is retired.
  it('runs on a push of main only; auto-tag.yml is gone', () => {
    expect(PUBLISH_YML).toMatch(/\non:\n {2}push:\n {4}branches:\n {6}- main\n\n/);
    expect(code(PUBLISH_YML).filter((l) => /\btags:|workflow_dispatch|workflow_call/.test(l)))
      .toEqual([]);
    expect(existsSync('.github/workflows/auto-tag.yml')).toBe(false);
    expect(PUBLISH_YML).toMatch(/\npermissions: \{\}\n/);
  });

  it('orders the jobs checks → tag → release → jsr → npm', () => {
    const needs = (job: string) => /\n {4}needs: ([^\n]+)/.exec(jobs[job]!)?.[1];
    /** A job's `if:` — the expression inside its `${{ … }}`. */
    const cond = (job: string) => /\n {4}if: \$\{\{ ([^\n]+) \}\}\n/.exec(jobs[job]!)?.[1];
    // The npm package is proven BEFORE CI tags (review round 1, 2026-11-13). `tag` decides on
    // npm-build's RESULT only (round 2: reading `vars.NPM_PUBLISH` again could skip the release
    // silently if the variable changed between the two jobs or before a re-run).
    expect(needs('tag')).toBe('[checks, npm-build]');
    expect(cond('tag')).toBe(
      "!cancelled() && needs.checks.result == 'success' && needs.checks.outputs.release == 'true' && (needs.npm-build.result == 'success' || needs.npm-build.result == 'skipped')",
    );
    for (const job of ['tag', 'release', 'jsr']) {
      expect(cond(job), `${job} reads no variable`).not.toContain('vars.');
    }
    expect(needs('release')).toBe('[checks, tag]');
    // Explicit, because a default condition skips a job when ANY job upstream was skipped.
    expect(cond('release')).toBe("!cancelled() && needs.tag.result == 'success'");
    expect(needs('jsr')).toBe('[checks, release]');
    expect(cond('jsr')).toBe("!cancelled() && needs.release.result == 'success'");
    expect(needs('npm')).toBe('[checks, jsr, npm-build]');
    // Each write is its own script call, and the tag is made by CI, through the REST API.
    expect(runs(jobs['tag']!)).toEqual(['bun scripts/release/github.ts tag "$TAG"']);
    expect(runs(jobs['release']!)).toEqual(['bun scripts/release/github.ts release "$TAG"']);
    for (const job of ['tag', 'release']) {
      expect(jobs[job]).toMatch(/permissions:\n\s+contents: write\n/);
      // The page copies README.md's "Tested on" lines; the tag needs no README.
      expect(sparse(job)).toEqual([[
        '/jsr.json',
        ...(job === 'release' ? ['/README.md'] : []),
        '/scripts/release/github.ts',
        '/.github/actions/install-pinned/',
      ]]);
    }
    // `checks` decides first, and holds no write.
    expect(runs(jobs['checks']!)[0]).toBe('bun scripts/release/workflow.ts release-state');
    expect(jobs['checks']).not.toMatch(/: write/);
  });

  // Open-work 54 (2026-11-09; workspace correspondence C30 / C34). `id-token: write` IS the
  // publishing credential, and every step of a job that holds it can mint one, so those jobs
  // install nothing and run nothing from the dependency tree.
  /** Each job's text, by its key under `jobs:`. */
  const jobs: Record<string, string> = {};
  {
    const body = PUBLISH_YML.slice(PUBLISH_YML.indexOf('\njobs:\n') + 7);
    const parts = body.split(/^ {2}(?=[A-Za-z0-9_-]+:\s*$)/m).filter((p) => p.trim() !== '');
    for (const p of parts) {
      const key = /^([A-Za-z0-9_-]+):/.exec(p)?.[1];
      if (key !== undefined) jobs[key] = p;
    }
  }
  const credentialed = Object.keys(jobs).filter((k) => /id-token:\s*['"]?write/.test(jobs[k]!));
  /** One job's checkout steps' `sparse-checkout` path lists. */
  const sparse = (job: string) =>
    [...jobs[job]!.matchAll(/sparse-checkout: \|\n((?:\s+\/[^\n]*\n)+)/g)].map((m) =>
      m[1]!.trim().split(/\s+/)
    );

  it('reads the six jobs, two of them holding the credential', () => {
    expect(Object.keys(jobs).sort()).toEqual([
      'checks',
      'jsr',
      'npm',
      'npm-build',
      'release',
      'tag',
    ]);
    expect(credentialed.sort()).toEqual(['jsr', 'npm']);
  });

  it('a credentialed job installs nothing and runs only the registry script and the publish', () => {
    for (const job of credentialed) {
      // Every command, block lines included; anything not on this list fails.
      const r = runs(jobs[job]!);
      const allowed = (cmd: string) =>
        cmd === 'deno publish' ||
        /^bun scripts\/release\/registry\.ts [a-z-]+( |$)/.test(cmd) ||
        /^echo "uploaded=true" >> "\$GITHUB_OUTPUT"$/.test(cmd) ||
        /^npm publish "\$TARBALL" --ignore-scripts$/.test(cmd) ||
        // npm is Node's own (security round 1, B7): only its version is read and held to 11.5.1.
        (job === 'npm' && [
          'v=$(npm --version)',
          'echo "npm $v"',
          `printf '11.5.1\\n%s\\n' "$v" | sort -V -C || { echo "::error::npm $v is older than 11.5.1"; exit 1; }`,
        ].includes(cmd));
      expect(r.filter((c) => !allowed(c)), `${job}: run lines`).toEqual([]);
      // Only these actions run beside the credential, each pinned (checked below); the tools come
      // from the repo's own sha256-checked installer, never a setup action.
      const uses = [...jobs[job]!.matchAll(/uses: ([\w./-]+)@/g)].map((m) => m[1]);
      const ok = ['actions/checkout', 'actions/download-artifact'];
      expect(uses.filter((u) => !ok.includes(u!)), `${job}: actions`).toEqual([]);
      // Every checkout is sparse and keeps no credential.
      const checkouts = jobs[job]!.split('uses: actions/checkout@').slice(1);
      expect(checkouts.length, `${job}: one checkout`).toBe(1);
      expect(checkouts[0]).toContain('persist-credentials: false');
      expect(checkouts[0]).toContain('sparse-checkout: |');
    }
  });

  it('the jsr job checks out exactly what jsr.json publishes, plus the registry script', () => {
    const include = (JSON.parse(fsx.readTextFileSync('jsr.json')) as {
      publish: { include: string[] };
    }).publish.include.map((p) => `/${p.replace(/\/\*\*.*$/, '/').replace(/\/\*\.json$/, '/')}`);
    // A directory already listed covers what is under it (`src/definitions/*.json` under `src/`).
    const want = [...new Set(include)].filter((p, _, all) =>
      !all.some((q) => q !== p && q.endsWith('/') && p.startsWith(q))
    ).sort();
    expect([...sparse('jsr')[0]!].sort()).toEqual(
      [...want, '/scripts/release/registry.ts', '/.github/actions/install-pinned/'].sort(),
    );
    // …and the checks job checks out the release scripts and the manifest alone (it runs no
    // dependency; the JSR dry run is the local gate's).
    expect([...sparse('checks')[0]!].sort()).toEqual(
      ['/jsr.json', '/main.ts', '/scripts/release/', '/.github/actions/install-pinned/'].sort(),
    );
  });

  it('runs on uploaded, not on the publish exit, and writes uploaded BEFORE the upload', () => {
    const r = runs(jobs['jsr']!);
    const record = r.indexOf('echo "uploaded=true" >> "$GITHUB_OUTPUT"');
    expect(record, 'the jsr job records the upload attempt').toBeGreaterThanOrEqual(0);
    expect(record).toBeLessThan(r.indexOf('deno publish'));
    expect(jobs['jsr']).toMatch(/uploaded: \$\{\{ steps\.attempt\.outputs\.uploaded \}\}/);
    // npm runs on it, and the first thing it asks is whether JSR serves the version. (The page
    // comes BEFORE the publish since D1, so `release` no longer waits for JSR.)
    expect(jobs['npm']).toContain("needs.jsr.outputs.uploaded == 'true'");
    const acts = runs(jobs['npm']!).filter((c) => /registry\.ts|npm publish/.test(c));
    expect(acts[0], 'npm waits for JSR first').toMatch(/registry\.ts jsr-wait /);
  });

  it("asks both registries whether a NEW number is free BEFORE the tag and JSR's immutable step", () => {
    expect(runs(jobs['checks']!)).toContain('bun scripts/release/registry.ts free "$VERSION"');
    expect(jobs['checks']).toContain("if: steps.release.outputs.state == 'new'");
  });

  // The ref is `main` now, so no step may read a version out of GITHUB_REF_NAME.
  it('takes the version from checks, never from the ref name', () => {
    expect(code(PUBLISH_YML).filter((l) => /GITHUB_REF_NAME|github\.ref_name/.test(l)))
      .toEqual([]);
  });

  // 3.0.0's npm-build failed here on GitHub: npm does not create `--pack-destination`.
  it('npm-build creates the pack destination before npm pack writes into it', () => {
    const job = jobs['npm-build']!;
    const dest = /npm pack --pack-destination (\S+)/.exec(job)?.[1];
    expect(dest, 'npm pack names its destination').toBeDefined();
    const mk = job.indexOf(`mkdir -p ${dest}`);
    expect(mk, `mkdir -p ${dest}`).toBeGreaterThanOrEqual(0);
    expect(mk).toBeLessThan(job.indexOf('npm pack --pack-destination'));
  });

  // Review round 1 (2026-11-13): each of these could be removed with every test still green.
  /** One job's lines that are not comments, joined. */
  const live = (job: string) => code(jobs[job]!).join('\n');

  it('the jsr job: skips an upload JSR has, and reads provenance back AFTER the publish', () => {
    const r = runs(jobs['jsr']!);
    const has = r.indexOf('bun scripts/release/registry.ts jsr-has "$VERSION"');
    const publish = r.indexOf('deno publish');
    const prov = r.indexOf('bun scripts/release/registry.ts provenance jsr "$VERSION"');
    // Each present (an absent one reads -1 and would pass an order check — round 2).
    expect([has, publish, prov].every((i) => i >= 0)).toBe(true);
    expect(has < publish && publish < prov).toBe(true);
    expect(live('jsr')).toMatch(
      /if: steps\.jsr\.outputs\.present == 'false'\n\s+run: deno publish\n/,
    );
  });

  // A job killed by its timeout prints nothing about why: the npm job outlasts the worst case of
  // its two polls — every read hung to its limit — plus 5 minutes for its other steps.
  it('the npm job outlasts its polls at their worst', () => {
    const minutes = Number(/timeout-minutes: (\d+)/.exec(jobs['npm']!)?.[1]);
    const wait = JSR_WAIT.tries * 30_000 + (JSR_WAIT.tries - 1) * JSR_WAIT.everyMs;
    const p = PROVENANCE_POLL.npm;
    const poll = p.tries * POLL_READ_TIMEOUT_MS + (p.tries - 1) * p.everyMs;
    expect(minutes * 60_000).toBeGreaterThanOrEqual(wait + poll + 5 * 60_000);
  });

  it('the npm job: checks the tarball, skips a version npm serves, reads provenance back', () => {
    const r = runs(jobs['npm']!);
    const at = (c: string) => r.indexOf(c);
    const tgz = at('bun scripts/release/registry.ts npm-tarball npm-pack "$VERSION" "$SHA256"');
    // …with the digest npm-build packed, handed through its job output (security round 1, C12).
    // (A GitHub expression is `$` + `{{ … }}`; written in two parts, as it is no template.)
    expect(live('npm')).toContain('SHA256: $' + '{{ needs.npm-build.outputs.sha256 }}');
    expect(live('npm-build')).toContain('sha256: $' + '{{ steps.digest.outputs.sha256 }}');
    const build = runs(jobs['npm-build']!);
    expect(build.indexOf('bun scripts/release/registry.ts npm-digest npm-pack')).toBeGreaterThan(
      build.indexOf('npm pack --pack-destination ../npm-pack'),
    );
    const state = at('bun scripts/release/registry.ts npm-state "$VERSION"');
    const publish = at('npm publish "$TARBALL" --ignore-scripts');
    const prov = at('bun scripts/release/registry.ts provenance npm "$VERSION"');
    expect([tgz, state, publish, prov].every((i) => i >= 0)).toBe(true);
    expect(tgz < publish && state < publish && prov > publish).toBe(true);
    expect(live('npm')).toMatch(
      /if: steps\.state\.outputs\.state == 'free'\n(?:\s+env:\n\s+TARBALL: [^\n]+\n)?\s+run: npm publish/,
    );
  });

  it('checks: after release-state, the one step runs only for a NEW version', () => {
    const steps = live('checks').split(/\n\s+- name: /).slice(1);
    const after = steps.slice(steps.findIndex((s) => s.includes('release-state')) + 1);
    expect(after.length).toBe(1);
    expect(after[0]).toMatch(/\n\s+if: steps\.release\.outputs\.state == 'new'\n/);
    expect(runs(jobs['checks']!)).not.toContain('deno publish --dry-run');
  });

  it('no checkout keeps a credential; every job has a time limit; runs queue, never cancel', () => {
    const checkouts = PUBLISH_YML.split('uses: actions/checkout@').slice(1);
    expect(checkouts.length).toBeGreaterThan(5);
    for (const c of checkouts) {
      expect(c.split(/\n\s+- name: /)[0]).toContain('persist-credentials: false');
    }
    // A limit on every job, each long enough for its measured work (round 2: any number passed).
    // `checks` reads the version (the tests run locally); `jsr` / `npm` poll provenance ~3 min each.
    const least: Record<string, number> = {
      checks: 5,
      tag: 5,
      release: 5,
      jsr: 15,
      'npm-build': 20,
      npm: 15,
    };
    expect(Object.keys(jobs).sort()).toEqual(Object.keys(least).sort());
    for (const job of Object.keys(jobs)) {
      const m = /\n {4}timeout-minutes: (\d+)\n/.exec(live(job));
      expect(m, `${job}: timeout-minutes`).not.toBe(null);
      expect(Number(m![1]), `${job}: at least ${least[job]}`).toBeGreaterThanOrEqual(least[job]!);
      expect(Number(m![1]), `${job}: at most an hour`).toBeLessThanOrEqual(60);
    }
    expect(PUBLISH_YML).toMatch(
      /\nconcurrency:\n {2}group: publish-\$\{\{ github\.sha \}\}\n {2}cancel-in-progress: false\n/,
    );
  });

  it('the tools are exact versions: Bun as the repo pins it, Deno as package.json locks it', () => {
    // Deno's one pin is the locked devDependency scripts/deno.ts reads (round 4, B2).
    const deno = (JSON.parse(fsx.readTextFileSync('package.json')) as {
      devDependencies: Record<string, string>;
    }).devDependencies['deno'];
    expect(deno).toMatch(/^\d+\.\d+\.\d+$/);
    // `npm-build` (no credential) uses the setup actions; every other job, the pinned installer —
    // which pins the same versions, by URL. Deno comes only from the installer (the `jsr` job).
    const denoPins = [...PUBLISH_YML.matchAll(/deno-version: (\S+)/g)].map((m) => m[1]);
    expect(denoPins).toEqual([]);
    const bunPins = [...PUBLISH_YML.matchAll(/bun-version: (\S+)/g)].map((m) => m[1]);
    expect(bunPins).toEqual(["'1.5.0'"]);
    expect(INSTALLER).toContain(`/download/v${deno}/deno-x86_64-unknown-linux-gnu.zip`);
    expect(INSTALLER).toContain('/download/bun-v1.5.0/bun-linux-x64.zip');
    // Node: the referee's major, as every setup-node in the workflows.
    const nodeMajors = [...PUBLISH_YML.matchAll(/node-version: '(\d+)'/g)].map((m) => m[1]);
    expect(new Set(nodeMajors)).toEqual(new Set(['24']));
    expect(INSTALLER).toMatch(
      /nodejs\.org\/dist\/v24\.\d+\.\d+\/node-v24\.\d+\.\d+-linux-x64\.tar\.xz/,
    );
  });

  // setup-node 5+ turns a dependency cache on by itself when package.json names a package manager
  // (Dependabot #2 took 4.4.0 to 7.1.0, 2026-11-19): the job that builds the npm package restores
  // no cache, and no setup action in the workflow caches.
  it('restores no cache: every setup-node turns its automatic cache off', () => {
    const setups = PUBLISH_YML.split(/^\s*- name: /m).filter((s) =>
      /uses: actions\/setup-node@/.test(s)
    );
    expect(setups.length).toBeGreaterThan(0);
    for (const s of setups) expect(s).toMatch(/^\s*package-manager-cache: false$/m);
    expect(PUBLISH_YML).not.toMatch(/^\s*cache:/m);
    expect(PUBLISH_YML).not.toMatch(/actions\/cache@/);
  });

  it('pins every action to a commit hash, or to this repo', () => {
    const uses = [...PUBLISH_YML.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)].map((m) => m[1]!);
    expect(uses.length).toBeGreaterThan(10);
    expect(
      uses.filter((u) => !/@[0-9a-f]{40}$/.test(u) && u !== './.github/actions/install-pinned'),
    )
      .toEqual([]);
  });

  // Security review round 1 (2026-11-13), B7: the setup actions check no digest, so whatever their
  // URL served ran beside the credential. Every job holding one — `id-token: write` or
  // `contents: write` — takes its tools from the repo's installer, which checks a pinned sha256.
  it('every job that can publish or push gets its tools by exact URL and sha256', () => {
    const writers = Object.keys(jobs).filter((k) =>
      /(?:id-token|contents):\s*write/.test(jobs[k]!)
    );
    expect(writers.sort()).toEqual(['jsr', 'npm', 'release', 'tag']);
    for (const job of writers) {
      expect(live(job), `${job}: a setup action`).not.toMatch(
        /uses: [\w-]+\/setup-(bun|deno|node)@/,
      );
      expect(live(job), `${job}: the installer`).toContain(
        'uses: ./.github/actions/install-pinned',
      );
      expect(sparse(job)[0], `${job}: checks the installer out`).toContain(
        '/.github/actions/install-pinned/',
      );
    }
  });

  it('the installer: each download has a pinned sha256, checked before it is unpacked', () => {
    const fetches = [...INSTALLER.matchAll(/fetch (https:\/\/\S+) \\\n\s+([0-9a-f]+) (\S+)/g)];
    expect(fetches.map((m) => m[3])).toEqual(['bun.zip', 'deno.zip', 'node.tar.xz']);
    for (const [, url, digest] of fetches) {
      expect(digest, url).toMatch(/^[0-9a-f]{64}$/);
      expect(url, 'an exact version in the URL').toMatch(/\d+\.\d+\.\d+/);
    }
    expect(INSTALLER).toContain('sha256sum -c --strict -');
    expect(INSTALLER).toContain("curl -fsSL --retry 3 --proto '=https'");
    expect(INSTALLER).toContain('set -euo pipefail');
    // The check comes before every unpack, inside `fetch`, which each tool calls first.
    const body = INSTALLER.slice(INSTALLER.indexOf('fetch() {'));
    expect(body.indexOf('sha256sum')).toBeLessThan(body.indexOf('unzip'));
    expect(INSTALLER).toMatch(
      /\*\)\n\s+echo "::error::install-pinned: unknown tool '\$tool'"\n\s+exit 1/,
    );
  });
});
