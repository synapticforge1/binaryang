// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.

/**
 * Drives real browsers through Playwright (open-work 28.3; owner, 2026-10-13: "Playwright").
 * Runs on NODE, which Playwright supports (`check-browsers.ts`, on Bun, builds and serves the page
 * and starts this on the referee Node). For each browser spec: launch it headless, open the page,
 * wait for the harness's `__result`, and print one JSON line, `{ name, version, result }` or
 * `{ name, error }`. A `stock` spec (Firefox ESR) is started without Playwright: the page POSTs its
 * result to this process.
 *
 *   node scripts/browsers/driver.ts <page-url> '<BrowserSpec[] as JSON>'
 */

import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import process from 'node:process';
import { chromium, firefox, type Page, webkit } from 'playwright';
import { visitStock } from './stock.ts';

/** One browser to run: an engine Playwright drives, and how to find this browser's build. */
export interface BrowserSpec {
  name: string;
  engine: 'chromium' | 'firefox' | 'webkit';
  /** An installed Chrome / Edge, by Playwright channel (`chrome`, `msedge`). */
  channel?: string;
  /** Any other Chromium-based browser (Brave, Opera): its executable. */
  executablePath?: string;
  /** Started as its users run it, by `executablePath`, not through Playwright. */
  stock?: true;
}

const ENGINES = { chromium, firefox, webkit };
const [url, specsJson] = process.argv.slice(2);
if (!url || !specsJson) {
  console.error('usage: node driver.ts <page-url> <BrowserSpec[] JSON>');
  process.exit(2);
}
/**
 * `p`, or a rejection after `ms`. The timer also keeps the process alive: a promise that never
 * settled let Node exit 13 with no output (Vivaldi's `newPage()` on CI, 2026-10-13; Vivaldi is
 * no longer run).
 */
function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_ok, bad) => {
    timer = setTimeout(() => bad(new Error(`${what} did not settle in ${ms / 1000} s`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** Launches the spec's browser and opens a page: the page, the browser's version, and a closer. */
async function open(spec: BrowserSpec): Promise<{
  page: Page;
  version: string;
  close: () => Promise<void>;
}> {
  const options = {
    headless: true,
    ...(spec.channel ? { channel: spec.channel } : {}),
    ...(spec.executablePath ? { executablePath: spec.executablePath } : {}),
  };
  const browser = await within(ENGINES[spec.engine].launch(options), 120_000, 'the launch');
  try {
    const page = await within(browser.newPage(), 60_000, 'newPage');
    return { page, version: browser.version(), close: () => browser.close() };
  } catch (e) {
    await within(browser.close(), 30_000, 'close').catch(() => {});
    throw e;
  }
}

/**
 * A browser's error, bounded: its head and its TAIL. A failed launch's message is Playwright's
 * summary, the whole launch command line, and only then the browser's own log — so a plain cut at
 * 400 characters kept the command and dropped the cause (Opera on CI, 2026-11-11).
 */
function errorReport(e: unknown, head = 300, tail = 2000): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.length <= head + tail ? m : `${m.slice(0, head)} … ${m.slice(-tail)}`;
}

/** The harness's result from a stock browser: the page POSTs it here, to a path only it is told. */
async function runStock(spec: BrowserSpec): Promise<{ version: string; result: unknown }> {
  const path = `/${randomUUID()}`;
  let report!: (body: string) => void;
  const done = new Promise<string>((ok) => (report = ok));
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== path) return void res.writeHead(404).end();
    let body = '';
    req.setEncoding('utf8').on('data', (d: string) => (body += d)).on('end', () => {
      res.end();
      report(body);
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const to = `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
  try {
    const kind = spec.engine === 'firefox' ? 'firefox' : 'chromium';
    const body = await visitStock(
      { name: spec.name, exe: spec.executablePath!, kind },
      `${url}?report=${encodeURIComponent(to)}`,
      done,
      20 * 60_000,
    );
    const result = JSON.parse(body) as { userAgent?: string };
    const version = /(?:Firefox|Chrome)\/([\d.]+)/.exec(result.userAgent ?? '')?.[1] ?? '?';
    return { version, result };
  } finally {
    server.close();
  }
}

for (const spec of JSON.parse(specsJson) as BrowserSpec[]) {
  try {
    if (spec.stock) {
      console.log(JSON.stringify({ name: spec.name, ...await runStock(spec) }));
      continue;
    }
    const { page, version, close } = await open(spec);
    // Every step bounded and named, so a step that never settles is reported by name (Vivaldi on
    // CI exited 13 in silence before this).
    try {
      const consoleErrors: string[] = [];
      page.on('pageerror', (e) => consoleErrors.push(String(e).slice(0, 200)));
      await within(page.goto(url, { waitUntil: 'load' }), 60_000, 'goto');
      await within(
        page.waitForFunction(
          () => (globalThis as { __result?: unknown }).__result !== undefined,
          null,
          {
            timeout: 20 * 60_000,
            polling: 1000,
          },
        ),
        21 * 60_000,
        'waiting for the harness',
      );
      const result = await within(
        page.evaluate(() => (globalThis as { __result?: unknown }).__result),
        60_000,
        'reading the result',
      );
      console.log(
        JSON.stringify({ name: spec.name, version, result, consoleErrors }),
      );
    } finally {
      await within(close(), 30_000, 'close').catch(() => {});
    }
  } catch (e) {
    console.log(JSON.stringify({ name: spec.name, error: errorReport(e) }));
  }
}
