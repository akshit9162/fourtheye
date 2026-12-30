/**
 * The server side of MCP Events (SEP-3415): each listener with an `event` action is an
 * event type, named after the listener, that any MCP client can poll or stream.
 * The daemon serves it at POST /mcp, with no tools there; `fourtheye mcp` relays it over stdio.
 */
import { headerValue, EVENTS_EXTENSION, PROTOCOL_VERSION, SUBSCRIPTION_ID } from './mcp-client.js';

const HEARTBEAT = { least: 1000, usual: 30_000, most: 60_000 };
const NEXT_POLL_MS = 5000;
const NAMED = new Set(['events/poll', 'events/stream', 'events/subscribe', 'events/unsubscribe']);
const PAYLOAD = {
  type: 'object',
  properties: {
    text: { type: 'string', description: "The listener's own summary, when it writes one" },
    source: { type: 'string', description: 'Where it was heard' },
    events: { type: 'array', description: 'What was heard: one entry, or several when the listener groups them' },
  },
  required: ['events'],
};

export const rpcError = (code, message, data) => Object.assign(new Error(message), { rpc: { code, message, ...(data && { data }) } });

/** Answers a request made for a protocol version this server doesn't speak. */
export function checkVersion(params) {
  const requested = params?._meta?.['io.modelcontextprotocol/protocolVersion'];
  if (requested !== PROTOCOL_VERSION) throw rpcError(-32022, 'Unsupported protocol version', { supported: [PROTOCOL_VERSION], requested: requested ?? null });
}

/** The payload an `event` action adds to its feed. */
export function occurrence(payload, id, text) {
  const source = payload.sourceName ?? payload.source;
  return {
    eventId: id,
    timestamp: payload.time ?? new Date().toISOString(),
    data: { ...(text && { text }), ...(source && { source }), events: payload.batch ? payload.batch.map((s) => s.data) : [payload.data] },
  };
}

export class EventServer {
  /** `types()` lists { name, description, feed }. */
  constructor(types, serverInfo) {
    this.types = types;
    this.serverInfo = serverInfo;
    this.watchers = new Set(); // called when the list may have changed
    this.listed = null;
  }

  /** Tell clients when the event types on offer are no longer the ones they saw. */
  changed() {
    const now = JSON.stringify(this.list());
    if (this.listed !== null && now !== this.listed) for (const fn of [...this.watchers]) fn();
    this.listed = now;
  }

  list() {
    return this.types().map(({ name, description }) => ({
      name, description, delivery: ['push', 'poll'], inputSchema: { type: 'object', properties: {}, additionalProperties: false }, payloadSchema: PAYLOAD,
    }));
  }

  find(name) {
    return this.types().find((t) => t.name === name);
  }

  begin({ name, arguments: args, cursor, maxAgeMs }) {
    const type = this.find(name);
    if (!type) throw rpcError(-32023, `No event called ${name}`, { kind: 'event' });
    if (args && Object.keys(args).length) throw rpcError(-32602, `${name} takes no arguments`);
    const start = type.feed.start(cursor, maxAgeMs);
    if (!start) throw rpcError(-32602, 'Invalid cursor');
    return { feed: type.feed, ...start };
  }

  answer(method, params = {}) {
    switch (method) {
      case 'server/discover':
        return {
          resultType: 'complete',
          supportedVersions: [PROTOCOL_VERSION],
          capabilities: { extensions: { [EVENTS_EXTENSION]: { listChanged: true } } },
          ttlMs: 0,
          cacheScope: 'private',
          _meta: { 'io.modelcontextprotocol/serverInfo': this.serverInfo },
        };
      case 'events/list':
        return { resultType: 'complete', events: this.list() };
      case 'events/poll': {
        const { feed, at, truncated } = this.begin(params);
        const events = feed.from(at, Math.max(1, params.maxEvents ?? 50));
        const next = at + events.length;
        return {
          resultType: 'complete',
          events: events.map((o) => ({ ...o, name: params.name })),
          cursor: feed.cursor(next),
          truncated,
          hasMore: next < feed.end,
          nextPollMs: NEXT_POLL_MS,
        };
      }
      case 'events/subscribe':
        throw rpcError(-32026, 'fourtheye offers push and poll, not webhook delivery', { feature: 'deliveryMode', value: 'webhook' });
      default:
        throw rpcError(-32601, `Method not found: ${method}`);
    }
  }

