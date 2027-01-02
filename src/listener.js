/**
 * One running listener: sources → dedupe → filters → (batch) → actions,
 * with health tracking so a dead source raises an alert instead of going quiet.
 *
 * A listener definition (JSON, or a .js file whose default export is one):
 *
 *   id          unique name (defaults to the file name)
 *   tenant      who it belongs to (default "default")
 *   use, with   an entry of the listener index and its values, instead of a source (see index.js)
 *   source      one source, or `sources: [...]` to merge several (e.g. every mailbox)
 *   when        deterministic rule, see util.matches
 *   becomes     path naming the thing a stream reports on ("data.product_id"): act once when `when`
 *               turns true for it, not on every message while it stays true
 *   filter      (.js only) function(event) → boolean
 *   agent       { prompt } — a model decides whether the event matters
 *   transform   (.js only) function(event, verdict) → signal data
 *   missing     { for: "3d" } or { by: "18:00", on: [5] } — act when nothing matched in time, see missing.js
 *   batch       { window: "10m", max: 50 } — deliver signals together
 *   own         events about what your agent itself wrote are dropped (see writes.js); { id: "data.ts" }
 *               names the field to compare for a service other than GitHub, false lets them through
 *   notice      true, or your words: the agent is told that something came, not what it says (see notice.js)
 *   until       ISO date, or a duration counted from when the listener was first added ("7d")
 *   do          one action or a list, see actions.js
 *   emitInitial true to act on what a source already holds when first started (default false)
 *   alertAfter  how long a source may fail before you hear about it (default "5m")
 *   expectEvery alert if no event at all arrives for this long (catches silent streams)
 *   quiet       { from: "22:00", to: "07:00", except: rule } — hold what comes then, for one wake after it
 *   recheck     "5m", or { after, of, run } — wait, look again, and act only if it is still so (see recheck.js)
 *   history     false keeps no record of the last week's events for `fourtheye replay` (see history.js)
 *   limit       { perHour: 20, perDay: 200 } — most deliveries allowed (default 20 an
 *               hour). Reaching it pauses the listener and alerts you: a flood, or an
 *               agent whose own actions keep waking it, stops there. `false` turns it off.
 *
 * An action with `approve: true` does not run until you approve it (`fourtheye
 * approve <id>`, the HTTP API or the MCP tool); you get a notification instead.
 *
 * An action is written to the state file before it runs and removed once it succeeds,
 * so a failure or a restart doesn't lose it. `retry` on an action is how many more times
 * to try it (default 4, over about 40 minutes; 0 for `command`, which may have done part
 * of its work before it failed). `retry: false` turns it off.
 * `finish: "2h"` on an `agent` action is how long a cloud agent may take before you are told.
 *
 * A source may set `dedupe: { from: "data.subject", match: "regex" }`: its key
 * becomes the regex's capture groups joined by "#", so two sources that report
 * the same thing (an email and an API item) are acted on once.
 */
import { askAgent } from './agent.js';
import { randomBytes } from 'node:crypto';
import { channel } from './channel.js';
import { logLine, notify, runAction } from './actions.js';
import { runState } from './cloud-agents.js';
import { History } from './history.js';
import { Marks } from './marks.js';
import { expand } from './index.js';
import { checkMissing, Missing, timeOf } from './missing.js';
import { BURST, checkNotice, noticeOf } from './notice.js';
import { cantWait, checkQuiet, isQuiet } from './quiet.js';
import { checkRecheck, lookAgain, thingOf, waitOf } from './recheck.js';
import { ListenerState } from './state.js';
import { checkRule, get, matches, ms, sleep } from './util.js';
import { isOwnWrite } from './writes.js';
import calendar from './sources/calendar.js';
import command from './sources/command.js';
import custom from './sources/custom.js';
import folder from './sources/folder.js';
import notifications from './sources/notifications.js';
import github from './sources/github.js';
import imap from './sources/imap.js';
import mcp from './sources/mcp.js';
import mcpEvents from './sources/mcp-events.js';
import mcpWebhook from './sources/mcp-webhook.js';
import outlook from './sources/outlook.js';
import poll from './sources/poll.js';
import sse from './sources/sse.js';
import synthetic from './sources/synthetic.js';
import webhook from './sources/webhook.js';
import websocket from './sources/websocket.js';

// Events whose agent filter failed are asked again after 10m, 20m, 40m... (6 tries, about 10 hours).
/**
 * What a source that lists things is pointed at. When one of these changes, its cursor belongs to something else.
 * Only for these types: a stream keeps its place, since losing that would lose events.
 */
const LISTS = new Set(['poll', 'github', 'folder', 'imap', 'outlook', 'calendar', 'notifications', 'mcp']);
const TARGET = ['type', 'url', 'method', 'items', 'key', 'read', 'path', 'apps', 'deep', 'folder', 'account', 'host', 'user', 'mailbox', 'all', 'participating'];
const targetOf = (src) => JSON.stringify([...TARGET.map((k) => src[k] ?? null), src.type === 'poll' ? src.body ?? null : null, ...(src.type === 'mcp' ? [src.command, src.tool, src.resource, src.arguments] : [])]);

/** How many of the things already there a model is asked about, newest first. */
const PAST_ASKS = 20;
const REFILTER_TRIES = 6;
const REFILTER_GAP = Number(process.env.FOURTHEYE_REFILTER_MS ?? 600_000);
const REFILTER_CAP = 500;
export const DEFAULT_LIMIT = { perHour: 20 };
/** An event in progress when fourtheye died is taken up again, unless it was there this many times. */
const STARTS = 3;
/** Held events kept in full, newest last. The count covers them all. */
const HELD_CAP = 50;

export const SOURCES = { poll, websocket, sse, command, webhook, github, imap, outlook, calendar, folder, notifications, mcp, 'mcp-events': mcpEvents, 'mcp-webhook': mcpWebhook, custom, synthetic };

/** A cloud agent is asked about after 15 s, then half as often each time down to every 5 minutes, for a day at most. */
const RUN_CHECK = () => Number(process.env.FOURTHEYE_RUN_CHECK_MS ?? 15_000);
const RUN_GAPS = 20;
const RUN_LIFE = 86_400_000;
const FINISH = '2h';

