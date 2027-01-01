/**
 * Act when something did NOT happen.
 *
 *   "missing": { "for": "3d", "once": true }                    nothing matched for 3 days: no reply yet
 *   "missing": { "by": "18:00", "on": [5], "what": "the rent" }  nothing matched by 18:00 on the 5th
 *
 * `on` is days of the month (31 means the last day), weekdays ("mon"), or one date ("2027-01-05"); without it,
 * every day. Times are this computer's. "Nothing seen" is only true if someone looked, so a deadline is judged
 * once every source has answered after it, never while one is failing. Streams and webhooks can't be asked. They
 * are judged a few seconds after they connect (`grace`), and an answer says when nobody was listening.
 *
 * What happened before the listener was added counts too, where the source still holds it and says when: back to
 * the previous deadline, or the last one ever for a `for` that repeats. A one-time `for` or a single date starts
 * from now, since it usually waits for an answer to something just sent. `since` ("now", "7d", a date) says otherwise.
 */
import { get, ms } from './util.js';

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
/** Sources that can be asked, so an ok after the deadline proves they looked. Others can say so with `ctx.asks`. */
const ASKS = new Set(['poll', 'github', 'outlook', 'calendar', 'folder', 'imap', 'notifications', 'mcp']);
/** How long a stream must have been up, so what its server resends after a break has come in. */
const GRACE = () => Number(process.env.FOURTHEYE_SETTLE_MS ?? 15_000);
/** A shorter break than this is not worth a warning. */
const BREAK = () => Number(process.env.FOURTHEYE_BREAK_MS ?? 15_000);
/** Where services put the time of a thing, the moment it arrived before the moment it last changed. */
const TIMES = ['received', 'date', 'published', 'published_at', 'first_published', 'created_at', 'createdAt', 'created', 'modified', 'updated_at', 'updatedAt', 'updated', 'timestamp', 'time'];

const isDate = (s) => typeof s === 'string' && /^\d{4}-\d\d-\d\d/.test(s) && !Number.isNaN(Date.parse(s));

export function checkMissing(m, id) {
  const bad = (why) => { throw new Error(`listener ${id}: "missing" ${why}`); };
  if (!m || typeof m !== 'object') bad('must be an object with "for" or "by"');
  if ((m.for === undefined) === (m.by === undefined)) bad('needs either "for" ("3d") or "by" ("18:00")');
  if (m.since !== undefined && m.since !== 'now' && !isDate(m.since)) ms(m.since);
  if (m.grace !== undefined) ms(m.grace);
  if (m.for !== undefined) {
    if (m.on !== undefined) bad('takes "on" only with "by"');
    if (!(ms(m.for) > 0)) bad('"for" must be longer than nothing');
    return;
  }
  if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(m.by)) bad(`"by" is a time such as "18:00", not ${JSON.stringify(m.by)}`);
  const days = [m.on ?? []].flat();
  for (const d of days) {
    const fine = isDate(d) ? d.length === 10 && days.length === 1 : (Number.isInteger(d) && d >= 1 && d <= 31) || WEEKDAYS.includes(String(d).toLowerCase().slice(0, 3));
    if (!fine) bad(`"on" takes days of the month (5), weekdays ("mon") or one date ("2027-01-05"), not ${JSON.stringify(d)}`);
  }
}

const oneDate = (def) => def.on !== undefined && isDate([def.on].flat()[0]);

