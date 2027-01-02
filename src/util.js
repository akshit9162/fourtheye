/** Small shared helpers: durations, dotted paths, rule matching, shell commands. */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * Run a command with /bin/sh in a process group of its own, so kill() reaches everything it
 * started: both ends of a pipeline (`kcat … | jq`), and the program itself where the shell forks
 * instead of exec'ing it (dash, Ubuntu's /bin/sh). Killing only the shell left those running.
 */
export function shell(command, options) {
  const child = spawn('/bin/sh', ['-c', command], { ...options, detached: true });
  const killShell = child.kill.bind(child);
  child.kill = (signal = 'SIGTERM') => {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch {
      return killShell(signal); // the group is gone, or the spawn failed
    }
  };
  return child;
}

const UNITS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** "30s", "5m", "2h", "7d", "1w" or a number of milliseconds → milliseconds. */
export function ms(value) {
  if (typeof value === 'number') return value;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)\s*$/.exec(String(value));
  if (!m) throw new Error(`not a duration: ${JSON.stringify(value)} (use e.g. 30s, 5m, 2h, 7d)`);
  return Number(m[1]) * UNITS[m[2]];
}

/** Read `a.b.0.c` from an object; undefined when any step is missing. */
export function get(obj, path) {
  if (path === undefined || path === '' || path === '.') return obj;
  let cur = obj;
  for (const part of String(path).split('.')) {
    if (cur == null) return undefined;
    cur = cur[part];
  }
  return cur;
}

// A list the woken agent keeps, so it can say "not these, for now" before a model is asked: a JSON
// array of strings in a file, re-read when the file changes. A missing or broken file is an empty list,
// so a fault here lets events through instead of silencing the listener.
const lists = new Map();
function listIn(file) {
  const p = file.startsWith('~/') ? join(homedir(), file.slice(2)) : file;
  let mtime;
  try {
    mtime = statSync(p).mtimeMs;
  } catch {
    return [];
  }
  const hit = lists.get(p);
  if (hit?.mtime === mtime) return hit.items;
  let items = [];
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    if (Array.isArray(parsed)) items = parsed.map(String);
  } catch {}
  lists.set(p, { mtime, items });
  return items;
}
// "owner/repo" in the list matches "owner/repo" and ".../repos/owner/repo".
const inList = (v, file) => typeof v === 'string' && listIn(file).some((x) => v === x || v.endsWith(`/${x}`));

const OPS = {
  eq: (v, x) => v === x,
  ne: (v, x) => v !== x,
  in: (v, x) => Array.isArray(x) && x.includes(v),
  contains: (v, x) =>
    typeof v === 'string'
      ? v.toLowerCase().includes(String(x).toLowerCase())
      : Array.isArray(v) && v.includes(x),
  startsWith: (v, x) => typeof v === 'string' && v.toLowerCase().startsWith(String(x).toLowerCase()),
  endsWith: (v, x) => typeof v === 'string' && v.toLowerCase().endsWith(String(x).toLowerCase()),
  regex: (v, x) => typeof v === 'string' && new RegExp(x, 'i').test(v),
  gt: (v, x) => v > x,
  gte: (v, x) => v >= x,
  lt: (v, x) => v < x,
  lte: (v, x) => v <= x,
  exists: (v, x) => (v !== undefined && v !== null) === Boolean(x),
  some: (v, rule) => Array.isArray(v) && v.some((item) => matches(rule, item)), // one entry of a list meets a whole rule
  inFile: (v, file) => inList(v, file),
  notInFile: (v, file) => !inList(v, file),
};

const operator = (op) => {
  if (!Object.hasOwn(OPS, op)) throw new Error(`unknown rule operator "${op}" (known: ${Object.keys(OPS).join(', ')})`);
  return OPS[op];
};

/** Whether this part of a rule holds rules itself, and is not a field that happens to have the name. */
const combines = (path, cond) => ((path === 'any' || path === 'all') && Array.isArray(cond)) || (path === 'not' && cond !== null && typeof cond === 'object');

/** Throws if a rule has an operator or a regex that could never work, wherever it is in the rule. */
export function checkRule(rule) {
  if (!rule) return;
  if (typeof rule !== 'object' || Array.isArray(rule)) throw new Error('a rule is an object of fields; for several, use { "any": [ ... ] }');
  for (const [path, cond] of Object.entries(rule)) {
    if (path.startsWith('$')) throw new Error(`"${path}" is not part of a rule; rules combine with "any", "all" and "not"`);
    if (combines(path, cond)) {
      [cond].flat().forEach(checkRule);
      continue;
    }
    if (cond === null || typeof cond !== 'object' || Array.isArray(cond)) continue;
    for (const [op, arg] of Object.entries(cond)) {
      if (['any', 'all', 'not'].includes(op)) throw new Error(`"${op}" goes beside the field, not inside it, as in { "${op}": ${op === 'not' ? `{ "${path}": ... }` : `[{ "${path}": ... }]`} }`);
      operator(op);
      if (op === 'regex') new RegExp(arg, 'i');
      if (op === 'some') checkRule(arg);
    }
  }
}

/**
 * Deterministic filter. A rule is an object of `path: condition` pairs that
 * must all hold. A condition is a literal (equality) or an object of operators
 * from OPS. `any` / `all` / `not` hold rules, and count beside the fields they stand with.
 *
 *   { "data.from": { "endsWith": "@acmecorp.com" }, "data.subject": { "regex": "invoice|urgent" } }
 *   { "any": [ {...}, {...} ] }
 */
export function matches(rule, event) {
  if (!rule) return true;
  return Object.entries(rule).every(([path, cond]) => {
    if (combines(path, cond)) return path === 'any' ? cond.some((r) => matches(r, event)) : path === 'all' ? cond.every((r) => matches(r, event)) : !matches(cond, event);
    const value = get(event, path);
    if (cond === null || typeof cond !== 'object' || Array.isArray(cond)) return value === cond;
    return Object.entries(cond).every(([op, arg]) => operator(op)(value, arg));
  });
}

export const sleep = (millis, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(resolve, millis);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });

/** Stable short hash for content keys. */
export async function hash(text) {
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** JSON with the keys in order, so the same value is always the same text. */
export const canonical = (v) => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
};

/** Save a value as JSON that only this account can read, whole or not at all. */
export function savePrivate(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, file);
}
