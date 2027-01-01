/**
 * The daemon: runs every listener in the listeners folder, picks up files
 * added, changed or removed while it runs, and serves a local HTTP API so an
 * agent can manage its own listeners:
 *
 *   GET    /listeners          status of every listener
 *   POST   /listeners          add or replace one (JSON definition with an id)
 *   POST   /test               { definition, seconds } → what that listener would send; saves and runs nothing
 *   DELETE /listeners/:id      remove one
 *   POST   /listeners/:id/resume  resume one that its limit paused
 *   GET    /listeners/:id/recent  its last 50 events, when each arrived and what happened to it
 *   GET    /approvals          actions waiting for approval
 *   POST   /approvals/:id      { "approve": true } runs it, false drops it
 *   GET    /events?channel=x   server-sent events from `channel` actions (for `fourtheye mcp --channel`)
 *   POST   /mcp               MCP Events: what `event` actions hear, for any MCP client to poll or stream
 *   POST   /hooks/:id          deliver an event to a webhook source, or an MCP Events
 *                               webhook delivery to an mcp-events source in webhook mode
 *                               or to an mcp-webhook source
 *   GET    /.well-known/mcp-webhook-receiver.json   with FOURTHEYE_RECEIVER_DOC=1, declares
 *                               /hooks/ an MCP Events webhook receiver
 *
 * Binds to 127.0.0.1. Every route except /hooks needs `Authorization: Bearer <token>`, because adding
 * a listener runs commands, and a tunnel or proxy can carry anyone's request here. `fourtheye run` gives
 * the token (see apiToken in state.js). A Daemon made without one still refuses what a web page could send.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, watch, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { logLine } from './actions.js';
import { EventServer } from './event-server.js';
import { feedOf } from './feed.js';
import { subscribe } from './hub.js';
import { Listener, normalize } from './listener.js';
import { refusal, same } from './sources/webhook.js';
import { home } from './state.js';
import { testListener } from './test-listener.js';

const { version: VERSION } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const SAFE_ID = /^[\w.-]{1,80}$/;
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

/** Browsers mark a page's requests with these headers; a rebound DNS name shows in Host. */
const fromWebPage = ({ headers }) =>
  headers.origin !== undefined || headers['sec-fetch-site'] !== undefined || !LOCAL_HOST.test(headers.host ?? '');

/** A JSON file's content, or an error that names the file. */
export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`${path.basename(file)} can't be read as JSON: ${err.message}`);
  }
}

export async function loadDefinition(file) {
  const id = path.basename(file).replace(/\.(json|js|mjs)$/, '');
  let def;
  if (file.endsWith('.json')) def = readJson(file);
  else def = (await import(`${pathToFileURL(file).href}?t=${Date.now()}`)).default;
  if (typeof def === 'function') def = await def();
  return normalize({ ...def, baseDir: path.dirname(file) }, id);
}

/**
 * A poll URL this process has failed to reach for `after` (fetch failed or timed out),
 * or null. The probe then checks whether a fresh process can reach it.
 */
export function stuckUrl(listeners, now = Date.now(), after = 20 * 60_000) {
  for (const l of listeners) {
    for (const [i, h] of l.health.entries()) {
      const src = l.def.sources[i];
      if (src.type === 'poll' && h.failingSince && now - h.failingSince >= after && /fetch failed|aborted due to timeout/.test(h.lastError ?? '')) return src.url;
    }
  }
  return null;
}

/** True when a new Node process can get any HTTP answer from `url`. */
export function probe(url, timeout = 20_000) {
  return new Promise((resolve) => {
    const code = `fetch(${JSON.stringify(url)},{method:'HEAD',signal:AbortSignal.timeout(${timeout})}).then(()=>process.exit(0),()=>process.exit(1))`;
    execFile(process.execPath, ['-e', code], { timeout: timeout + 5000 }, (err) => resolve(!err));
  });
}

