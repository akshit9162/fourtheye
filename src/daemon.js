/**
 * The daemon: runs every listener in the listeners folder, picks up files
 * added, changed or removed while it runs, and serves a local HTTP API so an
 * agent can manage its own listeners:
 *
 *   GET    /listeners          status of every listener
 *   POST   /listeners          add or replace one (JSON definition with an id)
 *   POST   /test               { definition, seconds } → what that listener would send; saves and runs nothing
 *   POST   /replay             { id } or { definition }, span, wait → when it would have woken the agent; runs nothing
 *   DELETE /listeners/:id      remove one
 *   POST   /listeners/:id/resume  resume one that its limit paused
 *   GET    /listeners/:id/recent  its last 50 events, when each arrived and what happened to it
 *   POST   /listeners/:id/marks   { wake, useful: true | false | null } → the person says whether a wake was worth it
 *   GET    /connections        apps signed in to hear events from elsewhere (see connections.js)
 *   DELETE /connections/:id    sign one out
 *   GET    /allow              agents that may start some listeners themselves (see allow.js)
 *   POST   /allow              { agent, most, life, personal } allows one
 *   DELETE /allow/:agent       asks the person again, and stops what it started
 *   GET    /overview           all of it for the local page (see overview.js)
 *   GET    /ui                 the page; /ui/code and /ui/key let it in (see ui-access.js)
 *   POST   /listeners/:id/pause  hold what it hears until it is resumed
 *   GET    /approvals          actions, and listeners an agent asked for, waiting for approval
 *   POST   /approvals/:id      { "approve": true } runs or adds it, false drops it
 *   GET    /events?channel=x   server-sent events from `channel` actions (for `fourtheye mcp --channel`)
 *   POST   /mcp               MCP Events: what `event` actions hear, for any MCP client to poll, stream or have sent
 *   POST   /hooks/:id          deliver an event to a webhook source, or an MCP Events
 *                               webhook delivery to an mcp-events source in webhook mode
 *                               or to an mcp-webhook source
 *   GET    /.well-known/mcp-webhook-receiver.json   with FOURTHEYE_RECEIVER_DOC=1, declares
 *                               /hooks/ an MCP Events webhook receiver
 *
 * Binds to 127.0.0.1. Every route except /hooks, and the sign-in pages when FOURTHEYE_SHARE=1,
 * needs `Authorization: Bearer <token>`, because adding
 * a listener runs commands, and a tunnel or proxy can carry anyone's request here. `fourtheye run` gives
 * the token (see apiToken in state.js). An app that signed in has a token of its own, good for /mcp alone. A Daemon made without one still refuses what a web page could send.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { logLine, notify } from './actions.js';
import { Allowed, sendsSecret } from './allow.js';
import { EventServer } from './event-server.js';
import { feedOf } from './feed.js';
import { subscribe } from './hub.js';
import { Listener, normalize } from './listener.js';
import { overview } from './overview.js';
import { Proposals, runsCode, unread } from './proposals.js';
import { Connections, publicOrigin } from './connections.js';
import { replay, report } from './replay.js';
import { refusal, same } from './sources/webhook.js';
import { home } from './state.js';
import { mayUi, UiAccess, uiFile } from './ui-access.js';
import { testListener } from './test-listener.js';

const { version: VERSION } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const SECRET = 'this would send a password or token to an address you chose, which the person has to allow. Ask for it with add_listener, or have them try it: fourtheye try <file>';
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

/** Which agent is asking, as `fourtheye mcp` says it, or undefined for the person's own command line. */
function agentName(header) {
  if (header === undefined) return undefined;
  let name = header;
  try {
    name = decodeURIComponent(header);
  } catch {}
  return name.replace(/\p{C}/gu, ' ').trim().slice(0, 80) || 'an agent';
}

