/**
 * Subscribe to an MCP server's events (the `io.modelcontextprotocol/events`
 * extension, SEP-3415) and turn each occurrence into a fourtheye event.
 *
 *   { "type": "mcp-events", "url": "https://example.com/mcp", "event": "email.received",
 *     "arguments": { "from": "*@acme.com" } }
 *   { "type": "mcp-events", "command": "npx -y some-mcp-server", "event": "clock-tick", "mode": "poll" }
 *
 * `url` (Streamable HTTP, with optional `headers` or `bearerEnv`) or `command`
 * (stdio). `mode` is "push" or "poll"; by default push when the event type
 * offers it, else poll. Optional: `maxAgeMs` bounds replay after downtime,
 * `heartbeatMs` suggests a push heartbeat, `minPoll` floors the server's
 * `nextPollMs` (default 1s), `maxEvents` caps one poll.
 *
 * The cursor is saved per (event, arguments), so a restart resumes where it
 * stopped and the server replays what was missed. Each event's key is its
 * `eventId` within the subscription, so a replayed occurrence acts once.
 * The signal's `type` is the event name and `data` the occurrence
 * (`eventId`, `name`, `timestamp`, `data`). When the server reports that
 * events were skipped (`truncated`), a signal of type `gap` says so, so the
 * agent knows to re-read the state it cares about.
 */
import { createHash } from 'node:crypto';
import { connect, EVENTS_EXTENSION, headerValue, McpError } from '../mcp-client.js';
import { ms, sleep } from '../util.js';

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** Canonical JSON: keys sorted, so equal arguments always hash the same. */
const canonical = (v) =>
  Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v);

/**
 * `Mcp-Param-*` headers for the arguments, from the event type's `x-mcp-header`
 * annotations. Throws on an annotation the transport forbids, since the
 * spec has clients refuse such an event type.
 */
export function paramHeaders(inputSchema, args = {}) {
  const headers = {};
  const names = new Set();
  const walk = (schema, value, path) => {
    for (const [key, prop] of Object.entries(schema?.properties ?? {})) {
      const where = [...path, key].join('.');
      if (prop?.['x-mcp-header'] !== undefined) {
        const name = prop['x-mcp-header'];
        if (typeof name !== 'string' || !TOKEN.test(name)) throw new Error(`x-mcp-header on ${where} is not a valid header name`);
        if (names.has(name.toLowerCase())) throw new Error(`x-mcp-header "${name}" is used twice`);
        if (!['string', 'integer', 'boolean'].includes(prop.type)) throw new Error(`x-mcp-header on ${where} needs a string, integer or boolean`);
        names.add(name.toLowerCase());
        const v = value?.[key];
        if (v !== undefined && v !== null) headers[`mcp-param-${name.toLowerCase()}`] = headerValue(v);
      }
      if (prop?.properties) walk(prop, value?.[key], [...path, key]);
    }
  };
  walk(inputSchema, args, []);
  return headers;
}

async function eventType(mcp, name) {
  let cursor;
  do {
    const page = await mcp.request('events/list', cursor ? { cursor } : {});
    const found = (page.events ?? []).find((e) => e.name === name);
    if (found) return found;
    cursor = page.nextCursor;
  } while (cursor);
  throw new Error(`${mcp.where} has no event type "${name}"`);
}

export default async function* mcpEvents(cfg, ctx) {
  if (!cfg.event) throw new Error('mcp-events needs `event`: the event type to subscribe to');
  const headers = { ...(cfg.headers ?? {}) };
  if (cfg.bearerEnv) {
    const token = process.env[cfg.bearerEnv];
    if (!token) throw new Error(`$${cfg.bearerEnv} is not set`);
    headers.authorization = `Bearer ${token}`;
  }
  const mcp = connect({ ...cfg, headers });
  try {
    const discover = await mcp.request('server/discover');
    if (!discover?.capabilities?.extensions?.[EVENTS_EXTENSION]) {
      throw new Error(`${mcp.where} does not offer MCP Events (${EVENTS_EXTENSION})`);
    }
    const type = await eventType(mcp, cfg.event);
    const offered = type.delivery ?? [];
    const mode = cfg.mode ?? (offered.includes('push') ? 'push' : 'poll');
    if (!['push', 'poll'].includes(mode)) throw new Error(`mode "${mode}" is not supported here (use push or poll)`);
    if (!offered.includes(mode)) throw new Error(`"${cfg.event}" offers ${offered.join(', ') || 'no delivery modes'}, not ${mode}`);

    const args = cfg.arguments ?? {};
    const sub = createHash('sha256').update(`${cfg.event}\n${canonical(args)}`).digest('hex').slice(0, 12);
    if (ctx.cursor.subscription !== sub) Object.assign(ctx.cursor, { subscription: sub, position: null });
    const s = {
      mcp, ctx, sub,
      params: { name: cfg.event, arguments: args, ...(cfg.maxAgeMs !== undefined && { maxAgeMs: cfg.maxAgeMs }) },
      headers: paramHeaders(type.inputSchema, args),
      cfg,
    };
    ctx.ok();
    yield* mode === 'push' ? push(s) : poll(s);
  } finally {
    mcp.close();
  }
}

