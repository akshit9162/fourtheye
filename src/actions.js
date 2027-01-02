/**
 * What happens when a signal (or a batch of them) passes the filters.
 *
 *   { "type": "tidegate", "project": "pr-steward", "agent": "watch" }   // start an agent run
 *   { "type": "command", "run": "claude -p 'Handle this email' " }       // payload on stdin
 *   { "type": "webhook", "url": "https://...", "secretEnv": "HOOK_SECRET" }   // signed as Standard Webhooks
 *   { "type": "agent", "service": "claude", "agent": "trig_..." }  // start a cloud agent (see cloud-agents.js)
 *   { "type": "redis", "url": "redis://127.0.0.1:6379", "stream": "events" }  // XADD
 *   { "type": "nats", "url": "nats://127.0.0.1:4222", "subject": "events" }  // PUB, Nats-Msg-Id
 *   { "type": "notify", "text": "{{data.from}}: {{data.subject}}" }       // macOS notification
 *   { "type": "channel", "channel": "default" }   // into a running Claude Code session (see mcp.js)
 *   { "type": "event", "description": "A client emailed" }   // to MCP clients that subscribe (see event-server.js)
 *   { "type": "log" }
 *
 * A failed action is retried (see RETRIES in listener.js). `webhook` and `tidegate` send the
 * same Idempotency-Key on every attempt, so a receiver can drop one it already took.
 *
 * The payload is the signal, or `{ batch: [signals], count }` for batched listeners.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, fstatSync, openSync, readFileSync, readSync, unlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { startAgent } from './cloud-agents.js';
import { occurrence } from './event-server.js';
import { feedOf } from './feed.js';
import { publish } from './hub.js';
import { natsPublish, redisXadd } from './queues.js';
import { signedHeaders } from './standard-webhooks.js';
import { home } from './state.js';
import { get, ms, shell } from './util.js';

/** A secret from the environment, by variable name; listener files never hold one. */
function fromEnv(name) {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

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
    appendFileSync(path.join(home(), 'fourtheye.log'), `${text}\n`, { mode: 0o600 });
  } catch {}
}

export function notify(title, text) {
  if (process.platform !== 'darwin' || process.env.FOURTHEYE_NO_NOTIFY) return;
  // Cut before escaping: cutting an escape in half would end the quoted text early.
  const esc = (s) => String(s).slice(0, 240).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  execFile('osascript', ['-e', `display notification "${esc(text)}" with title "${esc(title)}"`], () => {});
}

