/**
 * A calendar, from the private link Google Calendar, Outlook and iCloud give out (an .ics address).
 *
 *   { "type": "calendar", "urlEnv": "CALENDAR_LINK", "before": "10m" }   10 minutes before each event
 *   { "type": "calendar", "urlEnv": "CALENDAR_LINK" }                     when one is added, moved, changed or cancelled
 *
 * Anyone with the link can read the calendar, so it stays out of the listener file: `urlEnv` names an
 * environment variable, or `urlCommand` prints it, for example from the macOS Keychain. `url` is for public ones.
 * All-day events have no start to be reminded of, so `before` skips them unless `allDay` is true.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Calendar } from '../ics.js';
import { ms, sleep } from '../util.js';

const run = promisify(execFile);
const TICK = 20_000; // short, so a laptop that was asleep notices the time soon after it wakes

async function address(cfg) {
  const link = cfg.url ?? (cfg.urlCommand ? (await run('/bin/sh', ['-c', cfg.urlCommand])).stdout.trim() : process.env[cfg.urlEnv ?? '']);
  if (!link) throw new Error(cfg.urlEnv ? `calendar: ${cfg.urlEnv} is not set` : 'calendar: set urlEnv or urlCommand to the private link of the calendar');
  return link.replace(/^webcals?:/i, 'https:');
}

/** Google shows the public address just above the secret one, and it answers 404 unless the calendar is public. */
export function hint(status, link) {
  const { host, pathname } = new URL(link);
  if (host !== 'calendar.google.com' || ![403, 404].includes(status)) return '';
  if (pathname.includes('/public/')) return '. This is the public address, and the calendar is not public: copy "Secret address in iCal format" instead';
  if (pathname.includes('/private-')) return '. The secret address may have been reset: copy it again from the calendar\'s settings';
  return '. This is not a calendar link: copy "Secret address in iCal format" from the calendar\'s settings';
}

