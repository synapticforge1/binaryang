// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

import { describe, it } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import process from 'node:process';
import { gzipSync } from 'node:zlib';
import { expect } from '@std/expect';
import {
  decideRelease,
  isReleaseVersion,
  lsRemoteTagCommit,
  main,
  releaseState,
} from '../../../scripts/release/workflow.ts';
import {
  main as githubMain,
  peelTag,
  release,
  tag,
  testedOn,
} from '../../../scripts/release/github.ts';
import {
  jsrHas,
  jsrRekor,
  jsrWait,
  main as registryMain,
  NPM_NAME as REGISTRY_NPM_NAME,
  npmProvenance,
  npmState,
  POLL_READ_TIMEOUT_MS,
  provenance,
  PROVENANCE_POLL,
  provenanceUrl,
  sha256,
  tarballProblems,
  tarballSpec,
} from '../../../scripts/release/registry.ts';
import { NPM_NAME } from '../../../scripts/npm/build.ts';

// The workflows' decisions moved out of bash into scripts/release/workflow.ts (owner rule,
// 2026-10-21: a condition or a loop goes in a .ts file, the shell only launches it). These pin
// the outputs publish.yml's `if:`s read, the exit codes it stops on, and the two registries'
// provenance fields. The poll's network loop is not run here.

const jsr = JSON.parse(readFileSync('jsr.json', 'utf8')) as { name: string; version: string };

