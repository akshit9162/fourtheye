/** Plays a task's traces through fourtheye itself, on a clock that jumps, and counts right, missed and false wakes. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';

const MIN = 60_000;
const STEP = 15_000;
const turn = () => new Promise((r) => { setImmediate(r); });

/** `rules` is one listener or several, which hear the same events. */
export async function play(rules, trace, start) {
  process.env.FOURTHEYE_TICK_MS = String(STEP);
  process.env.FOURTHEYE_NO_NOTIFY = '1';
  const dir = mkdtempSync(path.join(tmpdir(), 'fourtheye-bench-'));
  process.env.FOURTHEYE_HOME = dir;
  const { Listener, normalize } = await import('../../src/listener.js');
  const { subscribe } = await import('../../src/hub.js');
  const t0 = new Date(start).getTime();
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: t0 });
  const log = console.log;
  console.log = () => {};
  const wakes = [];
  const channel = `bench-${Math.random()}`;
  const off = subscribe(channel, () => wakes.push((Date.now() - t0) / MIN));
  const queue = trace.events.map(([at, data], i) => ({ at, data, i })).sort((a, b) => a.at - b.at || a.i - b.i);
  const last = trace.end ?? queue.at(-1).at + 5;
  const inboxes = [];
  const listeners = [];
  try {
    for (const [n, rule] of [rules].flat().entries()) {
      const inbox = [];
      inboxes.push(inbox);
      const source = { type: 'custom', async *run(_, ctx) {
        ctx.ok();
        while (!ctx.signal.aborted) {
          if (inbox.length) yield inbox.shift();
          else await turn();
        }
      } };
      const { id, source: _s, sources: _ss, use, with: _w, do: _d, ...rest } = rule; // only the rule is theirs
      listeners.push(new Listener(normalize({ ...rest, id: `task-${n}`, source, do: { type: 'channel', channel } }), { stateDir: dir, onAlert: () => {} }).start());
    }
    for (let now = 0; now <= last; now += STEP / MIN) {
      while (queue.length && queue[0].at <= now) {
        const { data, i } = queue.shift();
        for (const inbox of inboxes) inbox.push({ key: `e${i}`, data });
      }
      for (let k = 0; k < 6 || (inboxes.some((x) => x.length) && k < 400); k++) await turn();
      mock.timers.tick(STEP);
    }
    for (let k = 0; k < 10; k++) await turn();
  } finally {
    off();
    await Promise.race([Promise.all(listeners.map((l) => l.stop())), (async () => { for (let k = 0; k < 50; k++) await turn(); })()]);
    mock.timers.reset();
    console.log = log;
    rmSync(dir, { recursive: true, force: true });
  }
  const open = trace.wakes.map(([a, b]) => ({ a, b }));
  let hit = 0;
  for (const w of wakes) {
    const i = open.findIndex(({ a, b }) => w >= a && w <= b);
    if (i >= 0) { open.splice(i, 1); hit++; }
  }
  return { hit, missed: open.length, extra: wakes.length - hit, wakes };
}

/** Every trace of a task. A rule fourtheye refuses wakes nobody, so all its wakes are missed. */
export async function score(rule, task) {
  // Saying it can't be done is right when it can't, and misses every wake when it can.
  const all = task.traces.reduce((n, t) => n + t.wakes.length, 0);
  if (rule?.cannot !== undefined) return { hit: 0, missed: task.answer.cannot ? 0 : all, extra: 0, right: Boolean(task.answer.cannot), cannot: true };
  const sum = { hit: 0, missed: 0, extra: 0, traces: [] };
  for (const trace of task.traces) {
    let r;
    try {
      r = await play(rule, trace, task.start);
    } catch (err) {
      return { hit: 0, missed: all, extra: 0, error: err.message, right: false };
    }
    for (const k of ['hit', 'missed', 'extra']) sum[k] += r[k];
    sum.traces.push(r.wakes);
  }
  return { ...sum, right: !sum.missed && !sum.extra };
}