function summary(action, payload) {
  // Held back one by one and sent together: text written for one event is filled in for each.
  if (action.text && payload.held && !/\{\{\s*(count|batch)\b/.test(action.text)) {
    const more = payload.count - payload.batch.length;
    return [...new Set(payload.batch.map((e) => template(action.text, { ...payload, ...e }))), ...(more > 0 ? [`and ${more} more`] : [])].join('\n');
  }
  if (action.text) return template(action.text, payload.batch ? { ...payload, ...payload.batch[0] } : payload);
  if (payload.notice) return payload.notice;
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

/** Where a command writes. A file, not a pipe: the command outlives a restart of fourtheye, and a pipe would break under it. */
function output() {
  const file = path.join(tmpdir(), `fourtheye-${randomBytes(8).toString('hex')}`);
  const fd = openSync(file, 'wx+', 0o600);
  unlinkSync(file); // it lives as long as someone has it open
  return {
    fd,
    read(from, most) {
      const size = fstatSync(fd).size;
      const at = from < 0 ? Math.max(0, size + from) : from;
      const bytes = Buffer.alloc(Math.min(most, Math.max(0, size - at)));
      readSync(fd, bytes, 0, bytes.length, at);
      return bytes.toString('utf8');
    },
    close: () => closeSync(fd),
  };
}

const RUNNERS = {
  async log(action, payload, listener) {
    logLine(`[${listener}] ${summary(action, payload)}`);
  },
  async notify(action, payload, listener) {
    notify(action.title ?? `fourtheye: ${listener}`, summary(action, payload));
  },
  async command(action, payload) {
    return new Promise((resolve, reject) => {
      const [out, errors] = [output(), output()];
      const child = shell(action.run, {
        cwd: action.cwd,
        env: { ...process.env, ...(action.env ?? {}) },
        stdio: ['pipe', out.fd, errors.fd],
      });
      const timer = setTimeout(() => child.kill(), ms(action.timeout ?? '10m'));
      let over = false;
      const end = (err, code) => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        const said = out.read(0, 1_000_000);
        const stderr = errors.read(-500, 500).trim();
        out.close();
        errors.close();
        process.stdout.write(said);
        if (err) reject(err);
        else code === 0 ? resolve(said.slice(0, 2000)) : reject(new Error(`"${action.run}" exited ${code}: ${stderr}`));
      };
      child.on('error', (err) => end(err));
      child.on('close', (code) => end(null, code));
      child.stdin.on('error', () => {}); // a command may finish without reading its input
      child.stdin.end(JSON.stringify(payload));
    });
  },
  async channel(action, payload, listener) {
    const meta = { listener };
    if (payload.batch || payload.notice) meta.count = String(payload.count);
    else {
      if (payload.sourceName ?? payload.source) meta.source_name = String(payload.sourceName ?? payload.source);
      if (payload.key !== undefined) meta.key = String(payload.key);
    }
    const content = action.text || payload.notice
      ? summary(action, payload)
      : JSON.stringify(payload.batch ? payload.batch.map((s) => s.data) : payload.data, null, 2);
    publish(action.channel ?? 'default', { content, meta });
  },
  async event(action, payload, listener, id, stateDir) {
    feedOf(listener, stateDir).append(occurrence(payload, id, (action.text || payload.notice) && summary(action, payload)));
  },
  async webhook(action, payload, listener, id) {
    const body = JSON.stringify(payload);
    // With `secretEnv`, sign as Standard Webhooks does, so the receiver can check the
    // sender; the message id stays the same across retries and the signature is new each time.
    const signed = action.secretEnv
      ? signedHeaders(fromEnv(action.secretEnv), `msg_${(id ?? randomBytes(8).toString('hex')).replace(/[^A-Za-z0-9_-]/g, '_')}`, body)
      : {};
    const res = await fetch(action.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(id && { 'idempotency-key': id }),
        ...(action.headers ?? {}),
        ...(action.bearerEnv && { authorization: `Bearer ${fromEnv(action.bearerEnv)}` }),
        ...signed,
      },
      body,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      // Neither standard retries a 410 Gone: Standard Webhooks reads it as "stop sending to
      // this endpoint", and MCP Events as "I decline this one delivery".
      const err = new Error(`webhook ${action.url}: HTTP ${res.status}`);
      if (res.status === 410) err.final = true;
      throw err;
    }
  },
  async agent(action, payload, listener, id) {
    const data = payload.batch ? payload.batch.map((s) => s.data) : payload.data;
    return startAgent(action, action.text || payload.notice ? summary(action, payload) : JSON.stringify(data, null, 2) ?? '', id, Boolean(payload.notice));
  },
  async redis(action, payload, listener, id) {
    await redisXadd({
      url: action.url ?? 'redis://127.0.0.1:6379',
      stream: action.stream ?? `fourtheye:${listener}`,
      fields: { id: id ?? '', listener, payload: JSON.stringify(payload) },
      password: action.passwordEnv ? fromEnv(action.passwordEnv) : undefined,
      maxLen: action.maxLen,
    });
  },
  async nats(action, payload, listener, id) {
    await natsPublish({
      url: action.url ?? 'nats://127.0.0.1:4222',
      subject: action.subject ?? `fourtheye.${listener}`,
      payload: JSON.stringify(payload),
      msgId: id,
      token: action.tokenEnv ? fromEnv(action.tokenEnv) : undefined,
      user: action.user,
      password: action.passwordEnv ? fromEnv(action.passwordEnv) : undefined,
    });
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

/** Runs one action. Returns what came of it when there is something to tell: a command's output, or for a cloud agent `{ link, run }`. */
export async function runAction(action, payload, listener, id, stateDir) {
  const fn = RUNNERS[action.type];
  if (!fn) throw new Error(`unknown action "${action.type}" (known: ${Object.keys(RUNNERS).join(', ')})`);
  return fn(action, payload, listener, id, stateDir);
}

export const ACTION_TYPES = Object.keys(RUNNERS);
