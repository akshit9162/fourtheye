import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { sink, tmp, until } from './helpers.js';
import { Calendar } from '../src/ics.js';
import { Listener, normalize } from '../src/listener.js';
import { hint } from '../src/sources/calendar.js';

const ics = (...events) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events.flatMap((e) => ['BEGIN:VEVENT', ...e, 'END:VEVENT']), 'END:VCALENDAR'].join('\r\n');
const starts = (text, from, to) => new Calendar(text).between(Date.parse(from), Date.parse(to)).map((o) => `${new Date(o.start).toISOString().slice(0, 16)} ${o.ev.title}`);

test('a weekly meeting keeps its clock time across a clock change, less the ones cancelled and moved', () => {
  const cal = ics(
    ['UID:a', 'DTSTART;TZID=America/New_York:20270301T090000', 'DTEND;TZID=America/New_York:20270301T093000', 'RRULE:FREQ=WEEKLY;UNTIL=20270405T130000Z', 'EXDATE;TZID=America/New_York:20270322T090000', 'SUMMARY:Standup'],
    ['UID:a', 'RECURRENCE-ID;TZID=America/New_York:20270329T090000', 'DTSTART;TZID=America/New_York:20270330T110000', 'SUMMARY:Standup (moved)'],
  );
  assert.deepEqual(starts(cal, '2027-02-01', '2027-06-01'), ['2027-03-01T14:00 Standup', '2027-03-08T14:00 Standup', '2027-03-15T13:00 Standup', '2027-03-30T15:00 Standup (moved)', '2027-04-05T13:00 Standup']);
});

test('a clock reading that happens twice is the first one, and a skipped one is after the change', () => {
  const at = (zone, t) => new Date(new Calendar(ics()).toInstant({ naive: Date.parse(`${t}Z`) }, zone)).toISOString().slice(11, 16);
  assert.deepEqual([at('Europe/London', '2027-10-31T01:30'), at('America/New_York', '2027-11-07T01:30'), at('America/New_York', '2027-03-14T02:30')], ['00:30', '05:30', '07:30']);
});

test("Outlook's own zone names use the rules in the file", () => {
  const zone = ['BEGIN:VTIMEZONE', 'TZID:Customized Time Zone', 'BEGIN:STANDARD', 'DTSTART:16010101T020000', 'TZOFFSETFROM:-0400', 'TZOFFSETTO:-0500', 'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=1SU;BYMONTH=11', 'END:STANDARD', 'BEGIN:DAYLIGHT', 'DTSTART:16010101T020000', 'TZOFFSETFROM:-0500', 'TZOFFSETTO:-0400', 'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=2SU;BYMONTH=3', 'END:DAYLIGHT', 'END:VTIMEZONE'].join('\r\n');
  const cal = ics(['UID:w', 'DTSTART;TZID=Customized Time Zone:20270115T090000', 'SUMMARY:Winter'], ['UID:s', 'DTSTART;TZID=Customized Time Zone:20270715T090000', 'SUMMARY:Summer']).replace('VERSION:2.0', `VERSION:2.0\r\n${zone}`);
  assert.deepEqual(starts(cal, '2027-01-01', '2028-01-01'), ['2027-01-15T14:00 Winter', '2027-07-15T13:00 Summer']);
});

test('folded lines, escapes and an event that cannot be read', () => {
  const cal = new Calendar(ics(['UID:1', 'DTSTART:20270101T090000Z', 'SUMMARY:Lunch\\, with a very', '  long name', 'LOCATION:Room 1\\nFloor 2'], ['UID:2', 'DTSTART;TZID=Nowhere/Land:20270101T090000', 'SUMMARY:Lost']));
  assert.deepEqual([cal.events[0].title, cal.events[0].location], ['Lunch, with a very long name', 'Room 1\nFloor 2']);
  assert.match(cal.unreadable[0], /"Lost": unknown time zone "Nowhere\/Land"/);
  assert.throws(() => new Calendar('<html>Sign in</html>'), /did not answer with a calendar/);
  assert.throws(() => new Calendar(ics(['UID:1', 'DTSTART:20270101T090000Z']).slice(0, -8)), /cut short/);
});

const stamp = (t) => new Date(t).toISOString().replace(/[-:]|\.\d+/g, '');
const at = (uid, start, title = uid, ...more) => [`UID:${uid}`, `DTSTART:${stamp(start)}`, `DTEND:${stamp(start + 1_800_000)}`, `SUMMARY:${title}`, ...more];

