/** What the local page shows: every listener, who started it, how often it woke an agent, and what waits for the person. */
import { stillCounts, titleOf } from './listener.js';

const DAY = 86_400_000;
const QUIET = 14; // days without a match before it is worth asking about
const FAILS = 3;
const JUDGED = 5; // marked wakes, before they say something about the listener
const USELESS = 4;

const days = (t) => Math.floor(t / DAY);
const many = (n) => `${n} day${n === 1 ? '' : 's'}`;

/** Why a listener may not be needed or may not work, or null. Whether its wakes were any use, only the person's marks say. */
export function worthALook(l, now = Date.now()) {
  if (l.status === 'expired' || l.status === 'done') return 'Its time is over. You can remove it.';
  if (l.status === 'paused') {
    const n = days(now - Date.parse(l.paused?.at));
    return n >= 1 ? `Paused for ${many(n)}. It hears things but wakes nobody.` : null;
  }
  const deaf = l.sources.find((s) => s.failingSince && now - Date.parse(s.failingSince) >= DAY);
  if (deaf) return `${deaf.name ?? deaf.type} has not worked for ${many(days(now - Date.parse(deaf.failingSince)))}.`;
  const wakes = l.recent.filter((r) => /^(acted|action failed)/.test(r.outcome)).slice(-FAILS);
  if (wakes.length === FAILS && wakes.every((r) => r.outcome.startsWith('action failed'))) return `Its last ${FAILS} wakes failed.`;
  const judged = (l.marks ?? []).slice(-JUDGED);
  const useless = judged.filter((m) => !m.useful).length;
  if (judged.length === JUDGED && useless >= USELESS) return `${useless} of the last ${JUDGED} wakes you marked were not useful. Ask your agent to make its rule stricter, or stop it.`;
  if (l.acts) return null; // it waits for something not to happen, so silence is the point
  const idle = days(now - (l.lastMatchAt ?? l.createdAt));
  if (idle < QUIET) return null;
  return l.lastMatchAt ? `Nothing matched for ${many(idle)}. Fine if you wait for something rare.` : `Nothing has matched since you added it ${many(idle)} ago. Fine if you wait for something rare.`;
}

/** Wakes on each of the last seven days, today last. */
function week(woke, now) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return Array.from({ length: 7 }, (_, i) => {
    const from = new Date(start).setDate(start.getDate() - 6 + i);
    const to = new Date(start).setDate(start.getDate() - 5 + i);
    return woke.filter((t) => t >= from && t < to).length;
  });
}

function one(listener, now) {
  const { def, state } = listener;
  const d = listener.describe();
  const matched = state.recent.findLast((r) => stillCounts(r.outcome));
  const last = state.recent.at(-1);
  const l = {
    id: d.id,
    status: d.status,
    paused: d.paused,
    held: d.held,
    checking: d.waiting,
    until: d.until,
    createdAt: state.createdAt,
    startedBy: def.addedBy?.agent ?? null,
    allowed: Boolean(def.addedBy?.allowed),
    from: def.use,
    does: [...new Set(def.actions.map((a) => a.type))],
    sources: d.sources.map(({ type, name, okAt, failingSince, lastError }) => ({ type, name, okAt, failingSince, lastError })),
    acts: d.missing?.deadline,
    week: week(state.woke, now),
    marked: d.marked,
    countedSince: state.wokeSince,
    last: last && { at: last.at, what: last.what, outcome: last.outcome },
    lastMatchAt: matched ? Date.parse(matched.at) : null,
  };
  return { ...l, look: worthALook({ ...l, recent: state.recent, marks: listener.marks.all }, now) };
}

export function overview(daemon, now = Date.now()) {
  const all = [...daemon.listeners.values()].map(({ listener }) => listener);
  return {
    listeners: all.map((l) => one(l, now)),
    broken: daemon.skipped ?? [],
    agents: Object.entries(daemon.allowed.agents).map(([agent, a]) => ({ agent, ...a, running: daemon.startedBy(agent) })),
    waiting: [
      ...(daemon.connections?.pending() ?? []).map((p) => ({ kind: 'app', id: p.id, title: 'An app wants to hear your events', words: p.words })),
      ...daemon.proposals.list().map((p) => ({ kind: 'listener', id: p.id, at: p.at, title: `${p.agent} wants ${p.replaces ? 'to replace the listener' : 'a new listener,'} ${p.listener}`, words: p.words })),
      ...all.flatMap((l) => l.state.pending.map((p) => ({
        kind: 'action', id: p.id, at: p.at, title: `${l.def.id} wants to run its ${p.type} action`,
        words: p.payload.notice ?? (p.payload.batch ? `${p.payload.count} events:\n${p.payload.batch.map(titleOf).join('\n')}` : titleOf(p.payload)),
      }))),
    ],
  };
}
