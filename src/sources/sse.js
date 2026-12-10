/**
 * Listen to a Server-Sent Events stream. Resumes with Last-Event-ID.
 *
 *   { "type": "sse", "url": "https://stream.wikimedia.org/v2/stream/recentchange" }
 */
import { get } from '../util.js';

export default async function* sse(cfg, ctx) {
  const headers = { accept: 'text/event-stream', ...(cfg.headers ?? {}) };
  if (ctx.cursor.lastEventId) headers['last-event-id'] = ctx.cursor.lastEventId;
  const res = await fetch(cfg.url, { headers, signal: ctx.signal });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} from ${cfg.url}`);
  ctx.ok();

  const decoder = new TextDecoder();
  let buffer = '';
  let event = { data: [] };
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      if (line === '') {
        if (event.data.length) {
          let data = event.data.join('\n');
          try { data = JSON.parse(data); } catch {}
          if (event.id) ctx.cursor.lastEventId = event.id;
          const key = cfg.key ? get(data, cfg.key) : event.id;
          yield { key: key === undefined ? undefined : String(key), data, type: event.event };
        }
        event = { data: [] };
      } else if (!line.startsWith(':')) {
        const i = line.indexOf(':');
        const field = i < 0 ? line : line.slice(0, i);
        const value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '');
        if (field === 'data') event.data.push(value);
        else if (field === 'event') event.event = value;
        else if (field === 'id') event.id = value;
      }
    }
  }
  if (!ctx.signal.aborted) throw new Error(`stream ended: ${cfg.url}`);
}
