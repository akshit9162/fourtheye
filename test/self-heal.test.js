import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fakeSource, sink, tmp, until } from './helpers.js';

process.env.FOURTHEYE_REFILTER_MS = '50';
process.env.FOURTHEYE_TICK_MS = '20';
const { Listener, normalize } = await import('../src/listener.js');
const { askAgent } = await import('../src/agent.js');
const { Daemon, stuckUrl } = await import('../src/daemon.js');

test('a filter that fails (usage limit) is asked again later instead of losing the event', async () => {
  const dir = tmp();
  const flag = path.join(dir, 'limited');
  writeFileSync(flag, '');
  const fake = path.join(dir, 'agent.sh');
  // Like `claude -p` at its usage limit: the reason on stdout, exit 1. Then it recovers.
  writeFileSync(fake, `#!/bin/sh\ncat >/dev/null\nif [ -f ${JSON.stringify(flag)} ]; then echo 'Claude AI usage limit reached'; exit 1; fi\necho '{"act": true, "reason": "a bug"}'\n`);
  chmodSync(fake, 0o755);
  const src = fakeSource();
  const out = sink();
  const l = new Listener(normalize({ id: 'issues', source: src.source, agent: { prompt: 'bug?', command: fake }, do: out.action }), { stateDir: tmp(), onAlert: () => {} }).start();
  src.send({ key: 'i1', data: { title: 'crash on empty diff' } });
  await until(() => l.state.recent.some((r) => /usage limit reached \(will ask again\)/.test(r.outcome)));
  assert.equal(out.read().length, 0);
  const { rmSync } = await import('node:fs');
  rmSync(flag);
  await until(() => out.read().length === 1);
  assert.equal(out.read()[0].data.title, 'crash on empty diff');
  assert.equal(l.state.refilter.length, 0);
  await l.stop();
});

test('a filter that keeps failing gives up after 6 tries', async () => {
  const fake = path.join(tmp(), 'agent.sh');
  writeFileSync(fake, '#!/bin/sh\ncat >/dev/null\nexit 1\n');
  chmodSync(fake, 0o755);
  const src = fakeSource();
  const l = new Listener(normalize({ id: 'x', source: src.source, agent: { prompt: 'p', command: fake }, do: sink().action }), { stateDir: tmp(), onAlert: () => {} }).start();
  src.send({ key: 'k', data: { title: 't' } });
  await until(() => l.state.recent.filter((r) => /^error/.test(r.outcome)).length === 7, 15000);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(l.state.refilter.length, 0);
  assert.equal(l.state.recent.filter((r) => /^error/.test(r.outcome)).length, 7, 'first try plus 6 retries, then no more');
  await l.stop();
});

test('agent filter errors show what the command printed on stdout', async () => {
  await assert.rejects(askAgent({ prompt: 'p', command: "cat >/dev/null; echo 'You have hit your limit'; exit 1" }, { data: {} }), /exited 1: You have hit your limit/);
});

test('stuckUrl names a poll URL failing with fetch failed for 20m, and nothing else', () => {
  const now = Date.UTC(2026, 11, 22);
  const l = (type, lastError, mins) => ({ def: { sources: [{ type, url: 'https://api.github.com/x' }] }, health: [{ failingSince: now - mins * 60_000, lastError }] });
  assert.equal(stuckUrl([l('poll', 'fetch failed (ECONNRESET)', 25)], now), 'https://api.github.com/x');
  assert.equal(stuckUrl([l('poll', 'fetch failed', 5)], now), null, 'too soon');
  assert.equal(stuckUrl([l('poll', 'HTTP 500 from x', 60)], now), null, 'the server answered');
  assert.equal(stuckUrl([l('github', 'fetch failed', 60)], now), null, 'only poll sources');
});

test('heal exits for a restart only when a fresh process gets through', async () => {
  const d = new Daemon({ dir: tmp(), port: 0, stateDir: tmp() });
  const save = { state: { save() {} } };
  d.listeners = new Map([['a', { listener: { ...save, def: { sources: [{ type: 'poll', url: 'https://x' }] }, health: [{ failingSince: Date.now() - 30 * 60_000, lastError: 'fetch failed' }] } }]]);
  let code = null;
  assert.equal(await d.heal({ check: async () => false, exit: (c) => { code = c; } }), null, 'the network is down for everyone: stay up');
  assert.equal(code, null);
  assert.match(await d.heal({ check: async () => true, exit: (c) => { code = c; } }), /new process reaches https:\/\/x/);
  assert.equal(code, 75);
});
