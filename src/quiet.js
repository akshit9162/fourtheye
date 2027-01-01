/**
 * `"quiet": { "from": "22:00", "to": "07:00" }` on a listener: between these times, by this computer's clock,
 * nothing wakes the agent. What comes is held, and one wake at the end brings all of it.
 * `except` is a rule like `when`, for what can't wait.
 */
import { matches } from './util.js';

const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const minutes = (s) => { const [, h, m] = TIME.exec(s); return h * 60 + Number(m); };

export function checkQuiet(quiet, id) {
  if (quiet === undefined) return;
  const bad = (why) => { throw new Error(`listener ${id}: "quiet" ${why}`); };
  if (!TIME.test(quiet?.from) || !TIME.test(quiet?.to)) bad('needs "from" and "to", each a time such as "22:00"');
  if (minutes(quiet.from) === minutes(quiet.to)) bad('starts and ends at the same time');
  if (quiet.except !== undefined) {
    if (typeof quiet.except !== 'object' || !quiet.except) bad('takes a rule like "when" as "except"');
    matches(quiet.except, {}); // an unknown operator is refused now, not at night
  }
}

export function isQuiet(quiet, now = new Date()) {
  if (!quiet) return false;
  const [from, to, at] = [minutes(quiet.from), minutes(quiet.to), now.getHours() * 60 + now.getMinutes()];
  return from < to ? at >= from && at < to : at >= from || at < to;
}

/** Whether anything in an event or batch may wake the agent at night. */
export const cantWait = (quiet, event) => Boolean(quiet.except) && (event.batch ?? [event]).some((e) => matches(quiet.except, e));
