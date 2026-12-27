/**
 * Read an iCalendar file (RFC 5545): which events happen between two times, repeats included.
 *
 * Wall-clock times are kept as "naive" milliseconds (the clock reading as if it were UTC), so a
 * weekly 9:00 stays at 9:00 across a clock change; `toInstant` turns one into a real time.
 */
const DAY = 86_400_000;
const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const unescape = (s) => s.replace(/\\([\\;,nN])/g, (_, c) => (c === 'n' || c === 'N' ? '\n' : c));

function parseLine(line) {
  const m = /^([A-Za-z0-9-]+)((?:;[^=;:]+=(?:"[^"]*"|[^";:]*))*):([\s\S]*)$/.exec(line);
  if (!m) return null;
  const params = {};
  for (const [, k, v] of m[2].matchAll(/;([^=;]+)=("[^"]*"|[^";]*)/g)) params[k.toUpperCase()] = v.replace(/^"|"$/g, '');
  return { name: m[1].toUpperCase(), params, value: m[3] };
}

/** Components as { type, props: { NAME: [{ params, value }] }, children }. */
function parseTree(text) {
  const root = { type: 'ROOT', props: {}, children: [] };
  const stack = [root];
  for (const line of text.replace(/\r?\n[ \t]/g, '').split(/\r?\n/)) {
    const p = parseLine(line);
    if (!p) continue;
    if (p.name === 'BEGIN') {
      const node = { type: p.value.trim().toUpperCase(), props: {}, children: [] };
      stack.at(-1).children.push(node);
      stack.push(node);
    } else if (p.name === 'END') {
      if (stack.length > 1) stack.pop();
    } else (stack.at(-1).props[p.name] ??= []).push(p);
  }
  return root;
}

/** "20270104T090000Z", "20270104T090000" or "20270104" → { naive, utc, date }. */
function parseTime(value) {
  const m = /^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)?(Z)?)?$/.exec(value.trim());
  if (!m) return null;
  return { naive: Date.UTC(+m[1], m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)), utc: Boolean(m[7]), date: m[4] === undefined };
}

function parseDuration(value) {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value.trim());
  if (!m) return 0;
  return (m[1] === '-' ? -1 : 1) * (((+(m[2] ?? 0) * 7 + +(m[3] ?? 0)) * 24 + +(m[4] ?? 0)) * 3600 + +(m[5] ?? 0) * 60 + +(m[6] ?? 0)) * 1000;
}

