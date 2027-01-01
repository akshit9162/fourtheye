/**
 * Subscribe to an MCP server's events (the `io.modelcontextprotocol/events`
 * extension, SEP-3415) and turn each occurrence into a fourtheye event.
 *
 *   { "type": "mcp-events", "url": "https://example.com/mcp", "event": "email.received",
 *     "arguments": { "from": "*@acme.com" } }
 *   { "type": "mcp-events", "command": "npx -y some-mcp-server", "event": "clock-tick", "mode": "poll" }
 *
 * `url` (Streamable HTTP, with optional `headers` or `bearerEnv`) or `command`
 * (stdio). `mode` is "push", "poll" or "webhook"; by default push when the
 * event type offers it, else poll. Optional: `maxAgeMs` bounds replay after
 * downtime, `heartbeatMs` suggests a push heartbeat, `minPoll` floors the
 * server's `nextPollMs` (default 1s), `maxEvents` caps one poll.
 *
 * Webhook mode needs the daemon (`fourtheye run`) and a public https URL that
 * reaches its `POST /hooks/<listener id>`, such as a tunnel: `callbackUrl`, or
 * `FOURTHEYE_PUBLIC_URL` with the path added. The source keeps one signing
 * secret in its saved cursor, checks every delivery's Standard Webhooks signature,
 * answers the server's verification challenge, and renews the subscription
 * before its `refreshBefore`. `ttlMs` suggests its lifetime (default 1h).
 *
 * The cursor is saved per (event, arguments), so a restart resumes where it
 * stopped and the server replays what was missed. Each event's key is its
 * `eventId` within the subscription, so a replayed occurrence acts once.
 * The signal's `type` is the event name and `data` the occurrence
 * (`eventId`, `name`, `timestamp`, `data`). When the server reports that
 * events were skipped (`truncated`), a signal of type `gap` says so, so the
 * agent knows to re-read the state it cares about.
 *
 * After a start, a webhook subscription is made anew from the saved cursor: a server
 * that kept it alive gives up on a delivery after a few tries, and doesn't say so.
 * It is ended when the listener is removed or listens for something else.
 */
import { createHash } from 'node:crypto';
import { connect, EVENTS_EXTENSION, headerValue, McpError } from '../mcp-client.js';
import { newSecret, receiver } from '../standard-webhooks.js';
import { canonical, ms, sleep } from '../util.js';

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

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
    const { capabilities } = await mcp.open();
    // Servers written to OpenAI's guide for ChatGPT announce events outside `extensions`.
    const settings = capabilities?.extensions?.[EVENTS_EXTENSION] ?? capabilities?.events;
    if (!settings) {
      throw new Error(`${mcp.where} does not offer MCP Events (${EVENTS_EXTENSION})`);
    }
    const type = await eventType(mcp, cfg.event);
    const offered = type.delivery ?? [];
    // With no mode, a listener given a callbackUrl wants webhook, as SEP-3415's client
    // order prefers webhook over push when one is configured. `fourtheye try` has no
    // receiver (no ctx.serve), so there it keeps push or poll.
    const hooked = cfg.callbackUrl && ctx.serve && offered.includes('webhook');
    const mode = cfg.mode ?? (hooked ? 'webhook' : offered.includes('push') ? 'push' : 'poll');
    if (!['push', 'poll', 'webhook'].includes(mode)) throw new Error(`mode "${mode}" is not supported (use push, poll or webhook)`);
    if (!offered.includes(mode)) throw new Error(`"${cfg.event}" offers ${offered.join(', ') || 'no delivery modes'}, not ${mode}`);

    const args = cfg.arguments ?? {};
    const sub = createHash('sha256').update(`${cfg.event}\n${canonical(args)}`).digest('hex').slice(0, 12);
    const moved = ctx.cursor.server !== undefined && ctx.cursor.server !== mcp.where;
    const { hook } = ctx.cursor;
    if (hook && (moved || mode !== 'webhook' || ctx.cursor.subscription !== sub)) {
      delete ctx.cursor.hook;
      if (!moved) await unsubscribe(mcp, hook); // this server's credentials are not for the other one
    }
    if (moved || ctx.cursor.subscription !== sub) Object.assign(ctx.cursor, { subscription: sub, position: null });
    ctx.cursor.server = mcp.where;
    const s = {
      mcp, ctx, sub,
      params: { name: cfg.event, arguments: args, ...(cfg.maxAgeMs !== undefined && { maxAgeMs: cfg.maxAgeMs }) },
      headers: paramHeaders(type.inputSchema, args),
      cfg,
    };
    ctx.ok();
    const listening = new AbortController();
    if (settings.listChanged === true) watchList(s, mode, listening.signal);
    try {
      yield* { push, poll, webhook }[mode](s);
    } catch (err) {
      // The saved position belongs to the old form of the event type. Start from now, and say so.
      if (err instanceof McpError && schemaChanged(err) && ctx.cursor.position != null) {
        yield gap(s, ctx.cursor.position, null);
        ctx.cursor.position = null;
      }
      throw err;
    } finally {
      listening.abort();
    }
  } finally {
    mcp.close();
  }
}

