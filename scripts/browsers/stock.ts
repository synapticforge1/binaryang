// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * Starts a STOCK browser as its users run it, no automation, on a page that reports back by itself:
 * how the D4 probe (`probe/engines.ts`) reaches every installed browser, and `driver.ts` Firefox
 * ESR (Playwright drives only its own patched Firefox). `node:` only: it runs on Bun and on Node.
 */

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import process from 'node:process';

/** The most one round of stopping a browser may take: it is tried again. */
const STOP_MS = 60_000;

/**
 * Opens `url` in the browser at `exe`, headless, in a fresh profile, and waits for `done`: the
 * promise the caller settles when the page has reported. The browser's processes are then stopped
 * and the profile removed, whatever happened. Rejects when the browser does not start, or `ms` pass.
 */
export async function visitStock<T>(
  browser: { name: string; exe: string; kind: 'chromium' | 'firefox' },
  url: string,
  done: Promise<T>,
  ms: number,
): Promise<T> {
  const { name, exe, kind } = browser;
  const profile = mkdtempSync(join(tmpdir(), `binaryang-${name}-`));
  // Stop EVERY process whose command line names this run's profile: killing the launcher is not
  // enough (Edge's helpers outlived it, 2026-10-23, and a relaunched helper is not in its tree).
  // win-x64 / win-arm64: no process groups, so the profile's processes are found by command line.
  const stop = () =>
    process.platform === 'win32'
      ? spawnSync('powershell', [
        '-NoProfile',
        '-Command',
        `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${
          basename(profile)
        }*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
      ], { stdio: 'ignore', timeout: STOP_MS })
      : spawnSync('pkill', ['-f', basename(profile)], { stdio: 'ignore', timeout: STOP_MS });
  const args = kind === 'firefox' ? ['-headless', '-no-remote', '-profile', profile, url] : [
    '--headless=new',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    url,
  ];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      done,
      new Promise<never>((_ok, bad) => {
        spawn(exe, args, { stdio: 'ignore' }).on('error', bad);
        timer = setTimeout(
          () => bad(new Error(`${name}: no results in ${ms / 60_000} minutes`)),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    await new Promise((r) => setTimeout(r, 1000));
    stop();
    for (let i = 0; i < 10; i++) {
      try {
        rmSync(profile, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 1000));
        stop();
      }
    }
  }
}
