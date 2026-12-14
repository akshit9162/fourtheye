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
import poll from './sources/poll.js';
import sse from './sources/sse.js';
import webhook from './sources/webhook.js';
import websocket from './sources/websocket.js';

export const SOURCES = { poll, websocket, sse, command, webhook, github, imap, 'mcp-events': mcpEvents, custom };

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

export class Listener {
  constructor(def, { stateDir, onAlert } = {}) {
    this.def = def;
    this.state = new ListenerState(def.id, stateDir);
    this.abort = new AbortController();
    this.inbox = channel(this.abort.signal);
    this.health = def.sources.map(() => ({ okAt: null, failingSince: null, lastError: null, alerted: false }));
    this.primed = def.sources.map(() => !this.state.fresh || Boolean(def.emitInitial));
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
    h.lastError = err?.message ?? String(err);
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
    if (src.dedupe) {
      const m = new RegExp(src.dedupe.match).exec(String(get({ data: ev.data }, src.dedupe.from) ?? ''));
      if (m) ev = { ...ev, key: m.slice(1).join('#') || m[0] };
    }
    if (ev.key !== undefined && !this.state.firstSight(ev.key)) return;
    if (!this.primed[i]) return; // the backlog that existed before the listener started
    this.counts.events++;
    this.lastEventAt = Date.now();
    this.silentAlerted = false;

    const event = {
      listener: this.def.id,
      tenant: this.def.tenant,
      source: src.type,
      ...(src.name && { sourceName: src.name }),
      time: new Date().toISOString(),
      key: ev.key,
      data: ev.data,
      ...(ev.type && { type: ev.type }),
    };
    const d = event.data;
    const what = typeof d === 'object' && d ? d.title ?? d.subject ?? d.name ?? JSON.stringify(d) : String(d);
    const seen = this.state.note({ at: event.time, key: ev.key, source: src.name ?? src.type, what: String(what).slice(0, 140), outcome: 'pending' });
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
    for (const [index, action] of this.def.actions.entries()) {
      if (action.approve) {
        this.askApproval(index, payload);
        held = true;
      } else await this.run(action, payload);
    }
    return held ? 'acted, one action held for approval' : 'acted';
  }

  async run(action, payload) {
    try {
      await runAction(action, payload, this.def.id);
      this.counts.actions++;
    } catch (err) {
      this.counts.errors++;
      this.onAlert(`${this.def.id}: action ${action.type} failed: ${err.message}`);
    }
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
    if (approve && action) await this.run(action, item.payload);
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