/** How long to wait before each retry, in units of FOURTHEYE_RETRY_MS (30 s): 30 s, 2, 8 and 30 minutes. */
const RETRIES = [1, 4, 16, 60];
/** Actions running in this process, by outbox id: a reloaded listener waits for one instead of starting it again. */
const running = new Map();

const retriesOf = (action) => Number(action.retry ?? (action.type === 'command' ? 0 : RETRIES.length));

/** `filters` on an `event` action: a name clients can ask by, and where its value is in the event. */
function checkFilters({ filters }, def, id) {
  if (filters === undefined) return;
  const fine = filters && typeof filters === 'object' && Object.entries(filters).every(([k, p]) => /^[A-Za-z_]\w{0,40}$/.test(k) && typeof p === 'string' && p.startsWith('data.'));
  if (!fine) throw new Error(`listener ${id}: "filters" gives each name a path in the event, such as { "from": "data.from" }`);
  if (def.notice) throw new Error(`listener ${id}: "notice" keeps the content back, so "filters" can't be used to ask about it`);
}

export function normalize(raw, fallbackId) {
  const def = expand(raw);
  const id = def.id ?? fallbackId;
  if (!id) throw new Error('listener needs an id');
  const sources = def.sources ?? (def.source ? [def.source] : []);
  if (!sources.length) throw new Error(`listener ${id}: needs a source or sources`);
  for (const s of sources) {
    if (!SOURCES[s.type]) throw new Error(`listener ${id}: unknown source type "${s.type}" (known: ${Object.keys(SOURCES).join(', ')})`);
  }
  if (def.missing !== undefined) {
    checkMissing(def.missing, id);
    if (def.batch) throw new Error(`listener ${id}: "missing" and "batch" can't be together`);
  }
  try {
    checkRule(def.when);
  } catch (err) {
    throw new Error(`listener ${id}: "when" can't work: ${err.message}`);
  }
  const actions = def.do === undefined ? [{ type: 'log' }] : [].concat(def.do);
  checkNotice(def, id, actions);
  checkQuiet(def.quiet, id);
  checkRecheck(def, id, sources);
  for (const a of actions) {
    if (a.type === 'event') checkFilters(a, def, id);
    if (a.finish !== undefined) {
      try {
        ms(a.finish);
      } catch (err) {
        throw new Error(`listener ${id}: "finish" is how long the agent may take: ${err.message}`);
      }
    }
  }
  const batch = def.batch === undefined && def.notice && !def.missing ? BURST : def.batch;
  return { ...def, id, tenant: def.tenant ?? 'default', sources, actions, ...(batch !== undefined && { batch }) };
}

/** What a source yielded, with its `dedupe` key, as the event that rules and actions see. */
export function toEvent(def, src, ev) {
  const m = src.dedupe && new RegExp(src.dedupe.match).exec(String(get({ data: ev.data }, src.dedupe.from) ?? ''));
  return {
    listener: def.id,
    tenant: def.tenant,
    source: src.type,
    ...(src.name && { sourceName: src.name }),
    time: new Date().toISOString(),
    key: m ? m.slice(1).join('#') || m[0] : ev.key,
    data: ev.data,
    ...(ev.type && { type: ev.type }),
  };
}

/** A rule about who an email is from means the real sender, and their own domain says this isn't them. */
export const isFaked = (def, event) => event.data?.verified === false && /"data\.from(Name)?"/.test(JSON.stringify(def.when ?? ''));

/** Whether an outcome in the recent list means that the event was one it waits for. */
export const stillCounts = (outcome) => !/^(no match|own write|agent said no|pending)/.test(outcome);

/** What an event is about, in a line. */
export function titleOf({ data: d }) {
  return String(typeof d === 'object' && d ? d.title ?? d.subject ?? d.name ?? JSON.stringify(d) : d).slice(0, 140);
}

export class Listener {
  constructor(def, { stateDir, onAlert } = {}) {
    this.def = def;
    this.state = new ListenerState(def.id, stateDir);
    this.history = def.history === false ? null : new History(def.id, this.state.dir);
    this.marks = new Marks(def.id, this.state.dir);
    this.abort = new AbortController();
    this.inbox = channel(this.abort.signal);
    this.health = def.sources.map(() => ({ okAt: null, failingSince: null, lastError: null, alerted: false }));
    def.sources.forEach((src, i) => {
      const target = targetOf(src);
      if (LISTS.has(src.type) && this.state.sources[i] !== undefined && this.state.sources[i] !== target) {
        delete this.state.cursor[i];
        delete this.state.primed[i];
      }
      this.state.sources[i] = target;
    });
    this.primed = def.sources.map((_, i) => Boolean(this.state.primed[i] || def.emitInitial));
    if (!def.sources.some((s) => s.type === 'webhook')) this.state.arrived = [];
    for (const item of this.state.arrived) this.inbox.push(item);
    this.hookHandlers = new Set();
    this.nudges = []; // by source: ask now instead of at the end of its pause
    this.past = def.sources.map(() => []); // what a source held at first, for `missing`
    this.counts = { events: 0, own: 0, signals: 0, actions: 0, skipped: 0, errors: 0 };
    this.lastEventAt = Date.now();
    this.items = new WeakMap(); // an entry in the recent list -> its item in state.inflight
    this.runs = []; // one promise per source, over when its connection is closed
    this.onAlert = onAlert ?? ((text) => { logLine(`ALERT ${text}`); notify('fourtheye', text); });
    this.missing = def.missing && new Missing(def.missing, this.state, def.sources);
    this.handling = 0;
    this.status = 'starting';
  }

  get expiresAt() {
    const u = this.def.until;
    if (!u) return null;
    const asDate = Date.parse(u);
    return Number.isNaN(asDate) ? this.state.createdAt + ms(u) : asDate;
  }

  /** A one-time wait that is over, with nothing left to deliver or approve. */
  get finished() {
    return Boolean(this.missing?.mark.done) && !this.state.held && !this.state.outbox.length && !this.state.pending.length && !this.handling;
  }

  get over() {
    return this.expiresAt !== null && Date.now() >= this.expiresAt;
  }

  /** Events heard in time that the agent hasn't been told of. They keep an ended listener going, deaf to new ones. */
  get owed() {
    return Boolean(this.state.held) || this.state.batch.length > 0 || this.state.waiting.length > 0;
  }

