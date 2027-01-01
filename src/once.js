/** Ask a source one time, without touching what its listener remembers. */

/** Sources that answer with what they hold, and are done. The others are watched until the time is up. */
export const ONE_FETCH = new Set(['poll', 'github', 'folder', 'notifications', 'mcp']);

/** `run` is the source's function. `lookBack` (ms) also asks a mailbox for what came since then. */
export async function runOnce(run, src, seconds, { listenerId, max = Infinity, lookBack } = {}) {
  const out = { events: [], notes: [], error: null, connected: false };
  const done = new AbortController();
  const ends = ONE_FETCH.has(src.type) || lookBack !== undefined;
  const full = () => !ONE_FETCH.has(src.type) && out.events.length >= max;
  const signal = AbortSignal.any([done.signal, AbortSignal.timeout(seconds * 1000)]);
  const ctx = {
    signal,
    cursor: {},
    lookBack,
    ok: () => { out.connected = true; if (ends) done.abort(); },
    fail: (err) => { out.error = err?.message ?? String(err); done.abort(); },
    log: (line) => out.notes.push(line),
    listenerId,
    save: () => {},
    serve: () => () => {},
  };
  const read = async () => {
    for await (const ev of run(src, ctx)) {
      out.events.push(ev);
      if (full() || signal.aborted) break;
    }
    if (!signal.aborted && !full()) out.error = 'the source ended';
  };
  // A source can be stuck somewhere that ignores the signal, so don't wait for it past the deadline.
  const stopped = new Promise((r) => signal.addEventListener('abort', () => setTimeout(r, 500), { once: true }));
  await Promise.race([read().catch((err) => { if (!signal.aborted) out.error = err.message; }), stopped]);
  done.abort();
  return { ...out, full: full(), cursor: ctx.cursor };
}
