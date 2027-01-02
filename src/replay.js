/**
 * `fourtheye replay`: run a listener's rule over the last week, to see when it would have woken the agent. Nothing
 * is woken and no model is asked. Give it an edited copy of a listener file to see what the edit would change.
 *
 * The events come from the listener's own history, and from what its source still holds with a time on it, so a
 * new listener on a feed or a job board has a past too.
 */
import { History } from './history.js';
import { DEFAULT_LIMIT, isFaked, SOURCES, titleOf, toEvent } from './listener.js';
import { Marks } from './marks.js';
import { timeOf } from './missing.js';
import { runOnce } from './once.js';
import { isQuiet } from './quiet.js';
import { thingOf, waitOf } from './recheck.js';
import { ListenerState } from './state.js';
import { get, matches, ms } from './util.js';
import { isOwnWrite } from './writes.js';

const HOUR = 3_600_000;
/** Sources whose answer is a list of things, each with its own time. A page or a single value only has a present. */
const listsPast = (src) => ['github', 'notifications', 'folder', 'imap'].includes(src.type) || (['poll', 'mcp'].includes(src.type) && src.items);

async function stillHeld(def, from, now) {
  const notes = [];
  const lists = await Promise.all(def.sources.map(async (src) => {
    if (!listsPast(src)) return [];
    const out = await runOnce(SOURCES[src.type], { ...src, baseDir: def.baseDir }, 30, { listenerId: def.id, ...(src.type === 'imap' && { lookBack: from }) });
    if (out.error || !out.connected) notes.push(`${src.name ?? src.type} could not be asked what it still holds: ${out.error ?? 'no answer in 30s'}`);
    const events = out.events.map((ev) => toEvent(def, src, ev)).map((e) => ({ ...e, at: timeOf(e, undefined, now) }));
    const undated = events.filter((e) => e.at === null).length;
    if (undated) notes.push(`${src.name ?? src.type} holds ${undated} more that don't say when they came, so they are left out`);
    return events.filter((e) => e.at !== null && e.at >= from).map(({ at, ...e }) => ({ ...e, time: new Date(at).toISOString() }));
  }));
  return { events: lists.flat(), notes };
}

export async function replay(def, { span = '7d', wait, dir, now = Date.now() } = {}) {
  if (def.missing) throw new Error(`${def.id} acts when something does not happen, and replay can only go through what did`);
  const marks = new Marks(def.id, dir ?? ListenerState.dir());
  const said = (e) => marks.all.find((m) => m.events.some((x) => x.key === e.key && x.time === e.time))?.useful;
  const from = now - ms(span);
  const after = ms(wait ?? waitOf(def.recheck) ?? '6h');
  const kept = new History(def.id, dir ?? ListenerState.dir()).read(from).filter((e) => def.sources.some((s) => s.type === e.source));
  const held = await stillHeld(def, from, now);
  const known = new Set(kept.map((e) => e.key));
  const only = held.events.filter((e) => e.key === undefined || !known.has(e.key));
  const events = [...kept, ...only].sort((a, b) => a.time.localeCompare(b.time));
  const judged = events.filter((e) => !e.tooLong);

  const standing = {};
  const wakes = [];
  const waiting = {}; // thing -> until when a match of it waits, so one more of the same is no second wake
  const dropped = { own: 0, model: 0 };
  for (const e of judged) {
    const event = { listener: def.id, tenant: def.tenant, ...e };
    const hit = e.gap || matches(def.when, event);
    const before = def.becomes && get(event, def.becomes) != null ? standing[get(event, def.becomes)] : undefined;
    if (def.becomes && !e.gap && get(event, def.becomes) != null) standing[get(event, def.becomes)] = hit;
    if (!hit || e.outcome === 'already there' || (def.becomes && !e.gap && before !== false) || isFaked(def, event)) continue;
    if (!e.gap) {
      if (def.own !== false && (e.outcome === 'own write' || await isOwnWrite(event, def.own, async () => {}))) { dropped.own++; continue; }
      if (def.filter && !(await def.filter(event))) continue;
      if (def.agent && e.outcome === 'agent said no') { dropped.model++; continue; }
    }
    const thing = e.gap ? undefined : thingOf(def, event, sourceOf(def, event));
    if (def.recheck && thing !== undefined) {
      const at = Date.parse(e.time);
      if (at < waiting[thing]) continue;
      waiting[thing] = at + after;
    }
    wakes.push({ at: e.time, what: titleOf(event), useful: said(e), ...howItWent(def, event, thing, judged, after, now) });
  }

  const limit = def.limit === undefined ? DEFAULT_LIMIT : def.limit;
  const times = wakes.filter((w) => !(def.recheck && w.cleared !== undefined)).map((w) => Date.parse(w.at));
  return {
    id: def.id,
    from: new Date(from).toISOString(),
    since: events[0]?.time ?? null,
    events: events.length,
    asNow: only.length,
    asked: def.sources.some(listsPast),
    named: Boolean(def.recheck?.of ?? def.becomes) || def.sources.every((_, i) => thingOf(def, {}, i) !== undefined),
    wakes,
    wait: wait ?? waitOf(def.recheck) ?? '6h',
    recheck: Boolean(def.recheck),
    agent: Boolean(def.agent),
    batch: Boolean(def.batch),
    dropped,
    tooLong: events.length - judged.length,
    quiet: def.quiet ? times.filter((t) => isQuiet(def.quiet, new Date(t))).length : null,
    overLimit: limit?.perHour ? times.some((t, i) => i >= limit.perHour && t - times[i - limit.perHour] < HOUR) && limit.perHour : false,
    marks: marks.against(def),
    notes: held.notes,
  };
}