  start() {
    if (this.over && !this.owed) {
      this.status = 'expired';
      return this;
    }
    if (this.finished) {
      this.status = 'done';
      return this;
    }
    this.status = 'running';
    this.runs = this.def.sources.map((src, i) => this.runSource(src, i));
    this.recover();
    this.timer = setInterval(() => this.tick(), Number(process.env.FOURTHEYE_TICK_MS ?? 5000));
    this.timer.unref?.();
    return this;
  }

  async stop(status = 'stopped') {
    if (status === 'removed') {
      this.history?.remove();
      this.marks.remove();
    }
    if (['stopped', 'expired', 'done'].includes(this.status)) return;
    this.status = status;
    clearInterval(this.timer);
    clearTimeout(this.batchTimer);
    const leaving = this.leaving;
    if (leaving) await this.flush(); // no one comes back for it
    this.abort.abort();
    this.state.save();
    // A source ends its subscription on the way out.
    if (leaving) await Promise.race([Promise.all(this.runs), sleep(6000)]);
  }

  /** Stopped for good, not for a restart or an edit. */
  get leaving() {
    return ['removed', 'expired', 'done'].includes(this.status);
  }

  /** Asks a source again now. One in the middle of asking goes round once more. */
  nudge(i) {
    if (this.health[i].failingSince) return; // it is backing off, or was told to wait
    this.nudges[i]?.();
  }

  tick() {
    // Sources change their cursor without saying so, mostly when they answer.
    if (this.touched || this.state.dirty || Date.now() - (this.savedAt ?? 0) > 60_000) {
      this.touched = false;
      this.savedAt = Date.now();
      this.state.save();
    }
    this.writeHistory();
    this.retryDue();
    this.later(this.runsDue());
    this.refilterDue();
    this.later(this.recheckDue());
    const now = Date.now();
    if (this.over) {
      if (this.owed) {
        this.later(this.flush());
        this.later(this.release());
        return;
      }
      logLine(`[${this.def.id}] reached its end time; stopping`);
      this.stop('expired');
      return;
    }
    if (this.missing && this.checkMissing(now)) return;
    if (this.state.held) this.later(this.release());
    const alertAfter = ms(this.def.alertAfter ?? '5m');
    this.health.forEach((h, i) => {
      if (h.failingSince && !h.alerted && now - h.failingSince >= alertAfter) {
        h.alerted = true;
        const mins = Math.round((now - h.failingSince) / 60000);
        this.onAlert(`${this.def.id}: ${this.def.sources[i].type} source failing for ${mins}m: ${h.lastError}`);
      }
    });
    if (this.def.expectEvery && !this.silentAlerted && now - this.lastEventAt >= ms(this.def.expectEvery)) {
      this.silentAlerted = true;
      this.onAlert(`${this.def.id}: no events for ${this.def.expectEvery}; the source may be silently dead`);
    }
  }

  /** A full disk, say, costs the record of an event and not the event. */
  writeHistory() {
    try {
      this.history?.flush();
    } catch (err) {
      if (!this.historyFailed) logLine(`[${this.def.id}] could not keep its history: ${err.message}`);
      this.historyFailed = true;
    }
  }

  /** Work nobody waits for: a failure is logged, and doesn't end the process. */
  later(work) {
    work.catch((err) => {
      this.counts.errors++;
      logLine(`[${this.def.id}] ${err.message}`);
    });
  }

  /** Acts if a deadline has passed with nothing seen; true once there is nothing left to wait for. */
  checkMissing(now = Date.now()) {
    if (this.status !== 'running') return true;
    if (this.missing.wantsLook(now)) this.def.sources.forEach((_, i) => this.nudge(i));
    const waiting = this.handling || this.refiltering || this.state.refilter.length || this.state.paused;
    const late = this.missing.due(this.health, waiting, now);
    if (late) this.actOnMissing(late);
    else if (this.finished) {
      logLine(`[${this.def.id}] what it waited for is settled; stopping`);
      this.stop('done');
      return true;
    }
    return false;
  }

  /** Whether what is waited for had already happened when the listener was added: the latest that counts. */
  async judgePast(found) {
    this.handling++;
    try {
      const { at } = this.def.missing;
      const { lookBack } = this.missing;
      let asked = 0;
      for (const { event, time } of found.map((event) => ({ event, time: timeOf(event, at) })).filter((p) => p.time !== null).sort((a, b) => b.time - a.time)) {
        const d = event.data;
        const what = String(d?.title ?? d?.subject ?? d?.name ?? event.key).slice(0, 140);
        if (await isOwnWrite(event, this.def.own, (n) => sleep(n, this.abort.signal))) continue;
        if (this.def.filter && !(await this.def.filter(event))) continue;
        if (this.def.agent) {
          if (time < lookBack || ++asked > PAST_ASKS) break;
          try {
            if (!(await askAgent(this.def.agent, event)).act) continue;
          } catch (err) {
            logLine(`[${this.def.id}] could not judge "${what}", which was already there: ${err.message}`);
            this.state.refilter.push({ event, tries: 1, nextAt: Date.now() + REFILTER_GAP });
            break;
          }
        }
        this.missing.before(what, time);
        this.state.note({ at: new Date().toISOString(), key: event.key, what, outcome: time > lookBack ? 'had already happened' : 'last seen before this wait' });
        break;
      }
    } catch (err) {
      this.counts.errors++;
      logLine(`[${this.def.id}] could not look back: ${err.message}`);
    } finally {
      this.handling--;
    }
    this.checkMissing();
  }

  async actOnMissing({ key, data }) {
    const event = { listener: this.def.id, tenant: this.def.tenant, source: 'missing', time: new Date().toISOString(), key, data };
    const seen = this.state.note({ at: event.time, key, source: 'missing', what: data.title.slice(0, 140), outcome: 'pending' });
    this.counts.signals++;
    this.handling++;
    try {
      await this.act(event, [seen]);
    } finally {
      this.handling--;
    }
  }