export class Daemon {
  constructor({ dir = path.join(home(), 'listeners'), port = Number(process.env.FOURTHEYE_PORT ?? 7457), stateDir, token, callbacks } = {}) {
    this.dir = dir;
    this.port = port;
    this.stateDir = stateDir;
    this.token = token;
    this.listeners = new Map(); // id -> { listener, file }
    this.proposals = new Proposals(stateDir);
    this.ui = new UiAccess();
    this.allowed = new Allowed(stateDir ?? path.join(home(), 'state'));
    const keep = this.keep = stateDir ?? path.join(home(), 'state');
    this.events = new EventServer(() => this.eventTypes(), { name: 'fourtheye', version: VERSION }, keep, { known: (p) => p === 'local' || Boolean(this.connections?.clients.has(p)), ...callbacks });
    const origin = publicOrigin();
    this.connections = origin && new Connections(keep, origin);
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
    this.events.webhooks.start();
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
    this.events.webhooks.close();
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
        // A mistake made while editing doesn't end the listener, or what others subscribed to.
        const running = [...this.listeners].filter(([, e]) => e.file === file).map(([id]) => id);
        for (const id of running) seen.add(id);
        logLine(`skipping ${f}: ${err.message}${running.length ? `; ${running[0]} goes on as it was` : ''}`);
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
        await listener.stop('removed');
        this.listeners.delete(id);
        logLine(`removed ${id}`);
      }
    }
    this.events.changed();
  }

  /** Where a listener is written. Code is left to its author. */
  fileOf(id) {
    const file = this.listeners.get(id)?.file ?? path.join(this.dir, `${id}.json`);
    if (!file.endsWith('.json')) throw Object.assign(new Error(`"${id}" is written in ${path.basename(file)}; edit that file`), { code: 409 });
    return file;
  }

  /** The listeners an agent started by itself, which are not the ones the person said yes to. */
  startedBy(agent) {
    return [...this.listeners].filter(([, { listener }]) => listener.def.addedBy?.allowed && listener.def.addedBy.agent === agent).map(([id]) => id);
  }

  /** Takes a listener's file out of the folder. It is kept: someone may have written it by hand, and a page has buttons. */
  putAway(id) {
    const { file } = this.listeners.get(id);
    const to = path.join(this.keep, 'removed');
    mkdirSync(to, { recursive: true, mode: 0o700 });
    const kept = path.join(to, `${Date.now()}-${path.basename(file)}`);
    try {
      renameSync(file, kept);
    } catch { // a listeners folder on another disk
      writeFileSync(kept, readFileSync(file), { mode: 0o600 });
      rmSync(file);
    }
    return kept;
  }

  async add(def) {
    writeFileSync(this.fileOf(def.id), JSON.stringify(def, null, 2));
    await this.sync();
  }

  /** The listeners an MCP client can subscribe to: those with an `event` action. */
  eventTypes() {
    return [...this.listeners.values()].flatMap(({ listener: { def, state } }) => {
      const action = def.actions.find((a) => a.type === 'event');
      if (!action) return [];
      const description = action.description ?? `What the fourtheye listener "${def.id}" hears (${def.sources.map((s) => s.name ?? s.type).join(', ')})`;
      return [{ name: def.id, description, feed: feedOf(def.id, state.dir), filters: action.filters, full: action.full }];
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
        const src = entry?.listener.def.sources.find((s) => s.type === 'webhook');
        const signed = entry?.listener.hookHandlers.size > 0;
        if (!src && !signed) return send(404, { error: 'no webhook listener with that id' });
        const bytes = await raw();
        if (signed) {
          const out = await entry.listener.answerHook({ headers: req.headers, body: bytes });
          // A listener can have a plain webhook source too: what isn't an MCP delivery is for that one.
          if (!src || ![400, 401].includes(out.status)) return send(out.status, out.body ?? {});
        }
        const refused = refusal(src, req.headers, bytes);
        if (refused) return send(401, { error: refused });
        entry.listener.receive({ data: bytes.length ? JSON.parse(bytes.toString('utf8')) : {}, headers: req.headers });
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

      if (this.connections && await this.connections.answer(req, res, url, raw)) return;

      if (!['listeners', 'allow', 'approvals', 'connections', 'events', 'mcp', 'overview', 'replay', 'skipped', 'test', 'ui'].includes(parts[0])) return send(404, { error: 'not found' });
      const token = process.env.FOURTHEYE_TOKEN || this.token;
      if (this.connections && url.pathname === '/mcp' && !(token && same(req.headers.authorization ?? '', `Bearer ${token}`))) {
        let client = this.connections.who(req.headers.authorization);
        if (!client) res.setHeader('www-authenticate', this.connections.challenge);
        if (!client) return send(401, { error: 'sign in first' });
        if (req.method !== 'POST') return send(405, { error: 'method not allowed' });
        const message = await body();
        client = this.connections.who(req.headers.authorization); // it may have been disconnected meanwhile
        if (!client) return send(401, { error: 'sign in first' });
        return await this.events.http(req, res, message, client);
      }
      // The page: its files are for anyone at this address, and its key only does what the page does.
      const here = LOCAL_HOST.test(req.headers.host ?? '');
      const samePage = req.headers.origin === undefined || req.headers.origin === `http://${req.headers.host}`;
      if (parts[0] === 'ui' && req.method === 'GET') {
        const file = here && parts.length < 3 && uiFile(parts[1]);
        if (!file) return send(404, { error: 'not found' });
        res.writeHead(200, file[1]);
        return res.end(file[0]);
      }
      if (url.pathname === '/ui/key' && req.method === 'POST') {
        if (!here || !samePage) return send(403, { error: 'only the page itself can ask for this' });
        const key = this.ui.trade((await body()).code);
        return key ? send(200, { key }) : send(401, { error: 'this link was used already, or is too old. Run: fourtheye open' });
      }
      const byPage = this.ui.has(req.headers.authorization);
      if (byPage && !(here && samePage && mayUi(req.method, url.pathname))) return send(403, { error: 'the page can\'t do this' });
      if (token && !byPage && !same(req.headers.authorization ?? '', `Bearer ${token}`)) {
        return send(401, { error: 'unauthorized: send "Authorization: Bearer <token>", with the token in ~/.fourtheye/token or FOURTHEYE_TOKEN. The fourtheye command does this itself when FOURTHEYE_HOME is the same as the daemon\'s' });
      }
      if (!token && !byPage && fromWebPage(req)) return send(403, { error: 'requests from web pages are refused; set FOURTHEYE_TOKEN to allow them' });

      // `fourtheye mcp` says which agent is asking; the command line doesn't.
      const agent = agentName(req.headers['x-fourtheye-agent']);
      const asks = agent && process.env.FOURTHEYE_TRUST_AGENTS !== '1';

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
        return await this.events.http(req, res, await body());
      }

      if (parts[0] === 'connections') {
        if (req.method === 'GET' && parts.length === 1) return send(200, this.connections?.list() ?? []);
        if (req.method !== 'DELETE' || parts.length !== 2) return send(405, { error: 'method not allowed' });
        if (!this.connections?.remove(parts[1])) return send(404, { error: 'no such connection' });
        await this.events.disconnect(parts[1]);
        return send(200, { removed: parts[1] });
      }

      if (parts[0] === 'skipped' && req.method === 'GET') return send(200, this.skipped ?? []);

      if (parts[0] === 'replay') {
        if (req.method !== 'POST' || parts.length > 1) return send(405, { error: 'method not allowed' });
        const { id, definition, span, wait } = await body();
        if (!id === !definition) return send(400, { error: 'send "id" or "definition", and not both' });
        const def = definition ? normalize(definition, 'a new listener') : this.listeners.get(id)?.listener.def;
        if (!def) return send(404, { error: 'no such listener' });
        const secret = asks && definition ? sendsSecret(definition, def) : [];
        if (secret.length) return send(403, { error: SECRET });
        const runs = asks && definition ? runsCode(def) : [];
        if (runs.length) return send(403, { error: `replaying this would run a command or a tool (${runs.join(', ')}), which the person has to allow. Ask for it with add_listener` });
        const r = await replay(def, { span, wait, dir: this.keep });
        return send(200, { id: def.id, events: r.events, wakes: r.recheck ? r.wakes.filter((w) => w.cleared === undefined).length : r.wakes.length, report: report(r) });
      }

      if (parts[0] === 'test') {
        if (req.method !== 'POST' || parts.length > 1) return send(405, { error: 'method not allowed' });
        const { definition, seconds } = await body();
        if (!definition) return send(400, { error: 'send { "definition": { ... } }' });
        const asked = asks && normalize(definition, 'test');
        if (asks && sendsSecret(definition, asked).length) return send(403, { error: SECRET });
        const runs = asks ? runsCode(asked) : [];
        if (runs.length) return send(403, { error: `testing this would run a command or a tool (${runs.join(', ')}), which the person has to allow. Ask for it with add_listener, or have them try it: fourtheye try <file>` });
        const tested = await testListener(definition, { seconds });
        const wrong = unread(normalize(definition, 'test'));
        tested.problems.push(...wrong);
        tested.ok &&= !wrong.length;
        return send(200, { ...tested, ...(tested.ok && !definition.missing && { next: 'Call replay_listener with this definition, to tell the person how often it would have woken them last week.' }) });
      }

      if (url.pathname === '/ui/code' && req.method === 'POST') {
        if (agent) return send(403, { error: 'only the person can open the page' });
        return send(200, { code: this.ui.code() });
      }

      if (url.pathname === '/overview' && req.method === 'GET') return send(200, overview(this));

      if (parts[0] === 'allow') {
        if (agent) return send(403, { error: 'only the person can decide what an agent may start by itself' });
        if (req.method === 'GET' && parts.length === 1) return send(200, Object.entries(this.allowed.agents).map(([name, a]) => ({ agent: name, ...a, running: this.startedBy(name) })));
        if (req.method === 'POST' && parts.length === 1) {
          const { agent: name, ...terms } = await body();
          return send(200, this.allowed.allow(name, terms));
        }
        if (req.method === 'DELETE' && parts.length === 2) {
          if (!this.allowed.remove(parts[1])) return send(404, { error: `${parts[1]} was not allowed anything` });
          const stopped = this.startedBy(parts[1]);
          for (const id of stopped) this.putAway(id);
          await this.sync();
          return send(200, { agent: parts[1], stopped });
        }
        return send(405, { error: 'method not allowed' });
      }

      if (parts[0] === 'approvals') {
        const all = [...this.listeners.values()].map(({ listener }) => listener);
        if (req.method === 'GET' && parts.length === 1) {
          return send(200, [...this.connections?.pending() ?? [], ...this.proposals.list(), ...all.flatMap((l) => l.state.pending.map((p) => ({ ...p, listener: l.def.id })))]);
        }
        if (req.method === 'POST' && parts.length === 2) {
          const { approve } = await body();
          if (typeof approve !== 'boolean') return send(400, { error: 'send { "approve": true } or { "approve": false }' });
          const proposed = this.proposals.list().find((p) => p.id === parts[1]);
          const connecting = this.connections?.pending().some((p) => p.id === parts[1]);
          // The agent's own tools can't say yes to what the agent asked for, or let an app in.
          if (agent && (proposed || connecting)) return send(403, { error: `only the person can decide this: fourtheye ${approve ? 'approve' : 'deny'} ${parts[1]}` });
          if (connecting) {
            this.connections.decide(parts[1], approve);
            return send(200, { id: parts[1], approved: approve });
          }
          if (proposed) {
            this.proposals.take(parts[1]);
            if (approve) await this.add({ ...proposed.definition, addedBy: { agent: proposed.agent, approved: new Date().toISOString() } });
            logLine(`${approve ? 'approved' : 'denied'} the listener ${proposed.listener}`);
            return send(200, { id: parts[1], approved: approve, listener: proposed.listener });
          }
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
        const checked = normalize(def); // validate before writing
        const wrong = agent ? unread(checked) : [];
        if (wrong.length) return send(400, { error: wrong.join('. ') });
        delete def.addedBy; // said by us, not by whoever asks
        this.fileOf(def.id);
        if (asks) {
          const own = this.startedBy(agent);
          const over = own.filter((id) => ['expired', 'done'].includes(this.listeners.get(id).listener.status));
          const judged = this.allowed.judge(agent, def, checked, { mine: own.filter((id) => !over.includes(id)), theirs: this.listeners.has(def.id) && !own.includes(def.id) });
          if (judged?.definition) {
            for (const id of over) if (id !== def.id) this.putAway(id);
            await this.add({ ...judged.definition, addedBy: { agent, allowed: new Date().toISOString() } });
            logLine(`${agent} started the listener ${def.id}, as it was allowed to, until ${judged.definition.until}`);
            return send(201, this.listeners.get(def.id)?.listener.describe() ?? { id: def.id });
          }
          const p = this.proposals.add(def, agent, this.listeners.has(def.id));
          notify('fourtheye: an agent wants a listener', `${def.id}: fourtheye approvals`);
          logLine(`${agent} asked for the listener ${def.id}; waiting for approval ${p.id}`);
          return send(202, { waiting: 'for the person to approve it', id: def.id, approval: p.id, ...(judged?.why && { why: judged.why }), words: p.words, ...(p.replaces && { replaces: 'the running listener with this id' }), command: `fourtheye approve ${p.id}` });
        }
        await this.add({ ...def, ...(agent && { addedBy: { agent } }) });
        return send(201, this.listeners.get(def.id)?.listener.describe() ?? { id: def.id });
      }
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'recent') {
        const entry = this.listeners.get(parts[1]);
        if (!entry) return send(404, { error: 'no such listener' });
        return send(200, entry.listener.recent());
      }
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'marks') {
        const entry = this.listeners.get(parts[1]);
        if (!entry) return send(404, { error: 'no such listener' });
        const { wake, useful } = await body();
        if (agent) return send(403, { error: `only the person can say whether a wake was any use: fourtheye useful ${wake}, or fourtheye useless ${wake}` });
        if (typeof wake !== 'string' || (useful !== null && typeof useful !== 'boolean')) return send(400, { error: 'send { "wake": "<id from recent>", "useful": true, false or null }' });
        if (!entry.listener.mark(wake, useful)) return send(404, { error: `${parts[1]} has no wake ${wake}` });
        return send(200, { listener: parts[1], ...entry.listener.marks.counts() });
      }
      if (req.method === 'POST' && parts.length === 3 && ['pause', 'resume'].includes(parts[2])) {
        const entry = this.listeners.get(parts[1]);
        if (!entry) return send(404, { error: 'no such listener' });
        if (agent && parts[2] === 'resume' && entry.listener.state.paused?.by === 'person') return send(403, { error: `the person paused this; only they can resume it: fourtheye resume ${parts[1]}` });
        entry.listener[parts[2]]();
        return send(200, entry.listener.describe());
      }
      if (req.method === 'DELETE' && parts.length === 2) {
        const entry = this.listeners.get(parts[1]);
        if (!entry) return send(404, { error: 'no such listener' });
        const kept = this.putAway(parts[1]);
        await this.sync();
        return send(200, { removed: parts[1], kept });
      }
      return send(405, { error: 'method not allowed' });
    } catch (err) {
      send([409, 413].includes(err.code) ? err.code : 400, { error: err.message });
    }
  }
}
