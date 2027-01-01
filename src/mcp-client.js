/**
 * A minimal MCP client for protocol 2026-07-28, over Streamable HTTP or stdio.
 * Stateless per the spec: every request carries its protocol version and
 * capabilities in `_meta`, and on HTTP the routing headers that mirror them.
 * `open()` also greets an older server with `initialize`, when it doesn't know `server/discover`.
 * Over HTTP it uses the sign-in from `fourtheye login mcp <url>`, unless `headers` has a token.
 *
 *   const mcp = connect({ url: 'https://example.com/mcp', headers: { authorization: 'Bearer …' } });
 *   const mcp = connect({ command: 'node server.js' });
 *   const { capabilities } = await mcp.open();
 *   for await (const msg of mcp.stream('events/stream', params, { signal })) …
 *   mcp.close();
 *
 * `request` resolves with the result or rejects with an McpError. `stream`
 * yields every message for one long-lived request (its notifications, then
 * its response) and ends when the response arrives, the transport closes, or
 * `signal` aborts, which cancels the request.
 */
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { channel } from './channel.js';
import { mcpToken } from './mcp-auth.js';
import { sseFrames } from './sources/sse.js';
import { shell } from './util.js';

export const PROTOCOL_VERSION = '2026-07-28';
export const EVENTS_EXTENSION = 'io.modelcontextprotocol/events';
export const SUBSCRIPTION_ID = 'io.modelcontextprotocol/subscriptionId';
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
/** What we ask an older server for; it may answer with an earlier one, and then we speak that. */
const LEGACY_VERSION = '2025-11-25';
const NAMED_METHODS = new Set([
  'tools/call', 'prompts/get', 'resources/read',
  'events/poll', 'events/stream', 'events/subscribe', 'events/unsubscribe',
]);

export class McpError extends Error {
  constructor({ code, message, data }) {
    super(`${message} (${code})${data ? ` ${JSON.stringify(data)}` : ''}`);
    this.rpc = { code, message, ...(data !== undefined && { data }) };
    this.code = code;
    this.data = data;
  }
}

/** Header-safe value, or the transport's Base64 sentinel form. */
export function headerValue(value) {
  const s = String(value);
  const safe = /^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/.test(s) && !(s.startsWith('=?base64?') && s.endsWith('?='));
  return safe ? s : `=?base64?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

function withMeta(params = {}) {
  return {
    ...params,
    _meta: {
      ...(params._meta ?? {}),
      'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
      'io.modelcontextprotocol/clientInfo': { name: 'fourtheye', version: VERSION },
      'io.modelcontextprotocol/clientCapabilities': { extensions: { [EVENTS_EXTENSION]: {} } },
    },
  };
}

/**
 * Find out which protocol a server speaks. `probe` asks the current way and `greet` the older way.
 * A server that knows the current protocol but not our version says so, and must not get `initialize`.
 */
async function meet(probe, greet) {
  try {
    return await probe();
  } catch (err) {
    if (err.code === -32022 || err.final) throw err;
    try {
      return await greet();
    } catch (second) {
      throw err.code === undefined || second.final ? second : new Error(`${second.message} (and for server/discover: ${err.message})`);
    }
  }
}

const greeting = { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: { name: 'fourtheye', version: VERSION } };

const rpcError = (msg) => (msg.error ? new McpError(msg.error) : null);

export function connect(cfg) {
  if (cfg.url && cfg.bearerEnv) {
    const token = process.env[cfg.bearerEnv];
    if (!token) throw new Error(`$${cfg.bearerEnv} is not set`);
    return httpTransport({ ...cfg, headers: { ...cfg.headers, authorization: `Bearer ${token}` } });
  }
  if (cfg.url) return httpTransport(cfg);
  if (cfg.command) return stdioTransport(cfg);
  throw new Error('an MCP server needs `url` (Streamable HTTP) or `command` (stdio)');
}

function httpTransport(cfg) {
  let nextId = 1;
  const where = cfg.url;
  const ownToken = Object.keys(cfg.headers ?? {}).some((h) => h.toLowerCase() === 'authorization');
  let legacy = null; // { version, session } once an older server has answered `initialize`

  async function send(method, params, { headers = {}, signal } = {}, id, token) {
    const modern = !legacy && method !== 'initialize';
    const name = params?.name ?? params?.uri;
    return fetch(cfg.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(modern && { 'mcp-protocol-version': PROTOCOL_VERSION, 'mcp-method': method }),
        ...(modern && NAMED_METHODS.has(method) && name !== undefined && { 'mcp-name': headerValue(name) }),
        ...(legacy && { 'mcp-protocol-version': legacy.version }),
        ...(legacy?.session && { 'mcp-session-id': legacy.session }),
        ...(token && { authorization: `Bearer ${token}` }),
        ...(cfg.headers ?? {}),
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', ...(id !== undefined && { id }), method, params: modern ? withMeta(params) : params ?? {} }),
      signal,
    });
  }

  /** Greet an older server. It may give us a session to name in every request. */
  async function greet() {
    legacy = null;
    const sent = await post('initialize', greeting);
    for await (const msg of messages(sent)) {
      if (msg.id !== sent.id) continue;
      if (msg.error) throw new McpError(msg.error);
      legacy = { version: msg.result.protocolVersion, session: sent.res.headers.get('mcp-session-id') };
      const res = await send('notifications/initialized', undefined, {}, undefined, ownToken ? null : await mcpToken(cfg.url));
      await res.body?.cancel();
      return { capabilities: msg.result.capabilities ?? {} };
    }
    throw new Error(`${where} closed the stream for initialize without a response`);
  }

  async function post(method, params, opts = {}, again = false) {
    const id = nextId++;
    const token = ownToken ? null : await mcpToken(cfg.url);
    let res = await send(method, params, opts, id, token);
    const renewed = res.status === 401 && token && await mcpToken(cfg.url, { refused: token });
    if (renewed) {
      await res.body?.cancel();
      res = await send(method, params, opts, id, renewed);
    }
    if (res.status === 404 && legacy?.session && !again) { // it forgot our session
      await res.body?.cancel();
      await greet();
      return post(method, params, opts, true);
    }
    const type = res.headers.get('content-type') ?? '';
    if (res.ok && type.includes('text/event-stream') && res.body) return { id, res, sse: true };
    const text = await res.text();
    let msg;
    try { msg = JSON.parse(text); } catch {}
    if (typeof msg?.error?.code === 'number') throw new McpError(msg.error);
    if (!res.ok || !msg?.result) {
      const auth = res.status !== 401 ? '' : ownToken ? ' (the server refused the token in the listener)'
        : ` (the server wants a sign-in: run "fourtheye login mcp ${where}", or set \`bearerEnv\` if it takes a fixed token)`;
      throw Object.assign(new Error(`HTTP ${res.status} from ${where} for ${method}${auth}${text ? `: ${text.slice(0, 200)}` : ''}`), { final: res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500 });
    }
    return { id, res, msg };
  }

  async function* messages(sent) {
    if (!sent.sse) return yield sent.msg;
    for await (const frame of sseFrames(sent.res.body)) {
      let msg;
      try { msg = JSON.parse(frame.data); } catch { continue; }
      yield msg;
      if (msg.id === sent.id && (msg.result !== undefined || msg.error !== undefined)) return;
    }
  }

  return {
    where,
    get legacy() { return Boolean(legacy); },
    open() {
      return meet(() => this.request('server/discover'), greet);
    },
    async request(method, params, opts = {}) {
      for await (const msg of messages(await post(method, params, opts))) {
        if (msg.id === undefined || msg.method) continue;
        const err = rpcError(msg);
        if (err) throw err;
        return msg.result;
      }
      throw new Error(`${where} closed the stream for ${method} without a response`);
    },
    async *stream(method, params, { signal, ...opts } = {}) {
      const abort = new AbortController();
      const stop = () => abort.abort();
      signal?.addEventListener('abort', stop, { once: true });
      try {
        yield* messages(await post(method, params, { ...opts, signal: abort.signal }));
      } catch (err) {
        if (!abort.signal.aborted) throw err;
      } finally {
        abort.abort();
        signal?.removeEventListener('abort', stop);
      }
    },
    close() {},
  };
}