  /** `asked`: this answers a question put to the source, for one that is not always asked. `resumed`: see Missing.up. */
  ok(i, { asked = !this.health[i].asks, resumed = false } = {}) {
    const h = this.health[i];
    if (!h.okAt || h.failingSince) h.upAt = Date.now();
    if (asked) h.lookedAt = Date.now();
    this.missing?.up(i, h, resumed);
    if (h.alerted) this.onAlert(`${this.def.id}: ${this.def.sources[i].type} source recovered`);
    Object.assign(h, { okAt: Date.now(), failingSince: null, lastError: null, alerted: false });
    this.touched = true;
    if (!this.state.primed[i]) this.state.primed[i] = this.state.dirty = true;
    this.primed[i] = true;
    if (this.past[i].length) this.judgePast(this.past[i].splice(0));
    else if (this.missing) setImmediate(() => this.checkMissing()); // after what this answer brought
  }

  fail(i, err) {
    const h = this.health[i];
    h.failingSince ??= Date.now();
    this.touched = true;
    const cause = err?.cause?.code ?? err?.cause?.message;
    h.lastError = (err?.message ?? String(err)) + (cause ? ` (${cause})` : '');
    this.counts.errors++;
  }

  async rest(i, n) {
    const early = new AbortController();
    this.nudges[i] = () => early.abort();
    await sleep(n, AbortSignal.any([this.abort.signal, early.signal]));
    return early.signal.aborted;
  }

  /** Several sources can take deliveries at one address. Each has its own secret, so the signature says whose it is. */
  async answerHook(req) {
    let refused = null;
    for (const handle of this.hookHandlers) {
      const out = await handle(req);
      if (out.status !== 401) return out;
      refused = out;
    }
    return refused;
  }

  async runSource(src, i) {
    let backoff = 1000;
    const cursor = (this.state.cursor[i] ??= {});
    while (!this.abort.signal.aborted) {
      const ctx = {
        signal: this.abort.signal,
        cursor,
        ok: (how) => { this.ok(i, how); backoff = 1000; },
        fail: (err) => this.fail(i, err),
        log: (line) => logLine(`[${this.def.id}] ${line}`),
        inbox: this.inbox,
        listenerId: this.def.id,
        index: i,
        leaving: () => this.leaving,
        save: () => this.state.save(),
        // For `missing`: how far back to say what is already there, and whether a doubtful answer is an error.
        lookBack: this.primed[i] ? undefined : this.missing?.lookBack,
        strict: Boolean(this.missing),
        /** Says that this connection can be asked at a deadline ('answer'), or reconnected from its place ('replay'). */
        asks: (how) => { this.health[i].asks = how; },
        onNudge: (fn) => { this.nudges[i] = fn; },
        /** A pause that a nudge ends early; true if one did. */
        rest: (n) => this.rest(i, n),
        // A source that answers HTTP itself (MCP webhook delivery) takes /hooks/<id> requests;
        // the daemon calls `answerHook({ headers, body })` and sends back `{ status, body }`.
        serve: (fn) => {
          this.hookHandlers.add(fn);
          return () => this.hookHandlers.delete(fn);
        },
      };
      try {
        for await (const ev of SOURCES[src.type]({ ...src, baseDir: this.def.baseDir }, ctx)) {
          await this.handle(ev, src, i);
        }
        if (!this.abort.signal.aborted) this.fail(i, new Error('source ended'));
      } catch (err) {
        if (!this.abort.signal.aborted) this.fail(i, err);
      }
      // Jitter, so a server restart doesn't bring every listener back at the same moment.
      await sleep(backoff * (0.5 + Math.random() / 2), this.abort.signal);
      backoff = Math.min(backoff * 2, 300_000);
    }
  }

  /** Take a webhook request. It is on disk before its sender hears that it arrived, with only the headers a source reads. */
  receive({ data, headers }) {
    const wanted = this.def.sources.filter((s) => s.type === 'webhook').flatMap((s) => [s.keyHeader, s.typeHeader]).filter(Boolean).map((h) => h.toLowerCase());
    const item = { data, headers: Object.fromEntries(wanted.map((h) => [h, headers[h]])) };
    this.state.arrived.push(item);
    this.state.save();
    this.inbox.push(item);
  }

  async handle(ev, src, i) {
    if (ev.request) this.state.arrived = this.state.arrived.filter((x) => x !== ev.request); // from here on `inflight` keeps it
    if (this.over) return;
    const event = toEvent(this.def, src, ev);
    this.touched = true;
    if (event.key !== undefined && !this.state.firstSight(event.key) && !this.isBack(event)) return;
    if (!this.primed[i]) { // the backlog that existed before the listener started
      if (this.def.becomes) {
        this.turnedTrue(event, matches(this.def.when, event)); // where things stood
        this.history?.add(event, { outcome: 'already there' });
      } else if (this.missing?.lookBack && matches(this.def.when, event)) this.past[i].push(event);
      return;
    }
    this.counts.events++;
    this.lastEventAt = Date.now();
    this.silentAlerted = false;

    const seen = this.state.note({ at: event.time, key: event.key, source: src.name ?? src.type, what: titleOf(event), outcome: 'pending' });
    this.history?.add(ev.gap ? { ...event, gap: true } : event, seen);
    const work = this.work({ event, from: i, ...(ev.gap && { gap: true }) }, seen);
    if (ev.request) this.state.save();
    await work;
    this.writeHistory();
  }

  /** Judge one event and act on it. It stays in the saved state until that is settled, so a crash can't lose it. */
  async work(item, seen) {
    this.state.inflight.push(item);
    this.items.set(seen, item);
    this.handling++;
    try {
      await this.process(item, seen);
    } finally {
      this.handling--;
      if (!this.abort.signal.aborted) this.settled(seen);
    }
  }

  settled(seen) {
    const item = this.items.get(seen);
    if (item) this.state.inflight = this.state.inflight.filter((x) => x !== item);
  }

  /** Whether the rule was false for this thing before and is true now. The first message only says where it stands. */
  turnedTrue(event, hit) {
    const thing = get(event, this.def.becomes);
    if (thing == null) return false; // a greeting or a heartbeat says nothing about it
    const before = this.state.standing[thing];
    if (before !== hit) {
      this.state.standing[thing] = hit;
      this.state.dirty = true;
    }
    return hit && before === false;
  }

