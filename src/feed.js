/**
 * What an `event` action has offered to MCP clients: the last 200 occurrences of one
 * listener, on disk, so a client that was away can catch up from its cursor.
 * A cursor is "<log id>.<position>"; the log id changes if the file is ever lost.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { home } from './state.js';

const KEEP = 200;
const feeds = new Map(); // file -> Feed

export function feedOf(listener, dir = path.join(home(), 'state')) {
  const file = path.join(dir, 'feeds', `${encodeURIComponent(listener)}.json`);
  if (!feeds.has(file)) feeds.set(file, new Feed(file));
  return feeds.get(file);
}

class Feed {
  constructor(file) {
    this.file = file;
    this.watchers = new Set();
    let data;
    try {
      data = JSON.parse(readFileSync(file, 'utf8'));
    } catch {}
    this.log = data?.log ?? randomBytes(4).toString('hex');
    this.first = data?.first ?? 0; // position of items[0]
    this.items = data?.items ?? [];
    if (!data) this.save();
  }

  get end() {
    return this.first + this.items.length;
  }

  cursor(at) {
    return `${this.log}.${at}`;
  }

  /** A retried action brings the same `eventId`, and is one occurrence. */
  append(item) {
    if (this.items.some((o) => o.eventId === item.eventId)) return;
    this.items.push(item);
    if (this.items.length > KEEP) this.first += this.items.splice(0, this.items.length - KEEP).length;
    this.save();
    for (const wake of this.watchers) wake();
  }

  /** Where to start for a client's cursor, and whether anything was skipped. Null for a cursor that isn't one. */
  start(cursor, maxAgeMs) {
    if (cursor === null || cursor === undefined) return { at: this.end, truncated: false };
    const [, log, position] = /^([0-9a-f]+)\.(\d{1,15})$/.exec(cursor) ?? [];
    if (!log) return null;
    const known = log === this.log && Number(position) <= this.end;
    const want = known ? Number(position) : this.first;
    let at = Math.max(want, this.first);
    if (maxAgeMs !== undefined) {
      while (at < this.end && Date.parse(this.items[at - this.first].timestamp) < Date.now() - maxAgeMs) at++;
    }
    return { at, truncated: !known || at > want };
  }

  from(at, max = KEEP) {
    return this.items.slice(at - this.first, at - this.first + max);
  }

  save() {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ log: this.log, first: this.first, items: this.items }), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
