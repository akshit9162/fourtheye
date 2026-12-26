import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fakeSource, sink, tmp, until } from './helpers.js';
import { Listener, normalize } from '../src/listener.js';

const email = (n, from, subject) => ({ key: `m${n}`, data: { from, subject, account: 'me@a.com' } });

function make(def, opts = {}) {
  return new Listener(normalize(def), { stateDir: tmp(), onAlert: () => {}, ...opts }).start();
}

test('an agent decides which email wakes the agent run (spec example 1)', async () => {
  // A stand-in for `claude -p`: acts only on emails whose subject says "offer".
  const dir = tmp();
  const fake = path.join(dir, 'agent.sh');
  writeFileSync(
    fake,
    `#!/bin/sh\nif grep -q '"subject": "Offer' ; then echo 'thinking... {"act": true, "reason": "an offer", "signal": {"kind": "offer"}}'; else echo '{"act": false}'; fi\n`,
  );
  chmodSync(fake, 0o755);
  const mail = fakeSource();
  const out = sink();
  const l = make({
    id: 'every-email',
    source: mail.source,
    agent: { prompt: 'Is this a job offer?', command: fake },
    do: out.action,
  });
  mail.send(email(1, 'hr@acme.com', 'Offer letter'));
  mail.send(email(2, 'news@x.com', 'Weekly digest'));
  await until(() => l.counts.events === 2 && out.read().length === 1);
  const [signal] = out.read();
  assert.equal(signal.data.subject, 'Offer letter');
  assert.deepEqual(signal.verdict.signal, { kind: 'offer' });
  await l.stop();
});

test('emails from every account arrive as one batch (spec example 2)', async () => {
  const work = fakeSource();
  const personal = fakeSource();
  const out = sink();
  const l = make({
    id: 'all-accounts',
    sources: [work.source, personal.source],
    batch: { window: '150ms' },
    do: out.action,
  });
  work.send(email(1, 'a@work.com', 'one'));
  personal.send(email(2, 'b@home.com', 'two'));
  work.send(email(3, 'c@work.com', 'three'));
  await until(() => out.read().length === 1);
  const [payload] = out.read();
  assert.equal(payload.count, 3);
  assert.deepEqual(payload.batch.map((s) => s.data.subject).sort(), ['one', 'three', 'two']);
  await l.stop();
});

test('acmecorp.com senders are handled only until the end time (spec example 3)', async () => {
  const mail = fakeSource();
  const out = sink();
  const l = make({
    id: 'acme-week',
    source: mail.source,
    when: { 'data.from': { endsWith: '@acmecorp.com' } },
    until: '300ms',
    do: out.action,
  });
  mail.send(email(1, 'ceo@acmecorp.com', 'contract'));
  mail.send(email(2, 'someone@else.com', 'spam'));
  await until(() => out.read().length === 1);
  assert.equal(out.read()[0].data.from, 'ceo@acmecorp.com');
  await until(() => l.status === 'expired');
  mail.send(email(3, 'cfo@acmecorp.com', 'too late'));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(out.read().length, 1);
});

test('the same event key is acted on once', async () => {
  const mail = fakeSource();
  const out = sink();
  const l = make({ id: 'dedupe', source: mail.source, do: out.action });
  mail.send(email(1, 'a@b.com', 'x'));
  mail.send(email(1, 'a@b.com', 'x'));
  mail.send(email(2, 'a@b.com', 'y'));
  await until(() => out.read().length === 2);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(out.read().length, 2);
  await l.stop();
});

test('a failing source raises an alert, and its recovery another (no silent outages)', async () => {
  const alerts = [];
  let healthy = false;
  const l = make(
    {
      id: 'flaky',
      alertAfter: '100ms',
      source: {
        type: 'custom',
        async *run(cfg, ctx) {
          if (!healthy) throw new Error('fetch failed');
          ctx.ok();
          await new Promise((r) => ctx.signal.addEventListener('abort', r, { once: true }));
        },
      },
    },
    { onAlert: (t) => alerts.push(t) },
  );
  await until(() => alerts.length === 1);
  assert.match(alerts[0], /flaky: custom source failing for \d+m: fetch failed/);
  healthy = true;
  await until(() => alerts.length === 2, 5000);
  assert.match(alerts[1], /recovered/);
  await l.stop();
});

test('expectEvery alerts when a stream goes quiet', async () => {
  const alerts = [];
  const mail = fakeSource();
  const l = make({ id: 'quiet', source: mail.source, expectEvery: '100ms' }, { onAlert: (t) => alerts.push(t) });
  await until(() => alerts.length === 1);
  assert.match(alerts[0], /no events for 100ms/);
  await l.stop();
});

test('a command source turns each printed line into an event', async () => {
  const out = sink();
  const l = make({
    id: 'cmd',
    source: { type: 'command', run: `printf '{"id":1,"v":"a"}\\n{"id":2,"v":"b"}\\n'; sleep 5`, key: 'id' },
    do: out.action,
  });
  await until(() => out.read().length === 2);
  assert.deepEqual(out.read().map((s) => s.data.v), ['a', 'b']);
  await l.stop();
});