  async process({ event, tries = 0, starts = 0, gap, from, rechecked }, seen) {
    try {
      // The server says it skipped events. No rule was written with that in mind, and the agent has to know.
      if (gap) {
        if (this.missing) return void (seen.outcome = 'some events were missed');
        return await this.act(event, [seen]);
      }
      const hit = matches(this.def.when, event);
      const waits = this.def.recheck && !rechecked && !tries;
      const same = waits && this.heardAgain(event, from, hit);
      // An event taken up again was let through the first time.
      if (this.def.becomes && !tries && !starts && !rechecked && !this.turnedTrue(event, hit)) return void (seen.outcome = hit ? 'no match (already so)' : 'no match (when)');
      if (!hit) return void (seen.outcome = 'no match (when)');
      if (isFaked(this.def, event)) return void (seen.outcome = 'no match (not really from that address)');
      if (await isOwnWrite(event, this.def.own, (n) => sleep(n, this.abort.signal))) {
        this.counts.own++;
        return void (seen.outcome = 'own write');
      }
      if (this.def.filter && !(await this.def.filter(event))) return void (seen.outcome = 'no match (filter)');
      if (same) return void (seen.outcome = 'same as one waiting to be checked again');
      if (waits && this.wait(event, from, seen)) return;
      let verdict;
      if (this.def.agent) {
        verdict = await askAgent(this.def.agent, event);
        if (!verdict.act) return void Object.assign(seen, { outcome: 'agent said no', why: verdict.reason });
      }
      if (this.abort.signal.aborted) return; // stopped meanwhile: it is in the saved state for the next start
      if (this.missing) {
        const outcome = this.missing.mark.done ? 'came after the wait ended' : this.missing.happened(seen.what, timeOf(event, this.def.missing.at));
        return void Object.assign(seen, { outcome, ...(verdict?.reason && { why: verdict.reason }) });
      }
      Object.assign(seen, { outcome: this.def.batch ? 'batched' : 'acting', ...(verdict?.reason && { why: verdict.reason }) });
      const signal = this.def.transform
        ? { ...event, data: await this.def.transform(event, verdict) }
        : { ...event, ...(verdict && { verdict }) };
      if (this.abort.signal.aborted) return;
      this.counts.signals++;
      // At night, what can't wait goes alone: in a batch it would take the rest along.
      if (this.def.batch && !(isQuiet(this.def.quiet) && this.cantWait(signal))) this.addToBatch(signal, seen);
      else {
        seen.outcome = 'acting';
        await this.act(signal, [seen]);
      }
    } catch (err) {
      this.counts.errors++;
      seen.outcome = `error: ${err.message}`.slice(0, 200);
      logLine(`[${this.def.id}] could not handle ${event.key ?? 'event'}: ${err.message}`);
      // A filter that failed (usage limit, network, timeout) never judged the event: ask again later
      // instead of losing it, since its key is already marked seen.
      if (err.filter && tries < REFILTER_TRIES && this.state.refilter.length < REFILTER_CAP) {
        this.state.refilter.push({ event, tries: tries + 1, nextAt: Date.now() + REFILTER_GAP * 2 ** tries });
        seen.outcome += ' (will ask again)';
      }
    }
  }

  /** Keep a match until it is time to look again. False when too many wait: then it isn't held up. */
  wait(event, from, seen) {
    if (this.state.waiting.length >= REFILTER_CAP) return false;
    const after = waitOf(this.def.recheck);
    this.state.waiting.push({ event, from, seen, at: Date.now() + ms(after) });
    seen.outcome = `waiting ${after} to check again`;
    this.state.dirty = true;
    return true;
  }

  /** A new event about something that waits says how it stands now. True if it is one more match of the same. */
  heardAgain(event, from, hit) {
    const thing = thingOf(this.def, event, from);
    if (thing === undefined) return false;
    const about = this.state.waiting.filter((w) => thingOf(this.def, w.event, w.from) === thing);
    for (const w of about) w.still = hit;
    if (about.length) this.state.dirty = true;
    return hit && about.length > 0;
  }

  /**
   * A source that was asked again saw something clear that it has not seen clear itself. Should it be back by the
   * next time it asks, nothing would look different to it, so it is told.
   */
  reopen(event, i, cursor) {
    const own = this.state.cursor[i];
    if (this.def.sources[i].items) {
      for (const k of ['etag', 'lastModified', 'bodyHash', 'answer']) delete own[k]; // so it lists everything again
      this.state.reopened = [...this.state.reopened.filter((k) => k !== event.key), event.key].slice(-REFILTER_CAP);
    } else Object.assign(own, cursor);
    const thing = this.def.becomes ? get(event, this.def.becomes) : null;
    if (thing != null) this.state.standing[thing] = false;
  }

  /** Whether this entry cleared after it was last heard, and matches again. */
  isBack(event) {
    if (!this.state.reopened.includes(event.key) || !matches(this.def.when, event)) return false;
    this.state.reopened = this.state.reopened.filter((k) => k !== event.key);
    this.state.dirty = true;
    return true;
  }

  /** Look again at what has waited long enough: drop what cleared, go on with the rest. */
  async recheckDue() {
    if (this.rechecking) return;
    const due = this.state.waiting.filter((w) => w.at <= Date.now());
    if (!due.length) return;
    this.rechecking = true;
    try {
      await Promise.all([...new Set(due.map((w) => w.from))].map(async (i) => {
        const waited = due.filter((w) => w.from === i);
        const src = this.def.sources[i];
        // An edited listener may not ask for this any more.
        const { answers, cursor } = this.def.recheck
          ? await lookAgain(this.def, src, waited, { run: SOURCES[src?.type], toEvent })
          : { answers: waited.map(() => ({ still: true })) };
        if (this.abort.signal.aborted) return; // still in the saved state, for the next start
        this.state.waiting = this.state.waiting.filter((w) => !waited.includes(w));
        this.state.dirty = true;
        await Promise.all(waited.map(({ event, seen }, n) => {
          const { still, error } = answers[n];
          if (still === false && cursor) this.reopen(event, i, cursor);
          if (still === false) return void (seen.outcome = `cleared within ${waitOf(this.def.recheck)}, no wake`);
          if (error) seen.why = `could not check again: ${error}`.slice(0, 200);
          return this.work({ event, from: i, rechecked: true }, seen);
        }));
      }));
    } finally {
      this.rechecking = false;
    }
  }

