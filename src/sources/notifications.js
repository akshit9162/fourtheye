/**
 * What an app on this Mac notifies you about. It reaches apps that have no webhook, feed or API: a chat, a bank,
 * a delivery.
 *
 *   { "type": "notifications", "apps": ["WhatsApp", "com.apple.MobileSMS"] }
 *
 * `apps` is required, and nothing of any other app is read. macOS has no official way to do this: it keeps the
 * notifications in a database of its own, which a later version may move or drop. It writes one down when its
 * banner goes away, about 5 seconds after it came, and forgets it when you clear it.
 */
import { execFile } from 'node:child_process';
import { access, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { readPlist } from '../bplist.js';
import { ms, sleep } from '../util.js';

const run = promisify(execFile);
const EPOCH = 978_307_200; // Apple counts seconds from 2001
const BANNER = 7000;
const store = () => process.env.FOURTHEYE_NOTIFICATIONS_DIR ?? path.join(homedir(), 'Library/Group Containers/group.com.apple.usernoted/db2');

/** The bundle id of an app given by the name it has in Applications, or by the id itself. */
export async function bundleId(app) {
  if (!/[/\\]/.test(app)) {
    for (const dir of ['/Applications', path.join(homedir(), 'Applications'), '/System/Applications', '/System/Applications/Utilities']) {
      const plist = path.join(dir, `${app}.app`, 'Contents/Info.plist');
      if (!(await access(plist).then(() => true, () => false))) continue;
      return (await run('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist])).stdout.trim();
    }
    if (/^[\w-]+(\.[\w-]+)+$/.test(app)) return app;
  }
  throw new Error(`notifications: there is no app "${app}" in Applications; use its name there, or its bundle id`);
}

async function open(dir) {
  try {
    await readdir(dir);
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EACCES') throw new Error(`not allowed to read notifications; add ${process.execPath}, or the terminal it runs in, in System Settings, Privacy & Security, Full Disk Access`);
    throw new Error(err.code === 'ENOENT' ? 'this version of macOS keeps no notifications where fourtheye looks' : err.message);
  }
  const { DatabaseSync } = await import('node:sqlite').catch(() => { throw new Error('notifications need Node 22.13 or later'); });
  try {
    return new DatabaseSync(path.join(dir, 'db'), { readOnly: true });
  } catch (err) {
    throw new Error(`could not open the notifications of this Mac: ${err.message}`);
  }
}

const text = (v) => (typeof v === 'string' ? v : Array.isArray(v) ? v.filter((x) => typeof x === 'string').join(' ') : undefined);

export default async function* notifications(cfg, ctx) {
  const wanted = [cfg.apps ?? []].flat().filter(Boolean);
  if (!wanted.length) throw new Error('notifications: set "apps" to the apps to listen to; there is no way to listen to all');
  if (process.platform !== 'darwin' && !process.env.FOURTHEYE_NOTIFICATIONS_DIR) throw new Error('notifications work only on a Mac so far');
  const dir = store();
  const names = new Map(); // bundle id in lower case, as macOS keeps it → the name given
  for (const app of wanted) names.set((await bundleId(app)).toLowerCase(), app);
  const ids = [...names.keys()];
  const every = ms(cfg.every ?? '1s');
  const version = async () => (await Promise.all(['db', 'db-wal'].map((f) => stat(path.join(dir, f)).then((s) => `${s.ino}:${s.size}:${s.mtimeMs}`, () => '')))).join();
  let seen;

  while (!ctx.signal.aborted) {
    const now = await version();
    if (now !== seen || now === ',') {
      const db = await open(dir);
      let rows;
      try {
        rows = db.prepare(`SELECT lower(a.identifier) AS app, hex(r.uuid) AS uuid, r.data, r.delivered_date AS at FROM record r JOIN app a USING (app_id)
          WHERE r.delivered_date IS NOT NULL AND lower(a.identifier) IN (${ids.map(() => '?')}) ORDER BY r.delivered_date`).all(...ids);
      } catch (err) {
        throw new Error(`the notifications of this Mac are kept in a way fourtheye doesn't know: ${err.message}`);
      } finally {
        db.close();
      }
      for (const { app, uuid, data, at } of rows) {
        const time = (at + EPOCH) * 1000;
        if (time > Date.now() + 60_000) continue; // planned, not shown yet
        const req = readPlist(Buffer.from(data)).req ?? {};
        yield {
          key: `${uuid}|${at}`,
          data: { app: names.get(app), title: text(req.titl), subtitle: text(req.subt), body: text(req.body), time: new Date(time).toISOString() },
        };
      }
      seen = now;
    }
    ctx.ok();
    // Asked at a deadline: one that came just before it is not written down yet.
    if (await (ctx.rest ? ctx.rest(every) : sleep(every, ctx.signal))) await sleep(BANNER, ctx.signal);
  }
}
