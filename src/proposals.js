/**
 * Listeners an agent asked for, waiting for the person. A listener decides what wakes an agent and runs
 * commands when it does, so the agent doesn't get to choose its own. Kept on disk, one file each.
 *
 * This is a stop for a model that means well or was talked into something, not for a program that runs as
 * you: that could write the listener file itself.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_LIMIT, normalize } from './listener.js';
import { home } from './state.js';

const MOST = 20;
/** Text as it is, with line breaks and invisible characters spelled out, so none can hide or fake a line. */
const visible = (s) => s.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, (c) => (c === '\n' ? '\\n' : `\\u{${c.codePointAt(0).toString(16)}}`));
const plain = (v) => visible(typeof v === 'string' ? v : JSON.stringify(v) ?? String(v));
/** The fields not said already, in full: any of them can matter. */
const others = (o, said) => Object.entries(o).filter(([k, v]) => v !== undefined && !said.includes(k)).map(([k, v]) => `  ${visible(k)}: ${plain(v)}`);
const WHERE = ['url', 'command', 'run', 'path', 'user', 'repo'];
const WHAT = { command: ['run'], webhook: ['url'], agent: ['service', 'agent'] };
const SAID = ['id', 'tenant', 'source', 'sources', 'do', 'actions', 'missing', 'when', 'limit', 'until', 'use', 'with'];

/** The types of a definition's sources that run code, or call a tool that doesn't say it only reads. */
export const runsCode = (def) => def.sources.filter((s) => ['command', 'custom', 'synthetic'].includes(s.type) || s.command || s.passwordCommand || s.readOnly).map((s) => s.type);

/** Words an agent put in an action under a name nothing reads: the person would get the raw event instead. */
export const unread = (def) => def.actions.flatMap((a) => ['message', 'body', 'content', 'description'].filter((k) => a[k] !== undefined && a.text === undefined && ['notify', 'log', 'channel', 'agent'].includes(a.type)).map((k) => `${a.type} doesn't read "${k}"; put the words in "text"`));

/** What a listener does, in fourtheye's words and from its definition, never in the agent's. */
export function inWords(raw) {
  const def = normalize(raw);
  const lines = def.sources.flatMap((s) => {
    const at = WHERE.find((k) => s[k]);
    return [`Listens to: ${s.type}${at ? ` ${plain(s[at])}` : ''}`, ...others(s, ['type', at])];
  });
  if (def.missing) lines.push(`Acts when it does NOT happen: ${plain(def.missing)}`);
  if (def.when) lines.push(`Only when: ${plain(def.when)}`);
  for (const a of def.actions) {
    const what = WHAT[a.type] ?? [];
    lines.push([`Then: ${plain(a.type)}`, ...what.filter((k) => a[k]).map((k) => plain(a[k]))].join(' ') + (a.approve ? ' (asks you each time)' : ''), ...others(a, ['type', 'approve', ...what]));
  }
  lines.push(...others(def, SAID).map((l) => l.trim()));
  const { perHour, perDay } = def.limit === undefined ? DEFAULT_LIMIT : def.limit || {};
  const most = [perHour && `${perHour} times an hour`, perDay && `${perDay} a day`].filter(Boolean).join(', ') || 'no limit';
  lines.push(`At most: ${most}${def.until ? `, until ${plain(def.until)}` : ''}`);
  return lines.join('\n');
}

export class Proposals {
  constructor(stateDir = path.join(home(), 'state')) {
    this.dir = path.join(stateDir, 'proposed');
  }

  list() {
    try {
      return readdirSync(this.dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(path.join(this.dir, f), 'utf8')));
    } catch {
      return [];
    }
  }

  /** Put one aside. Asking again for the same id replaces what was asked before. */
  add(definition, agent, replaces) {
    const all = this.list();
    const same = all.find((p) => p.listener === definition.id);
    if (!same && all.length >= MOST) throw new Error(`${MOST} listeners already wait for approval; see: fourtheye approvals`);
    if (same && JSON.stringify(same.definition) === JSON.stringify(definition)) return same;
    if (same) this.take(same.id);
    const p = { id: randomBytes(4).toString('hex'), listener: definition.id, type: 'listener', at: new Date().toISOString(), agent, replaces, words: inWords(definition), definition };
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(this.dir, `${p.id}.json`), JSON.stringify(p), { mode: 0o600 });
    return p;
  }

  /** Remove and return one, or null. */
  take(id) {
    const found = this.list().find((p) => p.id === id);
    if (found) rmSync(path.join(this.dir, `${found.id}.json`), { force: true });
    return found ?? null;
  }
}
