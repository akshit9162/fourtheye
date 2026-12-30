/**
 * A minimal MCP client for protocol 2026-07-28, over Streamable HTTP or stdio.
 * Stateless per the spec: every request carries its protocol version and
 * capabilities in `_meta`, and on HTTP the routing headers that mirror them.
 *
 *   const mcp = connect({ url: 'https://example.com/mcp', headers: { authorization: 'Bearer …' } });
 *   const mcp = connect({ command: 'node server.js' });
 *   await mcp.request('server/discover');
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
import { sseFrames } from './sources/sse.js';
import { shell } from './util.js';

export const PROTOCOL_VERSION = '2026-07-28';
export const EVENTS_EXTENSION = 'io.modelcontextprotocol/events';
export const SUBSCRIPTION_ID = 'io.modelcontextprotocol/subscriptionId';
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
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

const rpcError = (msg) => (msg.error ? new McpError(msg.error) : null);

export function connect(cfg) {
  if (cfg.url) return httpTransport(cfg);
  if (cfg.command) return stdioTransport(cfg);
  throw new Error('an MCP server needs `url` (Streamable HTTP) or `command` (stdio)');
}

function httpTransport(cfg) {
  let nextId = 1;
  const where = cfg.url;

  async function post(method, params, { headers = {}, signal } = {}) {
    const id = nextId++;
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params: withMeta(params) });
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL_VERSION,
        'mcp-method': method,
        ...(NAMED_METHODS.has(method) && params?.name !== undefined && { 'mcp-name': headerValue(params.name) }),
        ...(cfg.headers ?? {}),
        ...headers,
      },
      body,
      signal,
    });
    const type = res.headers.get('content-type') ?? '';
    if (type.includes('text/event-stream') && res.body) return { id, res, sse: true };
    const text = await res.text();
    let msg;
    try { msg = JSON.parse(text); } catch {}
    if (typeof msg?.error?.code === 'number') throw new McpError(msg.error);
    if (!res.ok || !msg?.result) {
      const auth = res.status === 401 ? ' (the server wants a token: set `bearerEnv` or `headers`)' : '';
      throw new Error(`HTTP ${res.status} from ${where} for ${method}${auth}${text ? `: ${text.slice(0, 200)}` : ''}`);
    }
    return { id, msg };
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

  return {
    where,
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, {
          deliver: (msg) => {
            if (msg.method) return;
            pending.delete(id);
            const err = rpcError(msg);
            err ? reject(err) : resolve(msg.result);
          },
          fail: reject,
        });
        try { write({ jsonrpc: '2.0', id, method, params: withMeta(params) }); } catch (err) { pending.delete(id); reject(err); }
      });
    },
    async *stream(method, params, { signal } = {}) {
      const id = nextId++;
      const ch = channel(signal);
      pending.set(id, { deliver: (msg) => ch.push(msg), fail: (err) => ch.close(err) });
      let done = false;
      try {
        write({ jsonrpc: '2.0', id, method, params: withMeta(params) });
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
