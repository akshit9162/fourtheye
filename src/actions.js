/**
 * What happens when a signal (or a batch of them) passes the filters.
 *
 *   { "type": "tidegate", "project": "pr-steward", "agent": "watch" }   // start an agent run
 *   { "type": "command", "run": "claude -p 'Handle this email' " }       // payload on stdin
 *   { "type": "webhook", "url": "https://..." }
 *   { "type": "notify", "text": "{{data.from}}: {{data.subject}}" }       // macOS notification
 *   { "type": "channel", "channel": "default" }   // into a running Claude Code session (see mcp.js)
 *   { "type": "log" }
 *
 * A failed action is retried (see RETRIES in listener.js). `webhook` and `tidegate` send the
 * same Idempotency-Key on every attempt, so a receiver can drop one it already took.
 *
 * The payload is the signal, or `{ batch: [signals], count }` for batched listeners.
 */
import { execFile, spawn } from 'node:child_process';
import { startCapture } from './capture.js';
import { appendFileSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { publish } from './hub.js';
import { home } from './state.js';
import { get, ms } from './util.js';

/** "{{data.subject}} from {{data.from}}" filled from `obj`. */
export function template(text, obj) {
  return String(text).replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, p) => {
    const v = get(obj, p);
    return v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  });
}

export function logLine(line) {
  const text = `${new Date().toISOString()}  ${line}`;
  console.log(text);
  try {
    appendFileSync(path.join(home(), 'fourtheye.log'), `${text}\n`);
  } catch {}
}

export function notify(title, text) {
  if (process.platform !== 'darwin' || process.env.FOURTHEYE_NO_NOTIFY) return;
  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').slice(0, 240);
  execFile('osascript', ['-e', `display notification "${esc(text)}" with title "${esc(title)}"`], () => {});
}

function summary(action, payload) {
  if (action.text) return template(action.text, payload.batch ? { ...payload, ...payload.batch[0] } : payload);
  if (payload.batch) return `${payload.count} new events`;
  const d = payload.data;
  return typeof d === 'object' ? JSON.stringify(d).slice(0, 200) : String(d).slice(0, 200);
}

function tidegateToken(api, project) {
  const dir = process.env.TIDEGATE_HOME ?? path.join(homedir(), '.tidegate');
  const creds = JSON.parse(readFileSync(path.join(dir, 'credentials.json'), 'utf8'));
  const token = creds[api]?.[project];
  if (!token) throw new Error(`no Tidegate token for ${project} at ${api} (run tidegate deploy there first)`);
  return token;
}

const RUNNERS = {
  async log(action, payload, listener) {
    logLine(`[${listener}] ${summary(action, payload)}`);
  },
  async notify(action, payload, listener) {
    notify(action.title ?? `fourtheye: ${listener}`, summary(action, payload));
  },
  async command(action, payload) {
    await new Promise((resolve, reject) => {
      const child = spawn('/bin/sh', ['-c', action.run], {
        cwd: action.cwd,
        env: { ...process.env, ...(action.env ?? {}) },
        stdio: ['pipe', 'inherit', 'pipe'],
      });
      let stderr = '';
      const timer = setTimeout(() => child.kill(), ms(action.timeout ?? '10m'));
      child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-500)));
      child.on('error', reject);
      child.on('close', (code) => {
        clearTimeout(timer);
        code === 0 ? resolve() : reject(new Error(`"${action.run}" exited ${code}: ${stderr.trim()}`));
      });
      child.stdin.end(JSON.stringify(payload));
    });
  },
  async channel(action, payload, listener) {
    const meta = { listener };
    if (payload.batch) meta.count = String(payload.count);
    else {
      if (payload.sourceName ?? payload.source) meta.source_name = String(payload.sourceName ?? payload.source);
      if (payload.key !== undefined) meta.key = String(payload.key);
    }
    const content = action.text
      ? summary(action, payload)
      : JSON.stringify(payload.batch ? payload.batch.map((s) => s.data) : payload.data, null, 2);
    publish(action.channel ?? 'default', { content, meta });
  },
  async webhook(action, payload, listener, id) {
    const res = await fetch(action.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(id && { 'idempotency-key': id }), ...(action.headers ?? {}) },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`webhook ${action.url}: HTTP ${res.status}`);
  },
  async capture(action, payload) {
    const note = summary(action, payload);
    if (!action.repo) throw new Error('a capture action needs "repo": the git checkout to branch from');
    const { dir } = startCapture({ note, repo: action.repo.replace(/^~(?=\/|$)/, homedir()) });
    logLine(`[capture] ${note.slice(0, 80)} → ${dir}`);
  },
  async tidegate(action, payload, listener, id) {
    const api = action.api ?? process.env.TIDEGATE_API ?? 'http://localhost:8787';
    const res = await fetch(`${api}/p/${action.project}/${action.agent}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tidegateToken(api, action.project)}`,
        'content-type': 'application/json',
        ...(id && { 'idempotency-key': id }),
      },
      body: JSON.stringify({ ...(action.input ?? {}), fourtheye: payload }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Tidegate ${action.project}/${action.agent}: HTTP ${res.status}`);
  },
};

export async function runAction(action, payload, listener, id) {
  const fn = RUNNERS[action.type];
  if (!fn) throw new Error(`unknown action "${action.type}" (known: ${Object.keys(RUNNERS).join(', ')})`);
  await fn(action, payload, listener, id);
}

export const ACTION_TYPES = Object.keys(RUNNERS);