/** The link is a password, so an error names the host at most. */
async function load(link, signal) {
  let res;
  try {
    res = await fetch(link, { headers: { 'user-agent': 'fourtheye/0.1' }, signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
  } catch (err) {
    throw new Error(`could not reach the calendar: ${err.cause?.code ?? err.name}`);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} from the calendar at ${new URL(link).host}${hint(res.status, link)}`);
  return new Calendar(await res.text());
}

/** A time, or only the date for an all-day event, whose midnight is another day's evening in UTC. */
const when = (ev, t) => new Date(ev.start.date ? Math.round((t - ev.at + ev.start.naive) / 86_400_000) * 86_400_000 : t).toISOString().slice(0, ev.start.date ? 10 : 24);

const shown = (cal, { ev, start, end }) => ({
  title: ev.title,
  start: when(ev, start),
  end: when(ev, end),
  allDay: ev.start.date,
  repeats: Boolean(ev.rule || ev.replaces !== undefined),
  location: ev.location,
  link: ev.link,
  organizer: ev.organizer,
  attendees: ev.attendees,
  description: ev.description,
  calendar: cal.name,
});

/** What differs between two looks at the calendar. A series counts once per kind of change, by its next occurrence. */
function* changes(cal, before, now, horizon, seenTo) {
  const list = cal.between(now, horizon, { allSingles: true });
  const after = Object.fromEntries(list.map((o) => [o.id, { uid: o.ev.uid, start: o.start, end: o.end, what: `${o.ev.title}\n${o.ev.location ?? ''}`, repeats: Boolean(o.ev.rule) }]));
  const told = new Set();
  const once = (kind, uid) => !told.has(`${kind}|${uid}`) && told.add(`${kind}|${uid}`);
  if (before) {
    const uids = new Set(Object.values(before).map((o) => o.uid));
    // Repeats are told apart by their day, so a series moved to another day has lost some and gained others.
    const lost = new Map();
    for (const [id, was] of Object.entries(before)) {
      if (!after[id] && was.start > now && !(lost.get(was.uid)?.start <= was.start)) lost.set(was.uid, was);
    }
    const shifted = new Set();
    for (const o of list) {
      const was = before[o.id];
      const { uid } = o.ev;
      const from = !was && o.start < seenTo && lost.get(uid);
      if (from) {
        shifted.add(uid);
        const kind = from.start === o.start && from.end === o.end ? 'changed' : 'moved';
        if (once(kind, uid)) yield { change: kind, ...shown(cal, o), was: { start: new Date(from.start).toISOString(), end: new Date(from.end).toISOString() } };
      } else if (!was) {
        // A repeat that has only now come within reach is not news.
        if ((o.start < seenTo || !uids.has(uid)) && once('added', uid)) yield { change: 'added', ...shown(cal, o) };
      } else if (was.start !== o.start || was.end !== o.end) {
        if (once('moved', uid)) yield { change: 'moved', ...shown(cal, o), was: { start: new Date(was.start).toISOString(), end: new Date(was.end).toISOString() } };
      } else if (was.what !== after[o.id].what && once('changed', uid)) {
        const [title, location] = was.what.split('\n');
        yield { change: 'changed', ...shown(cal, o), was: { title, location: location || undefined } };
      }
    }
    for (const [id, was] of Object.entries(before)) {
      if (after[id] || was.start <= now || shifted.has(was.uid) || !once('cancelled', was.uid)) continue;
      const [title, location] = was.what.split('\n');
      yield { change: 'cancelled', title, start: new Date(was.start).toISOString(), end: new Date(was.end).toISOString(), location: location || undefined, repeats: was.repeats, calendar: cal.name };
    }
  } else {
    for (const o of list) if (once('added', o.ev.uid)) yield { change: 'added', ...shown(cal, o) };
  }
  return after;
}

export default async function* calendar(cfg, ctx) {
  const every = ms(cfg.every ?? '5m');
  const lead = cfg.before === undefined ? undefined : ms(cfg.before);
  const ahead = ms(cfg.ahead ?? '90d');
  let cal;
  let loadAt = 0;
  let told = false;
  let soon = { list: [], to: 0 }; // working out old repeats takes a while, so not on every tick

  while (!ctx.signal.aborted) {
    if (Date.now() >= loadAt) {
      loadAt = Date.now() + every;
      try {
        cal = await load(await address(cfg), ctx.signal);
        soon.to = 0;
        const { unreadable } = cal;
        if (unreadable.length && unreadable.length !== ctx.cursor.unreadable) ctx.log(`skipped ${unreadable.length} calendar event(s) it can't read, such as ${unreadable[0]}`);
        ctx.cursor.unreadable = unreadable.length;
        if (lead === undefined) {
          const now = Date.now();
          ctx.cursor.events = yield* keyed(changes(cal, ctx.cursor.events, now, now + ahead, ctx.cursor.seenTo));
          ctx.cursor.seenTo = now + ahead;
        }
        ctx.ok();
        if (lead !== undefined && !told) {
          const now = Date.now();
          const next = cal.between(now, now + ahead).find((o) => o.start > now && (cfg.allDay || !o.ev.start.date));
          ctx.log(next ? `next event: "${next.ev.title}" at ${new Date(next.start).toISOString()}` : `no events with a start time in the next ${cfg.ahead ?? '90d'}`);
          told = true;
        }
      } catch (err) {
        if (ctx.signal.aborted) return;
        ctx.fail(err); // reminders go on from the last copy
      }
    }
    if (cal && lead !== undefined) {
      const now = Date.now();
      if (now + lead >= soon.to) {
        const to = now + lead + every + 60_000;
        soon = { list: cal.between(now, to), to };
      }
      for (const o of soon.list) {
        if (o.start < now || o.start > now + lead || (o.ev.start.date && !cfg.allDay)) continue;
        yield { key: `${o.id}|${o.start}`, data: { ...shown(cal, o), minutes: Math.round((o.start - now) / 60_000) } };
      }
    }
    const due = soon.list.map((o) => o.start - lead - Date.now()).filter((wait) => wait > 0);
    const pause = Math.min(ms(cfg.tick ?? TICK), Math.max(0, loadAt - Date.now()), ...due);
    if (await (ctx.rest ? ctx.rest(pause) : sleep(pause, ctx.signal))) loadAt = 0;
  }
}

/** Not the change alone: a meeting moved back to its first time has moved again. */
function* keyed(found) {
  for (;;) {
    const { value, done } = found.next();
    if (done) return value;
    yield { key: `${value.change}|${value.title}|${value.start}|${Date.now()}`, data: value };
  }
}
