/**
 * fourtheye against an agent on a timer, over 25 days of real incidents on five public status pages.
 *
 *   node bench/timer.js
 *
 * fourtheye: its own code runs against a local copy of the pages, replayed one change at a time, and
 * every wake is counted. The replay is faster than life, so its delay is worked out, not timed: an
 * incident is heard at the next check, and it checks every 2 minutes.
 * The timers are worked out from the same timestamps. They are given the best case: one run reads all
 * five pages, never fails, and never mistakes old news for new.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { from, to, sites } = JSON.parse(readFileSync(path.join(here, 'incidents-2026-12.json'), 'utf8'));
const [start, end] = [Date.parse(from), Date.parse(to)];
const MINUTE = 60_000;
const at = (s) => (s ? Date.parse(s) : Infinity);

const all = Object.entries(sites).flatMap(([site, list]) => list.map((i) => ({ ...i, site })));
const fresh = all.filter((i) => at(i.created_at) >= start && at(i.created_at) < end);

/** Some were only posted once they had ended, so nobody could have heard them in time. */
const live = fresh.filter((i) => at(i.resolved_at) - at(i.created_at) > MINUTE);

/** What the page of `site` showed at time `t`. */
const page = (site, t) => sites[site].filter((i) => at(i.created_at) <= t).map((i) => ({
  id: i.id, name: i.name, impact: i.impact, status: i.updates.filter(([when]) => at(when) <= t).at(-1)?.[1] ?? 'investigating',
}));

async function replay() {
  const moments = [...new Set(all.flatMap((i) => [i.created_at, ...i.updates.map(([when]) => when)]).map(at))]
    .filter((t) => t >= start && t < end).sort((a, b) => a - b);
  let now = start;
  const served = {};
  const wakes = [];
  const server = createServer((req, res) => {
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; }).on('end', () => { wakes.push(JSON.parse(body).key); res.end('{}'); });
      return;
    }
    const site = req.url.slice(1);
    served[site] = (served[site] ?? 0) + 1;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ incidents: page(site, now) }));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${server.address().port}`;

  const home = mkdtempSync(path.join(tmpdir(), 'fourtheye-bench-'));
  mkdirSync(path.join(home, 'listeners'));
  for (const site of Object.keys(sites)) {
    writeFileSync(path.join(home, 'listeners', `${site}.json`), JSON.stringify({
      id: site,
      source: { type: 'poll', url: `${url}/${site}`, items: 'incidents', key: 'id', every: '20ms', hostGap: '1ms' },
      do: { type: 'webhook', url: `${url}/wake` },
      limit: { perHour: 10_000, perDay: 10_000 }, // 25 days pass in seconds here; the default is 20 an hour
    }));
  }
  const log = [];
  const daemon = spawn(process.execPath, [path.join(here, '../src/cli.js'), 'run'], { env: { ...process.env, FOURTHEYE_HOME: home, FOURTHEYE_PORT: '0' } });
  daemon.stdout.on('data', (c) => log.push(c)); daemon.stderr.on('data', (c) => log.push(c));
  const settled = async () => { // two more answers each, so one was asked for and handled after the change
    const want = Object.fromEntries(Object.keys(sites).map((s) => [s, (served[s] ?? 0) + 3]));
    for (let i = 0; Object.entries(want).some(([s, n]) => (served[s] ?? 0) < n); i++) {
      if (i > 1500 || daemon.exitCode !== null) throw new Error(`fourtheye stopped asking:\n${log.join('').slice(-1500)}`);
      await new Promise((ok) => setTimeout(ok, 10));
    }
  };
  try {
    await settled();
    for (now of moments) await settled();
    await new Promise((ok) => setTimeout(ok, 500));
  } finally {
    daemon.kill();
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
  return { wakes, changes: moments.length, log: log.join('') };
}

const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
const nextCheck = (t, every) => Math.ceil(t / every) * every;

/** How long each incident waited to be heard, and how many had already ended by then. */
function heard(every) {
  const waits = fresh.map((i) => nextCheck(at(i.created_at), every) - at(i.created_at));
  const over = live.filter((i) => at(i.resolved_at) <= nextCheck(at(i.created_at), every)).length;
  return { median: Math.round(median(waits) / MINUTE), worst: Math.round(Math.max(...waits) / MINUTE), over };
}

function timer(name, every) {
  const runs = Math.floor((end - start) / every);
  const useful = new Set(fresh.map((i) => nextCheck(at(i.created_at), every))).size;
  return { name, runs, nothing: runs - useful, missed: 0, ...heard(every) };
}

const { wakes, changes, log } = await replay();
const ids = new Set(fresh.map((i) => i.id));
const woke = new Set(wakes);
const right = [...ids].filter((id) => woke.has(id)).length;
const rows = [
  { name: 'fourtheye, checking every 2 min', runs: wakes.length, nothing: wakes.length - right, missed: ids.size - right, ...heard(2 * MINUTE) },
  timer('agent every 5 min', 5 * MINUTE),
  timer('agent every hour', 60 * MINUTE),
];

console.log(`${fresh.length} new incidents on ${Object.keys(sites).length} status pages, ${from.slice(0, 10)} to ${to.slice(0, 10)}; ${changes} page changes replayed`);
console.log(`${live.length} were posted while they were still going on; the last column counts those\n`);
console.log('| | Agent runs | Runs with nothing new | Incidents missed | Median wait | Longest wait | Already over when heard |');
console.log('|---|---|---|---|---|---|---|');
for (const r of rows) console.log(`| ${r.name} | ${r.runs} | ${r.nothing} | ${r.missed} | ${r.median} min | ${r.worst} min | ${r.over} of ${live.length} |`);
if (process.env.SHOW_LOG) console.log(log);
if (rows[0].missed || rows[0].nothing) process.exitCode = 1;