/** The nearest deadline after `t` (step 1), or the nearest at or before it (step -1); null when there is none. */
function deadlineFrom(def, t, step) {
  const [h, min] = def.by.split(':').map(Number);
  const right = (at) => (step > 0 ? at > t : at <= t);
  const days = def.on === undefined ? null : [def.on].flat();
  if (oneDate(def)) {
    const [y, m, d] = days[0].split('-').map(Number);
    const at = new Date(y, m - 1, d, h, min).getTime();
    return right(at) ? at : null;
  }
  const from = new Date(t);
  for (let i = 0; i < 40; i++) {
    const day = new Date(from.getFullYear(), from.getMonth(), from.getDate() + i * step, h, min);
    const last = new Date(day.getFullYear(), day.getMonth() + 1, 0).getDate();
    const on = !days || days.some((d) => (typeof d === 'number' ? Math.min(d, last) === day.getDate() : WEEKDAYS.indexOf(d.toLowerCase().slice(0, 3)) === day.getDay()));
    if (on && right(day.getTime())) return day.getTime();
  }
  return null;
}
export const nextDeadline = (def, after) => deadlineFrom(def, after, 1);
export const lastDeadline = (def, now) => deadlineFrom(def, now, -1);

/** When the thing in an event happened, in ms, or null if the event doesn't say. `path` names the field. */
export function timeOf(event, path, now = Date.now()) {
  const v = path ? get(event, path) : TIMES.map((k) => event.data?.[k]).find((x) => x != null);
  const t = v instanceof Date ? v.getTime() : typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : Date.parse(v);
  return Number.isNaN(t) || t > now + 60_000 ? null : t;
}

/** Keeps the deadline of one listener in `state.missing`, so a restart doesn't start the wait again. */
export class Missing {
  constructor(def, state, sources, now = Date.now()) {
    this.def = def;
    this.state = state;
    this.sources = sources;
    const rule = JSON.stringify(def);
    if (state.missing?.rule !== rule) {
      const from = this.start(now);
      state.missing = { rule, since: now, from, last: null, told: false, done: false, late: false, heard: {}, breaks: [] };
    }
    this.lookingFrom = now;
    this.tickedAt = now;
  }

  /** How far back a match counts, for a listener added at `now`. */
  start(now) {
    const { since, once } = this.def;
    if (since === 'now') return now;
    if (since !== undefined) return isDate(since) ? Date.parse(since) : now - ms(since);
    if (this.def.by) return (oneDate(this.def) ? null : lastDeadline(this.def, now)) ?? now;
    return once ? now : now - ms(this.def.for);
  }

  get mark() { return this.state.missing; }

  /** Where to look for what happened before the listener was added; undefined when nothing before it counts. */
  get lookBack() { return this.mark.from < this.mark.since ? this.mark.from : undefined; }

  get deadline() {
    const m = this.mark;
    if (m.done) return null;
    if (this.def.by) return nextDeadline(this.def, m.from);
    return m.told ? null : (m.last?.at ?? m.since) + ms(this.def.for);
  }

  record(at, time, what) {
    const m = this.mark;
    if (m.last && at < m.last.at) return;
    m.last = { at, time: new Date(time).toISOString(), what };
    m.told = false;
    this.state.dirty = true;
  }

  /** What was waited for came. `time` is when, if the event says; it may have waited while we were away. */
  happened(what, time = null, now = Date.now()) {
    const m = this.mark;
    if (this.def.by) {
      const next = this.deadline ?? now;
      const came = time ?? now;
      if (m.late && next > now && came - m.from < next - came) {
        // The one that was missed, turning up after all. It must not settle the next one.
        m.late = false;
        this.record(m.from, came, what);
        return 'came late';
      }
      // One found after a deadline that is not judged yet settles that one, and not the next as well.
      const passed = lastDeadline(this.def, now);
      this.record(Math.max(Math.min(came, passed > m.from ? passed : now), m.from + 1), came, what);
    } else this.record(now, time ?? now, what);
    if (this.def.once) m.done = true;
    return 'came in time';
  }

  /** It had already happened when the listener was added. */
  before(what, time) {
    this.record(time, time, what);
    if (this.def.once && time > this.mark.from) this.mark.done = true;
  }

  /** 'answer': can be asked. 'replay': reconnects from its place, and what it missed follows. Else it waits to be told. */
  kind(h, i) { return h.asks ?? (ASKS.has(this.sources[i].type) ? 'answer' : undefined); }