/** Runs a subcommand with GITHUB_OUTPUT pointed at a scratch file; its exit code and outputs. */
async function run(
  args: string[],
  env: Record<string, string | undefined> = {},
  entry: (argv: string[]) => Promise<number> = main,
) {
  const dir = mkdtempSync(join(tmpdir(), 'workflow-steps-'));
  const out = join(dir, 'out');
  const saved: Record<string, string | undefined> = {};
  const set = { GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: join(dir, 'summary'), ...env };
  for (const [k, v] of Object.entries(set)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const log = console.log;
  console.log = () => {};
  try {
    const code = await entry(args);
    let text = '';
    try {
      text = readFileSync(out, 'utf8');
    } catch { /* no outputs written */ }
    return {
      code,
      outputs: Object.fromEntries(text.trim().split('\n').filter(Boolean).map((l) => l.split('='))),
    };
  } finally {
    console.log = log;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the workflows' decisions, in TypeScript", () => {
  // D1 (owner, 2026-11-10): publish.yml runs on every push of main and asks this first.
  it('release-state: no tag = new, the tag on this commit = rerun, elsewhere = released', () => {
    expect(releaseState(null, 'aaa')).toBe('new');
    expect(releaseState('aaa', 'aaa')).toBe('rerun');
    expect(releaseState('bbb', 'aaa')).toBe('released');
  });

  it('release-state: reads the peeled commit of an annotated tag from ls-remote', () => {
    const annotated = 'tagobj\trefs/tags/v9.9.9\ncommit1\trefs/tags/v9.9.9^{}\n';
    expect(lsRemoteTagCommit(annotated, 'v9.9.9')).toBe('commit1');
    expect(lsRemoteTagCommit('commit2\trefs/tags/v9.9.9\n', 'v9.9.9')).toBe('commit2');
    expect(lsRemoteTagCommit('', 'v9.9.9')).toBe(null);
    // A longer tag with the same prefix is another tag.
    expect(lsRemoteTagCommit('x\trefs/tags/v9.9.90\n', 'v9.9.9')).toBe(null);
  });

  it('release-state: a release version is a plain major.minor.patch', () => {
    expect(isReleaseVersion('3.0.2')).toBe(true);
    expect(isReleaseVersion('3.0.2-rc.1')).toBe(false);
    expect(isReleaseVersion('03.0.2')).toBe(false);
  });

  it('release-state: refuses without GITHUB_SHA, before reading anything', async () => {
    let asked = 0;
    const r = await run(['release-state'], { GITHUB_SHA: undefined }, (a) =>
      main(a, () => {
        asked++;
        return { status: 0, stdout: '', stderr: '' };
      }));
    expect(r.code).toBe(1);
    expect(asked).toBe(0);
    expect(r.outputs).toEqual({});
  });

  // The outputs publish.yml's `if:`s read, for every state (review round 1, 2026-11-13).
  const SHA_A = 'a'.repeat(40);
  const SHA_B = 'b'.repeat(40);
  const ls = (stdout: string) => ({ status: 0, stdout, stderr: '' });

  it('release-state outputs: no tag → a NEW release, every output written', () => {
    expect(decideRelease('9.9.9', SHA_A, ls('')).outputs).toEqual({
      release: 'true',
      state: 'new',
      version: '9.9.9',
      tag: 'v9.9.9',
    });
  });

  it('release-state outputs: the tag on this commit → a RE-RUN', () => {
    const d = decideRelease(
      '9.9.9',
      SHA_A,
      ls(`t\trefs/tags/v9.9.9\n${SHA_A}\trefs/tags/v9.9.9^{}\n`),
    );
    expect([d.code, d.outputs]).toEqual([
      0,
      { release: 'true', state: 'rerun', version: '9.9.9', tag: 'v9.9.9' },
    ]);
  });

  it('release-state outputs: the tag elsewhere → NOT a release, and nothing else written', () => {
    const d = decideRelease('9.9.9', SHA_A, ls(`${SHA_B}\trefs/tags/v9.9.9\n`));
    expect([d.code, d.outputs]).toEqual([0, { release: 'false' }]);
  });

  it('release-state outputs: a failed ls-remote or a non-release version refuses, writing nothing', () => {
    expect(decideRelease('9.9.9', SHA_A, { status: 128, stdout: '', stderr: 'x' }))
      .toMatchObject({ code: 1, outputs: {} });
    expect(decideRelease('9.9.9-rc.1', SHA_A, ls(''))).toMatchObject({ code: 1, outputs: {} });
  });

  it('release-state: the subcommand writes exactly the decision to GITHUB_OUTPUT', async () => {
    const r = await run(['release-state'], { GITHUB_SHA: SHA_A }, (a) => main(a, () => ls('')));
    expect(r.code).toBe(0);
    expect(r.outputs).toEqual({
      release: 'true',
      state: 'new',
      version: jsr.version,
      tag: `v${jsr.version}`,
    });
  });

  it('an unknown subcommand is a usage error; the retired ones are gone', async () => {
    expect((await run(['nope'])).code).toBe(2);
    expect((await run(['release-state', 'extra'])).code).toBe(2);
    // auto-tag.yml's and the tag trigger's subcommands, retired with them (D1, 2026-11-10).
    for (const old of ['tag-check', 'release-cred', 'tag-matches']) {
      expect((await run([old, `v${jsr.version}`])).code, old).toBe(2);
    }
    expect((await run(['oidc-check'])).code).toBe(2);
    expect((await run(['provenance', 'jsr', '1.0.0'])).code).toBe(2);
  });
});

// scripts/release/registry.ts (open-work 54, 2026-11-09): what publish.yml asks JSR and npm. It is
// standalone so the jobs holding the publishing credential install nothing; these tests run its
// functions against a mock network, with no waiting.

/** A fetch that answers from `routes` (URL prefix → status and body), recording each URL. */
function mockNet(routes: Record<string, { status: number; body?: unknown }[]>) {
  const urls: string[] = [];
  const f = ((input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    const key = Object.keys(routes).find((k) => url.startsWith(k));
    const queue = key === undefined ? undefined : routes[key];
    const next = queue && (queue.length > 1 ? queue.shift() : queue[0]);
    const r = next ?? { status: 500 };
    const body = r.body === undefined ? null : JSON.stringify(r.body);
    return Promise.resolve(new Response(body, { status: r.status }));
  }) as typeof fetch;
  return { net: { fetch: f, sleep: () => Promise.resolve() }, urls };
}

const JSR_V = 'https://api.jsr.io/scopes/jrmarcum/packages/binaryang/versions/9.9.9';
const NPM_DOC = 'https://registry.npmjs.org/@synapticforge1%2Fbinaryang';

/** A gzipped tarball holding one `package/package.json`. */
function tgz(manifest: Record<string, unknown>): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(manifest));
  const header = new Uint8Array(512);
  header.set(new TextEncoder().encode('package/package.json'), 0);
  header.set(new TextEncoder().encode(`${body.length.toString(8).padStart(11, '0')}\0`), 124);
  const data = new Uint8Array(Math.ceil(body.length / 512) * 512);
  data.set(body);
  const tar = new Uint8Array(512 + data.length + 1024);
  tar.set(header, 0);
  tar.set(data, 512);
  return new Uint8Array(gzipSync(tar));
}

const goodManifest = {
  name: NPM_NAME,
  version: '9.9.9',
  publishConfig: { access: 'public', provenance: true },
};