export function parseRule(value) {
  const r = Object.fromEntries(value.split(';').filter(Boolean).map((p) => p.split('=')).map(([k, v]) => [k.toUpperCase(), v]));
  const nums = (v) => v?.split(',').map(Number);
  const odd = Object.keys(r).filter((k) => !['FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'BYDAY', 'BYMONTHDAY', 'BYMONTH', 'BYSETPOS', 'WKST'].includes(k));
  if (odd.length || !['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(r.FREQ)) throw new Error(`can't follow the repeat rule ${value}`);
  return {
    freq: r.FREQ,
    interval: Math.max(1, Number(r.INTERVAL ?? 1)),
    count: r.COUNT ? Number(r.COUNT) : Infinity,
    until: r.UNTIL ? parseTime(r.UNTIL) : null,
    byday: r.BYDAY?.split(',').map((d) => ({ n: Number(d.slice(0, -2) || 0), day: DAYS.indexOf(d.slice(-2)) })),
    bymonthday: nums(r.BYMONTHDAY),
    bymonth: nums(r.BYMONTH),
    bysetpos: nums(r.BYSETPOS),
    wkst: Math.max(0, DAYS.indexOf(r.WKST ?? 'MO')),
  };
}

const range = (from, to) => Array.from({ length: Math.max(0, Math.round((to - from) / DAY)) }, (_, i) => from + i * DAY);

/** Naive times the rule gives, in order, from its start on. Never ends by itself when the rule doesn't. */
export function* repeat(rule, start) {
  const s = new Date(start);
  const clock = start % DAY < 0 ? (start % DAY) + DAY : start % DAY;
  const [y, m, d] = [s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate()];
  const today = start - clock;
  const { freq, interval, byday, bymonthday, bymonth, bysetpos, wkst } = rule;
  const inMonth = (t) => !bymonth || bymonth.includes(new Date(t).getUTCMonth() + 1);
  const monthLen = (t) => new Date(Date.UTC(new Date(t).getUTCFullYear(), new Date(t).getUTCMonth() + 1, 0)).getUTCDate();
  const onMonthDay = (t) => !bymonthday || bymonthday.some((n) => (n > 0 ? n : monthLen(t) + n + 1) === new Date(t).getUTCDate());
  const onDay = (t) => !byday || byday.some((b) => b.day === new Date(t).getUTCDay());
  /** Days of one month or year on a BYDAY such as 2TU or -1FR, counted within that span. */
  const onNth = (days) => days.filter((t) => byday.some(({ n, day }) => {
    if (new Date(t).getUTCDay() !== day) return false;
    if (!n) return true;
    const same = days.filter((x) => new Date(x).getUTCDay() === day);
    return same.at(n > 0 ? n - 1 : n) === t;
  }));
  const monthDays = (yy, mm) => {
    const all = range(Date.UTC(yy, mm, 1), Date.UTC(yy, mm + 1, 1));
    const picked = byday ? onNth(all) : bymonthday ? all : all.filter((t) => new Date(t).getUTCDate() === d);
    return picked.filter(onMonthDay);
  };
  const period = (i) => {
    if (freq === 'DAILY') return [today + i * interval * DAY].filter((t) => inMonth(t) && onMonthDay(t) && onDay(t));
    if (freq === 'WEEKLY') {
      const week = today - ((s.getUTCDay() - wkst + 7) % 7) * DAY + i * interval * 7 * DAY;
      return range(week, week + 7 * DAY).filter((t) => (byday ? onDay(t) : new Date(t).getUTCDay() === s.getUTCDay()) && inMonth(t));
    }
    if (freq === 'MONTHLY') return monthDays(y, m + i * interval).filter(inMonth);
    const yy = y + i * interval;
    if (byday && !bymonth && !bymonthday) return onNth(range(Date.UTC(yy, 0, 1), Date.UTC(yy + 1, 0, 1)));
    const months = bymonth ?? (bymonthday ? Array.from({ length: 12 }, (_, k) => k + 1) : [m + 1]);
    return [...months].sort((a, b) => a - b).flatMap((mm) => monthDays(yy, mm - 1));
  };
  let left = rule.count;
  // A rule that names a day that never comes (30 February) would search for ever.
  for (let i = 0, empty = 0; left > 0 && empty < 1500; i++) {
    let days = period(i);
    if (bysetpos) days = days.filter((_, k) => bysetpos.includes(k + 1) || bysetpos.includes(k - days.length));
    empty = days.length ? 0 : empty + 1;
    for (const t of days) {
      if (t + clock < start) continue;
      if (left-- <= 0) return;
      yield t + clock;
    }
  }
}

const formats = new Map();
function zoneOffset(zone, instant) {
  let f = formats.get(zone);
  if (!f) formats.set(zone, (f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })));
  const p = Object.fromEntries(f.formatToParts(instant).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(instant / 1000) * 1000;
}
const known = (zone) => {
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true; } catch { return false; }
};

/** Offset from the file's own VTIMEZONE, for names only its writer knows, such as Outlook's "India Standard Time". */
function fileOffset(zone, naive) {
  let best;
  for (const part of zone.children) {
    const start = parseTime(part.props.DTSTART?.[0].value ?? '');
    const to = /^([+-])(\d\d)(\d\d)/.exec(part.props.TZOFFSETTO?.[0].value ?? '');
    if (!start || !to) continue;
    let onset = start.naive <= naive ? start.naive : undefined;
    if (onset !== undefined && part.props.RRULE) {
      for (const t of repeat({ ...parseRule(part.props.RRULE[0].value), until: null }, start.naive)) {
        if (t > naive) break;
        onset = t;
      }
    }
    if (onset !== undefined && (!best || onset > best.onset)) best = { onset, offset: (to[1] === '-' ? -1 : 1) * (+to[2] * 60 + +to[3]) * 60_000 };
  }
  return best?.offset;
}

export class Calendar {
  constructor(text) {
    const root = parseTree(text);
    const cal = root.children.find((c) => c.type === 'VCALENDAR');
    if (!cal) throw new Error('that address did not answer with a calendar (ICS) file');
    // Half a file would read as every later event being cancelled.
    if (!/END:VCALENDAR\s*$/i.test(text)) throw new Error('the calendar file was cut short');
    this.name = cal.props['X-WR-CALNAME']?.[0].value;
    this.zones = new Map(cal.children.filter((c) => c.type === 'VTIMEZONE').map((z) => [z.props.TZID?.[0].value, z]));
    this.offsets = new Map();
    this.home = known(cal.props['X-WR-TIMEZONE']?.[0].value) ? cal.props['X-WR-TIMEZONE']?.[0].value : undefined;
    this.unreadable = [];
    this.changed = new Map(); // uid → { original instant → the event that replaces it }
    this.events = [];
    for (const c of cal.children) {
      if (c.type !== 'VEVENT') continue;
      const ev = this.event(c);
      if (!ev) continue;
      if (ev.replaces === undefined) this.events.push(ev);
      else {
        if (!this.changed.has(ev.uid)) this.changed.set(ev.uid, new Map());
        this.changed.get(ev.uid).set(ev.replaces, ev);
      }
    }
  }

  toInstant({ naive, utc }, zone) {
    if (utc) return naive;
    const name = zone ?? this.home ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (known(name)) {
      // A clock reading that happens twice means the first time; one that a clock change skips uses the offset before it.
      const before = zoneOffset(name, naive - DAY);
      const after = zoneOffset(name, naive + DAY);
      if (before === after || zoneOffset(name, naive - before) === before) return naive - before;
      return zoneOffset(name, naive - after) === after ? naive - after : naive - before;
    }
    const id = `${name}|${Math.floor(naive / 3_600_000)}`;
    if (!this.offsets.has(id)) this.offsets.set(id, this.zones.has(name) ? fileOffset(this.zones.get(name), naive) : undefined);
    const offset = this.offsets.get(id);
    if (offset === undefined) throw new Error(`unknown time zone "${name}"`);
    return naive - offset;
  }

  event(c) {
    const one = (n) => c.props[n]?.[0];
    const text = (n) => (one(n) ? unescape(one(n).value).trim() || undefined : undefined);
    const start = parseTime(one('DTSTART')?.value ?? '');
    if (!start) return null;
    const zone = one('DTSTART').params.TZID;
    const times = (n) => (c.props[n] ?? []).flatMap((p) => p.value.split(',').map(parseTime).filter(Boolean).map((t) => ({ ...t, zone: p.params.TZID })));
    try {
      const at = this.toInstant(start, zone);
      const end = parseTime(one('DTEND')?.value ?? '');
      const lasts = end ? this.toInstant(end, one('DTEND').params.TZID ?? zone) - at : one('DURATION') ? parseDuration(one('DURATION').value) : start.date ? DAY : 0;
      const replaces = one('RECURRENCE-ID') && this.toInstant(parseTime(one('RECURRENCE-ID').value), one('RECURRENCE-ID').params.TZID ?? zone);
      return {
        uid: one('UID')?.value ?? `${one('DTSTART').value}|${one('SUMMARY')?.value}`,
        replaces, start, zone, at, lasts,
        rule: one('RRULE') && replaces === undefined ? parseRule(one('RRULE').value) : undefined,
        extra: times('RDATE').map((t) => this.toInstant(t, t.zone ?? zone)),
        except: new Set(times('EXDATE').map((t) => this.toInstant(t, t.zone ?? zone))),
        cancelled: one('STATUS')?.value.trim().toUpperCase() === 'CANCELLED',
        title: text('SUMMARY') ?? '(no title)',
        location: text('LOCATION'),
        description: text('DESCRIPTION')?.slice(0, 4000),
        link: one('X-GOOGLE-CONFERENCE')?.value ?? one('X-MICROSOFT-SKYPETEAMSMEETINGURL')?.value ?? one('URL')?.value,
        organizer: one('ORGANIZER')?.value.replace(/^mailto:/i, ''),
        attendees: c.props.ATTENDEE?.slice(0, 50).map((a) => a.value.replace(/^mailto:/i, '')),
      };
    } catch (err) {
      this.unreadable.push(`"${text('SUMMARY') ?? 'an event'}": ${err.message}`);
      return null;
    }
  }

  /** Occurrences that start, or were first meant to start, in [from, to), soonest first. With `allSingles`, `to` only bounds repeats. */
  between(from, to, { allSingles = false } = {}) {
    const found = [];
    const add = (ev, original, at = original) => {
      const until = allSingles && !ev.rule && ev.replaces === undefined ? Infinity : to;
      if (!ev.cancelled && ((at >= from && at < until) || (original >= from && original < until))) {
        found.push({ ev, id: ev.rule || ev.replaces !== undefined ? `${ev.uid}|${new Date(original).toISOString().slice(0, 10)}` : ev.uid, start: at, end: at + ev.lasts });
      }
    };
    for (const ev of this.events) {
      const swaps = new Map(this.changed.get(ev.uid));
      const visit = (at) => {
        const swap = swaps.get(at);
        swaps.delete(at);
        if (swap) add(swap, at, swap.at);
        else if (!ev.except.has(at)) add(ev, at);
      };
      if (!ev.rule) visit(ev.at);
      else {
        const { until } = ev.rule;
        for (const naive of repeat(ev.rule, ev.start.naive)) {
          if (until && !until.utc && naive > until.naive + (until.date ? DAY - 1 : 0)) break;
          if (naive - 2 * DAY > to) break;
          if (naive + 2 * DAY < from) continue; // one moved from here to a later time is added below
          const at = this.toInstant({ naive, utc: ev.start.utc }, ev.zone);
          if (until?.utc && at > until.naive) break;
          visit(at);
        }
      }
      for (const at of ev.extra) visit(at);
      for (const [original, swap] of swaps) add(swap, original, swap.at);
    }
    for (const [uid, swaps] of this.changed) {
      if (!this.events.some((e) => e.uid === uid)) for (const [original, swap] of swaps) add(swap, original, swap.at);
    }
    return [...new Map(found.map((o) => [`${o.id}|${o.start}`, o])).values()].sort((a, b) => a.start - b.start);
  }
}
