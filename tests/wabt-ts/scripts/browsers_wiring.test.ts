// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// The real-browser job (open-work 28.3, 2026-10-13) runs the browsers the owner named: "chromium
// based, firefox, opera, vivaldi, brave, edge", and Safari (owner: "add safari instead of
// duckduckgo"), as WebKit, its engine; Vivaldi removed again (owner, 2026-10-13: "lets remove
// vivaldi from the checks"; it never ran headless on CI). Pinned: that list and each browser's
// engine, and that CI
// installs them and runs the job with `--require-all`, so a browser that cannot launch FAILS there
// rather than being skipped as it is on a machine that lacks it.

import { describe, it } from 'node:test';
import { expect } from '@std/expect';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import {
  browserSpecs,
  guarded,
  isFirefoxEsr,
  isVendorBinary,
  judgeDriverOutput,
  parseOnly,
  parseReports,
  reportKind,
  selectSpecs,
  VENDOR_FILES,
} from '../../../scripts/check-browsers.ts';

describe('the real-browser job', () => {
  it("runs the owner's browsers, each on its engine", () => {
    const byName = new Map(browserSpecs().map((s) => [s.name, s.engine]));
    expect([...byName.keys()].sort()).toEqual(
      ['brave', 'chrome', 'chromium', 'edge', 'firefox', 'firefox-esr', 'opera', 'safari'],
    );
    expect(byName.get('safari')).toBe('webkit');
    expect(byName.get('firefox')).toBe('firefox');
    expect(byName.get('firefox-esr')).toBe('firefox');
    for (const n of ['chromium', 'chrome', 'edge', 'brave', 'opera']) {
      expect([n, byName.get(n)]).toEqual([n, 'chromium']);
    }
  });

  // Review round 1 (2026-11-13): `--only=chrom,edgee --require-all` checked NO browser, exit 0.
  it('--only refuses an unknown, an empty or a repeated name; it never selects nothing', () => {
    const specs = browserSpecs();
    expect(selectSpecs(specs).length).toBe(specs.length);
    expect(selectSpecs(specs, ['chrome', 'edge']).map((s) => s.name)).toEqual(['chrome', 'edge']);
    expect(() => selectSpecs(specs, ['chrom', 'edgee'])).toThrow('"chrom", "edgee"');
    expect(() => selectSpecs(specs, ['chrome', 'operaa'])).toThrow('"operaa"');
    expect(() => selectSpecs(specs, [])).toThrow('(empty)');
    expect(() => selectSpecs(specs, ['chrome', 'chrome'])).toThrow('twice');
  });

  // Review round 1 (2026-11-13): Brave and Opera are found by PATH or an environment variable, and
  // nothing checked that the binary launched was the browser named.
  it('a Brave or Opera binary must be that vendor\'s: another binary is "missing", with why', () => {
    // The real installs (round 3 listed both debs): Brave's binary and its launcher, Opera's binary
    // under opera-stable/ (`/usr/bin/opera` is a symlink to it), and the Windows executables.
    for (
      const p of [
        '/opt/brave.com/brave/brave',
        '/opt/brave.com/brave/brave-browser',
        '/usr/bin/brave-browser-stable',
        'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
      ]
    ) expect(isVendorBinary(p, 'brave'), p).toBe(true);
    for (
      const p of ['/usr/lib/x86_64-linux-gnu/opera-stable/opera', 'C:/x/Programs/Opera/opera.exe']
    ) expect(isVendorBinary(p, 'opera'), p).toBe(true);
    // browserSpecs' own candidates are each such a name.
    const src = readFileSync(
      new URL('../../../scripts/check-browsers.ts', import.meta.url),
      'utf8',
    );
    expect(src).toContain("'/usr/lib/x86_64-linux-gnu/opera-stable/opera'");
    expect(src).not.toContain("'/usr/lib/x86_64-linux-gnu/opera/opera'");
    // Not the vendor's binary: the name elsewhere in the path (round 2), or only a prefix (round 3).
    for (
      const [p, v] of [
        ['/srv/brave/google-chrome', 'brave'],
        ['/usr/bin/cooperative', 'opera'],
        ['/opt/opera/chrome', 'opera'],
        ['/usr/bin/bravery', 'brave'],
        ['/usr/bin/operabeta', 'opera'],
        ['/usr/bin/opera_autoupdate', 'opera'],
        [resolve('package.json'), 'brave'],
      ]
    ) expect(isVendorBinary(p!, v!), p).toBe(false);
  });

  /** browserSpecs() with one environment variable set, restored afterwards. */
  const withEnv = (name: string, value: string, spec: string) => {
    const saved = process.env[name];
    process.env[name] = value;
    try {
      return browserSpecs().find((s) => s.name === spec)!;
    } finally {
      if (saved === undefined) delete process.env[name];
      else process.env[name] = saved;
    }
  };

  it('a wrong binary named by BINARYANG_BRAVE or BINARYANG_OPERA is refused, not launched', () => {
    for (const [name, spec] of [['BINARYANG_BRAVE', 'brave'], ['BINARYANG_OPERA', 'opera']]) {
      const s = withEnv(name!, resolve('package.json'), spec!);
      expect(s.executablePath, name).toBeUndefined();
      expect(s.missing, name).toContain(`is not a ${spec} executable`);
      // The reason names the rule as it is (round 4: it still said "does not start with").
      expect(s.missing, name).toContain(`is none of ${VENDOR_FILES[spec!]!.join(', ')}`);
    }
  });

  it("finds Brave in Scoop's folder, SCOOP naming it (win-x64)", () => {
    const root = mkdtempSync(join(tmpdir(), 'binaryang-scoop-'));
    const named = process.env['BINARYANG_BRAVE'];
    delete process.env['BINARYANG_BRAVE'];
    try {
      const dir = join(root, 'apps', 'brave', 'current');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'brave.exe'), '');
      const s = withEnv('SCOOP', root, 'brave');
      expect(s.missing).toBeUndefined();
      expect(resolve(s.executablePath!)).toBe(join(dir, 'brave.exe'));
    } finally {
      if (named !== undefined) process.env['BINARYANG_BRAVE'] = named;
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Every Firefox's executable has one name: only its application.ini says it is an ESR.
  it('Firefox ESR: an ESR build, started without Playwright; another Firefox is refused', () => {
    const root = mkdtempSync(join(tmpdir(), 'binaryang-esr-'));
    try {
      const exe = join(root, 'firefox.exe');
      writeFileSync(exe, '');
      const source = (repo: string) =>
        writeFileSync(
          join(root, 'application.ini'),
          `[App]\r\nName=Firefox\r\nSourceRepository=https://hg.mozilla.org/releases/${repo}\r\n`,
        );
      expect(isFirefoxEsr(exe)).toBe(false); // no application.ini
      source('mozilla-release');
      expect(isFirefoxEsr(exe)).toBe(false);
      expect(withEnv('BINARYANG_FIREFOX_ESR', exe, 'firefox-esr').missing).toContain(
        'not a Firefox ESR',
      );
      source('mozilla-esr153');
      expect(isFirefoxEsr(exe)).toBe(true);
      const s = withEnv('BINARYANG_FIREFOX_ESR', exe, 'firefox-esr');
      expect([s.missing, s.stock, s.executablePath]).toEqual([undefined, true, exe]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a BINARYANG_* path that does not exist is passed over, never launched', () => {
    const s = withEnv('BINARYANG_OPERA', resolve('no-such-dir/opera'), 'opera');
    expect(s.executablePath ?? '').not.toContain('no-such-dir');
    expect(s.missing ?? '').not.toContain('is not a');
  });

  // Round 2 (2026-11-13): a second `--only=` was ignored, so `--only=chrome --only=edge` tested
  // Chrome alone; a bare or space-separated `--only` ran everything.
  it('one --only=<names> flag, in its = form', () => {
    expect(parseOnly(['--require-all'])).toBeUndefined();
    expect(parseOnly(['--only=chrome,edge,'])).toEqual(['chrome', 'edge']);
    expect(() => parseOnly(['--only=chrome', '--only=edge'])).toThrow('2 times');
    expect(() => parseOnly(['--only', 'chrome'])).toThrow('--only=<names>');
    // Round 3: an argument it does not know is refused, never ignored.
    for (const a of ['--onlyx=chrome', '--only-foo', '--ONLY=chrome', '--requireall', 'chrome']) {
      expect(() => parseOnly(['--require-all', a]), a).toThrow('unknown argument');
    }
    expect(parseOnly(['--require-all', '--only=chrome'])).toEqual(['chrome']);
  });

  // Review round 4 (2026-11-13): a report with neither a result nor an error added nothing to the
  // browser's problems, so the browser counted as passed.
  it('a driver report with neither a result nor an error is a failure, never a pass', () => {
    expect(reportKind(undefined)).toBe('none');
    expect(reportKind({ error: 'x' })).toBe('error');
    expect(reportKind({ result: { loaded: [], loadFailed: [], modules: [] } })).toBe('result');
    // Round 5: a result without the harness's lists crashed the loop, hiding later browsers.
    for (
      const result of [{}, { modules: [] }, { loaded: [], loadFailed: 'x', modules: [] }, 1, 'x']
    ) {
      expect(reportKind({ result } as never), JSON.stringify(result)).toBe('malformed');
    }
    for (const r of [{}, { result: null }, { result: '' }, { error: '' }] as never[]) {
      expect(reportKind(r), JSON.stringify(r)).toBe('empty');
    }
    const src = readFileSync(
      new URL('../../../scripts/check-browsers.ts', import.meta.url),
      'utf8',
    );
    expect(src).toMatch(
      /kind === 'empty'\) \{\n(?:\s*\/\/[^\n]*\n)*\s*bad\.push\('the driver reported neither a result nor an error'\)/,
    );
    expect(src).toMatch(/kind === 'malformed'\) \{\n\s*bad\.push\(/);
  });

  // Review round 6 (2026-11-13, run): one bad driver line, or one malformed result, stopped the
  // verdict on EVERY browser after it. Now each fails its own browser only.
  it('a line that is not a report is set aside, never thrown', () => {
    const out = [
      '{"name":"chrome","result":{"loaded":[],"loadFailed":[],"modules":[]}}',
      '{not json',
      '{"no":"name"}',
      'plain text is ignored',
      '{"name":"edge","error":"x"}',
    ].join('\n');
    const { reports, unreadable } = parseReports(out);
    expect(reports.map((r) => r.name)).toEqual(['chrome', 'edge']);
    expect(unreadable).toEqual(['{not json', '{"no":"name"}']);
  });

  // Round 7 (2026-11-13, run): a good edge report followed by a failing one passed (the first
  // won); a stray `{junk` line next to good reports passed; a report for a browser not run vanished.
  // Round 8: and each such problem is the BROWSER's failure — its line reads ✗, never ✓.
  it("a browser's driver output must be exactly its one report; anything else fails it", () => {
    const edge = '{"name":"edge","error":"x"}';
    expect(judgeDriverOutput('edge', edge)).toEqual({
      report: { name: 'edge', error: 'x' },
      problems: [],
    });
    expect(judgeDriverOutput('edge', `${edge}\n${edge}`).problems).toEqual([
      '2 reports for edge; the driver prints one',
    ]);
    expect(judgeDriverOutput('edge', `${edge}\n{junk`).problems).toEqual([
      'a driver line that is not a report: {junk',
    ]);
    expect(judgeDriverOutput('edge', `${edge}\n{"name":"safari"}`).problems).toEqual([
      'a report naming another browser: "safari"',
    ]);
    expect(judgeDriverOutput('edge', '{"name":"chrome"}').report).toBeUndefined();
    // The verdict starts each browser's problems from them, and never skips one that has any.
    const src = readFileSync(
      new URL('../../../scripts/check-browsers.ts', import.meta.url),
      'utf8',
    );
    expect(src).toContain(
      "const { report: r, problems } = judgeDriverOutput(spec.name, outputs.get(spec.name) ?? '');",
    );
    expect(src).toContain('const bad: string[] = [...problems];');
    expect(src).toContain('if (notInstalled && !requireAll && problems.length === 0) {');
    expect(src).not.toContain('reportSetProblems');
  });

  it("a judgement that throws becomes that browser's failure", () => {
    const bad: string[] = [];
    guarded(bad, () => {
      bad.push('first problem');
      throw new TypeError('null is not an object');
    });
    expect(bad).toEqual([
      'first problem',
      'the report could not be judged: null is not an object',
    ]);
    const fine: string[] = [];
    guarded(fine, () => {});
    expect(fine).toEqual([]);
    // The verdict loop parses with parseReports and judges a result inside guarded().
    const src = readFileSync(
      new URL('../../../scripts/check-browsers.ts', import.meta.url),
      'utf8',
    );
    expect(src).toContain('const { reports, unreadable } = parseReports(out);'); // judgeDriverOutput
    expect(src).not.toMatch(/\.map\(\(l\) =>\s*JSON\.parse\(l\)/);
    expect(src).toMatch(/guarded\(bad, \(\) => \{\n\s*const res = r!\.result!;/);
  });

  // LOCAL work since 2026-11-18 (workspace review standard, letter H37: every gate runs locally,
  // CI only publishes). The gate REQUIRES the browsers the dev machine runs — a missing one fails,
  // never skips: one per engine version that matters (owner, 2026-12-22; cmem/platforms.md).
  it('is a gate step that requires every browser this machine runs', () => {
    const gate = readFileSync(new URL('../../../scripts/gate.ts', import.meta.url), 'utf8');
    expect(gate).toMatch(
      /'browsers',\s+bun\('run', 'browsers', '--require-all', '--only=brave,firefox,firefox-esr,safari'\)/,
    );
  });
});
