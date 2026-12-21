// Real user monitoring: what the browser snippet (rum/rum.js) sends, and how the collector groups it.
// Pure, shared by the collector Worker and the tests.

/** Web Vitals worse than Google's "poor" line. Good and middling values are never sent. */
export const POOR = { lcp: 4000, cls: 0.25, inp: 500 };
export const KINDS = ['error', 'dead_click', 'rage_click', 'vital'];

/** A beacon's events, cleaned: known kinds only, short strings, at most 20. Anything else is dropped. */
export function cleanBeacon(body) {
  const site = String(body?.site ?? '').slice(0, 80);
  const page = String(body?.page ?? '/').split(/[?#]/)[0].slice(0, 200);
  if (!site || !Array.isArray(body?.events)) return null;
  const events = body.events.slice(0, 20).flatMap((e) => {
    if (!KINDS.includes(e?.kind)) return [];
    const out = { kind: e.kind, page };
    if (e.kind === 'error') Object.assign(out, { message: String(e.message ?? '').slice(0, 300), source: String(e.source ?? '').slice(0, 200) });
    if (e.kind === 'dead_click' || e.kind === 'rage_click') out.target = String(e.target ?? '').slice(0, 120);
    if (e.kind === 'vital') {
      if (!(e.name in POOR) || !(Number(e.value) > POOR[e.name])) return [];
      Object.assign(out, { name: e.name, value: Number(e.value) });
    }
    return [out];
  });
  return events.length ? { site, events } : null;
}

/** What makes two events "the same bug": the same kind, page and target or message (numbers blanked). */
export function fingerprint(site, e) {
  const what = e.kind === 'error' ? `${e.message.replace(/\d+/g, '#')}@${e.source.replace(/:\d+(:\d+)?$/, '')}`
    : e.kind === 'vital' ? e.name : e.target;
  return `${site}|${e.kind}|${e.page}|${what}`;
}

/** The start of the window an instant falls in (default 15 minutes, as PostHog waits before acting). */
export const windowOf = (ms, size = 15 * 60_000) => Math.floor(ms / size) * size;
