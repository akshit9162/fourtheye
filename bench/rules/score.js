/** Scores saved answers: node bench/rules/score.js answers.json */
import { readFileSync } from 'node:fs';
import { score } from './play.js';
import { hard } from './hard.js';
import { tasks as easy } from './tasks.js';

const tasks = [...easy, ...hard];

const answers = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const by = new Map();
const cache = new Map();
for (const a of answers.filter((x) => !x.failed)) {
  const task = tasks.find((t) => t.id === a.task);
  const key = a.task + JSON.stringify(a.rule);
  if (!cache.has(key)) cache.set(key, a.rule ? await score(a.rule, task) : { right: false, hit: 0, missed: task.traces.reduce((n, t) => n + t.wakes.length, 0), extra: 0, error: 'no JSON' });
  const r = cache.get(key);
  const m = by.get(a.asked) ?? { n: 0, right: 0, hit: 0, missed: 0, extra: 0, refused: 0 };
  by.set(a.asked, m);
  m.n++; m.right += r.right; m.hit += r.hit; m.missed += r.missed; m.extra += r.extra; m.refused += Boolean(r.error);
  if (!r.right) console.log(`${a.asked} ${a.task} #${a.try}: ${r.error ?? (r.cannot ? 'said it can\'t be done, and it can' : `${r.missed} missed, ${r.extra} false`)}\n   ${JSON.stringify(a.rule)}`);
}
for (const [m, r] of by) console.log(`${m}: ${r.right} of ${r.n} rules right; ${r.hit} good wakes, ${r.missed} missed, ${r.extra} false; ${r.refused} refused`);
process.exit(0);
