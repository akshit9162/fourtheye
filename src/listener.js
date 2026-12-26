/**
 * One running listener: sources → dedupe → filters → (batch) → actions,
 * with health tracking so a dead source raises an alert instead of going quiet.
 *
 * A listener definition (JSON, or a .js file whose default export is one):
 *
 *   id          unique name (defaults to the file name)
 *   tenant      who it belongs to (default "default")
 *   source      one source, or `sources: [...]` to merge several (e.g. every mailbox)
 *   when        deterministic rule, see util.matches
 *   filter      (.js only) function(event) → boolean
 *   agent       { prompt } — a model decides whether the event matters
 *   transform   (.js only) function(event, verdict) → signal data
 *   batch       { window: "10m", max: 50 } — deliver signals together
 *   until       ISO date, or a duration counted from when the listener was first added ("7d")
 *   do          one action or a list, see actions.js
 *   emitInitial true to act on what a source already holds when first started (default false)
 *   alertAfter  how long a source may fail before you hear about it (default "5m")
 *   expectEvery alert if no event at all arrives for this long (catches silent streams)
 *   limit       { perHour: 60, perDay: 500 } — most deliveries allowed (default 60 an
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
 *
 * A source may set `dedupe: { from: "data.subject", match: "regex" }`: its key
 * becomes the regex's capture groups joined by "#", so two sources that report
 * the same thing (an email and an API item) are acted on once.
 */
import { askAgent } from './agent.js';
import { randomBytes } from 'node:crypto';
import { channel } from './channel.js';
import { logLine, notify, runAction } from './actions.js';
import { ListenerState } from './state.js';
import { get, matches, ms, sleep } from './util.js';
import command from './sources/command.js';
import custom from './sources/custom.js';
import github from './sources/github.js';
import imap from './sources/imap.js';
import mcpEvents from './sources/mcp-events.js';
import mcpWebhook from './sources/mcp-webhook.js';
import poll from './sources/poll.js';
import sse from './sources/sse.js';
import synthetic from './sources/synthetic.js';
import webhook from './sources/webhook.js';
import websocket from './sources/websocket.js';

// Events whose agent filter failed are asked again after 10m, 20m, 40m... (6 tries, about 10 hours).
const REFILTER_TRIES = 6;
const REFILTER_GAP = Number(process.env.FOURTHEYE_REFILTER_MS ?? 600_000);
const REFILTER_CAP = 500;

export const SOURCES = { poll, websocket, sse, command, webhook, github, imap, 'mcp-events': mcpEvents, 'mcp-webhook': mcpWebhook, custom, synthetic };

/** How long to wait before each retry, in units of FOURTHEYE_RETRY_MS (30 s): 30 s, 2, 8 and 30 minutes. */
const RETRIES = [1, 4, 16, 60];
/** Actions running in this process, by outbox id: a reloaded listener waits for one instead of starting it again. */
const running = new Map();

const retriesOf = (action) => Number(action.retry ?? (action.type === 'command' ? 0 : RETRIES.length));