async function serve(t, def, first) {
  const page = { body: first, status: 200, loads: 0 };
  const server = createServer((_, res) => { page.loads++; res.writeHead(page.status).end(page.body); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.TEST_CALENDAR_LINK = `http://127.0.0.1:${server.address().port}/private-token/basic.ics`;
  const out = sink();
  const stateDir = tmp();
  const start = () => {
    const norm = normalize({ id: 'cal', ...def, do: out.action });
    Object.assign(norm.sources[0], { every: '20ms', tick: '20ms' });
    const l = new Listener(norm, { stateDir });
    l.start();
    return l;
  };
  page.listener = start();
  page.restart = async () => { await page.listener.stop(); page.listener = start(); };
  page.reload = async (body) => { if (body) page.body = body; const n = page.loads; await until(() => page.loads >= n + 3); };
  t.after(async () => { await page.listener.stop(); server.close(); });
  return { page, out };
}

test('meeting-soon acts once before each meeting, goes on while the link is down, and never shows the link', async (t) => {
  const soon = Date.now() + 5 * 60_000;
  const { page, out } = await serve(t, { use: 'meeting-soon', with: { link_env: 'TEST_CALENDAR_LINK', before: '10m' } }, ics(at('now', soon, 'Call with Dana'), at('later', soon + 3_600_000), ['UID:day', `DTSTART;VALUE=DATE:${stamp(soon).slice(0, 8)}`, 'SUMMARY:Holiday']));
  await until(() => out.read().length >= 1);
  await page.reload();
  assert.deepEqual(out.read().map((e) => [e.data.title, e.data.minutes]), [['Call with Dana', 5]]);
  await page.restart();
  await page.reload();
  assert.equal(out.read().length, 1, 'not again after a restart');
  page.status = 500;
  await until(() => page.listener.health[0].lastError);
  assert.match(page.listener.health[0].lastError, /HTTP 500 from the calendar at 127/);
  assert.doesNotMatch(JSON.stringify([page.listener.health, page.listener.state.recent, page.listener.state.cursor, out.read()]), /private-token/);
});

test('calendar-changes tells added, moved, changed and cancelled apart, once for a whole series', async (t) => {
  const day = 86_400_000;
  const base = Math.floor(Date.now() / 1000) * 1000 + 3_600_000 * 2;
  const weekly = (time) => at('series', time, 'Weekly', 'RRULE:FREQ=WEEKLY');
  const { page, out } = await serve(t, { use: 'calendar-changes', with: { link_env: 'TEST_CALENDAR_LINK' } }, ics(at('a', base), at('b', base + day), at('c', base + 2 * day), weekly(base + day)));
  await page.reload();
  assert.equal(out.read().length, 0, 'what was there already is not news');
  await page.reload(ics(at('a', base + day), at('b', base + day, 'b', 'LOCATION:Room 2'), at('d', base + 200 * day), weekly(base + day + 1_800_000)));
  await until(() => out.read().length >= 5);
  await page.reload();
  assert.deepEqual(out.read().map((e) => `${e.data.change} ${e.data.title}`).sort(), ['added d', 'cancelled c', 'changed b', 'moved Weekly', 'moved a']);
  assert.equal(out.read().find((e) => e.data.title === 'a').data.was.start, new Date(base).toISOString());
});

test('a series moved past midnight or to another day has moved; one meeting taken out is cancelled', async (t) => {
  const day = 86_400_000;
  const late = (Math.floor(Date.now() / day) + 3) * day - 600_000; // ten minutes before midnight UTC
  const weekly = (time, ...more) => ics(at('series', time, 'Weekly', 'RRULE:FREQ=WEEKLY', ...more));
  const { page, out } = await serve(t, { use: 'calendar-changes', with: { link_env: 'TEST_CALENDAR_LINK' } }, weekly(late));
  const told = () => out.read().map((e) => `${e.data.change} ${e.data.start}`);
  const iso = (n) => new Date(n).toISOString();
  await page.reload(); // the first look
  await page.reload(weekly(late + 1_200_000));
  await until(() => out.read().length >= 1);
  await page.reload(weekly(late + day));
  await until(() => out.read().length >= 2);
  await page.reload(weekly(late + day, `EXDATE:${stamp(late + 8 * day)}`));
  await until(() => out.read().length >= 3);
  await page.reload();
  assert.deepEqual(told(), [`moved ${iso(late + 1_200_000)}`, `moved ${iso(late + day)}`, `cancelled ${iso(late + 8 * day)}`]);
  assert.equal(out.read()[0].data.was.start, iso(late));
});

test('a wrong Google link says which one to copy, without repeating it', () => {
  const at = (path, status = 404) => hint(status, `https://calendar.google.com/calendar/${path}`);
  assert.match(at('ical/me%40example.com/public/basic.ics'), /public address.*copy "Secret address in iCal format"/);
  assert.match(at('ical/me%40example.com/private-abc123/basic.ics'), /may have been reset/);
  assert.match(at('embed?src=me%40example.com'), /not a calendar link/);
  assert.equal(at('ical/me%40example.com/private-abc123/basic.ics', 500), '');
  assert.equal(hint(404, 'https://example.com/public/basic.ics'), '');
  for (const p of ['public', 'private-abc123']) assert.doesNotMatch(at(`ical/me%40example.com/${p}/basic.ics`), /abc123|example/);
});
