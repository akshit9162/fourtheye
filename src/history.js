/**
 * What a listener heard in the last week, for `fourtheye replay`: one JSON line per event, next to its state file.
 * It holds what the events said, so it is readable by this account only, goes when the listener is removed, and
 * `"history": false` on the listener turns it off.
 */
import { appendFileSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const KEEP = 7 * 86_400_000;
const MOST = 5_000_000; // bytes in a file; a busy stream keeps less than a week
const LONGEST = 20_000; // characters of one event
const DAY = 86_400_000;

export class History {
  constructor(id, dir) {
    this.file = path.join(dir, `${encodeURIComponent(id)}.history.jsonl`);
    this.waiting = []; // { event, seen }: written once it is known what came of them
  }

  add(event, seen) {
    this.waiting.push({ event, seen });
  }

  /** Those still being judged stay out: if fourtheye stops now, they are judged and added at the next start. */
  flush() {
    const ready = this.waiting.filter((w) => w.seen.outcome !== 'pending');
    if (!ready.length) return;
    this.waiting = this.waiting.filter((w) => w.seen.outcome === 'pending');
    appendFileSync(this.file, ready.map(({ event: { listener, tenant, ...event }, seen }) => {
      const line = JSON.stringify({ ...event, outcome: seen.outcome });
      return `${line.length > LONGEST ? JSON.stringify({ time: event.time, key: event.key, source: event.source, tooLong: true }) : line}\n`;
    }).join(''), { mode: 0o600 });
    this.trim();
  }

  trim(now = Date.now()) {
    const big = statSync(this.file).size > MOST;
    if (!big && now - (this.trimmedAt ?? 0) < DAY) return;
    this.trimmedAt = now;
    const all = this.read(now - KEEP);
    let lines = all.map((e) => `${JSON.stringify(e)}\n`);
    if (big) { // down to half, so it isn't rewritten at every event
      let room = MOST / 2;
      let from = lines.length;
      while (from > 0 && (room -= Buffer.byteLength(lines[from - 1])) > 0) from--;
      lines = lines.slice(from);
    }
    writeFileSync(`${this.file}.tmp`, lines.join(''), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }

  /** The events since `from`, oldest first. A line cut short by a crash is left out. */
  read(from = 0) {
    let text = '';
    try {
      text = readFileSync(this.file, 'utf8');
    } catch {}
    const events = new Map(); // one judged again after a crash was written twice, and the last says how it ended
    for (const line of text.split('\n')) {
      try {
        const { outcome, ...event } = JSON.parse(line);
        if (Date.parse(event.time) >= from) events.set(JSON.stringify(event), { ...event, outcome });
      } catch {}
    }
    return [...events.values()].sort((a, b) => a.time.localeCompare(b.time));
  }

  remove() {
    this.waiting = [];
    rmSync(this.file, { force: true });
  }
}
