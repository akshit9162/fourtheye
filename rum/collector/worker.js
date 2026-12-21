// fourtheye RUM collector: a Cloudflare Worker your sites' rum.js beacons to. It keeps one row per bug
// (fingerprint) per 15-minute window with a count and one sample, and serves them to fourtheye's poll source.
//   POST /b                      a beacon (text/plain JSON, no preflight). Always 204.
//   GET  /events?min=3&hours=24  groups seen at least `min` times; needs Authorization: Bearer $RUM_TOKEN
// Bindings: DB (D1, schema.sql), RUM_TOKEN (secret), SITES (comma list of allowed site names, optional).
import { cleanBeacon, fingerprint, windowOf } from '../../src/rum.js';

export async function handle(request, env, now = Date.now()) {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method === 'POST' && url.pathname === '/b') {
    const text = await request.text();
    if (text.length > 20_000) return new Response(null, { status: 204, headers: cors });
    let beacon;
    try { beacon = cleanBeacon(JSON.parse(text)); } catch {}
    const allowed = env.SITES ? env.SITES.split(',').map((s) => s.trim()) : null;
    if (beacon && (!allowed || allowed.includes(beacon.site))) {
      const win = windowOf(now);
      for (const e of beacon.events) {
        await env.DB.prepare(`INSERT INTO groups (fp, win, site, kind, page, sample, count, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
          ON CONFLICT (fp, win) DO UPDATE SET count = count + 1, last_at = excluded.last_at`)
          .bind(fingerprint(beacon.site, e), win, beacon.site, e.kind, e.page, JSON.stringify(e), now, now).run();
      }
    }
    return new Response(null, { status: 204, headers: cors });
  }
  if (request.method === 'GET' && url.pathname === '/events') {
    if (!env.RUM_TOKEN || request.headers.get('authorization') !== `Bearer ${env.RUM_TOKEN}`) return new Response('unauthorized', { status: 401 });
    const min = Number(url.searchParams.get('min') ?? 3), hours = Number(url.searchParams.get('hours') ?? 24);
    const rows = (await env.DB.prepare('SELECT * FROM groups WHERE count >= ? AND last_at >= ? ORDER BY last_at DESC LIMIT 200')
      .bind(min, now - hours * 3_600_000).all()).results;
    const events = rows.map((r) => ({ id: `${r.fp}@${r.win}`, site: r.site, kind: r.kind, page: r.page, count: r.count, window: new Date(r.win).toISOString(), last: new Date(r.last_at).toISOString(), sample: JSON.parse(r.sample) }));
    return Response.json({ events });
  }
  return new Response('not found', { status: 404 });
}

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type' };

export default { fetch: (request, env) => handle(request, env) };
