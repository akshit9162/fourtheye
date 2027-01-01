/**
 * Try a listener before adding it: run its sources once and report what it would have sent.
 * Saves nothing and runs no action, so an agent can repeat it until the sample is right.
 *
 * Unlike a first start, it reports what a source already holds. A `poll`, `github` or `mcp` source
 * ends after one fetch; the others are watched for `seconds`.
 */
import { SOURCES, normalize, toEvent } from './listener.js';
import { matches } from './util.js';

const ONE_FETCH = new Set(['poll', 'github', 'folder', 'notifications', 'mcp']);
const UNTESTABLE = {
  custom: 'a custom source runs code, so it is only tested from the command line: fourtheye try <file>',
  webhook: 'a webhook source waits to be called, so there is nothing to fetch; add it and send it a test request',
};
const MAX_EVENTS = 5;
const MAX_SEEN = 500;
const MAX_CHARS = 4000;

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Long data is cut, so one large page can't fill the agent's context. */
function sample(event) {
  const text = JSON.stringify(event.data) ?? '';
  return { key: event.key, data: text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}… (cut from ${text.length} characters)` : event.data };
}

async function runOnce(def, src, seconds) {
  const out = { events: [], notes: [], error: null, connected: false };
  const done = new AbortController();
  const full = () => !ONE_FETCH.has(src.type) && out.events.length >= MAX_SEEN;
  const signal = AbortSignal.any([done.signal, AbortSignal.timeout(seconds * 1000)]);
  const ctx = {
    signal,
    cursor: {},
    ok: () => { out.connected = true; if (ONE_FETCH.has(src.type)) done.abort(); },
    fail: (err) => { out.error = err?.message ?? String(err); done.abort(); },
    log: (line) => out.notes.push(line),
    listenerId: def.id,
    save: () => {},
    serve: () => () => {},
  };
  const read = async () => {
    for await (const ev of SOURCES[src.type](src, ctx)) {
      out.events.push(toEvent(def, src, ev));
      if (full() || signal.aborted) break;
    }
    if (!signal.aborted && !full()) out.error = 'the source ended';
  };
  // A source can be stuck somewhere that ignores the signal, so don't wait for it past the deadline.
  const stopped = new Promise((r) => signal.addEventListener('abort', () => setTimeout(r, 500), { once: true }));
  await Promise.race([read().catch((err) => { if (!signal.aborted) out.error = err.message; }), stopped]);
  done.abort();
  return { ...out, full: full() };
}

function explain(src, { events, error, connected }, seconds) {
  const name = src.name ?? src.type;
  if (error) return [`${name}: ${error}`];
  if (!connected) return [`${name}: no answer in ${seconds}s`];
  if (!events.length) return src.type === 'poll' ? [`${name}: the fetch worked but found 0 items`] : [];
  const problems = [];
  const keys = events.map((e) => e.key);
  const unique = new Set(keys.filter((k) => k !== undefined)).size;
  if (events.length > 1 && unique === 1) {
    problems.push(`${name}: every item has the same key (${keys.find((k) => k !== undefined)}), so only the first would ever be sent`);
  }
  if (src.key && src.items && src.items !== 'rss') {
    const missing = events.filter((e) => [src.key].flat().some((k) => matches({ [`data.${k}`]: { exists: false } }, e))).length;
    if (missing) problems.push(`${name}: "key": "${src.key}" is missing from ${missing} of ${plural(events.length, 'item')}, so an edit to one would send it again`);
  }
  return problems;
}

export async function testListener(raw, { seconds = 15 } = {}) {
  const started = Date.now();
  const def = normalize(raw, 'test');
  const wait = Math.min(Math.max(Number(seconds) || 15, 1), 60);
  const problems = [];
  const notes = [];
  const all = [];

  await Promise.all(def.sources.map(async (src) => {
    const name = src.name ?? src.type;
    const cannot = src.mode === 'webhook' ? 'webhook delivery needs a public URL; test it with "mode": "poll" or "push"' : UNTESTABLE[src.type];
    if (cannot) return void problems.push(`${name}: ${cannot}`);
    const out = await runOnce(def, src, wait);
    all.push(...out.events);
    problems.push(...explain(src, out, wait));
    notes.push(...out.notes.map((n) => `${name}: ${n}`));
    if (!out.error && out.connected && !out.events.length && src.type !== 'poll') notes.push(`${name}: connected, but nothing arrived in ${wait}s`);
    if (out.full) notes.push(`${name}: stopped after ${MAX_SEEN} events`);
  }));

  let matched = [];
  try {
    matched = all.filter((e) => matches(def.when, e));
    const live = def.sources.every((s) => !ONE_FETCH.has(s.type)) || Boolean(def.becomes || def.missing);
    if (all.length && !matched.length) (live ? notes : problems).push(`${live ? 'normal if the rule is rare or not true yet, but check its fields against "dropped": ' : ''}the "when" rule dropped ${all.length === 1 ? 'the only event' : `all ${all.length} events`}; "dropped" shows one`);
  } catch (err) {
    problems.push(`"when": ${err.message}`);
  }
  if (def.becomes) notes.push(`"becomes": it will act once each time the rule turns true for a ${def.becomes}, not on every match shown here`);
  if (def.missing) notes.push('"missing": the events shown here are what would count as it happening; the action runs only when none come in time');
  if (def.agent) notes.push('the "agent" filter was not run, so it may drop some of these');

  return {
    ok: problems.length === 0,
    seen: all.length,
    matched: matched.length,
    events: matched.slice(0, MAX_EVENTS).map(sample),
    ...(all.length && !matched.length && { dropped: sample(all[0]) }),
    problems,
    notes,
    durationMs: Date.now() - started,
  };
}
