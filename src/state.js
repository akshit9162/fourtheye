/**
 * Per-listener state on disk: keys already seen (dedupe), source cursors,
 * when the listener was created (for `until` durations), recent delivery
 * times (for `limit`), whether it is paused, actions awaiting approval, actions
 * that have not succeeded yet (the outbox), and the last 50 events with what
 * happened to each.
 * One JSON file per listener under $FOURTHEYE_HOME/state.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const home = () => process.env.FOURTHEYE_HOME ?? path.join(homedir(), '.fourtheye');

const SEEN_CAP = 5000;

export class ListenerState {
  constructor(id, dir = path.join(home(), 'state')) {
    mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, `${encodeURIComponent(id)}.json`);
    let data = {};
    try {
      data = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {}
    this.createdAt = data.createdAt ?? Date.now();
    this.seen = new Set(data.seen ?? []);
    this.cursor = data.cursor ?? {};
    this.fresh = data.seen === undefined;
    this.deliveries = data.deliveries ?? [];
    this.paused = data.paused ?? null;
    this.pending = data.pending ?? [];
    this.outbox = data.outbox ?? [];
    this.recent = data.recent ?? [];
    this.standing = data.standing ?? {}; // for `becomes`: whether the rule held for each thing, last time
    this.refilter = data.refilter ?? []; // events whose agent filter failed, tried again later
    this.save();
  }

  /** True the first time `key` is offered. */
  firstSight(key) {
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    if (this.seen.size > SEEN_CAP) {
      // Sets keep insertion order: drop the oldest.
      const drop = this.seen.size - SEEN_CAP;
      let i = 0;
      for (const k of this.seen) {
        if (i++ >= drop) break;
        this.seen.delete(k);
      }
    }
    this.dirty = true;
    return true;
  }

  /** Remember an event and what became of it; returns the entry so the outcome can be filled in. */
  note(entry) {
    this.recent.push(entry);
    if (this.recent.length > 50) {
      // On a busy stream the misses would push out every event that mattered within a second.
      const miss = this.recent.findIndex((r) => r.outcome.startsWith('no match'));
      this.recent.splice(Math.max(miss, 0), 1);
    }
    return entry;
  }

  save() {
    const tmp = `${this.file}.tmp`;
    writeFileSync(
      tmp,
      JSON.stringify({
        createdAt: this.createdAt,
        seen: [...this.seen],
        cursor: this.cursor,
        standing: this.standing,
        deliveries: this.deliveries,
        refilter: this.refilter,
        paused: this.paused,
        pending: this.pending,
        outbox: this.outbox,
        recent: this.recent,
      }),
      { mode: 0o600 },
    );
    renameSync(tmp, this.file);
    this.dirty = false;
  }
}
