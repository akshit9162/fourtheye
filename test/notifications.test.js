import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { sink, tmp, until } from './helpers.js';
import { readPlist } from '../src/bplist.js';
import { Listener, normalize } from '../src/listener.js';

const rest = (n = 250) => new Promise((r) => setTimeout(r, n));

/** A binary property list, written the way macOS writes one. */
function plist(root) {
  const items = [];
  const head = (kind, n) => (n < 15 ? Buffer.from([(kind << 4) | n]) : Buffer.from([(kind << 4) | 15, 0x11, n >> 8, n & 255]));
  const add = (v) => {
    const at = items.push(null) - 1;
    const refs = (list) => Buffer.from(list.flatMap((x) => { const r = add(x); return [r >> 8, r & 255]; }));
    if (typeof v === 'boolean') items[at] = Buffer.from([v ? 9 : 8]);
    else if (typeof v === 'number') { items[at] = Buffer.alloc(9); items[at][0] = 0x23; items[at].writeDoubleBE(v, 1); }
    else if (Buffer.isBuffer(v)) items[at] = Buffer.concat([head(4, v.length), v]);
    else if (typeof v === 'string') items[at] = /^[\x00-\x7f]*$/.test(v) ? Buffer.concat([head(5, v.length), Buffer.from(v)]) : Buffer.concat([head(6, v.length), Buffer.from(v, 'utf16le').swap16()]);
    else if (Array.isArray(v)) items[at] = Buffer.concat([head(10, v.length), refs(v)]);
    else items[at] = Buffer.concat([head(13, Object.keys(v).length), refs([...Object.keys(v), ...Object.values(v)])]);
    return at;
  };
  add(root);
  let at = 8;
  const offsets = Buffer.from(items.flatMap((b) => { const o = at; at += b.length; return [o >> 8, o & 255]; }));
  const trailer = Buffer.alloc(32);
  trailer[6] = trailer[7] = 2;
  trailer.writeBigUInt64BE(BigInt(items.length), 8);
  trailer.writeBigUInt64BE(BigInt(at), 24);
  return Buffer.concat([Buffer.from('bplist00'), ...items, offsets, trailer]);
}

function mac(t) {
  const dir = tmp('fourtheye-notifications-');
  process.env.FOURTHEYE_NOTIFICATIONS_DIR = dir;
  const db = new DatabaseSync(path.join(dir, 'db'));
  db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE app (app_id INTEGER PRIMARY KEY, identifier VARCHAR, badge INTEGER NULL);
    CREATE TABLE record (rec_id INTEGER PRIMARY KEY, app_id INTEGER, uuid BLOB, data BLOB, request_date REAL, request_last_date REAL, delivered_date REAL, presented Bool, style INTEGER, snooze_fire_date REAL);
    INSERT INTO app VALUES (1, 'com.example.chat', NULL), (2, 'com.example.secret', NULL);`);
  let n = 0;
  const out = sink();
  const stateDir = tmp();
  const m = {
    show: (app, req, at = Date.now()) => db.prepare('INSERT INTO record (app_id, uuid, data, delivered_date, presented) VALUES (?, ?, ?, ?, 0)').run(app, Buffer.from([++n]), Buffer.isBuffer(req) ? req : plist({ app: 'x', req }), at / 1000 - 978_307_200),
    clear: () => db.exec('DELETE FROM record'),
    start: async (more = {}) => { m.l = new Listener(normalize({ id: 'n', source: { type: 'notifications', apps: 'com.example.chat', every: '30ms' }, do: out.action, ...more }), { stateDir, onAlert: () => {} }).start(); await until(() => m.l.health[0].okAt || m.l.health[0].lastError); },
    read: out.read,
  };
  t.after(async () => { await m.l?.stop(); db.close(); });
  return m;
}

test('a notification from a named app acts once; earlier ones and other apps do not', async (t) => {
  const m = mac(t);
  m.show(1, { titl: 'old', body: 'before' });
  await m.start();
  m.show(2, Buffer.from('never read: this would be an error'));
  m.show(1, { titl: 'Dana 👋', subt: 'Family', body: 'x'.repeat(300) });
  await until(() => m.read().length === 1);
  await rest();
  const [{ data }] = m.read();
  assert.equal(m.read().length, 1);
  assert.deepEqual([data.app, data.title, data.subtitle, data.body.length], ['com.example.chat', 'Dana 👋', 'Family', 300]);
  assert.ok(Math.abs(Date.parse(data.time) - Date.now()) < 5000);
  assert.equal(m.l.health[0].lastError, null);
});

test('one that came while fourtheye was off acts later, and a number used again is not the old one', async (t) => {
  const m = mac(t);
  await m.start();
  m.show(1, { titl: 'one' });
  await until(() => m.read().length === 1);
  await m.l.stop();
  m.clear();
  m.show(1, { titl: 'two' });
  await m.start();
  await until(() => m.read().length === 2);
  assert.deepEqual(m.read().map((e) => e.data.title), ['one', 'two']);
});

test('one planned for later waits for its time', async (t) => {
  const m = mac(t);
  await m.start();
  m.show(1, { titl: 'tomorrow' }, Date.now() + 86_400_000);
  await rest();
  assert.equal(m.read().length, 0);
});

test('it says what is wrong: no app, an unknown app, no store', async (t) => {
  const m = mac(t);
  const error = async (source) => { await m.start({ source: { type: 'notifications', ...source } }); const e = m.l.health[0].lastError; await m.l.stop(); return e; };
  assert.match(await error({}), /set "apps"/);
  assert.match(await error({ apps: 'No Such App' }), /no app "No Such App"/);
  assert.match(await error({ apps: '../../etc/x' }), /no app/);
  process.env.FOURTHEYE_NOTIFICATIONS_DIR = '/nowhere/at/all';
  assert.match(await error({ apps: 'com.example.chat' }), /keeps no notifications/);
});

test('a property list that is cut short is refused', () => {
  const whole = plist({ req: { titl: 'a', list: [true, 1.5, Buffer.from('b')] } });
  assert.deepEqual(readPlist(whole).req.list.slice(0, 2), [true, 1.5]);
  assert.throws(() => readPlist(whole.subarray(0, 30)), /not a binary/);
});