  addToBatch(signal, seen) {
    this.state.batch.push({ signal, seen });
    this.settled(seen);
    this.state.dirty = true;
    if (this.state.batch.length >= (this.def.batch.max ?? Infinity)) {
      this.later(this.flush());
    } else if (!this.batchTimer) {
      const window = ms(this.def.batch.window ?? '10m');
      this.state.batchAt = Date.now() + window;
      this.batchTimer = setTimeout(() => this.later(this.flush()), window);
    }
  }

  async flush() {
    clearTimeout(this.batchTimer);
    this.batchTimer = null;
    if (!this.state.batch.length) return;
    const all = this.state.batch.splice(0);
    await this.act({ listener: this.def.id, tenant: this.def.tenant, count: all.length, batch: all.map((b) => b.signal) }, all.map((b) => b.seen));
  }

  /** Keep events for one wake later, because the listener may not act now. */
  hold(reason, event, seen) {
    const held = (this.state.held ??= { reason, since: new Date().toISOString(), count: 0, items: [] });
    (event.batch ?? [event]).forEach((signal, i) => held.items.push({ signal, seen: seen[i] }));
    held.count += event.count ?? 1;
    held.items.splice(0, held.items.length - HELD_CAP);
    for (const s of seen) {
      s.outcome = `held (${reason})`;
      this.settled(s);
    }
    this.touched = true;
    logLine(`[${this.def.id}] ${reason}; holding ${event.key ?? `${event.count} signals`} for later`);
  }

  /** Send what was held as one wake, once the listener may act again. */
  async release() {
    const { held } = this.state;
    if (!held || this.state.paused || isQuiet(this.def.quiet)) return;
    this.state.held = null;
    const { reason, since, count, items } = held;
    if (count === 1) return this.act(items[0].signal, [items[0].seen]);
    await this.act({
      listener: this.def.id, tenant: this.def.tenant, count, batch: items.map((i) => i.signal),
      held: { reason, since, until: new Date().toISOString() },
    }, items.map((i) => i.seen));
  }

  /** Room left under `limit`; pauses the listener (and says why) when there is none. */
  withinLimit() {
    const limit = this.def.limit === undefined ? DEFAULT_LIMIT : this.def.limit;
    if (!limit) return true;
    const now = Date.now();
    const d = (this.state.deliveries = this.state.deliveries.filter((t) => now - t < 86_400_000));
    const lastHour = d.filter((t) => now - t < 3_600_000).length;
    let reason;
    if (limit.perHour && lastHour >= limit.perHour) reason = `${lastHour} deliveries in the last hour (limit ${limit.perHour})`;
    else if (limit.perDay && d.length >= limit.perDay) reason = `${d.length} deliveries in the last day (limit ${limit.perDay})`;
    if (!reason) return true;
    this.state.paused = { at: new Date(now).toISOString(), reason };
    this.state.save();
    this.onAlert(`${this.def.id} paused: ${reason}. It may be in a loop. Resume with: fourtheye resume ${this.def.id}`);
    return false;
  }

  cantWait(event) {
    try {
      return cantWait(this.def.quiet, event);
    } catch (err) { // a list file that is gone, say: the morning is late, but not lost
      logLine(`[${this.def.id}] could not judge "except": ${err.message}`);
      return false;
    }
  }

  /** Wake the agent for one event or a batch. `seen` are their entries in the recent list, which get the outcome. */
  async act(event, seen) {
    if (!this.state.paused && isQuiet(this.def.quiet) && !this.cantWait(event)) return this.hold('quiet hours', event, seen);
    if (this.state.paused || !this.withinLimit()) {
      this.counts.skipped++;
      return this.hold('paused', event, seen);
    }
    const now = Date.now();
    this.state.woke = [...this.state.woke.filter((t) => now - t < 8 * 86_400_000), now].slice(-5000);
    const wake = randomBytes(4).toString('hex');
    for (const s of seen) {
      s.wake = wake;
      this.settled(s);
    }
    const outcome = await this.runActions(event, wake);
    for (const s of seen) s.outcome = (event.count ?? 1) > 1 ? `${outcome} (1 wake for ${event.count} events)` : outcome;
    this.touched = true;
  }

  async runActions(event, wake) {
    const payload = this.def.notice ? noticeOf(this.def, event, { wake, since: this.state.through ?? new Date(this.state.createdAt).toISOString() }) : event;
    this.state.deliveries.push(Date.now());
    let held = false;
    const queued = [];
    for (const [index, action] of this.def.actions.entries()) {
      if (action.approve) {
        this.askApproval(index, payload, wake);
        held = true;
      } else queued.push(this.enqueue(index, payload, wake));
    }
    this.state.save(); // the event's key and its actions reach the disk together, before anything runs
    const failed = [];
    for (const item of queued) {
      if (await this.deliver(item)) continue;
      failed.push(`${item.type}${item.error ? ` (${item.error})` : ''}`);
    }
    if (queued.some((item) => item.failed)) this.spoil(wake);
    if (failed.length) return `action failed: ${failed.join(', ')}`;
    this.wentThrough(wake, payload);
    return held ? 'acted, one action held for approval' : this.working(wake) ? 'acted, the agent is working' : 'acted';
  }

  /** Whether a cloud agent this wake started has yet to finish. */
  working(wake) {
    return this.state.runs.some((r) => r.wake === wake);
  }

  /** Part of this wake failed for good, so its other agents finishing doesn't make it one that went through. */
  spoil(wake) {
    for (const r of this.state.runs) if (r.wake === wake) r.spoilt = true;
  }

  /** Ask the services about the cloud agents that were started, and say what came of each. */
  async runsDue() {
    if (this.asking) return;
    this.asking = true;
    try {
      for (const run of [...this.state.runs]) {
        // One of its wake's actions is running right now: that decides the outcome first.
        if (run.nextAt > Date.now() || this.state.outbox.some((o) => o.wake === run.wake && o.busy)) continue;
        const { state, why } = await runState(run).catch((err) => ({ state: 'working', why: err.message }));
        if (this.abort.signal.aborted) return; // the listener that takes over asks again
        this.came(run, state, why);
      }
    } finally {
      this.asking = false;
    }
  }