function stdioTransport(cfg) {
  const child = shell(cfg.command, {
    cwd: cfg.cwd,
    env: { ...process.env, ...(cfg.env ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const where = `"${cfg.command}"`;
  const pending = new Map(); // id → { resolve, reject } or a channel for streams
  let nextId = 1;
  let closed = null;
  let stderr = '';
  child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-500)));

  const shutdown = (err) => {
    if (closed) return;
    closed = err;
    for (const p of pending.values()) p.fail(err);
    pending.clear();
  };
  child.on('error', shutdown);
  child.on('close', (code) => shutdown(new Error(`${where} exited ${code}${stderr ? `: ${stderr.trim()}` : ''}`)));
  child.stdin.on('error', () => {});

  createInterface({ input: child.stdout }).on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const owner = msg.method ? msg.params?._meta?.[SUBSCRIPTION_ID] : msg.id;
    pending.get(owner)?.deliver(msg);
  });

  const write = (msg) => {
    if (closed) throw closed;
    child.stdin.write(`${JSON.stringify(msg)}\n`);
  };
  let legacy = false;
  const dress = (params) => (legacy ? params ?? {} : withMeta(params));

  return {
    where,
    get legacy() { return legacy; },
    open() {
      const slow = new Promise((_, no) => setTimeout(no, 10_000, new Error('no answer to server/discover')).unref()); // some older servers say nothing
      return meet(() => Promise.race([this.request('server/discover'), slow]), async () => {
        legacy = true;
        const { capabilities } = await this.request('initialize', greeting, { signal: AbortSignal.timeout(120_000) }); // `npx` may be downloading it
        write({ jsonrpc: '2.0', method: 'notifications/initialized' });
        return { capabilities: capabilities ?? {} };
      });
    },
    async request(method, params, { signal } = {}) {
      const id = nextId++;
      let giveUp;
      try {
        return await new Promise((resolve, reject) => {
          giveUp = () => {
            reject(signal.reason?.name === 'TimeoutError' ? new Error(`${where} did not answer ${method} in time`) : signal.reason);
            if (!closed) write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } });
          };
          pending.set(id, {
            deliver: (msg) => {
              if (msg.method) return;
              const err = rpcError(msg);
              err ? reject(err) : resolve(msg.result);
            },
            fail: reject,
          });
          write({ jsonrpc: '2.0', id, method, params: dress(params) });
          if (signal?.aborted) giveUp();
          signal?.addEventListener('abort', giveUp, { once: true });
        });
      } finally {
        pending.delete(id);
        signal?.removeEventListener('abort', giveUp);
      }
    },
    async *stream(method, params, { signal } = {}) {
      const id = nextId++;
      const ch = channel(signal);
      pending.set(id, { deliver: (msg) => ch.push(msg), fail: (err) => ch.close(err) });
      let done = false;
      try {
        write({ jsonrpc: '2.0', id, method, params: dress(params) });
        for await (const msg of ch) {
          yield msg;
          if (!msg.method && msg.id === id) return void (done = true);
        }
      } finally {
        pending.delete(id);
        if (!done && !closed) write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } });
      }
    },
    close() {
      child.stdin.end();
      const t = setTimeout(() => child.kill('SIGTERM'), 2000);
      t.unref?.();
    },
  };
}