export class Daemon {
  constructor({ dir = path.join(home(), 'listeners'), port = Number(process.env.FOURTHEYE_PORT ?? 7457), stateDir, token } = {}) {
    this.dir = dir;
    this.port = port;
    this.stateDir = stateDir;
    this.token = token;
    this.listeners = new Map(); // id -> { listener, file }
    this.events = new EventServer(() => this.eventTypes(), { name: 'fourtheye', version: VERSION });
    mkdirSync(dir, { recursive: true });
  }

  async start() {
    // The port first: a second daemon must stop before it starts the same listeners.
    this.server = createServer((req, res) => this.route(req, res));
    await new Promise((resolve, reject) => {
      this.server.once('error', (err) => reject(err.code === 'EADDRINUSE'
        ? new Error(`port ${this.port} is in use, probably by a fourtheye that is already running (see: fourtheye status). To run a second one, set FOURTHEYE_PORT and FOURTHEYE_HOME`)
        : err));
      this.server.listen(this.port, '127.0.0.1', resolve);
    });
    this.port = this.server.address().port;
    this.ready = this.sync();
    await this.ready;
    const reload = () => this.sync().catch((e) => logLine(`reload failed: ${e.message}`));
    let pending;
    this.watcher = watch(this.dir, () => {
      clearTimeout(pending);
      pending = setTimeout(reload, 300);
    });
    // macOS often doesn't report a file written just after the watch began.
    this.lookTimer = setInterval(() => {
      try {
        if (this.look() !== this.looked) reload();
      } catch {} // the folder is gone for now
    }, 3000);
    this.lookTimer.unref();
    logLine(`fourtheye listening on http://127.0.0.1:${this.port}, ${this.listeners.size} listener(s) from ${this.dir}`);
    // Under launchd or systemd, which start it again, a process whose own network calls are stuck
    // (seen after sleep or a network change: every fetch fails while a new process connects fine) exits.
    if (process.env.XPC_SERVICE_NAME?.includes('fourtheye') || process.env.INVOCATION_ID || process.env.FOURTHEYE_SUPERVISED) {
      this.healTimer = setInterval(() => this.heal().catch(() => {}), 5 * 60_000);
      this.healTimer.unref();
    }
    return this;
  }

  /** Exit for a restart when this process's network is stuck and a fresh one is not. Returns the reason. */
  async heal({ check = probe, exit = (c) => process.exit(c) } = {}) {
    const url = stuckUrl([...this.listeners.values()].map((e) => e.listener));
    if (!url || !(await check(url))) return null;
    const why = `network calls from this process have failed for 20m+ but a new process reaches ${url}; exiting so the supervisor restarts fourtheye`;
    logLine(why);
    await Promise.all([...this.listeners.values()].map(({ listener }) => listener.state.save()));
    exit(75);
    return why;
  }

  async stop() {
    clearInterval(this.healTimer);
    clearInterval(this.lookTimer);
    this.watcher?.close();
    this.server?.closeAllConnections();
    await new Promise((r) => (this.server ? this.server.close(r) : r()));
    this.stopped = true;
    await this.syncing?.catch(() => {}); // or a file still loading would start its listener after this
    await Promise.all([...this.listeners.values()].map(({ listener }) => listener.stop()));
  }

  /** Names, times and sizes in the listeners folder: whether it changed since the last sync. */
  look() {
    return readdirSync(this.dir).map((f) => {
      const s = statSync(path.join(this.dir, f), { throwIfNoEntry: false });
      return `${f}|${s?.mtimeMs}|${s?.size}`;
    }).join('\n');
  }

  /** Make the running listeners match the files in the folder. One at a time, so two callers can't both start a new file. */
  sync() {
    if (this.stopped) return Promise.resolve();
    this.syncing = (this.syncing ?? Promise.resolve()).catch(() => {}).then(() => this.load());
    return this.syncing;
  }