/**
 * A server that declared `listChanged` sends `notifications/events/list_changed` on a
 * `subscriptions/listen` stream we opt in to. On each one, read the event type again and
 * take the `Mcp-Param-*` headers its current `inputSchema` calls for. If the type is gone
 * or no longer offers our mode, the next request fails and the listener restarts and alerts.
 */
async function watchList(s, mode, signal) {
  try {
    const stream = s.mcp.stream('subscriptions/listen', { notifications: { eventsListChanged: true } }, { signal });
    for await (const msg of stream) {
      if (msg.method !== 'notifications/events/list_changed') continue;
      try {
        const type = await eventType(s.mcp, s.params.name);
        s.headers = paramHeaders(type.inputSchema, s.params.arguments);
        if (!(type.delivery ?? []).includes(mode)) s.ctx.log(`${s.params.name}: the server no longer offers ${mode}`);
      } catch (err) {
        s.ctx.log(`${s.params.name}: event types changed: ${err.message}`);
      }
    }
  } catch (err) {
    if (!signal.aborted) s.ctx.log(`${s.params.name}: list changes unavailable: ${err.message}`);
  }
}

const schemaChanged = ({ code, data }) => code === -32026 && data?.reason === 'schema_changed';

/**
 * The server ended the subscription. When the event type was changed or removed, start over: that reads
 * the list again and subscribes to what is there now. Anything else, such as a revoked grant, would be
 * refused again, so stay failed (the listener alerts) until the listener is restarted.
 */
async function ended(s, error = { code: -32603, message: 'terminated' }) {
  const why = `${s.params.name}: the server ended the subscription: ${new McpError(error).message}`;
  if (error.code === -32023 || schemaChanged(error)) throw new Error(`${why}; reading its events again`);
  s.ctx.fail(new Error(why));
  await untilAborted(s.ctx.signal);
}

/** End a webhook subscription. One the server no longer has is as good as ended; otherwise its TTL does it. */
async function unsubscribe(mcp, { name, arguments: args, url, headers }) {
  await mcp.request('events/unsubscribe', { name, arguments: args, delivery: { mode: 'webhook', url } }, { headers, signal: AbortSignal.timeout(5000) }).catch(() => {});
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
  return { gap: true, key: `${s.sub}:gap:${resumedFrom}`, type: 'gap', data: { gap: true, name: s.params.name, from: resumedFrom, after, until: new Date().toISOString(), cursor } };
}

async function* poll(s) {
  s.ctx.asks?.('answer');
  const floor = ms(s.cfg.minPoll ?? 1000);
  while (!s.ctx.signal.aborted) {
    const from = s.ctx.cursor.position ?? null;
    const res = await s.mcp.request(
      'events/poll',
      { ...s.params, cursor: from, ...(s.cfg.maxEvents && { maxEvents: s.cfg.maxEvents }) },
      { headers: s.headers, signal: s.ctx.signal },
    );
    s.ctx.ok({ asked: false });
    if (res.truncated && from !== null) yield gap(s, from, res.cursor ?? null);
    for (const occ of res.events ?? []) yield occurrence(s, occ);
    s.ctx.cursor.position = res.cursor ?? null;
    if (res.hasMore) continue;
    s.ctx.ok({ asked: true }); // only now has it told everything
    const wait = Math.max(floor, res.nextPollMs ?? floor);
    await (s.ctx.rest ? s.ctx.rest(wait) : sleep(wait, s.ctx.signal));
  }
}

