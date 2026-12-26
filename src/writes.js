/**
 * What the agent itself wrote, so its own comment coming back as an event does not wake it.
 *
 * The author of an event can't tell you: an agent usually posts with its owner's account, so its
 * comment and its owner's look the same, and dropping everything from that account loses the owner's.
 * Instead each write is recorded when it is made, by the id of the thing written, and an event
 * about that same thing is dropped before any model is asked.
 *
 * One file per day under $FOURTHEYE_HOME/writes, one JSON line per write, kept for a week.
 * Appends from several agents at once are safe; nothing rewrites a file.
 */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { home } from './state.js';
import { get } from './util.js';

const KEEP_DAYS = 7;
const dir = () => path.join(home(), 'writes');

// A comment or review on GitHub, as a web link and as an API link. Never an issue or a pull
// request: other people comment on those, and their comments must get through.
const GITHUB = [
  [/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/\d+(?:\/\w+)?#issuecomment-(\d+)/gi, 'comment'],
  [/api\.github\.com\/repos\/([\w.-]+\/[\w.-]+)\/issues\/comments\/(\d+)/gi, 'comment'],
  [/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+(?:\/\w+)?#discussion_r(\d+)/gi, 'review-comment'],
  [/api\.github\.com\/repos\/([\w.-]+\/[\w.-]+)\/pulls\/comments\/(\d+)/gi, 'review-comment'],
  [/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+(?:\/\w+)?#pullrequestreview-(\d+)/gi, 'review'],
  [/api\.github\.com\/repos\/([\w.-]+\/[\w.-]+)\/pulls\/\d+\/reviews\/(\d+)/gi, 'review'],
];

/** Every GitHub comment or review linked in `text`, one id each however it is linked. */
export function githubIds(text) {
  const ids = new Set();
  for (const [re, kind] of GITHUB) {
    for (const [, repo, id] of String(text).matchAll(re)) ids.add(`github:${repo.toLowerCase()}:${kind}:${id}`);
  }
  return [...ids];
}

/** A link to one GitHub comment or review becomes its id; anything else is its own id. */
const canonical = (value) => githubIds(value)[0] ?? String(value).trim();

/** Remember that the agent wrote `value`: a link, or whatever id the service gives it. */
export function recordWrite(value, now = new Date()) {
  const id = canonical(value);
  if (!id) throw new Error('nothing to record');
  mkdirSync(dir(), { recursive: true, mode: 0o700 });
  appendFileSync(path.join(dir(), `${now.toISOString().slice(0, 10)}.jsonl`), `${JSON.stringify({ at: now.toISOString(), id })}\n`, { mode: 0o600 });
  return id;
}

const files = new Map(); // path -> { size, ids }

/** This week's files; older ones are deleted. */
function days(now = Date.now()) {
  let names;
  try {
    names = readdirSync(dir()).filter((f) => /^\d{4}-\d\d-\d\d\.jsonl$/.test(f));
  } catch {
    return [];
  }
  const oldest = new Date(now - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
  return names.filter((f) => {
    if (f.slice(0, 10) >= oldest) return true;
    rmSync(path.join(dir(), f), { force: true });
    files.delete(path.join(dir(), f));
    return false;
  });
}

export function wrote(id) {
  return days().some((name) => {
    const file = path.join(dir(), name);
    const { size } = statSync(file);
    let known = files.get(file);
    if (known?.size !== size) {
      const ids = new Set();
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        try {
          ids.add(JSON.parse(line).id);
        } catch {} // the empty last line, or one still being written
      }
      files.set(file, (known = { size, ids }));
    }
    return known.ids.has(id);
  });
}

const CREATED = [undefined, 'created', 'submitted'];

/**
 * The id of the one thing an event announces, or null when it isn't about a new comment or review.
 * `own.id` names the field for a service other than GitHub.
 */
export function announced(event, own) {
  if (own?.id) {
    const value = get(event, own.id);
    return value === undefined || value === null ? null : { id: canonical(value) };
  }
  const d = event.data?.payload ?? event.data; // Hookdeck's MCP events hold the webhook in `payload`
  if (!d || typeof d !== 'object' || !CREATED.includes(d.action)) return null;
  const item = d.comment ?? d.review ?? d;
  const [id] = githubIds(item.html_url ?? item.url ?? '');
  return id ? { id, at: Date.parse(item.created_at ?? item.submitted_at) } : null;
}

/**
 * Did the agent make the thing this event announces? A webhook can beat the agent's own record of
 * the write by a moment, so an unknown id is looked up again until it is `wait` ms old.
 */
export async function isOwnWrite(event, own, sleep, wait = Number(process.env.FOURTHEYE_OWN_WAIT_MS ?? 3000)) {
  if (own === false || !days().length) return false;
  const it = announced(event, own);
  if (!it) return false;
  if (wrote(it.id)) return true;
  const left = it.at + wait - Date.now(); // NaN without a creation time: no wait
  if (!(left > 0)) return false;
  await sleep(Math.min(left, wait));
  return wrote(it.id);
}

// Commands and tools that post one comment or review.
const GH_POST = /\bgh\s+(?:(?:issue|pr)\s+comment\b|api\b(?=.*(?:\/comments|\/reviews|\/replies))(?=.*(?:\s-X\s*POST|\s--method[ =]POST|\s-f\s|\s-F\s|\s--field|\s--raw-field|\s--input)))/s;
const TOOL_POST = /^(?!get|list|read|search|fetch|find)(?:.*(?:add|create|reply|submit|post).*(?:comment|review|reply)|.*(?:comment|review).*(?:write|create|add))/i;

/**
 * What a finished tool call wrote, from the input Claude Code gives a PostToolUse hook, or null.
 * Reading a thread prints other people's comments, and recording one of those would hide a real
 * event, so a call counts only when it is a single post whose result names exactly one thing.
 */
export function writeFromToolCall({ tool_name: tool = '', tool_input: input, tool_response: response } = {}) {
  if (tool === 'Bash') {
    const command = String(input?.command ?? '');
    const calls = command.match(/\bgh\s+(?=[a-z])/g) ?? [];
    if (calls.length !== 1 || !GH_POST.test(command) || /\s(?:-X\s*|--method[ =])(?:GET|DELETE)\b/i.test(command)) return null;
  } else if (!tool.startsWith('mcp__') || !TOOL_POST.test(tool.split('__').at(-1))) return null;
  const ids = githubIds(typeof response === 'string' ? response : JSON.stringify(response ?? ''));
  return ids.length === 1 ? ids[0] : null;
}
