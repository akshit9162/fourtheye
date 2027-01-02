/**
 * Per-listener state on disk: keys already seen (dedupe), source cursors,
 * when the listener was created (for `until` durations), recent delivery
 * times (for `limit`), whether it is paused, actions awaiting approval, actions
 * that have not succeeded yet (the outbox), and the last 50 events with what
 * happened to each. An event is on disk from the moment its key is, until it is
 * settled: waiting its turn (`arrived`), being judged (`inflight`), waiting to be looked at again (`waiting`),
 * in a group (`batch`) or held back (`held`).
 * One JSON file per listener under $FOURTHEYE_HOME/state.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const home = () => process.env.FOURTHEYE_HOME ?? path.join(homedir(), '.fourtheye');

const tokenFile = () => path.join(home(), 'token');

/** What the local API asks for: $FOURTHEYE_TOKEN, else the key `fourtheye run` made in the home folder. */
export function apiToken() {
  if (process.env.FOURTHEYE_TOKEN) return process.env.FOURTHEYE_TOKEN;
  try {
    return readFileSync(tokenFile(), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** Before the daemon starts: close the home folder to other accounts, since the log quotes messages, and make the API key. */
export function secureHome() {
  mkdirSync(home(), { recursive: true });
  const log = path.join(home(), 'fourtheye.log');
  try {
    chmodSync(home(), 0o700);
    if (existsSync(log)) chmodSync(log, 0o600);
  } catch (err) { // a mounted volume, or a folder another account owns
    console.warn(`could not close ${home()} to other accounts on this computer, who may be able to read its log: ${err.message}`);
  }
  if (!apiToken()) writeFileSync(tokenFile(), `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  return apiToken();
}

const SEEN_CAP = 5000;

/** Waiting events point at their entry in the recent list, which gets their outcome. Find it again after a load. */
function relink(items, recent) {
  for (const item of items) item.seen = recent.find((r) => r.key === item.seen.key && r.at === item.seen.at) ?? item.seen;
  return items;
}

export class ListenerState {
  static dir() {
    return path.join(home(), 'state');
  }

  constructor(id, dir = ListenerState.dir()) {
    mkdirSync(dir, { recursive: true });
    this.dir = dir;
    this.file = path.join(dir, `${encodeURIComponent(id)}.json`);
    let data = {};
    try {
      data = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {}
    this.createdAt = data.createdAt ?? Date.now();
    this.seen = new Set(data.seen ?? []);
    this.cursor = data.cursor ?? {};
    // Sources that have answered once, so what they hold from now on is new. Files from before 0.6 don't say.
    this.primed = data.primed ?? (data.seen === undefined ? {} : Object.fromEntries(Object.keys(this.cursor).map((i) => [i, true])));
    this.deliveries = data.deliveries ?? [];
    this.woke = data.woke ?? []; // when it woke an agent, for a week
    this.through = data.through ?? null; // for `notice`: when the newest event came that a wake which worked was about
    this.wokeSince = data.wokeSince ?? Date.now();
    this.paused = data.paused ?? null;
    this.pending = data.pending ?? [];
    this.outbox = data.outbox ?? [];
    this.recent = data.recent ?? [];
    this.runs = data.runs ?? []; // cloud agents that were started and have not said how it went
    this.sources = data.sources ?? []; // what each source is pointed at, to notice an edited listener
    this.standing = data.standing ?? {}; // for `becomes`: whether the rule held for each thing, last time
    this.refilter = data.refilter ?? []; // events whose agent filter failed, tried again later
    this.arrived = data.arrived ?? []; // webhook requests nobody has looked at yet
    this.inflight = data.inflight ?? []; // { event, tries, starts }: taken from a source, not settled yet
    this.waiting = relink(data.waiting ?? [], this.recent); // { event, from, seen, at, still }: for `recheck`
    this.reopened = data.reopened ?? []; // keys already seen that cleared since, for `recheck`
    this.batch = relink(data.batch ?? [], this.recent); // { signal, seen }: waiting for the group's window
    this.batchAt = data.batchAt ?? null; // when that window ends
    this.held = data.held ?? null; // { reason, since, count, items }: for one wake once the listener may act again
    if (this.held) relink(this.held.items, this.recent);
    this.missing = data.missing ?? null; // for `missing`: what was last seen and the deadline being waited for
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

  /** Writes the file, unless nothing in it has changed: a source can hold megabytes. */
  save() {
    this.dirty = false;
    const text = JSON.stringify({
      createdAt: this.createdAt,
      primed: this.primed,
      seen: [...this.seen],
      sources: this.sources,
      cursor: this.cursor,
      standing: this.standing,
      deliveries: this.deliveries,
      woke: this.woke,
      wokeSince: this.wokeSince,
      ...(this.through && { through: this.through }),
      refilter: this.refilter,
      ...(this.missing && { missing: this.missing }),
      paused: this.paused,
      pending: this.pending,
      outbox: this.outbox,
      ...(this.runs.length && { runs: this.runs }),
      ...(this.arrived.length && { arrived: this.arrived }),
      ...(this.inflight.length && { inflight: this.inflight }),
      ...(this.reopened.length && { reopened: this.reopened }),
      ...(this.waiting.length && { waiting: this.waiting }),
      ...(this.batch.length && { batch: this.batch, batchAt: this.batchAt }),
      ...(this.held && { held: this.held }),
      recent: this.recent,
    });
    if (text === this.written) return;
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, this.file);
    this.written = text;
  }
}