async function* push(s) {
  while (!s.ctx.signal.aborted) {
    const live = new AbortController();
    const stop = () => live.abort();
    s.ctx.signal.addEventListener('abort', stop, { once: true });
    let asked = false;
    s.ctx.onNudge?.(() => {
      if (s.ctx.cursor.position == null) return; // with no place to resume from, what came meanwhile would be lost
      asked = true;
      stop();
    });
    let deadline;
    const alive = (heartbeatMs) => {
      clearTimeout(deadline);
      if (heartbeatMs) deadline = setTimeout(() => live.abort(), heartbeatMs * 3);
    };
    // Announced by `active`, or else learned from the gap between heartbeats: the
    // spec lets a server omit it, and a stream that heartbeats and then goes silent
    // must still be noticed and reconnected from the last cursor.
    let heartbeatMs = 0;
    let announced = false;
    let lastBeat = 0;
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
            if (p.heartbeatMs) { heartbeatMs = p.heartbeatMs; announced = true; }
            alive(heartbeatMs);
            if (p.cursor != null) s.ctx.asks?.('replay');
            s.ctx.ok({ asked: true, resumed: s.ctx.cursor.position != null && !p.truncated });
            if (p.truncated && s.ctx.cursor.position != null) yield gap(s, s.ctx.cursor.position, p.cursor ?? null);
            s.ctx.cursor.position = p.cursor ?? null;
            break;
          case 'notifications/events/event':
            yield occurrence(s, p);
            s.ctx.cursor.position = p.cursor ?? null;
            break;
          case 'notifications/events/heartbeat': {
            s.ctx.cursor.position = p.cursor ?? null;
            const now = Date.now();
            if (!announced && lastBeat) {
              heartbeatMs = Math.max(heartbeatMs, now - lastBeat);
              alive(heartbeatMs);
            }
            lastBeat = now;
            break;
          }
          case 'notifications/events/error':
            s.ctx.log(`${s.params.name}: ${p.error?.message ?? 'error'} ${JSON.stringify(p.error?.data ?? {})}`);
            break;
          case 'notifications/events/terminated':
            return await ended(s, p.error);
        }
      }
    } finally {
      clearTimeout(deadline);
      live.abort();
      s.ctx.signal.removeEventListener('abort', stop);
    }
    if (!s.ctx.signal.aborted && !asked) await sleep(250 + Math.random() * 1000, s.ctx.signal);
  }
}

const untilAborted = (signal) => new Promise((r) => signal.aborted ? r() : signal.addEventListener('abort', r, { once: true }));

/**
 * Webhook delivery: subscribe with a callback URL and a secret of our own, take
 * signed POSTs through the daemon (`ctx.serve`), and refresh before the grant ends.
 * A POST gets its 2xx only once the listener has handled the event, so a lost
 * event is retried by the server; slower than ~4s gets a 503 and a retry, which
 * the event key then dedupes. A restart leaves the subscription alone, so the server
 * keeps retrying meanwhile.
 */
