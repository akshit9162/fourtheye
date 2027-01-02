/** The hand-written answers must be right, and waking for everything or nothing must not be. */
import { score } from './play.js';
import { hard } from './hard.js';
import { tasks as easy } from './tasks.js';

const tasks = process.argv[2] === 'hard' ? hard : easy;

const t = process.hrtime.bigint();
for (const [name, rule] of [['by hand', null], ['wake for everything', {}], ['never wake', { when: { 'data.nothing': 1 } }]]) {
  let right = 0, hit = 0, missed = 0, extra = 0;
  for (const task of tasks) {
    const r = await score(rule ?? task.answer, task);
    if (!rule && !r.right) console.log('WRONG', task.id, JSON.stringify(r));
    right += r.right; hit += r.hit; missed += r.missed; extra += r.extra;
  }
  console.log(`${name}: ${right} of ${tasks.length} right, ${hit} good wakes, ${missed} missed, ${extra} false`);
}
console.log(`${Number(process.hrtime.bigint() - t) / 1e9} s`);
process.exit(0);