  came(run, state, why) {
    const agent = `the ${run.service} agent`;
    const age = Date.now() - run.startedAt;
    const say = (outcome) => { for (const r of this.wokenBy(run)) r.outcome = outcome; };
    const tell = (text) => this.onAlert(`${this.def.id}: ${text}${run.link ? ` ${run.link}` : ''}`);
    if (state === 'working' && age > RUN_LIFE) state = 'unknown';
    if (state === 'working' || state === 'waits') {
      if (state === 'waits' && !run.waits) tell(`${agent} waits for you.`);
      else if (age > run.finish && !run.late) {
        run.late = true;
        tell(`${agent} has not finished after ${run.within}${why ? ` (${why})` : ''}.`);
      }
      run.waits = state === 'waits';
      if (!run.spoilt) say(run.waits ? 'acted, the agent waits for you' : 'acted, the agent is working');
      run.nextAt = Date.now() + RUN_CHECK() * Math.min(2 ** run.asked++, RUN_GAPS);
      return this.saveIfRunning();
    }
    this.state.runs = this.state.runs.filter((r) => r !== run);
    if (state !== 'finished') this.spoil(run.wake);
    if (state === 'finished') {
      if (!run.spoilt) {
        if (!this.working(run.wake)) say('acted, the agent finished');
        this.wentThrough(run.wake, run);
      }
    } else if (state === 'failed') {
      say(`action failed: ${agent} failed (${why})`);
      tell(`${agent} failed (${why}). It is not started again, since it may have done part of the work.`);
    } else {
      say('acted, whether the agent finished is unknown');
      tell(`can't tell whether ${agent} finished${why ? ` (${why})` : ''}.`);
    }
    this.saveIfRunning();
  }

  /** Every action of a wake has worked, as far as we can see: a command exited 0, a session took it, a cloud agent finished. */
  wentThrough(wake, { notice, until }) {
    if (!notice || [...this.state.outbox, ...this.state.pending, ...this.state.runs].some((o) => o.wake === wake)) return;
    if (until > (this.state.through ?? '')) this.state.through = until;
    this.saveIfRunning();
  }

  enqueue(index, payload, wake) {
    const item = { id: randomBytes(8).toString('hex'), index, type: this.def.actions[index].type, attempts: 0, nextAt: 0, busy: true, wake, payload };
    this.state.outbox.push(item);
    return item;
  }

  /** Run one queued action; true once it has succeeded. A failure stays queued while it has retries left. */
  async deliver(item) {
    const action = this.def.actions[item.index];
    if (action?.type !== item.type) {
      this.drop(item);
      this.onAlert(`${this.def.id}: dropped a waiting ${item.type} action; the listener no longer has it`);
      return false;
    }
    let attempt = running.get(item.id);
    if (!attempt) {
      item.startedAt = Date.now();
      this.state.save();
      attempt = runAction(action, item.payload, this.def.id, item.id, this.state.dir).then((said) => ({ said }), (err) => ({ err }));
      running.set(item.id, attempt);
    }
    item.busy = true;
    const { err, said } = await attempt;
    // Stopped meanwhile: the outbox on disk still has it, so leave the result for the listener that takes over.
    if (!this.abort.signal.aborted) running.delete(item.id);
    delete item.busy;
    delete item.startedAt;
    if (!err) {
      this.counts.actions++;
      const { link, run } = said && typeof said === 'object' ? said : {};
      if (run) this.state.runs.push({ ...run, link, wake: item.wake, notice: Boolean(item.payload.notice), until: item.payload.until, startedAt: Date.now(), finish: ms(action.finish ?? FINISH), within: String(action.finish ?? FINISH), nextAt: Date.now() + RUN_CHECK(), asked: 0 });
      const text = String((typeof said === 'object' ? link : said) ?? '').trim();
      if (text) for (const r of this.wokenBy(item)) r.said = text.length > 400 ? `${text.slice(0, 400)}…` : text;
      this.drop(item);
      return true;
    }
    this.counts.errors++;
    item.error = err.message.slice(0, 300);
    item.attempts++;
    const retries = retriesOf(action);
    if (item.attempts > retries || err.final) {
      item.failed = true;
      this.spoil(item.wake);
      this.drop(item);
      this.onAlert(`${this.def.id}: action ${action.type} failed: ${err.message}${retries ? `; gave up after ${item.attempts} attempts` : ''}`);
      return false;
    }
    const unit = Number(process.env.FOURTHEYE_RETRY_MS ?? 30_000);
    item.nextAt = Date.now() + unit * RETRIES[Math.min(item.attempts, RETRIES.length) - 1];
    this.saveIfRunning();
    if (item.attempts === 1) this.onAlert(`${this.def.id}: action ${action.type} failed, will retry: ${err.message}`);
    return false;
  }

  drop(item) {
    this.state.outbox = this.state.outbox.filter((o) => o !== item);
    this.saveIfRunning();
  }

  /** After stop() a reloaded listener may own the state file; don't write over it. */
  saveIfRunning() {
    if (!this.abort.signal.aborted) this.state.save();
  }

  /**
   * On start, take up what the last run left. An event it was judging is judged again. A command that was
   * running when the process died may have done its work, so it is reported instead.
   */
  recover() {
    for (const item of this.state.inflight.splice(0)) {
      const { event } = item;
      const what = String(event.data?.title ?? event.data?.subject ?? event.key).slice(0, 140);
      item.starts = (item.starts ?? 0) + 1;
      const seen = this.state.recent.find((r) => r.key === event.key && r.at === event.time) ?? this.state.note({ at: event.time, key: event.key, source: event.source, what, outcome: 'pending' });
      if (item.starts > STARTS) {
        seen.outcome = 'given up';
        this.onAlert(`${this.def.id}: gave up on "${what}", which was being handled each of the last ${STARTS} times fourtheye stopped`);
      } else {
        // One that was waiting to be checked again, or for the model, is in the history from the first time.
        if (!item.rechecked && !item.tries) this.history?.add(item.gap ? { ...event, gap: true } : event, seen);
        this.work(item, seen);
      }
    }
    if (this.state.batch.length) {
      const left = this.def.batch ? this.state.batchAt - Date.now() : 0;
      if (left > 0) this.batchTimer = setTimeout(() => this.later(this.flush()), left);
      else this.later(this.flush());
    }
    for (const item of [...this.state.outbox]) {
      delete item.busy; // nothing in this listener is running it yet
      const action = this.def.actions[item.index];
      if (!item.startedAt || running.has(item.id) || (action && retriesOf(action) > 0)) continue;
      this.drop(item);
      this.onAlert(`${this.def.id}: action ${item.type} was interrupted by a restart and not run again`);
    }
  }

