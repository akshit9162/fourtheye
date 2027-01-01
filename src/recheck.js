/**
 * `"recheck": "5m"` on a listener: wait that long after a match, look again, and wake the agent only if it is
 * still so. For trouble that clears by itself, like a timeout that is gone on the next try.
 *
 *   "recheck": { "after": "5m", "of": "data.service" }     `of` names the thing, as `becomes` does
 *   "recheck": { "after": "5m", "run": "! curl -fsS https://example.com/health" }
 *
 * How it looks again, without a model: `run` is a command with the event on stdin (0: still so, 1: cleared).
 * Otherwise a `poll` or `mcp` source is asked again and `when` is judged on the new answer. Any other source
 * can't be asked, so what it says next about the same thing decides, and `of` or `becomes` has to name it.
 *
 * Only a clear "no longer" drops an event. When looking again fails, the agent is woken.
 */
import { runOnce } from './once.js';
import { get, matches, ms, shell } from './util.js';

const ASKS = new Set(['poll', 'mcp']);
const TIMEOUT = 30; // seconds

export const waitOf = (recheck) => (typeof recheck === 'object' && recheck ? recheck.after : recheck);

/** Which thing an event from source number `from` is about, or undefined when the listener doesn't name one. */
export function thingOf(def, event, from) {
  const path = def.recheck?.of ?? def.becomes;
  if (path) return get(event, path) ?? undefined;
  const src = def.sources[from];
  return ASKS.has(src?.type) && !src.items ? `source ${from}` : undefined; // one value or page, whatever it says
}

export function checkRecheck(def, id, sources) {
  const { recheck } = def;
  if (recheck === undefined) return;
  const bad = (why) => { throw new Error(`listener ${id}: "recheck" ${why}`); };
  if (!(ms(waitOf(recheck)) > 0)) bad('must wait longer than nothing');
  if (def.missing) bad('and "missing" can\'t be together');
  for (const k of ['of', 'run']) if (recheck[k] !== undefined && (typeof recheck[k] !== 'string' || !recheck[k])) bad(`takes text as "${k}"`);
  if (recheck.run) return;
  for (const s of sources) {
    if (!ASKS.has(s.type) && !recheck.of && !def.becomes) bad(`can't ask a ${s.type} source again. Add "of", the path naming the thing its events are about ("data.service"), so a later one can say it cleared, or "run", a command that looks`);
    if (!def.when && !(ASKS.has(s.type) && s.items)) bad('needs a "when" rule, to tell whether it is still so');
  }
}

/** Exit 0: still so. 1: cleared. Anything else says nothing. */
function ask(command, event) {
  return new Promise((resolve) => {
    const child = shell(command, { stdio: ['pipe', 'ignore', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT * 1000);
    const end = (answer) => { clearTimeout(timer); resolve(answer); };
    child.on('error', (err) => end({ error: err.message }));
    child.on('close', (code) => end(code === 0 || code === 1 ? { still: code === 0 } : { error: `"${command}" ${code === null ? `took over ${TIMEOUT}s` : `exited ${code}`}` }));
    child.stdin.on('error', () => {}); // it may not read the event
    child.stdin.end(JSON.stringify(event));
  });
}

/**
 * Looks again at events that came from one source: `answers` has { still } or { error } for each. `cursor` is where
 * the source stands now, if it was asked.
 * `toEvent` makes an event of what a source yields, `run` is the source's function.
 */
export async function lookAgain(def, src, waiting, { run, toEvent }) {
  if (def.recheck.run) return { answers: await Promise.all(waiting.map((w) => ask(def.recheck.run, w.event))) };
  if (!ASKS.has(src?.type)) return { answers: waiting.map((w) => ({ still: w.still ?? true })) };
  const out = await runOnce(run, { ...src, baseDir: def.baseDir }, TIMEOUT, { listenerId: def.id });
  const error = out.error ?? (out.connected ? null : `no answer in ${TIMEOUT}s`);
  if (error) return { answers: waiting.map(() => ({ error })) };
  const now = out.events.map((ev) => toEvent(def, src, ev));
  const answers = waiting.map(({ event, from }) => {
    const thing = thingOf(def, event, from);
    const same = !src.items ? now : now.filter((e) => (thing === undefined ? e.key === event.key : thingOf(def, e, from) === thing));
    return { still: same.some((e) => matches(def.when, e)) };
  });
  return { answers, cursor: out.cursor };
}
