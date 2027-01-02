/**
 * Asks Claude models to write a rule for each task, from the docs a person would read, and saves what they wrote.
 *   node bench/rules/ask.js haiku,sonnet,opus 2 hard > answers.json
 * A model with a "/" in its name is asked through OpenRouter, with the key in OPENROUTER_API_KEY.
 * Uses the `claude` command with no tools and none of your settings. One try each, with no chance to test.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hard } from './hard.js';
import { tasks as easy } from './tasks.js';

const tasks = process.argv[4] === 'hard' ? hard : easy;

const docs = readFileSync(new URL('../../docs/listeners.md', import.meta.url), 'utf8');
const section = (title) => new RegExp(`^## ${title}\\n[^]*?(?=^## )`, 'm').exec(docs)[0];
const manual = [docs.slice(0, docs.indexOf('\n## ')), section('Fields'), section("When something doesn't happen"), section('What clears by itself'), section('Live streams')].join('\n');
const system = `You write listeners for fourtheye, a program that wakes an AI agent when something happens. This is its documentation.\n\n${manual}`;
const prompt = (t) => `Someone asked: "${t.ask}"

The source and the action are already set. ${t.note} An event looks like this:
${JSON.stringify({ data: t.event })}

Write the rest of the listener: whichever of "when", "becomes", "missing", "recheck", "batch", "quiet" and "limit" it needs. Don't use "agent" or "filter". If it takes several listeners, answer with a JSON list of them; each hears every event, and each wakes the agent by itself. If no listeners can do what was asked, answer {"cannot": "why"} and don't write one that does something else. Answer with the JSON and nothing else.`;

function ruleIn(text) {
  const from = text.search(/[[{]/);
  const to = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
  try { return JSON.parse(text.slice(from, to + 1)); } catch { return null; }
}

async function askRouter(model, t, tries = 4) {
  try {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, { role: 'user', content: prompt(t) }] }),
      signal: AbortSignal.timeout(120_000),
    });
    const reply = await res.json();
    const text = reply.choices?.[0]?.message?.content;
    if (text) return { model: reply.model, text, rule: ruleIn(text), cost: reply.usage?.cost };
    if (tries > 1) {
      await new Promise((r) => { setTimeout(r, 15_000); });
      return askRouter(model, t, tries - 1);
    }
    return { model, text: JSON.stringify(reply.error ?? reply).slice(0, 300), rule: null, failed: true };
  } catch (err) {
    return tries > 1 ? askRouter(model, t, tries - 1) : { model, text: err.message, rule: null, failed: true };
  }
}

const cwd = mkdtempSync(path.join(tmpdir(), 'fourtheye-ask-'));
const ask = (model, t) => new Promise((resolve) => {
  const child = spawn('claude', ['-p', '--model', model, '--setting-sources', '', '--strict-mcp-config', '--output-format', 'json', '--system-prompt', system, '--tools', ''], { cwd, timeout: 120_000 });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.on('close', () => {
    try {
      const reply = [JSON.parse(out)].flat().at(-1);
      const text = reply.result;
      resolve({ model: Object.keys(reply.modelUsage ?? {})[0] ?? model, text, rule: ruleIn(text) });
    } catch {
      resolve({ model, text: out.slice(0, 300), rule: null, failed: true });
    }
  });
  child.stdin.end(prompt(t));
});

const [models, tries] = [(process.argv[2] ?? 'haiku').split(','), Number(process.argv[3] ?? 1)];
const jobs = models.flatMap((m) => tasks.flatMap((t) => Array.from({ length: tries }, (_, n) => ({ m, t, n }))));
const answers = [];
await Promise.all(Array.from({ length: 2 }, async () => {
  for (let j; (j = jobs.shift());) {
    answers.push({ task: j.t.id, asked: j.m, try: j.n + 1, ...(await (j.m.includes('/') ? askRouter : ask)(j.m, j.t)) });
    console.error(answers.length, j.m, j.t.id, answers.at(-1).rule ? 'ok' : 'no rule');
  }
}));
console.log(JSON.stringify(answers, null, 1));
