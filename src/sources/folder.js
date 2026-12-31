/**
 * New files in a folder: a scan, a receipt, a voice note, a download. A Google Drive, Dropbox, OneDrive or
 * iCloud folder on this computer works too, with no sign-in.
 *
 *   { "type": "folder", "path": "~/Dropbox/Voice notes" }
 *
 * `changes: true` also tells of edits, `deep: true` looks in the folders inside. A file is told of once it has
 * stopped growing. Hidden and half-downloaded files are left out, and a file only renamed is not new.
 *
 * The system says when the folder changes. It is still looked through every `every` (5s), or up to once a
 * minute when that is slow, because the system doesn't always say.
 */
import { watch } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { ms } from '../util.js';

const MOST = 50_000;
const PARTIAL = /^(\.|~\$)|\.(crdownload|download|part|partial|tmp|opdownload)$/i;
const isPartial = (f) => f.split(path.sep).some((part) => PARTIAL.test(part));

async function list(root, deep) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true, recursive: Boolean(deep) });
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EACCES') throw new Error(`not allowed to read ${root}${process.platform === 'darwin' ? '; allow it in System Settings, Privacy & Security, Files and Folders' : ''}`);
    throw new Error(err.code === 'ENOENT' ? `there is no folder ${root}` : err.code === 'ENOTDIR' ? `${root} is a file, not a folder` : err.message);
  }
  const files = entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(root, path.join(e.parentPath ?? e.path, e.name)))
    .filter((f) => !isPartial(f));
  if (files.length > MOST) throw new Error(`${root} holds ${files.length} files, more than ${MOST}; choose a folder inside it`);
  return files;
}

/** [file, its details], less the ones gone since the listing. In groups: one by one, 20,000 take seconds. */
async function details(root, files) {
  const out = [];
  for (let i = 0; i < files.length; i += 256) {
    const group = files.slice(i, i + 256);
    const stats = await Promise.all(group.map((f) => stat(path.join(root, f)).catch(() => null)));
    stats.forEach((s, j) => s && out.push([group[j], s]));
  }
  return out;
}

/** The file itself, whatever its name: a name can be used again, and a file can be given a new one. */
const identity = (s) => `${s.ino}:${Math.round(s.birthtimeMs)}`;
const version = (s) => `${s.size}:${Math.round(s.mtimeMs)}`;

export default async function* folder(cfg, ctx) {
  if (!cfg.path) throw new Error('folder: set "path"');
  const root = path.resolve(cfg.path.replace(/^~(?=\/|$)/, homedir()));
  const every = ms(cfg.every ?? '5s');
  const settle = Math.min(every, 2000); // a file has arrived when it is the same twice, this far apart
  const growing = new Map(); // file → { v: its version at the last look, since }
  let watcher = null;
  let stale = true; // something happened since the last full look
  let lookedAt = 0;
  let took = 0;
  let wake = () => {};

  /** A busy folder is looked through at most a thirtieth of the time, but no less often than every `every`. */
  const gap = () => Math.min(every, Math.max(100, took * 30));
  /**
   * How long to trust a watcher that says nothing. macOS often misses a file written just after the
   * watch began, so a small folder is looked through every `every` anyway; a huge one, once a minute.
   */
  const rest = () => (watcher ? Math.max(every, Math.min(60_000, took * 1000)) : every);
  const unwatch = () => { watcher?.close(); watcher = null; };
  const startWatching = () => {
    try {
      watcher = watch(root, { recursive: Boolean(cfg.deep), persistent: false }, (type, name) => {
        // Writing to a file already told of, or to a download in progress, is no news.
        if (type === 'change' && name && (isPartial(name) || growing.has(name) || (!cfg.changes && ctx.cursor.files?.[name] && !ctx.cursor.files[name].gone))) return;
        if (stale) return; // a look is already due
        stale = true;
        wake();
      });
      watcher.on('error', unwatch);
    } catch { /* not every drive can be watched; it is looked through every `every` instead */ }
  };
  const pause = (n) => new Promise((resolve) => {
    const timer = setTimeout(finish, n);
    function finish() {
      clearTimeout(timer);
      ctx.signal.removeEventListener('abort', finish);
      wake = () => {};
      resolve();
    }
    wake = finish;
    ctx.signal.addEventListener('abort', finish, { once: true });
  });
  ctx.onNudge?.(() => { stale = true; lookedAt = 0; wake(); });
  ctx.signal.addEventListener('abort', unwatch, { once: true });

  while (!ctx.signal.aborted) {
    try {
      const began = Date.now();
      const full = began - lookedAt >= (stale ? gap() : rest());
      if (!watcher) startWatching(); // before the listing, so nothing falls between the two
      const first = !ctx.cursor.files;
      let files = [...growing.keys()];
      if (full) {
        stale = false;
        files = await list(root, cfg.deep);
        took = Date.now() - began;
      }
      const known = (ctx.cursor.files ??= {}); // file → { id, v, gone }
      if (full) {
        const here = new Set(files);
        // Kept, not forgotten: a drive that is unplugged and comes back has no new files.
        for (const [f, k] of Object.entries(known)) if (!here.has(f)) k.gone = true;
        for (const f of growing.keys()) if (!here.has(f)) growing.delete(f);
      }
      const unsure = await details(root, files.filter((f) => cfg.changes || !known[f] || known[f].gone));
      const gone = new Map(unsure.length ? Object.entries(known).filter(([, k]) => k.gone).map(([f, k]) => [k.id, f]) : []);

      for (const [f, s] of unsure) {
        const k = known[f];
        const id = identity(s);
        const v = version(s);
        if (k && k.id === id && k.v === v) { delete k.gone; growing.delete(f); continue; }
        if (!k && gone.has(id)) { // renamed or moved within the folder
          delete known[gone.get(id)];
          gone.delete(id);
          known[f] = { id, v };
          continue;
        }
        if (!first) {
          const before = growing.get(f);
          const now = Date.now();
          if (before?.v !== v) growing.set(f, { v, at: now, since: before?.since ?? now });
          if (before?.v !== v || now - before.at < settle || (s.size === 0 && now - s.mtimeMs < 30_000)) continue;
          growing.delete(f);
        }
        const change = k && !k.gone ? 'changed' : 'added';
        known[f] = { id, v };
        yield {
          key: `${f}|${id}|${v}`,
          data: { name: path.basename(f), path: path.join(root, f), folder: root, type: path.extname(f).slice(1).toLowerCase(), size: s.size, modified: s.mtime.toISOString(), change },
        };
      }
      if (full) {
        prune(known);
        lookedAt = began;
        // Until a file still arriving is told of, this look has not settled what came (`missing` relies on it).
        if (![...growing.values()].some((g) => Date.now() - g.since < 600_000)) ctx.ok();
      } else if (!growing.size) stale = true; // so a full look can say so
    } catch (err) {
      if (ctx.signal.aborted) return;
      unwatch();
      stale = true;
      ctx.fail(err);
      await pause(every);
      continue;
    }
    const waits = [rest()];
    if (growing.size) waits.push(settle);
    if (stale) waits.push(lookedAt + gap() - Date.now());
    await pause(Math.max(0, Math.min(...waits)));
  }
}

/** Files that left are remembered up to a point, oldest dropped first. */
function prune(known) {
  const gone = Object.keys(known).filter((f) => known[f].gone);
  for (const f of gone.slice(0, Math.max(0, gone.length - 5000))) delete known[f];
}
