import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmp } from './helpers.js';
import synthetic, { runJourney, step } from '../src/sources/synthetic.js';

test('step: alerts after failAfter failures in a row, stays quiet while failing, fires once on recovery', () => {
  const fail = { journey: 'cart', ok: false, error: 'button did nothing' };
  const pass = { journey: 'cart', ok: true };
  let s = step(undefined, fail, 1);
  assert.equal(s.event, undefined, 'one failure is not an alert');
  s = step(s.state, fail, 2);
  assert.equal(s.event.data.status, 'failing');
  assert.equal(s.event.key, 'cart:failing:2');
  s = step(s.state, fail, 3);
  assert.equal(s.event, undefined, 'still failing: nothing new');
  s = step(s.state, pass, 4);
  assert.deepEqual(s.event.data, { status: 'recovered', journey: 'cart', failedSince: 2, failures: 3, at: 4 });
  assert.equal(step(s.state, pass, 5).event, undefined);
  assert.equal(step(step(undefined, fail, 1).state, pass, 2).event, undefined, 'a single blip that passed is not a recovery');
});

// A browser that records what a journey does with it, enough for runJourney.
function fakeBrowser() {
  const made = [];
  return {
    made,
    async newContext({ recordVideo }) {
      const ctx = {
        tracing: { start: async () => {}, stop: async ({ path: p } = {}) => { if (p) writeFileSync(p, 'trace'); } },
        newPage: async () => ({
          goto: async () => {},
          screenshot: async ({ path: p }) => writeFileSync(p, 'png'),
          video: () => ({ path: async () => { const v = path.join(recordVideo.dir, 'v.webm'); writeFileSync(v, 'video'); return v; } }),
        }),
        close: async () => {},
      };
      made.push(ctx);
      return ctx;
    },
    close: async () => {},
  };
}

test('runJourney keeps screenshot, trace and video only when the journey fails', async () => {
  const dir = tmp();
  const ok = await runJourney(fakeBrowser(), { name: 'home', url: 'https://x', run: async ({ page }) => page.goto('https://x') }, { dir: path.join(dir, 'a') });
  assert.equal(ok.ok, true);
  assert.equal(existsSync(path.join(dir, 'a')), false, 'nothing kept for a pass');
  const bad = await runJourney(fakeBrowser(), { name: 'cart', url: 'https://x', run: async () => { throw new Error('Stop did nothing'); } }, { dir: path.join(dir, 'b') });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'Stop did nothing');
  for (const f of [bad.screenshot, bad.trace, bad.video]) assert.ok(existsSync(f), f);
  const slow = await runJourney(fakeBrowser(), { name: 'slow', run: () => new Promise(() => {}) }, { dir: path.join(dir, 'c'), timeout: 50 });
  assert.match(slow.error, /longer than 0.05s/);
});

test('the source fires failing then recovered, and POST /hooks re-checks on demand', async (t) => {
  const dir = tmp();
  mkdirSync(path.join(dir, 'journeys'));
  const flag = path.join(dir, 'broken');
  writeFileSync(flag, '');
  writeFileSync(path.join(dir, 'journeys', 'cart.mjs'), `import { existsSync } from 'node:fs';
export const url = 'https://shop.example';
export default async () => { if (existsSync(${JSON.stringify(flag)})) throw new Error('add to cart did nothing'); };`);
  const ac = new AbortController();
  let handler;
  const ctx = { signal: ac.signal, cursor: {}, ok() {}, save() {}, listenerId: 't', serve: (fn) => { handler = fn; return () => {}; } };
  t.after(async () => { ac.abort(); await gen.return(); });
  const gen = synthetic({ type: 'synthetic', baseDir: dir, every: '1h', failAfter: 2, artifacts: path.join(dir, 'art') }, ctx, { launch: async () => fakeBrowser() });

  const first = gen.next();                                   // run 1 fails (1 of 2), then sleeps an hour
  await new Promise((r) => setTimeout(r, 200));
  let res = await handler({ body: Buffer.from('{}') });         // re-check: run 2 fails, alert
  assert.deepEqual(res.body.results.map((r) => [r.journey, r.ok]), [['cart', false]]);
  const failing = (await first).value;
  assert.equal(failing.data.status, 'failing');
  assert.equal(failing.data.error, 'add to cart did nothing');
  assert.ok(existsSync(failing.data.screenshot));

  const second = gen.next();
  await new Promise((r) => setTimeout(r, 50));
  const { rmSync } = await import('node:fs');
  rmSync(flag);                                                // the fix ships
  res = await handler({ body: Buffer.from(JSON.stringify({ journey: 'cart' })) });
  assert.deepEqual(res.body.results, [{ journey: 'cart', ok: true, error: undefined }]);
  const recovered = (await second).value;
  assert.equal(recovered.data.status, 'recovered');
  assert.equal(recovered.data.failures, 3, 'run 1 (blip), the re-check that alerted, and the scheduled run before the fix');
});