  async refilterDue() {
    if (this.refiltering || this.state.paused) return;
    this.refiltering = true;
    try {
      const now = Date.now();
      const due = this.state.refilter.filter((r) => r.nextAt <= now);
      this.state.refilter = this.state.refilter.filter((r) => r.nextAt > now);
      for (const { event, tries } of due) {
        if (this.abort.signal.aborted) return;
        const what = event.data?.title ?? event.key;
        await this.work({ event, tries }, this.state.note({ at: event.time, key: event.key, what: String(what).slice(0, 140), outcome: `retry ${tries}` }));
      }
    } finally {
      this.refiltering = false;
    }
  }

  async retryDue() {
    if (this.retrying) return;
    this.retrying = true;
    try {
      for (const item of [...this.state.outbox]) {
        if (this.abort.signal.aborted || this.state.paused) return;
        if (item.busy || item.nextAt > Date.now() || !this.state.outbox.includes(item)) continue;
        if (item.attempts) {
          if (!this.withinLimit()) return;
          this.state.deliveries.push(Date.now());
        }
        if (await this.deliver(item)) {
          this.settle(item);
          this.wentThrough(item.wake, item.payload);
        }
      }
    } finally {
      this.retrying = false;
    }
  }

  /** Once an event has no action left to run, say so in the recent list. */
  settle(item) {
    if (!this.state.outbox.some((o) => o.wake === item.wake)) for (const r of this.wokenBy(item)) r.outcome = this.working(item.wake) ? 'acted, the agent is working' : 'acted after a retry';
  }

  /** The recent events behind an action. One queued before 0.9 doesn't say. */
  wokenBy({ wake }) {
    return wake ? this.state.recent.filter((r) => r.wake === wake) : [];
  }

  askApproval(index, payload, wake) {
    const id = randomBytes(4).toString('hex');
    const action = this.def.actions[index];
    this.state.pending.push({ id, index, type: action.type, at: new Date().toISOString(), wake, payload });
    if (this.state.pending.length > 100) this.state.pending.shift();
    this.state.save();
    logLine(`[${this.def.id}] ${action.type} waits for approval ${id}`);
    notify(`fourtheye: ${this.def.id} needs approval`, `${action.type}: fourtheye approve ${id}`);
  }

  /** Run (approve = true) or drop a pending action. False if this listener has no such id. */
  async decide(id, approve) {
    const i = this.state.pending.findIndex((p) => p.id === id);
    if (i < 0) return false;
    const [item] = this.state.pending.splice(i, 1);
    this.state.save();
    const action = this.def.actions[item.index];
    for (const r of this.wokenBy(item)) r.outcome = approve ? 'approved' : 'denied';
    if (approve && action && await this.deliver(this.enqueue(item.index, item.payload, item.wake))) this.wentThrough(item.wake, item.payload);
    this.touched = true;
    logLine(`[${this.def.id}] ${approve ? 'approved' : 'denied'} ${id}`);
    return true;
  }

  /** The person says whether a wake was worth it; null takes it back. False if this listener has no such wake. */
  mark(wake, useful) {
    const woken = this.wokenBy({ wake });
    if (!woken.length && this.marks.get(wake) === undefined) return false;
    const mine = new Set(woken.map((r) => JSON.stringify([r.at, r.key])));
    this.history?.flush();
    const events = this.history?.read().filter((e) => mine.has(JSON.stringify([e.time, e.key]))).map(({ outcome, ...e }) => e);
    this.marks.set(wake, useful, events);
    return true;
  }

  /** The latest events, with what the person said about the wakes they caused. */
  recent() {
    return this.state.recent.map((r) => {
      const useful = r.wake && this.marks.get(r.wake);
      return typeof useful === 'boolean' ? { ...r, useful } : r;
    });
  }

  /** The person wants quiet: what comes is kept for one wake after `resume`. */
  pause() {
    this.state.paused = { at: new Date().toISOString(), reason: 'you paused it', by: 'person' };
    this.state.save();
    logLine(`[${this.def.id}] paused`);
  }

  resume() {
    this.state.paused = null;
    this.state.deliveries = [];
    this.state.save();
    logLine(`[${this.def.id}] resumed`);
    this.release();
  }

  describe() {
    return {
      id: this.def.id,
      tenant: this.def.tenant,
      ...(this.def.addedBy && { addedBy: this.def.addedBy }),
      status: this.state.paused && this.status === 'running' ? 'paused' : this.status,
      ...(this.state.paused && { paused: this.state.paused }),
      ...(this.state.held && { held: this.state.held.count }),
      ...(this.state.waiting.length && { waiting: this.state.waiting.length }),
      ...(this.state.runs.length && { working: this.state.runs.length }),
      ...(this.marks.all.length && { marked: this.marks.counts() }),
      retrying: this.state.outbox.filter((o) => o.attempts).map(({ type, attempts, nextAt }) => ({ type, attempts, nextAt: new Date(nextAt).toISOString() })),
      pending: this.state.pending.map(({ id, type, at }) => ({ id, type, at })),
      lastEventAt: this.state.recent.at(-1)?.at ?? null,
      sources: this.def.sources.map((s, i) => ({
        type: s.type,
        ...(s.name && { name: s.name }),
        okAt: this.health[i].okAt && new Date(this.health[i].okAt).toISOString(),
        failingSince: this.health[i].failingSince && new Date(this.health[i].failingSince).toISOString(),
        lastError: this.health[i].lastError,
      })),
      ...(this.missing && { missing: { deadline: this.missing.deadline && new Date(this.missing.deadline).toISOString(), last: this.missing.mark.last && { time: this.missing.mark.last.time, what: this.missing.mark.last.what } } }),
      until: this.expiresAt && new Date(this.expiresAt).toISOString(),
      counts: this.counts,
    };
  }
}
