/**
 * A small MCP server that speaks the Events extension (poll and push), for tests.
 * One event type, "order.created", with a `region` argument routed as a header.
 * Occurrences are kept in a log; a cursor is "o:<index of the next one>".
 * Tests start it in-process over HTTP (`startHttp`), or as a child process
 * over stdio (`node test/events-server.js`, emitting every EMIT_EVERY_MS).
 */
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';

const EXT = 'io.modelcontextprotocol/events';
const SUB = 'io.modelcontextprotocol/subscriptionId';

export function eventsServer({ retain = Infinity, heartbeatMs = 200, events = true } = {}) {
  const log = []; // { eventId, name, timestamp, data, region }
  let dropped = 0; // occurrences no longer replayable
  const streams = new Set();
  const seen = []; // every request, with its HTTP headers when there are any

  const cursorOf = (i) => `o:${i}`;
  const parse = (c) => {
    const m = /^o:(\d+)$/.exec(c ?? '');
    if (!m) throw rpc(-32602, `Invalid cursor: ${c}`);
    return Number(m[1]);
  };
  const rpc = (code, message, data) => Object.assign(new Error(message), { rpcError: { code, message, ...(data && { data }) } });

  function start(params) {
    if (params.name !== 'order.created') throw rpc(-32023, `Unknown event: ${params.name}`);
    if (params.cursor === null || params.cursor === undefined) return { at: log.length, truncated: false };
    const want = parse(params.cursor);
    if (want > log.length) throw rpc(-32602, `Invalid cursor: ${params.cursor}`);
    return { at: Math.max(want, dropped), truncated: want < dropped };
  }
  const matching = (params, from) =>
    log.slice(from).filter((o) => !params.arguments?.region || o.region === params.arguments.region);
  const occurrence = (o, i) => ({ eventId: o.eventId, name: o.name, timestamp: o.timestamp, data: o.data, cursor: cursorOf(i + 1) });

  const methods = {
    'server/discover': () => ({
      resultType: 'complete',
      supportedVersions: ['2026-07-28'],
      capabilities: events ? { extensions: { [EXT]: {} } } : { tools: {} },
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'test-events', version: '0.0.0' } },
    }),
    'events/list': () => ({
      resultType: 'complete',
      events: [{
        name: 'order.created',
        description: 'A new order',
        delivery: ['poll', 'push'],
        inputSchema: { type: 'object', properties: { region: { type: 'string', 'x-mcp-header': 'Region' } } },
        payloadSchema: { type: 'object' },
      }],
    }),
    'events/poll': (params) => {
      const { at, truncated } = start(params);
      const max = params.maxEvents ?? 100;
      const out = [];
      let i = at;
      for (; i < log.length && out.length < max; i++) {
        if (!params.arguments?.region || log[i].region === params.arguments.region) out.push(occurrence(log[i], i));
      }
      return { resultType: 'complete', events: out, cursor: cursorOf(i), truncated, hasMore: i < log.length, nextPollMs: 0 };
    },
  };

  function emit(data, region = 'eu') {
    const i = log.length;
    const o = { eventId: `evt-${i}`, name: 'order.created', timestamp: new Date().toISOString(), data, region };
    log.push(o);
    if (log.length - dropped > retain) dropped = log.length - retain;
    for (const s of streams) s.offer(o, i);
  }

  /** Open a push subscription; `send` writes one JSON-RPC message. Returns a closer. */
  function stream(id, params, send) {
    const { at, truncated } = start(params);
    const meta = { [SUB]: id };
    const note = (method, p) => send({ jsonrpc: '2.0', method, params: { ...p, _meta: meta } });
    const s = {
      offer(o, i) {
        if (!params.arguments?.region || o.region === params.arguments.region) note('notifications/events/event', occurrence(o, i));
      },
    };
    s.terminate = (error) => { note('notifications/events/terminated', { error }); s.close?.(); };
    note('notifications/events/active', { cursor: cursorOf(at), truncated, heartbeatMs });
    log.slice(at).forEach((o, k) => s.offer(o, at + k));
    streams.add(s);
    s.beat = setInterval(() => note('notifications/events/heartbeat', { cursor: cursorOf(log.length) }), heartbeatMs);
    return () => { clearInterval(s.beat); streams.delete(s); };
  }

  function answer(msg) {
    const fn = methods[msg.method];
    if (!fn) return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } };
    try {
      return { jsonrpc: '2.0', id: msg.id, result: fn(msg.params ?? {}) };
    } catch (err) {
      if (!err.rpcError) throw err;
      return { jsonrpc: '2.0', id: msg.id, error: err.rpcError };
    }
  }

  async function startHttp() {
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const c of req) body += c;
      const msg = JSON.parse(body);
      seen.push({ method: msg.method, params: msg.params, headers: req.headers });
      if (msg.method === 'events/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        let close;
        try {
          close = stream(msg.id, msg.params, (m) => res.write(`data: ${JSON.stringify(m)}\n\n`));
        } catch (err) {
          if (!err.rpcError) throw err;
          res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: err.rpcError })}\n\n`);
          return;
        }
        req.on('close', close);
        for (const st of streams) st.close ??= () => { close(); res.end(); };
        server.closers.add(() => { close(); res.end(); });
        return;
      }
      const out = answer(msg);
      res.writeHead(out.error?.code === -32601 ? 404 : out.error ? 400 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
    server.closers = new Set();
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return {
      url: `http://127.0.0.1:${server.address().port}/mcp`,
      /** End every open push stream, as a server restart would. */
      dropStreams: () => { for (const c of server.closers) c(); server.closers.clear(); },
      close: () => { for (const c of server.closers) c(); server.closeAllConnections(); server.close(); },
    };
  }

  function serveStdio(input = process.stdin, output = process.stdout) {
    const send = (m) => output.write(`${JSON.stringify(m)}\n`);
    const open = new Map();
    createInterface({ input }).on('line', (line) => {
      if (line.startsWith('#emit ')) return emit(JSON.parse(line.slice(6)));
      const msg = JSON.parse(line);
      seen.push({ method: msg.method, params: msg.params });
      if (msg.method === 'notifications/cancelled') return open.get(msg.params.requestId)?.();
      if (msg.method === 'events/stream') {
        try { open.set(msg.id, stream(msg.id, msg.params, send)); } catch (err) { send({ jsonrpc: '2.0', id: msg.id, error: err.rpcError }); }
        return;
      }
      send(answer(msg));
    }).on('close', () => { for (const c of open.values()) c(); process.exit(0); });
  }

  /** Open streams stay open but go silent: no heartbeats, no events, like a hung proxy. */
  function hang() {
    for (const st of streams) { clearInterval(st.beat); st.offer = () => {}; }
    streams.clear();
  }

  /** End every push subscription, as on revoked access. */
  function terminate(error = { code: -32024, message: 'Forbidden', data: { reason: 'Access revoked' } }) {
    for (const st of streams) st.terminate?.(error);
  }

  return { emit, hang, seen, startHttp, serveStdio, terminate };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const server = eventsServer();
  server.serveStdio();
  // Emit on a timer when asked, so a stdio test needs no side channel.
  const every = Number(process.env.EMIT_EVERY_MS ?? 0);
  let n = 0;
  if (every) setInterval(() => server.emit({ order: ++n }), every);
}