const sourceOf = (def, event) => def.sources.findIndex((s) => s.type === event.source);

/** Whether it was over `after` later, by what was heard of the same thing. Only a listener that names its thing can tell. */
function howItWent(def, event, thing, all, after, now) {
  if (thing === undefined) return {};
  const start = Date.parse(event.time);
  const past = (e) => Date.parse(e.time) - start;
  let cleared; // since when, if it was over at the end
  for (const e of all) {
    if (e.gap || past(e) <= 0 || past(e) > after || thingOf(def, e, sourceOf(def, e)) !== thing) continue;
    cleared = matches(def.when, { listener: def.id, tenant: def.tenant, ...e }) ? undefined : cleared ?? past(e);
  }
  if (cleared !== undefined) return { cleared };
  return now - start >= after ? { lasted: true } : {};
}

const times = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const long = (t) => (t < 60_000 ? `${Math.round(t / 1000)}s` : t < HOUR ? `${Math.round(t / 60_000)}m` : `${Math.round((t / HOUR) * 10) / 10}h`);
const clock = (t) => new Date(t).toLocaleString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
const SHOWN = 40;
const some = (n, of) => (n === 0 ? 'none' : n < of ? String(n) : of === 1 ? 'it' : of === 2 ? 'both' : `all ${of}`);

/** What the rule does to the wakes the person marked, whenever they were. */
function held(m) {
  if (!m) return [];
  const out = [];
  if (m.useful) out.push(`You marked ${times(m.useful, 'wake')} useful: this rule keeps ${some(m.kept, m.useful)}.`);
  if (m.notUseful) out.push(m.useful ? `Of ${m.notUseful} not useful, it drops ${m.notUseful === 1 ? m.dropped : some(m.dropped, m.notUseful)}.` : `You marked ${times(m.notUseful, 'wake')} not useful: this rule drops ${some(m.dropped, m.notUseful)}.`);
  const lines = [out.join(' ')];
  if (m.missed.length) lines.push(`It would have missed: ${m.missed.slice(-5).map((w) => w.replace(/\s+/g, ' ')).join('; ')}${m.missed.length > 5 ? `; and ${m.missed.length - 5} more` : ''}`);
  return lines;
}

export function report(r) {
  if (!r.events) return [`${r.id}: nothing to replay. ${r.asked ? 'Its source holds nothing from then, and fourtheye' : 'fourtheye'} keeps what a running listener hears for a week, so try again in a few days.`, ...held(r.marks), ...r.notes].join('\n');
  const cleared = r.wakes.filter((w) => w.cleared !== undefined).length;
  const lasted = r.wakes.filter((w) => w.lasted).length;
  const woken = r.recheck ? r.wakes.length - cleared : r.wakes.length;
  const out = [`${r.id}: ${times(r.events, 'event')} since ${clock(r.since)}, and ${r.agent ? 'up to ' : ''}${times(woken, 'wake')}`, ''];
  for (const w of r.wakes.slice(-SHOWN)) {
    const how = w.cleared !== undefined ? `   cleared after ${long(w.cleared)}${r.recheck ? ', no wake' : ''}` : w.lasted ? `   still so ${r.wait} later` : '';
    out.push(`  ${clock(w.at)}  ${w.what.replace(/\s+/g, ' ')}${how}${w.useful === undefined ? '' : w.useful ? '   useful' : '   not useful'}`);
  }
  if (r.wakes.length > SHOWN) out.push(`  and ${r.wakes.length - SHOWN} before these`);
  if (r.wakes.length) out.push('');
  if (cleared || lasted) out.push(`${cleared} of ${r.wakes.length} cleared within ${r.wait}${r.recheck ? ', so "recheck" drops them' : `. "recheck": "${r.wait}" would have dropped them`}.`);
  else if (r.wakes.length && !r.named) out.push('Which of these could have waited is for you to say: nothing here tells when one was over. "recheck": { "after": "5m", "of": "data.id" } names the thing, and then it can.');
  if (r.asNow) out.push(`${times(r.asNow, 'event comes', 'events come')} from what the source holds, as it reads now. One that matched then and not now is missing here.`);
  if (r.quiet) out.push(`${r.quiet} came in quiet hours, and would have been held for the morning.`);
  if (r.overLimit) out.push(`More than ${r.overLimit} came within an hour, so the limit would have paused the listener there.`);
  if (r.batch) out.push('"batch" would have put some of them together.');
  if (r.agent) out.push(`The model was not asked now.${r.dropped.model ? ` It said no to ${r.dropped.model} more when they came.` : ''}`);
  if (r.dropped.own) out.push(`${r.dropped.own} more were your agent's own writes.`);
  if (r.tooLong) out.push(`${times(r.tooLong, 'event was', 'events were')} too long to keep, and not judged.`);
  return [...out, ...held(r.marks), ...r.notes].join('\n');
}