describe('registry.ts: what the publish jobs ask JSR and npm', () => {
  it('names the same npm package as scripts/npm/build.ts (it may not import it)', () => {
    expect(REGISTRY_NPM_NAME).toBe(NPM_NAME);
  });

  it('jsr-has: 200 → present, 404 → absent, anything else throws (never "absent")', async () => {
    expect(await jsrHas(mockNet({ [JSR_V]: [{ status: 200, body: {} }] }).net, jsr.name, '9.9.9'))
      .toBe(true);
    expect(await jsrHas(mockNet({ [JSR_V]: [{ status: 404 }] }).net, jsr.name, '9.9.9')).toBe(
      false,
    );
    await expect(jsrHas(mockNet({ [JSR_V]: [{ status: 503 }] }).net, jsr.name, '9.9.9')).rejects
      .toThrow('HTTP 503');
  });

  it('jsr-wait: rides out 404s and errors until 200; gives up after 12 tries', async () => {
    const late = mockNet({
      [JSR_V]: [{ status: 404 }, { status: 503 }, { status: 404 }, { status: 200, body: {} }],
    });
    expect(await jsrWait(late.net, jsr.name, '9.9.9')).toBe(true);
    expect(late.urls.length).toBe(4);
    const never = mockNet({ [JSR_V]: [{ status: 404 }] });
    expect(await jsrWait(never.net, jsr.name, '9.9.9')).toBe(false);
    expect(never.urls.length).toBe(12);
  });

  // npm served 4.0.0 and 4.1.1 3–4 minutes after `npm publish`, past the old 12 × 15 s poll: both
  // publish runs ended red with everything published (2026-11-18, 2026-11-19).
  describe('provenance: the poll', () => {
    const NPM_V = `${NPM_DOC}/9.9.9`;
    const ATT = {
      dist: { attestations: { provenance: { predicateType: 'https://slsa.dev/provenance/v1' } } },
    };
    const quiet = async (f: () => Promise<number>) => {
      const lines: string[] = [];
      const log = console.log;
      console.log = (...a: unknown[]) => void lines.push(a.join(' '));
      try {
        return { code: await f(), lines };
      } finally {
        console.log = log;
      }
    };

    it('npm waits 10 minutes: an attestation on the 17th read (past the old 12) is found', async () => {
      expect(PROVENANCE_POLL.npm.tries * PROVENANCE_POLL.npm.everyMs).toBeGreaterThanOrEqual(
        600_000,
      );
      const late = mockNet({
        [NPM_V]: [...Array(16).fill({ status: 200, body: {} }), { status: 200, body: ATT }],
      });
      const { code } = await quiet(() => provenance(late.net, 'npm', '9.9.9'));
      expect(code).toBe(0);
      expect(late.urls.length).toBe(17);
    });

    it('npm serving the version without provenance: every try, then the attestation error', async () => {
      const never = mockNet({ [NPM_V]: [{ status: 200, body: {} }] });
      const { code, lines } = await quiet(() => provenance(never.net, 'npm', '9.9.9'));
      expect(code).toBe(1);
      expect(never.urls.length).toBe(PROVENANCE_POLL.npm.tries);
      expect(lines.at(-1)).toContain('is on npm, but no provenance attestation appeared in 10 min');
    });

    it('a refusal is named, never read as "no provenance": each attempt and the error say what came back', async () => {
      const blocked = mockNet({ [NPM_V]: [{ status: 429 }] });
      const { code, lines } = await quiet(() => provenance(blocked.net, 'npm', '9.9.9'));
      expect(code).toBe(1);
      expect(lines).toContain('  attempt 1: HTTP 429; retrying in 15s');
      expect(lines.at(-1)).toContain('npm never served');
      expect(lines.at(-1)).toContain('(last: HTTP 429)');
      expect(lines.at(-1)).not.toContain('no provenance attestation');
    });

    it('each read is unique per attempt of the run, and limited to its own timeout', async () => {
      const saved = [process.env['GITHUB_RUN_ID'], process.env['GITHUB_RUN_ATTEMPT']];
      process.env['GITHUB_RUN_ID'] = '7';
      process.env['GITHUB_RUN_ATTEMPT'] = '2';
      try {
        const seen: { url: string; signal: AbortSignal | null | undefined }[] = [];
        const f = ((input: string | URL | Request, init?: RequestInit) => {
          seen.push({ url: String(input), signal: init?.signal });
          return Promise.resolve(new Response(JSON.stringify(ATT), { status: 200 }));
        }) as typeof fetch;
        const { code } = await quiet(() =>
          provenance({ fetch: f, sleep: () => Promise.resolve() }, 'npm', '9.9.9')
        );
        expect(code).toBe(0);
        // "Re-run failed jobs" keeps the run id: the attempt number makes the re-run's URLs new.
        expect(seen[0]!.url).toBe(`${NPM_V}?cb=7-2-1`);
        expect(POLL_READ_TIMEOUT_MS).toBeLessThan(30_000);
      } finally {
        for (
          const [k, v] of [['GITHUB_RUN_ID', saved[0]], ['GITHUB_RUN_ATTEMPT', saved[1]]] as const
        ) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });

    it('a network error is one line, as a workflow command needs', async () => {
      const f =
        (() => Promise.reject(new Error('refused\n::set-output name=x::y'))) as typeof fetch;
      const { code, lines } = await quiet(() =>
        provenance({ fetch: f, sleep: () => Promise.resolve() }, 'npm', '9.9.9')
      );
      expect(code).toBe(1);
      expect(lines.at(-1)).toContain('(last: network error: refused ::set-output name=x::y)');
      expect(lines.every((l) => !l.includes('\n'))).toBe(true);
    });

    it('JSR keeps 12 tries', async () => {
      const never = mockNet({ [`${JSR_V}`]: [{ status: 200, body: { rekorLogId: null } }] });
      const { code } = await quiet(() => provenance(never.net, 'jsr', '9.9.9'));
      expect(code).toBe(1);
      expect(never.urls.length).toBe(12);
    });
  });

  it('npm-state: served → published; in `time` only → burned (npm never reuses); else free', async () => {
    const doc = (versions: string[], time: string[]) => ({
      [NPM_DOC]: [{
        status: 200,
        body: {
          versions: Object.fromEntries(versions.map((v) => [v, {}])),
          time: Object.fromEntries(time.map((v) => [v, '2026-01-01T00:00:00Z'])),
        },
      }],
    });
    expect(await npmState(mockNet(doc(['9.9.9'], ['9.9.9'])).net, '9.9.9')).toBe('published');
    expect(await npmState(mockNet(doc([], ['9.9.9'])).net, '9.9.9')).toBe('burned');
    expect(await npmState(mockNet(doc(['1.0.0'], ['1.0.0'])).net, '9.9.9')).toBe('free');
    expect(await npmState(mockNet({ [NPM_DOC]: [{ status: 404 }] }).net, '9.9.9')).toBe('free');
    await expect(npmState(mockNet({ [NPM_DOC]: [{ status: 502 }] }).net, '9.9.9')).rejects
      .toThrow('HTTP 502');
  });

  it('npm-state: a burned number fails the step (exit 1) before JSR publishes it', async () => {
    const burned = mockNet({ [NPM_DOC]: [{ status: 200, body: { time: { '9.9.9': 'x' } } }] });
    const r = await run(['npm-state', '9.9.9'], {}, (a) => registryMain(a, burned.net));
    expect(r.code).toBe(1);
    expect(r.outputs).toEqual({ state: 'burned' });
    const free = mockNet({ [NPM_DOC]: [{ status: 404 }] });
    const ok = await run(['npm-state', '9.9.9'], {}, (a) => registryMain(a, free.net));
    expect(ok.code).toBe(0);
    expect(ok.outputs).toEqual({ state: 'free' });
  });

  it('free: a NEW number must be unknown to JSR AND npm, or checks stops before the tag', async () => {
    const both = (jsrStatus: number, npmDoc: { status: number; body?: unknown }) =>
      mockNet({ [JSR_V]: [{ status: jsrStatus, body: {} }], [NPM_DOC]: [npmDoc] }).net;
    const free = (net: ReturnType<typeof both>) =>
      run(['free', '9.9.9'], {}, (a) => registryMain(a, net)).then((r) => r.code);
    expect(await free(both(404, { status: 404 }))).toBe(0);
    expect(await free(both(200, { status: 404 }))).toBe(1); // on JSR already
    const burned = { status: 200, body: { time: { '9.9.9': 'x' } } };
    expect(await free(both(404, burned))).toBe(1);
    const published = { status: 200, body: { versions: { '9.9.9': {} }, time: { '9.9.9': 'x' } } };
    expect(await free(both(404, published))).toBe(1);
    // A broken read is never "free".
    await expect(free(both(503, { status: 404 }))).rejects.toThrow('HTTP 503');
    expect((await run(['free', 'v9.9.9'], {}, registryMain)).code).toBe(2);
  });

  it('npm-tarball: the built manifest must be ours, this version, script-free, provenance on', () => {
    expect(tarballProblems(tgz(goodManifest), '9.9.9')).toEqual([]);
    expect(tarballProblems(tgz({ ...goodManifest, scripts: {} }), '9.9.9')).toEqual([]);
    expect(tarballProblems(tgz({ ...goodManifest, scripts: { postinstall: 'x' } }), '9.9.9'))
      .toEqual(['the manifest has scripts (postinstall)']);
    expect(tarballProblems(tgz(goodManifest), '9.9.8')).toEqual(['version is 9.9.9, not 9.9.8']);
    expect(tarballProblems(tgz({ ...goodManifest, name: 'other' }), '9.9.9').length).toBe(1);
    expect(tarballProblems(tgz({ ...goodManifest, publishConfig: {} }), '9.9.9')).toEqual([
      'publishConfig.provenance is not true',
    ]);
    expect(tarballProblems(new Uint8Array([1, 2, 3]), '9.9.9')[0]).toContain('no readable');
  });

  // 3.0.1's npm job failed here: `npm publish npm-pack/x.tgz` is read as a GitHub shorthand.
  it('npm-tarball: the path handed to npm publish is absolute, never `dir/name.tgz`', () => {
    const spec = tarballSpec('npm-pack/synapticforge1-binaryang-9.9.9.tgz');
    expect(isAbsolute(spec)).toBe(true);
    expect(spec.endsWith(join('npm-pack', 'synapticforge1-binaryang-9.9.9.tgz'))).toBe(true);
  });

  it('npm-tarball: exactly one .tgz in the folder; its path becomes the output', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'registry-tgz-'));
    const bytes = tgz(goodManifest);
    const digest = sha256(bytes);
    try {
      expect((await run(['npm-tarball', dir, '9.9.9', digest], {}, registryMain)).code).toBe(1);
      writeFileSync(join(dir, 'a.tgz'), bytes);
      const ok = await run(['npm-tarball', dir, '9.9.9', digest], {}, registryMain);
      expect(ok.code).toBe(0);
      expect(ok.outputs['tarball']).toBe(join(dir, 'a.tgz'));
      mkdirSync(join(dir, 'sub'));
      writeFileSync(join(dir, 'b.tgz'), bytes);
      expect((await run(['npm-tarball', dir, '9.9.9', digest], {}, registryMain)).code).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Security review round 1 (2026-11-13), C12: the npm job publishes the bytes npm-build PACKED.
  // The artifact is found by name, and a manifest check alone passed any tarball with the same
  // name, version and fields.
  it('npm-digest / npm-tarball: the packed sha256 is required, and another tarball is refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'registry-digest-'));
    const packed = tgz(goodManifest);
    // The same manifest, other bytes: what a swapped artifact would look like to the old check.
    const other = tgz({ ...goodManifest, description: 'not what was proven' });
    try {
      writeFileSync(join(dir, 'a.tgz'), packed);
      const d = await run(['npm-digest', dir], {}, registryMain);
      expect(d.code).toBe(0);
      expect(d.outputs['sha256']).toBe(sha256(packed));
      expect(d.outputs['sha256']).toMatch(/^[0-9a-f]{64}$/);
      // without the digest, or a malformed one: the usage, exit 2
      expect((await run(['npm-tarball', dir, '9.9.9'], {}, registryMain)).code).toBe(2);
      expect((await run(['npm-tarball', dir, '9.9.9', 'abc'], {}, registryMain)).code).toBe(2);
      // the packed bytes pass; other bytes with a manifest just as good do not
      expect(tarballProblems(other, '9.9.9')).toEqual([]);
      writeFileSync(join(dir, 'a.tgz'), other);
      const swapped = await run(
        ['npm-tarball', dir, '9.9.9', d.outputs['sha256']!],
        {},
        registryMain,
      );
      expect(swapped.code).toBe(1);
      expect(swapped.outputs['tarball']).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('oidc-check: a diagnostic that never fails the job', async () => {
    const none = {
      ACTIONS_ID_TOKEN_REQUEST_URL: undefined,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: undefined,
    };
    expect((await run(['oidc-check'], none, registryMain)).code).toBe(0);
    expect(
      (await run(['oidc-check'], {
        ACTIONS_ID_TOKEN_REQUEST_URL: 'u',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 't',
      }, registryMain)).code,
    )
      .toBe(0);
  });

  it("provenance: each registry's field, and nothing when it is absent or the body is not JSON", () => {
    expect(jsrRekor('{"rekorLogId":"3346116525"}')).toBe('3346116525');
    expect(jsrRekor('{"rekorLogId":null}')).toBe(''); // 1.13.2 on JSR read like this
    expect(jsrRekor('not json')).toBe('');
    const att =
      '{"dist":{"attestations":{"provenance":{"predicateType":"https://slsa.dev/provenance/v1"}}}}';
    expect(npmProvenance(att)).toBe('https://slsa.dev/provenance/v1');
    expect(npmProvenance('{"dist":{}}')).toBe(''); // 1.13.1 on npm: published by hand
    expect(npmProvenance('')).toBe('');
  });

  it('provenance: the version records it reads', () => {
    expect(provenanceUrl('jsr', '@jrmarcum/binaryang', '1.13.2')).toBe(
      'https://api.jsr.io/scopes/jrmarcum/packages/binaryang/versions/1.13.2',
    );
    expect(provenanceUrl('npm', '@jrmarcum/binaryang', '1.13.2')).toBe(
      'https://registry.npmjs.org/@synapticforge1%2Fbinaryang/1.13.2',
    );
  });

  it('an unknown subcommand, a registry it does not know, or no version is a usage error', async () => {
    expect((await run(['nope'], {}, registryMain)).code).toBe(2);
    expect((await run(['provenance', 'pypi', '1.0.0'], {}, registryMain)).code).toBe(2);
    expect((await run(['provenance', 'jsr'], {}, registryMain)).code).toBe(2);
    expect((await run(['jsr-has', 'v1.0.0'], {}, registryMain)).code).toBe(2);
    expect((await run(['npm-state'], {}, registryMain)).code).toBe(2);
  });
});

// scripts/release/github.ts against a mock GitHub API (workspace letters H30 and H32): the two
// writes that replaced the GitHub CLI. Each case counts the POSTs, because the hazard is a write — a Release
// POSTed for a missing tag CREATES that tag.

const SHA = 'c0ffee0000000000000000000000000000000001';
const OTHER = 'c0ffee0000000000000000000000000000000002';

interface MockState {
  /** tag → its ref object; an annotated tag points at an entry of `tagObjects`. */
  refs: Record<string, { type: string; sha: string }>;
  tagObjects: Record<string, { type: string; sha: string }>;
  releases: Record<string, { tag_name: string; html_url: string; author: { login: string } }>;
  /** Status to answer a POST /releases with; 201 when unset. */
  postStatus?: number;
  /** Status to answer POST /git/tags or POST /git/refs with; 201 when unset. */
  tagObjectStatus?: number;
  refPostStatus?: number;
  /** A created ref points somewhere else (it "does not read back"). */
  refLands?: string;
  /** A created release is not stored (it "does not read back"). */
  dropCreated?: boolean;
  /** Status for GET /git/ref, when not the state's own answer. */
  refStatus?: number;
}

function mockGitHub(state: MockState) {
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  const reply = (status: number, body?: unknown) =>
    Promise.resolve(new Response(body === undefined ? null : JSON.stringify(body), { status }));
  const f = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const path = url.replace('https://api.test/repos/o/r', '');
    const method = init?.method ?? 'GET';
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer tok');
    if (method === 'POST') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      posts.push({ path, body });
      if (path === '/git/tags') {
        if (state.tagObjectStatus !== undefined) return reply(state.tagObjectStatus);
        const sha = `obj-${String(body['tag'])}`;
        state.tagObjects[sha] = { type: String(body['type']), sha: String(body['object']) };
        return reply(201, { sha });
      }
      if (path === '/git/refs') {
        if (state.refPostStatus !== undefined) return reply(state.refPostStatus);
        const name = String(body['ref']).replace('refs/tags/', '');
        state.refs[name] = state.refLands === undefined
          ? { type: 'tag', sha: String(body['sha']) }
          : { type: 'commit', sha: state.refLands };
        return reply(201, { ref: body['ref'] });
      }
      if (state.postStatus !== undefined) return reply(state.postStatus);
      const tag = String(body['tag_name']);
      const rel = {
        tag_name: tag,
        html_url: `https://web.test/r/${tag}`,
        author: { login: 'bot' },
      };
      if (!state.dropCreated) state.releases[tag] = rel;
      return reply(201, rel);
    }
    let m = /^\/git\/ref\/tags\/(.+)$/.exec(path);
    if (m) {
      if (state.refStatus !== undefined) return reply(state.refStatus);
      const o = state.refs[decodeURIComponent(m[1] as string)];
      return o ? reply(200, { object: o }) : reply(404);
    }
    m = /^\/git\/tags\/(.+)$/.exec(path);
    if (m) {
      const o = state.tagObjects[m[1] as string];
      return o ? reply(200, { object: o }) : reply(404);
    }
    m = /^\/releases\/tags\/(.+)$/.exec(path);
    if (m) {
      const r = state.releases[decodeURIComponent(m[1] as string)];
      return r ? reply(200, r) : reply(404);
    }
    return reply(500);
  }) as typeof fetch;
  return { hub: { api: 'https://api.test', repo: 'o/r', token: 'tok', fetch: f }, posts };
}