test('normalize rejects unknown source types with the known ones listed', () => {
  assert.throws(() => normalize({ id: 'x', source: { type: 'kafka' } }), /unknown source type "kafka" \(known: poll/);
});

test('an email and an API item about the same issue are acted on once', async () => {
  const mail = fakeSource();
  const api = fakeSource();
  mail.source.dedupe = { from: 'data.subject', match: '^\\[([^\\]]+)\\].*\\(Issue #(\\d+)\\)$' };
  api.source.dedupe = { from: 'data.html_url', match: 'github\\.com/([^/]+/[^/]+)/issues/(\\d+)' };
  const out = sink();
  const l = make({ id: 'issues', sources: [mail.source, api.source], do: out.action });
  mail.send({ key: 'uid-7', data: { subject: '[acme/tool] Crash on start (Issue #42)' } });
  await until(() => out.read().length === 1);
  api.send({ key: '999', data: { html_url: 'https://github.com/acme/tool/issues/42' } });
  api.send({ key: '1000', data: { html_url: 'https://github.com/acme/tool/issues/43' } });
  await until(() => out.read().length === 2);
  assert.deepEqual(out.read().map((s) => s.key), ['acme/tool#42', 'acme/tool#43']);
  await l.stop();
});

test('a listener that hits its limit pauses, alerts once, and acts again only after resume', async () => {
  const alerts = [];
  const mail = fakeSource();
  const out = sink();
  const l = make({ id: 'loop', source: mail.source, limit: { perHour: 2 }, do: out.action }, { onAlert: (t) => alerts.push(t) });
  for (let n = 1; n <= 4; n++) mail.send(email(n, 'bot@x.com', `reply ${n}`));
  await until(() => l.counts.events === 4);
  assert.equal(out.read().length, 2);
  assert.equal(l.describe().status, 'paused');
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /loop paused: 2 deliveries in the last hour \(limit 2\)\. It may be in a loop/);
  l.resume();
  mail.send(email(5, 'bot@x.com', 'after resume'));
  await until(() => out.read().length === 3);
  assert.equal(l.describe().status, 'running');
  await l.stop();
});

test('an action marked approve waits until a person approves it, and a denied one never runs', async () => {
  const mail = fakeSource();
  const out = sink();
  const l = make({ id: 'careful', source: mail.source, do: { ...out.action, approve: true } });
  mail.send(email(1, 'a@b.com', 'refund 500'));
  mail.send(email(2, 'a@b.com', 'refund 9000'));
  await until(() => l.state.pending.length === 2);
  assert.equal(out.read().length, 0);
  const [first, second] = l.state.pending.map((p) => p.id);
  assert.equal(await l.decide(first, true), true);
  assert.equal(await l.decide(second, false), true);
  assert.equal(await l.decide('nope', true), false);
  assert.deepEqual(out.read().map((s) => s.data.subject), ['refund 500']);
  assert.deepEqual(l.describe().pending, []);
  await l.stop();
});

test('recent events record when each arrived and what happened to it', async () => {
  const mail = fakeSource();
  const out = sink();
  const l = make({ id: 'recent', source: mail.source, when: { 'data.from': { endsWith: '@acme.com' } }, limit: { perHour: 1 }, do: out.action });
  mail.send(email(1, 'x@other.com', 'spam'));
  mail.send(email(2, 'a@acme.com', 'first'));
  mail.send(email(3, 'b@acme.com', 'second'));
  await until(() => l.state.recent.length === 3 && l.state.recent.every((e) => e.outcome !== 'pending'));
  assert.deepEqual(l.state.recent.map((e) => [e.what, e.outcome]), [
    ['spam', 'no match (when)'],
    ['first', 'acted'],
    ['second', 'skipped (paused)'],
  ]);
  assert.ok(l.state.recent.every((e) => !Number.isNaN(Date.parse(e.at))));
  await l.stop();
});

/** A source that remembers, in its cursor, which source first wrote to it. */
function owner(name, seenBy) {
  return {
    type: 'custom',
    name,
    async *run(cfg, ctx) {
      ctx.cursor.owner ??= cfg.name;
      seenBy.push([cfg.name, ctx.cursor.owner]);
      ctx.ok();
      await new Promise((r) => ctx.signal.addEventListener('abort', r, { once: true }));
    },
  };
}

test('removing a source never hands its cursor to the next one', async () => {
  const stateDir = tmp();
  const seenBy = [];
  const start = (sources) => new Listener(normalize({ id: 'edited', sources }), { stateDir, onAlert: () => {} }).start();
  let l = start([owner('a', seenBy), owner('b', seenBy)]);
  await until(() => seenBy.length === 2);
  await l.stop();
  l = start([owner('b', seenBy)]);
  await until(() => seenBy.length === 3);
  assert.deepEqual(seenBy[2], ['b', 'b']);
  await l.stop();
});

test('a source added to a running listener records its backlog without acting on it', async () => {
  const stateDir = tmp();
  const out = sink();
  const start = (sources) =>
    new Listener(normalize({ id: 'grown', sources, do: out.action }), { stateDir, onAlert: () => {} }).start();
  let l = start([owner('a', [])]);
  await until(() => l.describe().status === 'running');
  await l.stop();
  const added = {
    type: 'custom',
    name: 'added',
    async *run(cfg, ctx) {
      yield { key: 'old', data: { subject: 'already there' } };
      ctx.ok();
      yield { key: 'new', data: { subject: 'arrived later' } };
      await new Promise((r) => ctx.signal.addEventListener('abort', r, { once: true }));
    },
  };
  l = start([owner('a', []), added]);
  await until(() => out.read().length === 1);
  assert.deepEqual(out.read().map((s) => s.data.subject), ['arrived later']);
  assert.ok(l.state.seen.has('old'));
  await l.stop();
});