  /** Start a long-lived request. Throws before sending anything if it isn't valid. Returns what stops it. */
  open(id, method, params = {}, send, end = () => {}) {
    const meta = { _meta: { [SUBSCRIPTION_ID]: id } };
    const notice = (name, body) => send({ jsonrpc: '2.0', method: `notifications/${name}`, params: { ...body, ...meta } });
    if (method === 'subscriptions/listen') {
      const wants = params.notifications?.eventsListChanged === true;
      notice('subscriptions/acknowledged', { notifications: wants ? { eventsListChanged: true } : {} });
      const tell = () => notice('events/list_changed', {});
      if (wants) this.watchers.add(tell);
      return () => this.watchers.delete(tell);
    }
    let { feed, at, truncated } = this.begin(params);
    const { name } = params;
    const heartbeatMs = Math.min(HEARTBEAT.most, Math.max(HEARTBEAT.least, Number(params.heartbeatMs) || HEARTBEAT.usual));
    let beat;
    const deliver = () => {
      if (at < feed.first) { // it fell further behind than the feed keeps
        at = feed.first;
        notice('events/active', { cursor: feed.cursor(at), truncated: true, heartbeatMs });
      }
      for (const o of feed.from(at)) notice('events/event', { ...o, name, cursor: feed.cursor(++at) });
      beat.refresh();
    };
    const stop = () => {
      clearInterval(beat);
      feed.watchers.delete(deliver);
      this.watchers.delete(gone);
    };
    const gone = () => {
      if (this.find(name)) return;
      stop();
      notice('events/terminated', { error: { code: -32023, message: `No event called ${name}`, data: { kind: 'event' } } });
      send({ jsonrpc: '2.0', id, result: { resultType: 'complete', ...meta } });
      end();
    };
    beat = setInterval(() => notice('events/heartbeat', { cursor: feed.cursor(at) }), heartbeatMs);
    notice('events/active', { cursor: feed.cursor(at), truncated, heartbeatMs });
    feed.watchers.add(deliver);
    this.watchers.add(gone);
    deliver();
    return stop;
  }

  /** One POST of the Streamable HTTP transport. `msg` is its parsed body. */
  http(req, res, msg) {
    const reply = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body && JSON.stringify({ jsonrpc: '2.0', id: msg?.id ?? null, ...body }));
    };
    if (msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string') return reply(400, { error: { code: -32600, message: 'Invalid request' } });
    if (msg.id === undefined) return reply(202);
    try {
      checkVersion(msg.params);
      const want = { 'mcp-protocol-version': PROTOCOL_VERSION, 'mcp-method': msg.method, ...(NAMED.has(msg.method) && { 'mcp-name': headerValue(msg.params.name) }) };
      for (const [k, v] of Object.entries(want)) if (req.headers[k] !== v) throw rpcError(-32020, `Header mismatch: ${k}`);
      if (msg.method !== 'events/stream' && msg.method !== 'subscriptions/listen') return reply(200, { result: this.answer(msg.method, msg.params) });
      const send = (m) => {
        if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(`data: ${JSON.stringify(m)}\n\n`);
      };
      res.on('close', this.open(msg.id, msg.method, msg.params, send, () => res.end()));
    } catch (err) {
      if (!err.rpc) throw err;
      reply({ [-32020]: 400, [-32022]: 400, [-32601]: 404 }[err.rpc.code] ?? 200, { error: err.rpc });
    }
  }
}