const rel = {
  tag: 'v9.9.9',
  sha: SHA,
  jsrName: '@jrmarcum/binaryang',
  version: '9.9.9',
  tested: ['Tested on: Windows 11 (win-x64)', 'Other platforms: not yet tested'],
};

describe('github.ts: the GitHub writes, through the REST API (no GitHub CLI)', () => {
  it('release: an annotated tag on the built commit, no page yet → one POST, read back', async () => {
    const { hub, posts } = mockGitHub({
      refs: { 'v9.9.9': { type: 'tag', sha: 'aaa' } },
      tagObjects: { aaa: { type: 'commit', sha: SHA } },
      releases: {},
    });
    const out = await release(hub, rel);
    expect(out.code).toBe(0);
    expect(posts.length).toBe(1);
    expect(posts[0]?.path).toBe('/releases');
    expect(posts[0]?.body).toEqual({
      tag_name: 'v9.9.9',
      name: 'binaryang v9.9.9',
      body: 'JSR: https://jsr.io/@jrmarcum/binaryang@9.9.9\n\n' +
        '- Tested on: Windows 11 (win-x64)\n- Other platforms: not yet tested',
      generate_release_notes: true,
    });
    expect(out.lines.join('\n')).toContain('author bot');
  });

  it('release: a README that does not say what was tested is refused with no write', async () => {
    const { hub, posts } = mockGitHub({
      refs: { 'v9.9.9': { type: 'commit', sha: SHA } },
      tagObjects: {},
      releases: {},
    });
    const out = await release(hub, { ...rel, tested: [] });
    expect(out.code).toBe(1);
    expect(out.lines.join('\n')).toContain('what 9.9.9 was tested on');
    expect(posts.length).toBe(0);
  });

  it("testedOn: the version's own list, whole or not at all", () => {
    const win = '- Tested on: Windows 11 Pro 10.0.26300 (win-x64)';
    const doc = (head: string, ...items: string[]) =>
      ['x', '', head, '', ...items, '', 'y'].join('\n');
    const head = 'Version 9.9.9 was tested on:';
    const good = doc(head, win, '- Other platforms: not yet tested');
    const want = [win.slice(2), 'Other platforms: not yet tested'];
    expect(testedOn(good, '9.9.9')).toEqual(want);
    expect(testedOn(good.replaceAll('\n', '\r\n'), '9.9.9')).toEqual(want);
    // Another version's list (the last release's, left in place) is not this one's.
    expect(testedOn(good, '9.9.8')).toEqual([]);
    expect(testedOn(good, '9.9.90')).toEqual([]);
    expect(testedOn(doc('y'), '9.9.9')).toEqual([]);
    expect(testedOn(doc(head), '9.9.9')).toEqual([]);
    expect(testedOn(doc(head, '- Other platforms: not yet tested'), '9.9.9')).toEqual([]);
    // An unknown platform ID, or a line in another form, is a mistake to fix, not to publish.
    expect(testedOn(doc(head, win, '- Tested on: Solaris (sun-x64)'), '9.9.9')).toEqual([]);
    expect(testedOn(doc(head, win, '- and others'), '9.9.9')).toEqual([]);
  });

  it('release: a lightweight tag peels to itself', async () => {
    const { hub, posts } = mockGitHub({
      refs: { 'v9.9.9': { type: 'commit', sha: SHA } },
      tagObjects: {},
      releases: {},
    });
    expect((await release(hub, rel)).code).toBe(0);
    expect(posts.length).toBe(1);
  });

  it('release: a tag missing on GitHub is refused with NO write (POST would create the tag)', async () => {
    const { hub, posts } = mockGitHub({ refs: {}, tagObjects: {}, releases: {} });
    const out = await release(hub, rel);
    expect(out.code).toBe(1);
    expect(posts.length).toBe(0);
  });

  it('release: a tag naming another commit is refused with no write', async () => {
    const { hub, posts } = mockGitHub({
      refs: { 'v9.9.9': { type: 'tag', sha: 'aaa' } },
      tagObjects: { aaa: { type: 'commit', sha: OTHER } },
      releases: {},
    });
    expect((await release(hub, rel)).code).toBe(1);
    expect(posts.length).toBe(0);
  });

  it('release: a page already there is done — exit 0, no write (re-runs are safe)', async () => {
    const { hub, posts } = mockGitHub({
      refs: { 'v9.9.9': { type: 'commit', sha: SHA } },
      tagObjects: {},
      releases: {
        'v9.9.9': {
          tag_name: 'v9.9.9',
          html_url: 'https://web.test/r/v9.9.9',
          author: { login: 'x' },
        },
      },
    });
    expect((await release(hub, rel)).code).toBe(0);
    expect(posts.length).toBe(0);
  });

  it('release: a refused POST, or a page that does not read back, fails the job', async () => {
    const base = () => ({
      refs: { 'v9.9.9': { type: 'commit', sha: SHA } },
      tagObjects: {},
      releases: {},
    });
    expect((await release(mockGitHub({ ...base(), postStatus: 422 }).hub, rel)).code).toBe(1);
    expect((await release(mockGitHub({ ...base(), dropCreated: true }).hub, rel)).code).toBe(1);
  });

  it('release: a broken tag read throws — it is never taken for "absent"', async () => {
    const { hub, posts } = mockGitHub({ refs: {}, tagObjects: {}, releases: {}, refStatus: 502 });
    await expect(peelTag(hub, 'v9.9.9')).rejects.toThrow('HTTP 502');
    expect(posts.length).toBe(0);
  });

  // D1 (owner, 2026-11-10): CI pushes the tag, after checks, before the page.
  it('tag: no tag yet → an annotated tag object on the commit, its ref, read back', async () => {
    const state: MockState = { refs: {}, tagObjects: {}, releases: {} };
    const { hub, posts } = mockGitHub(state);
    const out = await tag(hub, { tag: 'v9.9.9', sha: SHA });
    expect(out.code).toBe(0);
    expect(posts).toEqual([
      {
        path: '/git/tags',
        body: { tag: 'v9.9.9', message: 'Release v9.9.9', object: SHA, type: 'commit' },
      },
      { path: '/git/refs', body: { ref: 'refs/tags/v9.9.9', sha: 'obj-v9.9.9' } },
    ]);
    expect(await peelTag(hub, 'v9.9.9')).toBe(SHA);
  });

  it('tag: already on this commit is done — exit 0, no write (re-runs are safe)', async () => {
    const { hub, posts } = mockGitHub({
      refs: { 'v9.9.9': { type: 'tag', sha: 'aaa' } },
      tagObjects: { aaa: { type: 'commit', sha: SHA } },
      releases: {},
    });
    expect((await tag(hub, { tag: 'v9.9.9', sha: SHA })).code).toBe(0);
    expect(posts.length).toBe(0);
  });

  it('tag: on another commit is refused with no write (a published tag never moves)', async () => {
    const { hub, posts } = mockGitHub({
      refs: { 'v9.9.9': { type: 'commit', sha: OTHER } },
      tagObjects: {},
      releases: {},
    });
    expect((await tag(hub, { tag: 'v9.9.9', sha: SHA })).code).toBe(1);
    expect(posts.length).toBe(0);
  });

  it('tag: a refused write, or a tag that does not read back, fails the job', async () => {
    const base = (): MockState => ({ refs: {}, tagObjects: {}, releases: {} });
    const noObj = mockGitHub({ ...base(), tagObjectStatus: 403 });
    expect((await tag(noObj.hub, { tag: 'v9.9.9', sha: SHA })).code).toBe(1);
    expect(noObj.posts.length).toBe(1); // no ref written after a failed object
    expect(
      (await tag(mockGitHub({ ...base(), refPostStatus: 422 }).hub, { tag: 'v9.9.9', sha: SHA }))
        .code,
    ).toBe(1);
    expect(
      (await tag(mockGitHub({ ...base(), refLands: OTHER }).hub, { tag: 'v9.9.9', sha: SHA }))
        .code,
    ).toBe(1);
  });

  it('tag: a broken tag read throws before any write — never taken for "absent"', async () => {
    const { hub, posts } = mockGitHub({ refs: {}, tagObjects: {}, releases: {}, refStatus: 502 });
    await expect(tag(hub, { tag: 'v9.9.9', sha: SHA })).rejects.toThrow('HTTP 502');
    expect(posts.length).toBe(0);
  });

  it('main: usage errors exit 2; a missing token exits 1 before any request', async () => {
    const saved = process.env['GITHUB_TOKEN'];
    const err = console.error;
    const log = console.log;
    console.error = () => {};
    console.log = () => {};
    try {
      expect(await githubMain([])).toBe(2);
      expect(await githubMain(['release'])).toBe(2);
      expect(await githubMain(['tag'])).toBe(2);
      expect(await githubMain(['tag', 'v1.0.0', 'extra'])).toBe(2);
      // The retired auto-tag dispatch (D1, 2026-11-10).
      expect(await githubMain(['dispatch', 'publish.yml', 'v1.0.0'])).toBe(2);
      delete process.env['GITHUB_TOKEN'];
      expect(await githubMain(['tag', 'v1.0.0'])).toBe(1);
    } finally {
      console.error = err;
      console.log = log;
      if (saved === undefined) delete process.env['GITHUB_TOKEN'];
      else process.env['GITHUB_TOKEN'] = saved;
    }
  });
});