async function* webhook(s) {
  const { ctx, cfg } = s;
  const base = process.env.FOURTHEYE_PUBLIC_URL?.replace(/\/+$/, '');
  let url = cfg.callbackUrl ?? (base && `${base}/hooks/${ctx.listenerId}`);
  if (!url) throw new Error('webhook mode needs `callbackUrl` (or FOURTHEYE_PUBLIC_URL): a public https URL that reaches this daemon\'s /hooks/<listener id>');
  if (!ctx.serve) throw new Error('webhook mode needs the daemon (fourtheye run)');
  if (ctx.index > 0) { // its own address, as each subscription should have
    const own = new URL(url);
    own.searchParams.set('sub', s.sub);
    url = own.href;
  }
  const hook = { name: s.params.name, arguments: s.params.arguments, url, headers: s.headers };
  if (ctx.cursor.hook && (ctx.cursor.position != null || ctx.cursor.hook.url !== url)) await unsubscribe(s.mcp, ctx.cursor.hook);
  // The secret outlives a restart: a server signs each retry with the secret it had when it
  // queued the delivery, so a new secret would refuse what was sent while we were down.
  if (!ctx.cursor.secret) {
    ctx.cursor.secret = newSecret();
    ctx.save();
  }
  const secrets = [ctx.cursor.secret];
  let wake = () => {};
  const { handle, queue } = receiver(secrets, { onQueued: () => wake() });
  const stopServing = ctx.serve(handle);

  const ttlMs = cfg.ttlMs === undefined ? 3_600_000 : cfg.ttlMs;
  let refreshAt = 0;
  // The subscribe call runs beside the queue, not before it: a server may replay
  // missed events (and must verify the endpoint) before it answers.
  let refresh = null;
  const subscribe = () => {
    const from = ctx.cursor.position ?? null;
    const call = s.mcp.request(
      'events/subscribe',
      { ...s.params, delivery: { mode: 'webhook', url, secret: secrets[0] }, cursor: from, ttlMs },
      { headers: s.headers, signal: ctx.signal },
    );
    const r = { from, settled: false };
    r.done = call.then((res) => { r.res = res; }, (err) => { r.err = err; }).finally(() => { r.settled = true; wake(); });
    return r;
  };
  ctx.onNudge?.(() => { refreshAt = 0; wake(); });
  try {
    while (!ctx.signal.aborted) {
      if (ctx.cursor.position != null) ctx.asks?.('replay'); // subscribing again resends what came after it
      if (!refresh && Date.now() >= refreshAt) refresh = subscribe();
      if (!queue.length && !refresh?.settled) {
        await new Promise((r) => {
          const t = refresh ? null : setTimeout(r, Math.max(0, refreshAt - Date.now()));
          wake = () => { clearTimeout(t); r(); };
          ctx.signal.addEventListener('abort', wake, { once: true });
        });
        ctx.signal.removeEventListener('abort', wake);
        wake = () => {};
      }
      while (queue.length) {
        const { msg, done } = queue.shift();
        if (msg?.type === 'gap') {
          yield gap(s, ctx.cursor.position ?? null, msg.cursor ?? null);
          ctx.cursor.position = msg.cursor ?? null;
        } else if (msg?.type === 'terminated') {
          done();
          return await ended(s, msg.error);
        } else if (msg && !msg.type) {
          // Saved before the hand-off: a stop while the listener runs must not resume from the old
          // position. The 2xx still waits for the listener, so the server retries a lost event.
          if ('cursor' in msg) ctx.cursor.position = msg.cursor ?? null;
          yield occurrence(s, msg);
        }
        ctx.save(); // what the answer promises is on disk
        done();
      }
      if (refresh?.settled) {
        const { res, err, from } = refresh;
        refresh = null;
        if (err) throw err;
        ctx.cursor.hook = hook;
        ctx.ok({ asked: true, resumed: from !== null && !res.truncated });
        if (res.truncated && from !== null) yield gap(s, from, res.cursor ?? null);
        if ('cursor' in res) ctx.cursor.position = res.cursor ?? null;
        const status = res.deliveryStatus;
        if (status && (status.lastError || status.active === false)) {
          ctx.log(`${s.params.name}: delivery ${status.active === false ? 'was suspended' : 'had errors'} (${status.lastError ?? 'unknown'}); the refresh resumed it`);
        }
        // Renew at 80% of the grant; with no expiry, check in hourly for the cursor and delivery status.
        const left = res.refreshBefore == null ? 3_600_000 / 0.8 : Date.parse(res.refreshBefore) - Date.now();
        refreshAt = Date.now() + Math.max(1000, left * 0.8);
      }
    }
  } finally {
    stopServing();
    for (const { done } of queue.splice(0)) done(false); // not handled: the server sends them again
    if (ctx.leaving?.()) await unsubscribe(s.mcp, hook);
  }
}
