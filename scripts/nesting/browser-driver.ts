// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * Runs on NODE (Playwright's runtime), started by `browsers.ts`: one browser, and for each job
 * (stage, shape) the deepest nesting a FRESH page completes, bisected to within 2% as
 * `capacity.ts` does on a runtime. Each probe is a new page loading `<url>?stage=…&shape=…&depth=…`;
 * the page sets `globalThis.__probe` to `ok`, `deep …` or `error …` (`stages.ts`' `verdict`).
 * Prints one JSON line per job: `{ browser, version, stage, shape, capacity }`.
 *
 * With a depth last, that depth alone is tried, a few pages at once: only what fails is printed,
 * then a count, and the exit code is 1 if anything failed (`browsers.ts --at`).
 *
 * Usage: node browser-driver.ts <url> <BrowserSpec JSON> <[stage, shape][] JSON> [depth]
 */

import process from 'node:process';
import { type Browser, chromium, firefox, webkit } from 'playwright';
import type { BrowserSpec } from '../browsers/driver.ts';

const ENGINES = { chromium, firefox, webkit };
const CAP = 100_000;
/** Pages at once when one depth is tried. */
const PAGES = 4;
const [url, specJson, jobsJson, atText] = process.argv.slice(2);
if (!url || !specJson || !jobsJson) {
  console.error('usage: node browser-driver.ts <url> <BrowserSpec JSON> <jobs JSON>');
  process.exit(2);
}
const spec = JSON.parse(specJson) as BrowserSpec;
const jobs = JSON.parse(jobsJson) as [string, string][];

/** The browser, launched again when a probe takes it down (WebKit closed on -O3 at depth). */
let browser: Browser = await launch();
async function launch(): Promise<Browser> {
  return await ENGINES[spec.engine].launch({
    headless: true,
    ...(spec.channel ? { channel: spec.channel } : {}),
    ...(spec.executablePath ? { executablePath: spec.executablePath } : {}),
  });
}

/**
 * One probe in a fresh page. The page does its work while it loads, so the navigation waits only
 * for the response to arrive (`commit`) and the verdict gets PROBE_MS: a deep optimizer run is
 * slow, and a 30 s load limit read as failures that were only time (Firefox, -O3).
 */
const PROBE_MS = 10 * 60_000;
async function probe(stage: string, shape: string, depth: number): Promise<string> {
  if (!browser.isConnected()) browser = await launch();
  let page;
  try {
    page = await browser.newPage();
    await page.goto(`${url}?stage=${stage}&shape=${shape}&depth=${depth}`, {
      waitUntil: 'commit',
      timeout: PROBE_MS,
    });
    await page.waitForFunction(
      () => (globalThis as { __probe?: string }).__probe !== undefined,
      null,
      { timeout: PROBE_MS, polling: atText === undefined ? 500 : 20 },
    );
    return await page.evaluate(() => (globalThis as { __probe?: string }).__probe!);
  } catch (e) {
    const closed = !browser.isConnected();
    const why = (e instanceof Error ? e.message : String(e)).split('\n')[0]!.slice(0, 120);
    return `error ${closed ? 'the browser closed (out of memory?): ' : ''}${why}`;
  } finally {
    await page?.close().catch(() => {});
  }
}

async function capacity(stage: string, shape: string): Promise<string> {
  let lo = 0;
  let hi = 0;
  let other = '';
  for (let d = 256; d <= CAP; d *= 2) {
    const r = await probe(stage, shape, d);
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
    const r = await probe(stage, shape, mid);
    if (r === 'ok') lo = mid;
    else {
      if (!r.startsWith('deep')) other = r;
      hi = mid;
    }
  }
  return `${lo}${other ? ` (a non-stack failure was seen: ${other.slice(0, 100)})` : ''}`;
}

try {
  const version = browser.version();
  if (atText === undefined) {
    for (const [stage, shape] of jobs) {
      const c = await capacity(stage, shape);
      console.log(JSON.stringify({ browser: spec.name, version, stage, shape, capacity: c }));
    }
  } else {
    let next = 0;
    let failed = 0;
    await Promise.all(Array.from({ length: PAGES }, async () => {
      while (next < jobs.length) {
        const [stage, shape] = jobs[next++]!;
        const r = await probe(stage, shape, Number(atText));
        if (r === 'ok') continue;
        failed++;
        console.log(`${spec.name} ${stage} ${shape} fails at ${atText}: ${r.slice(0, 120)}`);
      }
    }));
    const held = `${jobs.length - failed} of ${jobs.length} hold ${atText} levels`;
    console.log(`${spec.name} ${version}: ${held}`);
    if (failed > 0) process.exitCode = 1;
  }
} finally {
  await browser.close().catch(() => {});
}
