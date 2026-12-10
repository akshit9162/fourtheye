/**
 * Listen on a WebSocket (WSS). Each message is one event; JSON is parsed.
 *
 *   { "type": "websocket", "url": "wss://stream.example.com/feed",
 *     "send": [{ "op": "subscribe", "channel": "trades" }], "key": "id" }
 *
 * `send`: messages to send after connecting (subscriptions). A closed socket
 * ends the source, and the listener reconnects with backoff.
 */
import { channel } from '../channel.js';
import { get } from '../util.js';

export default async function* websocket(cfg, ctx) {
  const ch = channel(ctx.signal);
  const ws = new WebSocket(cfg.url, cfg.protocols);
  ws.addEventListener('open', () => {
    ctx.ok();
    for (const msg of cfg.send ?? []) ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
  });
  ws.addEventListener('message', (e) => {
    let data = e.data;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch {}
    }
    const key = cfg.key ? get(data, cfg.key) : undefined;
    ch.push({ key: key === undefined ? undefined : String(key), data });
  });
  ws.addEventListener('error', () => ch.close(new Error(`websocket error on ${cfg.url}`)));
  ws.addEventListener('close', (e) =>
    ch.close(ctx.signal.aborted ? undefined : new Error(`websocket closed (${e.code}) on ${cfg.url}`)),
  );
  ctx.signal.addEventListener('abort', () => ws.close(), { once: true });
  yield* ch;
}