export function normalize(def, fallbackId) {
  const id = def.id ?? fallbackId;
  if (!id) throw new Error('listener needs an id');
  const sources = def.sources ?? (def.source ? [def.source] : []);
  if (!sources.length) throw new Error(`listener ${id}: needs a source or sources`);
  for (const s of sources) {
    if (!SOURCES[s.type]) throw new Error(`listener ${id}: unknown source type "${s.type}" (known: ${Object.keys(SOURCES).join(', ')})`);
  }
  const actions = def.do === undefined ? [{ type: 'log' }] : [].concat(def.do);
  return { ...def, id, tenant: def.tenant ?? 'default', sources, actions };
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

/** `value` as JSON with object keys sorted, so the same definition always gives the same text. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort().filter((k) => value[k] !== undefined && typeof value[k] !== 'function');
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Gives each source the cursor it saved, wherever it now sits in `sources`, and returns which
 * sources have one. Cursors are stored by index, so removing or reordering sources used to hand
 * one source another's cursor; gh-code then took the other search's `seen` for its first-start
 * record and delivered its whole backlog. Now a source gets:
 *   - the cursor saved for its exact definition, or else
 *   - the one at its own index, when that belonged to a source of the same type whose definition
 *     is gone: the same source edited in place (a new callbackUrl keeps the subscription), or else
 *   - none: a new source, which records its backlog without acting on it.
 * State saved before owners were kept keeps its index order.
 */
export function matchCursors(state, sources) {
  const seenDefs = new Map();
  const owners = sources.map((src) => {
    const def = canonical(src);
    const n = seenDefs.get(def) ?? 0;
    seenDefs.set(def, n + 1);
    return `${def}#${n}`;
  });
  const before = state.cursorOwners;
  let from = owners.map((_, i) => (i in state.cursor ? i : null));
  if (before) {
    const at = new Map(before.map((owner, i) => [owner, i]));
    from = owners.map((owner) => at.get(owner) ?? null);
    const typeOf = (owner) => JSON.parse(owner.slice(0, owner.lastIndexOf('#'))).type;
    from = from.map((j, i) => {
      if (j !== null || i >= before.length || from.includes(i) || owners.includes(before[i])) return j;
      return typeOf(before[i]) === sources[i].type ? i : null;
    });
  }
  const cursors = from.map((j) => (j === null ? undefined : state.cursor[j]));
  state.cursor = Object.fromEntries(cursors.flatMap((c, i) => (c ? [[i, c]] : [])));
  state.cursorOwners = owners;
  return cursors.map(Boolean);
}

export class Listener {
  constructor(def, { stateDir, onAlert } = {}) {
    this.def = def;
    this.state = new ListenerState(def.id, stateDir);
    this.abort = new AbortController();
    this.inbox = channel(this.abort.signal);
    this.health = def.sources.map(() => ({ okAt: null, failingSince: null, lastError: null, alerted: false }));
    this.primed = matchCursors(this.state, def.sources).map((has) => has || Boolean(def.emitInitial));
    this.counts = { events: 0, signals: 0, actions: 0, skipped: 0, errors: 0 };
    this.lastEventAt = Date.now();
    this.batch = [];
    this.onAlert = onAlert ?? ((text) => { logLine(`ALERT ${text}`); notify('fourtheye', text); });
    this.status = 'starting';
  }

  get expiresAt() {
    const u = this.def.until;
    if (!u) return null;
    const asDate = Date.parse(u);
    return Number.isNaN(asDate) ? this.state.createdAt + ms(u) : asDate;
  }

  start() {
    if (this.expiresAt !== null && Date.now() >= this.expiresAt) {
      this.status = 'expired';
      return this;
    }
    this.status = 'running';
    this.def.sources.forEach((src, i) => this.runSource(src, i));
    this.recover();
    this.timer = setInterval(() => this.tick(), Number(process.env.FOURTHEYE_TICK_MS ?? 5000));
    this.timer.unref?.();
    return this;
  }

  async stop(status = 'stopped') {
    if (this.status === 'stopped' || this.status === 'expired') return;
    this.status = status;
    this.abort.abort();
    clearInterval(this.timer);
    clearTimeout(this.batchTimer);
    await this.flush();
    this.state.save();
  }

  tick() {
    this.state.save();
    this.retryDue();
    this.refilterDue();
    const now = Date.now();
    if (this.expiresAt !== null && now >= this.expiresAt) {
      logLine(`[${this.def.id}] reached its end time; stopping`);
      this.stop('expired');
      return;
    }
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

  ok(i) {
    const h = this.health[i];
    if (h.alerted) this.onAlert(`${this.def.id}: ${this.def.sources[i].type} source recovered`);
    Object.assign(h, { okAt: Date.now(), failingSince: null, lastError: null, alerted: false });
    this.primed[i] = true;
  }

  fail(i, err) {
    const h = this.health[i];
    h.failingSince ??= Date.now();
    const cause = err?.cause?.code ?? err?.cause?.message;
    h.lastError = (err?.message ?? String(err)) + (cause ? ` (${cause})` : '');
    this.counts.errors++;
  }

  async runSource(src, i) {
    let backoff = 1000;
    const cursor = (this.state.cursor[i] ??= {});
    while (!this.abort.signal.aborted) {
      const ctx = {
        signal: this.abort.signal,
        cursor,
        ok: () => { this.ok(i); backoff = 1000; },
        fail: (err) => this.fail(i, err),
        log: (line) => logLine(`[${this.def.id}] ${line}`),
        inbox: this.inbox,
        listenerId: this.def.id,
        save: () => this.state.save(),
        // A source that answers HTTP itself (MCP webhook delivery) takes /hooks/<id> requests;
        // the daemon calls `hookHandler({ headers, body })` and sends back `{ status, body }`.
        serve: (fn) => {
          this.hookHandler = fn;
          return () => { if (this.hookHandler === fn) this.hookHandler = null; };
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

  async handle(ev, src, i) {
    const event = toEvent(this.def, src, ev);
    if (event.key !== undefined && !this.state.firstSight(event.key)) return;
    if (!this.primed[i]) return; // the backlog that existed before the listener started
    this.counts.events++;
    this.lastEventAt = Date.now();
    this.silentAlerted = false;

    const d = event.data;
    const what = typeof d === 'object' && d ? d.title ?? d.subject ?? d.name ?? JSON.stringify(d) : String(d);
    const seen = this.state.note({ at: event.time, key: event.key, source: src.name ?? src.type, what: String(what).slice(0, 140), outcome: 'pending' });
    await this.process(event, seen);
  }

  async process(event, seen, tries = 0) {
    try {
      if (!matches(this.def.when, event)) return void (seen.outcome = 'no match (when)');
      if (this.def.filter && !(await this.def.filter(event))) return void (seen.outcome = 'no match (filter)');
      let verdict;
      if (this.def.agent) {
        verdict = await askAgent(this.def.agent, event);
        if (!verdict.act) return void Object.assign(seen, { outcome: 'agent said no', why: verdict.reason });
      }
      Object.assign(seen, { outcome: this.def.batch ? 'batched' : 'acted', ...(verdict?.reason && { why: verdict.reason }) });
      const signal = this.def.transform
        ? { ...event, data: await this.def.transform(event, verdict) }
        : { ...event, ...(verdict && { verdict }) };
      this.counts.signals++;
      if (this.def.batch) this.addToBatch(signal);
      else seen.outcome = await this.act(signal);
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

  addToBatch(signal) {
    this.batch.push(signal);
    if (this.batch.length >= (this.def.batch.max ?? Infinity)) {
      this.flush();
    } else if (!this.batchTimer) {
      this.batchTimer = setTimeout(() => this.flush(), ms(this.def.batch.window ?? '10m'));
    }
  }

  async flush() {
    clearTimeout(this.batchTimer);
    this.batchTimer = null;
    if (!this.batch.length) return;
    const signals = this.batch.splice(0);
    await this.act({ listener: this.def.id, tenant: this.def.tenant, count: signals.length, batch: signals });
  }

  /** Room left under `limit`; pauses the listener (and says why) when there is none. */
  withinLimit() {
    const limit = this.def.limit === undefined ? { perHour: 60 } : this.def.limit;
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

  async act(payload) {
    if (this.state.paused || !this.withinLimit()) {
      this.counts.skipped++;
      logLine(`[${this.def.id}] paused; not acting on ${payload.key ?? `${payload.count} signals`}`);
      return 'skipped (paused)';
    }
    this.state.deliveries.push(Date.now());
    let held = false;
    const queued = [];
    for (const [index, action] of this.def.actions.entries()) {
      if (action.approve) {
        this.askApproval(index, payload);
        held = true;
      } else queued.push(this.enqueue(index, payload));
    }
    this.state.save(); // the event's key and its actions reach the disk together, before anything runs
    const failed = [];
    for (const item of queued) if (!(await this.deliver(item))) failed.push(item.type);
    if (failed.length) return `action failed: ${failed.join(', ')}`;
    return held ? 'acted, one action held for approval' : 'acted';
  }

  enqueue(index, payload) {
    const item = { id: randomBytes(8).toString('hex'), index, type: this.def.actions[index].type, attempts: 0, nextAt: 0, busy: true, payload };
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
      attempt = runAction(action, item.payload, this.def.id, item.id).then(() => null, (err) => err);
      running.set(item.id, attempt);
    }
    item.busy = true;
    const err = await attempt;
    running.delete(item.id);
    delete item.busy;
    delete item.startedAt;
    if (!err) {
      this.counts.actions++;
      this.drop(item);
      return true;
    }
    this.counts.errors++;
    item.attempts++;
    const retries = retriesOf(action);
    if (item.attempts > retries || err.final) {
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

  /** On start: a command that was running when the process died may have done its work, so report it instead. */
  recover() {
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
        await this.process(event, this.state.note({ at: event.time, key: event.key, what: String(what).slice(0, 140), outcome: `retry ${tries}` }), tries);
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
        if (await this.deliver(item)) this.settle(item);
      }
    } finally {
      this.retrying = false;
    }
  }

  /** Once an event has no action left to run, say so in the recent list. */
  settle({ payload }) {
    if (payload.key === undefined || this.state.outbox.some((o) => o.payload.key === payload.key)) return;
    const entry = this.state.recent.findLast((r) => r.key === payload.key);
    if (entry) entry.outcome = 'acted after a retry';
  }

  askApproval(index, payload) {
    const id = randomBytes(4).toString('hex');
    const action = this.def.actions[index];
    this.state.pending.push({ id, index, type: action.type, at: new Date().toISOString(), payload });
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
    if (approve && action) await this.deliver(this.enqueue(item.index, item.payload));
    logLine(`[${this.def.id}] ${approve ? 'approved' : 'denied'} ${id}`);
    return true;
  }

  resume() {
    this.state.paused = null;
    this.state.deliveries = [];
    this.state.save();
    logLine(`[${this.def.id}] resumed`);
  }

  describe() {
    return {
      id: this.def.id,
      tenant: this.def.tenant,
      status: this.state.paused && this.status === 'running' ? 'paused' : this.status,
      ...(this.state.paused && { paused: this.state.paused }),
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
      until: this.expiresAt && new Date(this.expiresAt).toISOString(),
      counts: this.counts,
    };
  }
}
