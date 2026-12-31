import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Listener } from '../src/listener.js';
import { fakeSource, sink, tmp, until } from './helpers.js';
import { createServer } from 'node:http';
import { entries, expand, find } from '../src/index.js';
import { SOURCES, normalize } from '../src/listener.js';
import poll, { parseFeed } from '../src/sources/poll.js';
import { matches } from '../src/util.js';

const examples = (e) => Object.fromEntries(Object.entries(e.params).map(([k, p]) => [k, p.example]));

test('every entry fills in from its own examples and says what it is', () => {
  for (const e of entries()) {
    for (const field of ['title', 'wakes', 'tags', 'params', 'source', 'fields']) assert.ok(e[field], `${e.id}: ${field}`);
    const def = normalize({ id: 'x', use: e.id, with: examples(e) });
    assert.ok(!JSON.stringify(def.sources).includes('${'), `${e.id}: a value is left unfilled`);
    if (def.sources[0].url) new URL(def.sources[0].url);
  }
});

test('an entry cannot run code, or send a credential to a host someone else fills in', () => {
  for (const { id, source } of entries()) {
    assert.ok(SOURCES[source.type] && !['command', 'custom', 'synthetic'].includes(source.type), id);
    assert.ok(!source.command, id);
    if (source.auth) assert.match(source.url, /^https:\/\/[\w.-]+\//, id);
  }
});

test('plain requests find the right entry first', () => {
  for (const [request, id] of [
    ['tell me when a CI build fails on our repo', 'github-failed-runs'],
    ['wake me when GitHub is down or has an outage', 'status-page-incidents'],
    ['new version of a python package', 'pypi-releases'],
    ['a security vulnerability in a dependency', 'github-security-advisories'],
    ['someone mentions my product on hacker news', 'hacker-news-mentions'],
    ['email from my landlord', 'email'],
    ['new junk mail in my outlook account', 'outlook-email'],
    ['the exchange rate from USD to INR changes', 'json-value'],
    ['new arxiv papers about robotics', 'arxiv-papers'],
    ['this web page changes its price', 'web-page'],
    ['bitcoin goes above 50000', 'crypto-price-live'],
    ['my WhatsApp bot hits an error', 'webhook'],
    ['a Jira issue moves to ready for dev', 'jira-issue-moved'],
    ['a new Sentry error', 'signed-webhook'],
    ['Wake me when Linear posts an engineering job', 'ashby-jobs'],
    ['a Linear issue is assigned to me', 'linear-events'],
  ]) assert.equal(find(request)[0]?.id, id, request);
  assert.ok(find('Stripe posts a backend job').some((e) => e.id === 'greenhouse-jobs'));
  assert.deepEqual(find('zxqv'), []);
  assert.equal(find().length, entries().length);
});

test("the listener's own rule is added to the entry's", () => {
  const { when } = expand({ use: 'github-issues', with: { repo: 'a/b' }, when: { 'data.title': { contains: 'crash' } } });
  assert.equal(matches(when, { data: { title: 'crash on start' } }), true);
  assert.equal(matches(when, { data: { title: 'slow' } }), false);
  assert.equal(matches(when, { data: { title: 'crash', pull_request: {} } }), false);
});

test('mistakes are refused with what to do', () => {
  assert.throws(() => expand({ use: 'nope' }), /nothing in the index is called "nope"/);
  assert.throws(() => expand({ use: 'ashby-jobs' }), /needs "with": company/);
  assert.throws(() => expand({ use: 'ashby-jobs', with: { company: 'x', city: 'y' } }), /has no city; it takes company/);
  assert.throws(() => expand({ use: 'ashby-jobs', with: { company: 'x' }, source: { type: 'poll' } }), /brings its own source/);
});

test('a value cannot add to the query it is put in', () => {
  const { source } = expand({ use: 'hacker-news-mentions', with: { words: 'a&hitsPerPage=1 b' } });
  assert.equal(new URL(source.url).searchParams.get('query'), 'a&hitsPerPage=1 b');
});

test('an Atom entry with its text in <content> has a summary', () => {
  assert.equal(parseFeed('<feed><entry><id>1</id><title>v2</title><content type="html">Fixes</content></entry></feed>')[0].summary, 'Fixes');
});

/** What poll sends for each answer in turn. */
async function polled(cfg, answers) {
  let n = 0;
  const server = createServer((_, res) => res.end(JSON.stringify(answers[Math.min(n++, answers.length - 1)])));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const stop = new AbortController();
  const failed = [];
  const ctx = { signal: stop.signal, cursor: {}, ok() { if (n >= answers.length) stop.abort(); }, fail(e) { failed.push(e.message); stop.abort(); }, log() {} };
  const sent = [];
  try {
    for await (const ev of poll({ url: `http://127.0.0.1:${server.address().port}/`, every: '1ms', max: '1ms', hostGap: '0ms', ...cfg }, ctx)) sent.push(ev);
  } finally {
    stop.abort();
    server.close();
  }
  return { sent, failed };
}

test('poll watches one value in an answer, and hears it go back', async () => {
  const at = (date, INR) => ({ date, rates: { INR } });
  const { sent } = await polled({ key: 'rates.INR' }, [at(1, 90), at(2, 90), at(3, 91), at(4, 90)]);
  assert.deepEqual(sent.map((e) => e.data.date), [1, 3, 4]);
  assert.match((await polled({ key: 'rates.EUR' }, [at(1, 90)])).failed[0], /"key": "rates.EUR" is not in the answer/);
});

test('a list of keys gives an item a new key when one of them changes', async () => {
  const incident = (impact, name = 'x') => ({ list: [{ id: 7, impact, name }] });
  const { sent } = await polled({ items: 'list', key: ['id', 'impact'] }, [incident('minor'), incident('minor', 'renamed'), incident('major')]);
  assert.deepEqual([...new Set(sent.map((e) => e.key))], ['7|minor', '7|major']);
});

test('becomes: acts once each time a rule turns true, for each thing, across a restart', async () => {
  const out = sink();
  const stateDir = tmp();
  const run = () => {
    const feed = fakeSource();
    const listener = new Listener(normalize({ id: 'btc', source: feed.source, when: { 'data.price': { gt: 100 } }, becomes: 'data.pair', emitInitial: true, do: out.action }), { stateDir });
    listener.start();
    return { listener, say: (pair, price) => feed.send({ data: { pair, price } }) };
  };
  const prices = () => out.read().map((e) => `${e.data.pair} ${e.data.price}`).sort();

  const first = run();
  first.say('A', 150); // already above: where it stands, not news
  first.say('B', 90);
  first.say(undefined, 0); // a greeting must not count as "below"
  first.say('A', 151);
  first.say('B', 101);
  first.say('B', 102);
  first.say('A', 99);
  await until(() => first.listener.counts.events === 7 && prices().length === 1);
  await first.listener.stop();

  const second = run();
  second.say('A', 120);
  second.say('B', 103);
  await until(() => second.listener.counts.events === 2 && prices().length === 2);
  await second.listener.stop();
  assert.deepEqual(prices(), ['A 120', 'B 101']);
});

test('a flood of misses does not push a match out of the recent events', async () => {
  const feed = fakeSource();
  const listener = new Listener(normalize({ id: 'flood', source: feed.source, when: { 'data.n': 0 }, emitInitial: true, do: sink().action }), { stateDir: tmp() });
  listener.start();
  for (let n = 0; n < 200; n++) feed.send({ data: { n } });
  await until(() => listener.counts.events === 200);
  await listener.stop();
  assert.equal(listener.state.recent.length, 50);
  assert.equal(listener.state.recent.filter((r) => !r.outcome.startsWith('no match')).length, 1);
});