/** A signal for one occurrence, keyed by its eventId within this subscription. */
function occurrence(s, { _meta, ...occ }) {
  if (occ.timestamp) s.ctx.cursor.lastTimestamp = occ.timestamp;
  return { key: `${s.sub}:${occ.eventId}`, type: occ.name, data: occ };
}

/**
 * A gap only matters when we resumed from a position; from "now" nothing was owed.
 * `after` is the timestamp of the last occurrence before it, so the agent can read
 * history for the missing span: current state cannot show what started and ended in it.
 */
function gap(s, resumedFrom, cursor) {
  const after = s.ctx.cursor.lastTimestamp ?? null;
  s.ctx.log(`${s.params.name}: the server skipped events after ${resumedFrom}${after ? ` (${after})` : ''}; resuming at ${cursor}`);
  return { key: `${s.sub}:gap:${resumedFrom}`, type: 'gap', data: { gap: true, name: s.params.name, from: resumedFrom, after, until: new Date().toISOString(), cursor } };
}

async function* poll(s) {
  const floor = ms(s.cfg.minPoll ?? 1000);
  while (!s.ctx.signal.aborted) {
    const from = s.ctx.cursor.position ?? null;
    const res = await s.mcp.request(
      'events/poll',
      { ...s.params, cursor: from, ...(s.cfg.maxEvents && { maxEvents: s.cfg.maxEvents }) },
      { headers: s.headers, signal: s.ctx.signal },
    );
    s.ctx.ok();
    if (res.truncated && from !== null) yield gap(s, from, res.cursor ?? null);
    for (const occ of res.events ?? []) yield occurrence(s, occ);
    s.ctx.cursor.position = res.cursor ?? null;
    if (!res.hasMore) await sleep(Math.max(floor, res.nextPollMs ?? floor), s.ctx.signal);
  }
}

async function* push(s) {
  while (!s.ctx.signal.aborted) {
    const live = new AbortController();
    const stop = () => live.abort();
    s.ctx.signal.addEventListener('abort', stop, { once: true });
    let deadline;
    const alive = (heartbeatMs) => {
      clearTimeout(deadline);
      if (heartbeatMs) deadline = setTimeout(() => live.abort(), heartbeatMs * 3);
    };
    let heartbeatMs = 0;
    try {
      const from = s.ctx.cursor.position ?? null;
      const stream = s.mcp.stream(
        'events/stream',
        { ...s.params, cursor: from, ...(s.cfg.heartbeatMs && { heartbeatMs: s.cfg.heartbeatMs }) },
        { headers: s.headers, signal: live.signal },
      );
      for await (const msg of stream) {
        alive(heartbeatMs);
        if (!msg.method) {
          if (msg.error) throw new McpError(msg.error);
          break; // the server closed the stream: reconnect from the cursor
        }
        const p = msg.params ?? {};
        switch (msg.method) {
          case 'notifications/events/active':
            heartbeatMs = p.heartbeatMs ?? heartbeatMs;
            alive(heartbeatMs);
            s.ctx.ok();
            if (p.truncated && s.ctx.cursor.position != null) yield gap(s, s.ctx.cursor.position, p.cursor ?? null);
            s.ctx.cursor.position = p.cursor ?? null;
            break;
          case 'notifications/events/event':
            yield occurrence(s, p);
            s.ctx.cursor.position = p.cursor ?? null;
            break;
          case 'notifications/events/heartbeat':
            s.ctx.cursor.position = p.cursor ?? null;
            break;
          case 'notifications/events/error':
            s.ctx.log(`${s.params.name}: ${p.error?.message ?? 'error'} ${JSON.stringify(p.error?.data ?? {})}`);
            break;
          case 'notifications/events/terminated': {
            // The subscription no longer exists. Resubscribing would retry a revoked grant,
            // so stay failed (the listener alerts) until the listener is restarted.
            const err = new McpError(p.error ?? { code: -32603, message: 'terminated' });
            s.ctx.fail(new Error(`${s.params.name}: the server ended the subscription: ${err.message}`));
            await new Promise((r) => s.ctx.signal.aborted ? r() : s.ctx.signal.addEventListener('abort', r, { once: true }));
            return;
          }
        }
      }
    } finally {
      clearTimeout(deadline);
      live.abort();
      s.ctx.signal.removeEventListener('abort', stop);
    }
    if (!s.ctx.signal.aborted) await sleep(250 + Math.random() * 1000, s.ctx.signal);
  }
}