  async load() {
    this.looked = this.look();
    const files = readdirSync(this.dir).filter((f) => /\.(json|js|mjs)$/.test(f) && !f.startsWith('.'));
    const seen = new Set();
    this.skipped = [];
    for (const f of files) {
      const file = path.join(this.dir, f);
      let def;
      try {
        def = await loadDefinition(file);
      } catch (err) {
        this.skipped.push({ file: f, error: err.message });
        logLine(`skipping ${f}: ${err.message}`);
        continue;
      }
      if (seen.has(def.id)) {
        const error = `the id "${def.id}" is already used by ${path.basename(this.listeners.get(def.id).file)}`;
        this.skipped.push({ file: f, error });
        logLine(`skipping ${f}: ${error}`);
        continue;
      }
      seen.add(def.id);
      const current = this.listeners.get(def.id);
      const text = readFileSync(file, 'utf8');
      if (current && current.text === text) {
        current.file = file; // it may have been renamed
        continue;
      }
      if (current) await current.listener.stop();
      const listener = new Listener(def, { stateDir: this.stateDir }).start();
      this.listeners.set(def.id, { listener, file, text });
      logLine(`${current ? 'reloaded' : 'started'} ${def.id} (${def.sources.map((s) => s.type).join(', ')})`);
    }
    for (const [id, { listener }] of this.listeners) {
      if (!seen.has(id)) {
        await listener.stop();
        this.listeners.delete(id);
        logLine(`removed ${id}`);
      }
    }
    this.events.changed();
  }

  /** The listeners an MCP client can subscribe to: those with an `event` action. */
  eventTypes() {
    return [...this.listeners.values()].flatMap(({ listener: { def, state } }) => {
      const action = def.actions.find((a) => a.type === 'event');
      if (!action) return [];
      const description = action.description ?? `What the fourtheye listener "${def.id}" hears (${def.sources.map((s) => s.name ?? s.type).join(', ')})`;
      return [{ name: def.id, description, feed: feedOf(def.id, state.dir) }];
    });
  }

  async route(req, res) {
    const send = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    try {
      await this.ready; // the port opens first, and a webhook sent meanwhile must not get a 404
      const url = new URL(req.url, 'http://localhost');
      const parts = url.pathname.split('/').filter(Boolean);
      const raw = async () => {
        const chunks = [];
        let size = 0;
        for await (const c of req) {
          size += c.length;
          if (size > 1_000_000) throw Object.assign(new Error('body too large'), { code: 413 });
          chunks.push(c);
        }
        return Buffer.concat(chunks);
      };
      const body = async () => {
        const text = (await raw()).toString('utf8');
        return text ? JSON.parse(text) : {};
      };

      if (parts[0] === 'hooks' && parts.length === 2 && req.method === 'POST') {
        const entry = this.listeners.get(parts[1]);
        const handler = entry?.listener.hookHandler;
        if (handler) {
          const out = await handler({ headers: req.headers, body: await raw() });
          return send(out.status, out.body ?? {});
        }
        const src = entry?.listener.def.sources.find((s) => s.type === 'webhook');
        if (!src) return send(404, { error: 'no webhook listener with that id' });
        const bytes = await raw();
        const refused = refusal(src, req.headers, bytes);
        if (refused) return send(401, { error: refused });
        entry.listener.inbox.push({ data: bytes.length ? JSON.parse(bytes.toString('utf8')) : {}, headers: req.headers });
        return send(202, { ok: true });
      }

      // Opt-in: tells MCP servers that /hooks/ accepts webhook deliveries, so they can skip the
      // challenge POST. Only right when the public origin's root reaches this daemon.
      if (url.pathname === '/.well-known/mcp-webhook-receiver.json' && req.method === 'GET') {
        if (process.env.FOURTHEYE_RECEIVER_DOC !== '1') return send(404, { error: 'not found' });
        const prefix = new URL(process.env.FOURTHEYE_PUBLIC_URL ?? 'http://x/').pathname.replace(/\/+$/, '');
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'max-age=3600' });
        return res.end(JSON.stringify({ receivers: [`${prefix}/hooks/`] }));
      }

