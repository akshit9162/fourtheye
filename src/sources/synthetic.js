/**
 * Synthetic monitoring: run scripted user journeys against your sites on a schedule, and fire one event
 * when a journey starts failing and one when it recovers.
 *
 *   { "type": "synthetic", "journeys": "journeys", "every": "5m", "failAfter": 2 }
 *
 * `journeys` is a folder (next to the listener file) of `.mjs` files, each one journey:
 *
 *   export const url = 'https://example.com';
 *   export default async ({ page, url }) => {
 *     await page.goto(url);
 *     await page.getByRole('button', { name: 'Add to cart' }).click();
 *     if (!(await page.getByText('1 item').isVisible())) throw new Error('cart did not update');
 *   };
 *
 * A journey fails when it throws or exceeds `timeout` (default 60s). After `failAfter` failures in a row
 * (default 2, so one flaky run alerts nobody) the source fires { status: "failing", journey, error,
 * screenshot, trace, video }, files kept under ~/.fourtheye/synthetic. When it passes again it fires
 * { status: "recovered", journey, failedSince, failures }. Nothing fires while a journey stays the same.
 *
 * Re-check on demand: POST /hooks/<listener id> runs every journey now (or `{"journey": "name"}`) and
 * answers { results: [{ journey, ok, error }] }, so whoever shipped a fix can confirm it at once.
 *
 * Needs Playwright with Chromium (`npm i playwright && npx playwright install chromium`), resolved from
 * the listener's folder, or `"playwright": "/path/to/node_modules/playwright"`.
 */
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ms, sleep } from '../util.js';

/**
 * One journey's state after one run. Pure. Returns { state, event? }.
 * state: { status: 'passing' | 'failing', streak, since?, failures? }
 */
export function step(prev, result, now, failAfter = 2) {
  const p = prev ?? { status: 'passing', streak: 0 };
  if (result.ok) {
    if (p.status !== 'failing') return { state: { status: 'passing', streak: 0 } };
    return {
      state: { status: 'passing', streak: 0 },
      event: { key: `${result.journey}:recovered:${now}`, data: { status: 'recovered', journey: result.journey, failedSince: p.since, failures: p.failures, at: now } },
    };
  }
  const streak = p.streak + 1;
  if (p.status === 'failing') return { state: { ...p, streak, failures: p.failures + 1 } };
  if (streak < failAfter) return { state: { status: 'passing', streak } };
  const since = now;
  return {
    state: { status: 'failing', streak, since, failures: streak },
    event: { key: `${result.journey}:failing:${since}`, data: { status: 'failing', journey: result.journey, url: result.url, error: result.error, screenshot: result.screenshot, trace: result.trace, video: result.video, since, at: now } },
  };
}

/** Run one journey in a fresh context with video and a trace. Files are kept only when it fails. */
export async function runJourney(browser, journey, { dir, timeout = 60_000 }) {
  mkdirSync(dir, { recursive: true });
  const context = await browser.newContext({ recordVideo: { dir } });
  await context.tracing.start({ screenshots: true, snapshots: true });
  const page = await context.newPage();
  const result = { journey: journey.name, url: journey.url, ok: true };
  let timer;
  try {
    await Promise.race([
      journey.run({ page, url: journey.url }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`journey took longer than ${timeout / 1000}s`)), timeout); }),
    ]);
  } catch (err) {
    Object.assign(result, { ok: false, error: String(err?.message ?? err).slice(0, 2000) });
    result.screenshot = path.join(dir, 'screenshot.png');
    await page.screenshot({ path: result.screenshot, fullPage: true }).catch(() => { delete result.screenshot; });
  } finally {
    clearTimeout(timer);
  }
  if (!result.ok) result.trace = path.join(dir, 'trace.zip');
  await context.tracing.stop(result.ok ? {} : { path: result.trace }).catch(() => {});
  const video = page.video();
  await context.close();
  if (result.ok) rmSync(dir, { recursive: true, force: true });
  else if (video) result.video = await video.path().catch(() => undefined);
  return result;
}

async function loadJourneys(folder) {
  const files = readdirSync(folder).filter((f) => /\.m?js$/.test(f)).sort();
  if (!files.length) throw new Error(`no journeys (*.mjs) in ${folder}`);
  const out = [];
  for (const f of files) {
    const mod = await import(`${pathToFileURL(path.join(folder, f)).href}?t=${Date.now()}`);
    if (typeof mod.default !== 'function') throw new Error(`${f}: export default async ({ page, url }) => { ... }`);
    out.push({ name: f.replace(/\.m?js$/, ''), url: mod.url, run: mod.default });
  }
  return out;
}

async function playwright(cfg) {
  const from = cfg.playwright ?? createRequire(path.join(cfg.baseDir ?? process.cwd(), 'noop.js')).resolve('playwright');
  try {
    return await import(pathToFileURL(from).href);
  } catch {
    throw new Error('synthetic sources need Playwright: npm i playwright && npx playwright install chromium (in the listener folder), or set "playwright" to its path');
  }
}

export default async function* synthetic(cfg, ctx, { launch } = {}) {
  const folder = path.resolve(cfg.baseDir ?? '.', cfg.journeys ?? 'journeys');
  const every = ms(cfg.every ?? '5m');
  const failAfter = cfg.failAfter ?? 2;
  const timeout = ms(cfg.timeout ?? '60s');
  const root = cfg.artifacts ?? path.join(homedir(), '.fourtheye', 'synthetic', ctx.listenerId ?? 'synthetic');
  const open = launch ?? (async () => (await playwright(cfg)).chromium.launch());
  const states = (ctx.cursor.journeys ??= {});
  const pending = [];
  let wake = null;

  const runAll = async (only) => {
    const journeys = (await loadJourneys(folder)).filter((j) => !only || j.name === only);
    const browser = await open();
    try {
      const results = [];
      for (const j of journeys) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const r = await runJourney(browser, j, { dir: path.join(root, j.name, stamp), timeout });
        const { state, event } = step(states[j.name], r, Date.now(), failAfter);
        states[j.name] = state;
        if (event) pending.push(event);
        results.push(r);
      }
      ctx.save?.();
      return results;
    } finally {
      await browser.close();
    }
  };

  const stop = ctx.serve?.(async ({ body }) => {
    let only;
    try { only = JSON.parse(body.toString('utf8') || '{}').journey; } catch {}
    const results = await runAll(only);
    wake?.();
    return { status: 200, body: { results: results.map(({ journey, ok, error }) => ({ journey, ok, error })) } };
  });
  try {
    while (!ctx.signal.aborted) {
      await runAll();
      ctx.ok();
      while (pending.length) yield pending.shift();
      await Promise.race([sleep(every, ctx.signal), new Promise((r) => { wake = r; })]);
      while (pending.length) yield pending.shift();
    }
  } finally {
    stop?.();
  }
}
