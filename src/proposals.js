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
const short = (s, n = 300) => (s.length > n ? `${s.slice(0, n)}…` : s);
const plain = (v) => short(typeof v === 'string' ? v : JSON.stringify(v));

/** What a listener does, in fourtheye's words and from its definition, never in the agent's. */
export function inWords(raw) {
  const def = normalize(raw);
  const where = (s) => s.url ?? s.command ?? s.path ?? s.user ?? s.repo ?? s.apps?.join(', ') ?? s.tool;
  const lines = def.sources.map((s) => `Listens to: ${s.type}${where(s) ? ` ${plain(where(s))}` : ''}${s.event ? `, event ${plain(s.event)}` : ''}`);
  if (def.missing) lines.push(`Acts when it does NOT happen: ${plain(def.missing)}`);
  if (def.when) lines.push(`Only when: ${plain(def.when)}`);
  for (const a of def.actions) {
    const what = { command: a.run, webhook: a.url, agent: `${a.service} ${a.agent ?? ''}` }[a.type];
    lines.push(`Then: ${a.type}${what ? ` ${plain(what)}` : ''}${a.approve ? ' (asks you each time)' : ''}`);
  }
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