      if (!['listeners', 'approvals', 'events', 'mcp', 'skipped', 'test'].includes(parts[0])) return send(404, { error: 'not found' });
      const token = process.env.FOURTHEYE_TOKEN || this.token;
      if (token && !same(req.headers.authorization ?? '', `Bearer ${token}`)) {
        return send(401, { error: 'unauthorized: send "Authorization: Bearer <token>", with the token in ~/.fourtheye/token or FOURTHEYE_TOKEN. The fourtheye command does this itself when FOURTHEYE_HOME is the same as the daemon\'s' });
      }
      if (!token && fromWebPage(req)) return send(403, { error: 'requests from web pages are refused; set FOURTHEYE_TOKEN to allow them' });

      if (parts[0] === 'events' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(': connected\n\n');
        const stop = subscribe(url.searchParams.get('channel') ?? 'default', (m) => res.write(`data: ${JSON.stringify(m)}\n\n`));
        const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
        req.on('close', () => { stop(); clearInterval(ping); });
        return;
      }

      if (parts[0] === 'mcp') {
        if (req.method !== 'POST' || parts.length > 1) return send(405, { error: 'method not allowed' });
        return this.events.http(req, res, await body());
      }

      if (parts[0] === 'skipped' && req.method === 'GET') return send(200, this.skipped ?? []);

      if (parts[0] === 'test') {
        if (req.method !== 'POST' || parts.length > 1) return send(405, { error: 'method not allowed' });
        const { definition, seconds } = await body();
        if (!definition) return send(400, { error: 'send { "definition": { ... } }' });
        return send(200, await testListener(definition, { seconds }));
      }

      if (parts[0] === 'approvals') {
        const all = [...this.listeners.values()].map(({ listener }) => listener);
        if (req.method === 'GET' && parts.length === 1) {
          return send(200, all.flatMap((l) => l.state.pending.map((p) => ({ ...p, listener: l.def.id }))));
        }
        if (req.method === 'POST' && parts.length === 2) {
          const { approve } = await body();
          if (typeof approve !== 'boolean') return send(400, { error: 'send { "approve": true } or { "approve": false }' });
          for (const l of all) if (await l.decide(parts[1], approve)) return send(200, { id: parts[1], approved: approve });
          return send(404, { error: 'no pending action with that id' });
        }
        return send(405, { error: 'method not allowed' });
      }

      if (req.method === 'GET' && parts.length === 1) {
        return send(200, [...this.listeners.values()].map(({ listener }) => listener.describe()));
      }
      if (req.method === 'POST' && parts.length === 1) {
        const def = await body();
        if (!SAFE_ID.test(def.id ?? '')) return send(400, { error: 'id must be 1-80 letters, digits, ., _ or -' });
        normalize(def); // validate before writing
        const file = this.listeners.get(def.id)?.file ?? path.join(this.dir, `${def.id}.json`);
        if (!file.endsWith('.json')) return send(409, { error: `"${def.id}" is written in ${path.basename(file)}; edit that file` });
        writeFileSync(file, JSON.stringify(def, null, 2));
        await this.sync();
        return send(201, this.listeners.get(def.id)?.listener.describe() ?? { id: def.id });
      }
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'recent') {
        const entry = this.listeners.get(parts[1]);
        if (!entry) return send(404, { error: 'no such listener' });
        return send(200, entry.listener.state.recent);
      }
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'resume') {
        const entry = this.listeners.get(parts[1]);
        if (!entry) return send(404, { error: 'no such listener' });
        entry.listener.resume();
        return send(200, entry.listener.describe());
      }
      if (req.method === 'DELETE' && parts.length === 2) {
        const entry = this.listeners.get(parts[1]);
        if (!entry) return send(404, { error: 'no such listener' });
        rmSync(entry.file);
        await this.sync();
        return send(200, { removed: parts[1] });
      }
      return send(405, { error: 'method not allowed' });
    } catch (err) {
      send(err.code === 413 ? 413 : 400, { error: err.message });
    }
  }
}
