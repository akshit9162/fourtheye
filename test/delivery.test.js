import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fakeSource, sink, tmp, until } from './helpers.js';
import { Listener, normalize } from '../src/listener.js';

process.env.FOURTHEYE_RETRY_MS = '30';

const email = (n) => ({ key: `m${n}`, data: { subject: `mail ${n}` } });

function make(def, opts = {}) {
  return new Listener(normalize(def), { stateDir: tmp(), onAlert: () => {}, ...opts }).start();
}

/** An HTTP endpoint that answers with the next status in `statuses`, then 200. */
async function endpoint(t, statuses = []) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      requests.push({ id: req.headers['idempotency-key'], body: JSON.parse(body) });
      res.writeHead(statuses.shift() ?? 200).end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return { requests, action: { type: 'webhook', url: `http://127.0.0.1:${server.address().port}/` } };
}

const stored = (dir) => JSON.parse(readFileSync(path.join(dir, readdirSync(dir).find((f) => f.endsWith('.json'))), 'utf8'));

test('a failed action is retried without repeating the one that worked', async (t) => {
  const mail = fakeSource();
  const out = sink();
  const hook = await endpoint(t, [500, 503]);
  const alerts = [];
  const l = make({ id: 'retry', source: mail.source, do: [out.action, hook.action] }, { onAlert: (a) => alerts.push(a) });
  mail.send(email(1));
  await until(() => hook.requests.length === 3 && l.state.outbox.length === 0);
  assert.equal(out.read().length, 1);
  assert.equal(new Set(hook.requests.map((r) => r.id)).size, 1, 'every attempt carries the same Idempotency-Key');
  assert.equal(alerts.length, 1, 'one alert for the failure, not one per attempt');
  assert.match(l.state.recent.at(-1).outcome, /^acted/);
  await l.stop();
});

test('an action still waiting for a retry survives a restart', async (t) => {
  const mail = fakeSource();
  const hook = await endpoint(t, [500]);
  const stateDir = tmp();
  process.env.FOURTHEYE_RETRY_MS = '60000';
  const first = make({ id: 'restart', source: mail.source, do: hook.action }, { stateDir });
  mail.send(email(1));
  await until(() => first.state.outbox[0]?.attempts === 1);
  await first.stop();
  process.env.FOURTHEYE_RETRY_MS = '30';
  const saved = stored(stateDir);
  saved.outbox[0].nextAt = 0;
  writeFileSync(path.join(stateDir, 'restart.json'), JSON.stringify(saved));

  const second = make({ id: 'restart', source: fakeSource().source, do: hook.action }, { stateDir });
  await until(() => hook.requests.length === 2 && second.state.outbox.length === 0);
  assert.deepEqual(hook.requests[1], hook.requests[0]);
  await second.stop();
});

test('it gives up after the last attempt and says so', async (t) => {
  const mail = fakeSource();
  const hook = await endpoint(t, [500, 500, 500, 500, 500, 500]);
  const alerts = [];
  const l = make({ id: 'giveup', source: mail.source, do: { ...hook.action, retry: 2 } }, { onAlert: (a) => alerts.push(a) });
  mail.send(email(1));
  await until(() => alerts.some((a) => /gave up/.test(a)));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(hook.requests.length, 3, 'the first attempt and two retries');
  assert.equal(l.state.outbox.length, 0);
  await l.stop();
});

test('a webhook answered 410 Gone is not retried', async (t) => {
  const mail = fakeSource();
  const hook = await endpoint(t, [410, 500, 500]);
  const alerts = [];
  const l = make({ id: 'gone', source: mail.source, do: { ...hook.action, retry: 2 } }, { onAlert: (a) => alerts.push(a) });
  mail.send(email(1));
  await until(() => alerts.some((a) => /410/.test(a)));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(hook.requests.length, 1, 'the receiver said it never wants this delivery');
  assert.equal(l.state.outbox.length, 0);
  await l.stop();
});

test('a command is not run again unless it asks for retries', async () => {
  const mail = fakeSource();
  const once = sink();
  const twice = sink();
  const l = make({
    id: 'commands',
    source: mail.source,
    do: [
      { ...once.action, run: `${once.action.run}; exit 1` },
      { ...twice.action, run: `${twice.action.run}; exit 1`, retry: 1 },
    ],
  });
  mail.send(email(1));
  await until(() => twice.read().length === 2 && l.state.outbox.length === 0);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(once.read().length, 1);
  await l.stop();
});

test('a command cut off by a crash is reported, not run again', async () => {
  const stateDir = tmp();
  const out = sink();
  writeFileSync(path.join(stateDir, 'crash.json'), JSON.stringify({
    seen: ['m1'],
    outbox: [{ id: 'a1', index: 0, type: 'command', attempts: 0, nextAt: 0, startedAt: 1, payload: { key: 'm1', data: {} } }],
  }));
  const alerts = [];
  const l = make({ id: 'crash', source: fakeSource().source, do: out.action }, { stateDir, onAlert: (a) => alerts.push(a) });
  await until(() => alerts.length === 1);
  assert.match(alerts[0], /interrupted/);
  assert.equal(out.read().length, 0);
  assert.equal(l.state.outbox.length, 0);
  await l.stop();
});

test('retries count against the limit and wait while the listener is paused', async (t) => {
  const mail = fakeSource();
  const hook = await endpoint(t, [500]);
  const l = make({ id: 'limited', source: mail.source, limit: { perHour: 1 }, do: hook.action });
  mail.send(email(1));
  await until(() => l.state.paused);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(hook.requests.length, 1);
  assert.equal(l.state.outbox.length, 1);
  l.resume();
  await until(() => hook.requests.length === 2 && l.state.outbox.length === 0);
  await l.stop();
});

test('an action that finishes while its listener restarts is not run again', async () => {
  const box = fakeSource();
  const out = sink();
  const stateDir = tmp();
  const start = () => new Listener(normalize({ id: 'r', source: box.source, do: { ...out.action, run: `${out.action.run}; sleep .2` } }), { stateDir, onAlert: () => {} }).start();
  const first = start();
  box.send({ key: 'a', data: 1 });
  await until(() => out.read().length === 1);
  await first.stop();
  await new Promise((r) => setTimeout(r, 500)); // it finishes with no listener running
  const second = start();
  await until(() => second.counts.actions === 1);
  assert.equal(out.read().length, 1);
  assert.equal(second.state.outbox.length, 0);
  await second.stop();
});
