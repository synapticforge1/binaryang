// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * Runs on NODE (Playwright's runtime), started by `browsers.ts`: one browser, and for each job
 * (stage, shape) the deepest nesting a FRESH page completes, bisected to within 2% as
 * `capacity.ts` does on a runtime. Each probe is a new page loading `<url>?stage=…&shape=…&depth=…`;
 * the page sets `globalThis.__probe` to `ok`, `deep …` or `error …` (`stages.ts`' `verdict`).
 * Prints one JSON line per job: `{ browser, version, stage, shape, capacity }`.
 *
 * Usage: node browser-driver.ts <url> <BrowserSpec JSON> <[stage, shape][] JSON>
 */

import process from 'node:process';
import { type Browser, chromium, firefox, webkit } from 'playwright';
import type { BrowserSpec } from '../browsers/driver.ts';

const ENGINES = { chromium, firefox, webkit };
const CAP = 100_000;
const [url, specJson, jobsJson] = process.argv.slice(2);
if (!url || !specJson || !jobsJson) {
  console.error('usage: node browser-driver.ts <url> <BrowserSpec JSON> <jobs JSON>');
  process.exit(2);
}
const spec = JSON.parse(specJson) as BrowserSpec;
const jobs = JSON.parse(jobsJson) as [string, string][];

async function probe(
  browser: Browser,
  stage: string,
  shape: string,
  depth: number,
): Promise<string> {
  const page = await browser.newPage();
  try {
    await page.goto(`${url}?stage=${stage}&shape=${shape}&depth=${depth}`, { waitUntil: 'load' });
    await page.waitForFunction(
      () => (globalThis as { __probe?: string }).__probe !== undefined,
      null,
      { timeout: 120_000, polling: 200 },
    );
    return await page.evaluate(() => (globalThis as { __probe?: string }).__probe!);
  } catch (e) {
    return `error ${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`;
  } finally {
    await page.close().catch(() => {});
  }
}

async function capacity(browser: Browser, stage: string, shape: string): Promise<string> {
  let lo = 0;
  let hi = 0;
  let other = '';
  for (let d = 256; d <= CAP; d *= 2) {
    const r = await probe(browser, stage, shape, d);
    if (r === 'ok') lo = d;
    else {
      if (!r.startsWith('deep')) other = r;
      hi = d;
      break;
    }
  }
  if (hi === 0) return `>=${lo}`;
  if (lo === 0) return `<256${other ? ` (${other.slice(0, 100)})` : ''}`;
  while (hi - lo > Math.max(2, lo * 0.02)) {
    const mid = Math.floor((lo + hi) / 2);
    const r = await probe(browser, stage, shape, mid);
    if (r === 'ok') lo = mid;
    else {
      if (!r.startsWith('deep')) other = r;
      hi = mid;
    }
  }
  return `${lo}${other ? ` (a non-stack failure was seen: ${other.slice(0, 100)})` : ''}`;
}

const browser = await ENGINES[spec.engine].launch({
  headless: true,
  ...(spec.channel ? { channel: spec.channel } : {}),
  ...(spec.executablePath ? { executablePath: spec.executablePath } : {}),
});
try {
  const version = browser.version();
  for (const [stage, shape] of jobs) {
    const c = await capacity(browser, stage, shape);
    console.log(JSON.stringify({ browser: spec.name, version, stage, shape, capacity: c }));
  }
} finally {
  await browser.close().catch(() => {});
}
