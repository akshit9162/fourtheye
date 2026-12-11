/**
 * Listen to a Server-Sent Events stream. Resumes with Last-Event-ID.
 *
 *   { "type": "sse", "url": "https://stream.wikimedia.org/v2/stream/recentchange" }
 */
import { get } from '../util.js';

/** Each complete SSE frame in a response body: `{ data, event, id }`, comments skipped. */
export async function* sseFrames(body) {
  const decoder = new TextDecoder();
  let buffer = '';
  let frame = { data: [] };
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      if (line === '') {
        if (frame.data.length) yield { data: frame.data.join('\n'), event: frame.event, id: frame.id };
        frame = { data: [] };
      } else if (!line.startsWith(':')) {
        const i = line.indexOf(':');
        const field = i < 0 ? line : line.slice(0, i);
        const value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '');
        if (field === 'data') frame.data.push(value);
        else if (field === 'event') frame.event = value;
        else if (field === 'id') frame.id = value;
      }
    }
  }
}

export default async function* sse(cfg, ctx) {
  const headers = { accept: 'text/event-stream', ...(cfg.headers ?? {}) };
  if (ctx.cursor.lastEventId) headers['last-event-id'] = ctx.cursor.lastEventId;
  const res = await fetch(cfg.url, { headers, signal: ctx.signal });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} from ${cfg.url}`);
  ctx.ok();

  for await (const frame of sseFrames(res.body)) {
    let data = frame.data;
    try { data = JSON.parse(data); } catch {}
    if (frame.id) ctx.cursor.lastEventId = frame.id;
    const key = cfg.key ? get(data, cfg.key) : frame.id;
    yield { key: key === undefined ? undefined : String(key), data, type: frame.event };
  }
  if (!ctx.signal.aborted) throw new Error(`stream ended: ${cfg.url}`);
}
