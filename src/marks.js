/**
 * Which wakes the person found useful. Each mark keeps the events behind its wake, so a changed rule can be held
 * against them long after the week of history is gone. Only the person marks (an agent can't judge itself), the
 * file is readable by this account only, and it goes when the listener is removed. With `"history": false` a mark
 * keeps the verdict and nothing of what the events said.
 */
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { titleOf } from './listener.js';
import { matches } from './util.js';

const MOST = 500;
const LONGEST = 20_000; // characters of one wake's events

export class Marks {
  constructor(id, dir) {
    this.file = path.join(dir, `${encodeURIComponent(id)}.marks.json`);
    try {
      this.all = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {
      this.all = [];
    }
  }

  get(wake) {
    return this.all.find((m) => m.wake === wake)?.useful;
  }

  /** `useful` null takes a mark back. */
  set(wake, useful, events = []) {
    const before = this.all.find((m) => m.wake === wake);
    this.all = this.all.filter((m) => m !== before);
    if (useful !== null) {
      const kept = events.length ? events : before?.events ?? [];
      this.all.push({ wake, useful, at: new Date().toISOString(), events: JSON.stringify(kept).length > LONGEST ? [] : kept });
    }
    this.all = this.all.slice(-MOST);
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.all), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }

  counts() {
    const useful = this.all.filter((m) => m.useful).length;
    return { useful, notUseful: this.all.length - useful };
  }

  /** What the rule in `def` makes of the marked wakes, or null if none kept its events. */
  against(def) {
    const known = this.all.filter((m) => m.events.length);
    if (!known.length) return null;
    const keeps = (m) => m.events.some((e) => matches(def.when, { listener: def.id, tenant: def.tenant, ...e }));
    const useful = known.filter((m) => m.useful);
    const not = known.filter((m) => !m.useful);
    const missed = useful.filter((m) => !keeps(m));
    return { useful: useful.length, kept: useful.length - missed.length, missed: missed.map((m) => titleOf(m.events[0])), notUseful: not.length, dropped: not.filter((m) => !keeps(m)).length };
  }

  remove() {
    this.all = [];
    rmSync(this.file, { force: true });
  }
}