  /** A source connected. `resumed`: its server promised everything since the last time, so nothing was missed. */
  up(i, h, resumed, now = Date.now()) {
    const m = this.mark;
    if (resumed) m.breaks = m.breaks.filter((b) => b.i !== i);
    else this.missed(i, now);
    if (this.kind(h, i) !== 'answer') m.heard[i] = now;
  }

  missed(i, now) {
    const m = this.mark;
    if (m.heard[i] && now - m.heard[i] >= BREAK()) m.breaks = [...m.breaks, { i, from: m.heard[i], to: now }].slice(-50);
  }

  /** Notes who is listening now, and that nobody was while the computer slept. */
  listening(health, now) {
    const slept = now - this.tickedAt > 60_000; // connections need a moment to catch up
    if (slept) this.lookingFrom = now;
    this.tickedAt = now;
    health.forEach((h, i) => {
      if (!h.okAt || h.failingSince || this.kind(h, i) === 'answer') return;
      if (slept) this.missed(i, now);
      this.mark.heard[i] = now;
    });
  }

  looked(health, deadline, now) {
    const grace = this.def.grace === undefined ? GRACE() : ms(this.def.grace);
    return health.every((h, i) => {
      if (!h.okAt || h.failingSince) return false;
      const kind = this.kind(h, i);
      if (kind) return h.lookedAt >= deadline && (kind === 'answer' || now - h.lookedAt >= GRACE());
      return now - Math.max(this.lookingFrom, h.upAt) >= grace;
    });
  }

  /** Whether a deadline has passed that a source has not been asked about: once each, so it can be asked now. */
  wantsLook(now = Date.now()) {
    const { deadline } = this;
    if (deadline === null || now < deadline || this.askedFor === deadline) return false;
    this.askedFor = deadline;
    return true;
  }

  /** The event to act on when a deadline has passed with nothing seen, else null. */
  due(health, waiting, now = Date.now()) {
    this.listening(health, now);
    const m = this.mark;
    let { deadline } = this;
    if (deadline === null || now < deadline || waiting || !this.looked(health, deadline, now)) return null;
    let seen = false;
    let start = m.last?.at ?? m.since;
    if (this.def.by) {
      // After days switched off, one answer for the latest deadline, not one for each.
      start = m.from;
      for (let next = nextDeadline(this.def, deadline); next !== null && next <= now; next = nextDeadline(this.def, deadline)) [start, deadline] = [deadline, next];
      seen = Boolean(m.last && m.last.at > start);
      m.from = deadline;
      m.late = !seen;
      if (nextDeadline(this.def, deadline) === null) m.done = true;
    } else m.told = true;
    if (this.def.once) m.done = true;
    this.state.dirty = true;
    const breaks = m.breaks.filter((b) => b.to > start && b.from < deadline).map((b) => ({ ...b, from: Math.max(b.from, start) }));
    m.breaks = m.breaks.filter((b) => b.to > deadline);
    if (seen) return null;
    const what = this.def.what ?? 'what this listener waits for';
    const clock = (t) => new Date(t).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
    const doubt = breaks.length ? `, but fourtheye was not listening from ${clock(breaks[0].from)} to ${clock(breaks.at(-1).to)}, so check` : '';
    return {
      key: `missing@${deadline}`,
      data: {
        title: (this.def.by ? `${what} did not happen by ${clock(deadline)}` : `${what} has not happened for ${this.def.for}`) + doubt,
        missing: true,
        deadline: new Date(deadline).toISOString(),
        watchingSince: new Date(m.since).toISOString(),
        last: m.last && { time: m.last.time, what: m.last.what },
        ...(breaks.length && { notListening: breaks.map((b) => ({ from: new Date(b.from).toISOString(), to: new Date(b.to).toISOString() })) }),
      },
    };
  }
}
