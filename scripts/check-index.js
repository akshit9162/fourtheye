/**
 * Try every index entry against the live service with its example values, and fail if one is broken.
 *
 *   node scripts/check-index.js [id ...]
 */
import { entries } from '../src/index.js';
import { testListener } from '../src/test-listener.js';

const only = process.argv.slice(2);
let broken = 0;
for (const entry of entries()) {
  if (only.length && !only.includes(entry.id)) continue;
  const needs = { calendar: 'your calendar link', imap: 'a mailbox', outlook: 'a signed-in mailbox', webhook: 'someone to call it', notifications: 'the app on this Mac' }[entry.source.type];
  if (needs) {
    console.log(`skip    ${entry.id}  needs ${needs}`);
    continue;
  }
  const given = Object.fromEntries(Object.entries(entry.params).map(([k, p]) => [k, p.example]));
  const out = await testListener({ use: entry.id, with: given }, { seconds: 30 }).catch((err) => ({ problems: [err.message], events: [] }));
  const event = out.events[0];
  // A field that no sampled event has is a wrong or renamed one: rules written from it never match.
  const has = (f) => out.events.some((e) => typeof e.data === 'string' || f.split('.').slice(1).reduce((o, k) => o?.[k], e.data) !== undefined);
  const gone = event ? entry.fields.filter((f) => !has(f)) : [];
  const problems = [...out.problems, ...(gone.length ? [`no event has ${gone.join(', ')}`] : [])];
  if (problems.length) broken++;
  console.log(`${problems.length ? 'BROKEN ' : 'ok     '} ${entry.id}  ${out.seen ?? 0} seen${problems.length ? `  ${problems.join('; ')}` : ''}`);
}
process.exit(broken ? 1 : 0);
