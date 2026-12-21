/**
 * Agentic filtering: ask a model whether an event matters, and what the agent
 * should know about it. Runs `claude -p` by default; FOURTHEYE_AGENT_CMD swaps
 * in any command that reads a prompt on stdin and prints an answer.
 *
 *   agent: { prompt: "Is this email a job offer or interview invite?" }
 *
 * The command must end its answer with a JSON object:
 *   {"act": true|false, "reason": "...", "signal": { ...anything... }}
 */
import { spawn } from 'node:child_process';
import { ms } from './util.js';

export function lastJsonObject(text) {
  for (let end = text.lastIndexOf('}'); end >= 0; end = text.lastIndexOf('}', end - 1)) {
    for (let start = text.lastIndexOf('{', end); start >= 0; start = text.lastIndexOf('{', start - 1)) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {}
    }
  }
  return null;
}

export async function askAgent(agent, event) {
  const prompt = [
    'You are the filter in front of an AI agent. Decide whether this event should wake the agent.',
    `Instruction: ${agent.prompt}`,
    'Event (JSON):',
    JSON.stringify(event, null, 1).slice(0, agent.maxChars ?? 12000),
    'Answer with one JSON object and nothing after it:',
    '{"act": true or false, "reason": "one short sentence", "signal": {"any fields the agent should get": "..."}}',
  ].join('\n\n');

  const cmd = agent.command ?? process.env.FOURTHEYE_AGENT_CMD ?? 'claude -p';
  const out = await new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', cmd], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), ms(agent.timeout ?? '2m'));
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-500)));
    child.on('error', (e) => reject(Object.assign(e, { filter: true })));
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      // `claude -p` prints its own errors (usage limit, auth) on stdout, so show both.
      else reject(Object.assign(new Error(`agent filter "${cmd}" exited ${code}: ${(stderr.trim() || stdout.trim()).slice(-300)}`), { filter: true }));
    });
    child.stdin.end(prompt);
  });
  const verdict = lastJsonObject(out);
  if (!verdict || typeof verdict.act !== 'boolean') {
    throw Object.assign(new Error(`agent filter gave no {"act": ...} verdict: ${out.slice(-200)}`), { filter: true });
  }
  return verdict;
}
