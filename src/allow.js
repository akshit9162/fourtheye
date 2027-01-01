/**
 * What an agent may start by itself, so one that runs for days can choose what it hears while the person is away.
 * The person allows it once: `fourtheye allow claude-code`. Anything beyond that waits for them, as it does for
 * an agent nobody allowed.
 *
 * An allowed listener comes from the index, hears only public things (unless `personal`), runs nothing, can only
 * wake an agent session, keeps the wake limit, and ends by itself. As with proposals, this is a stop for a model
 * that means well or was talked into something. A program that runs as you could write the listener file itself.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { DEFAULT_LIMIT } from './listener.js';
import { runsCode } from './proposals.js';
import { isPublic } from './safe-post.js';
import { ms } from './util.js';

const DAY = 86_400_000;
const LONGEST = 30 * DAY;
const MOST = 50;
const FIELDS = new Set(['id', 'use', 'with', 'when', 'becomes', 'until', 'quiet', 'batch', 'limit', 'missing', 'notice', 'recheck', 'do']);
const PERSONAL = new Set(['imap', 'outlook', 'calendar', 'folder', 'notifications', 'github']);
const WAKES = { event: ['type', 'text', 'description', 'filters', 'full'], channel: ['type', 'text'] };

/** Mail servers a password may go to without the person having named them. */
const MAIL = new Set(['imap.gmail.com', 'outlook.office365.com', 'imap.mail.me.com', 'imap.fastmail.com', 'imap.mail.yahoo.com', 'imap.zoho.com', 'imap.zoho.in']);

/** The types of sources that would send a password or token to an address the agent chose. */
export const sendsSecret = (raw, def) => def.sources.filter((s) => {
  if (s.type === 'imap') return !(raw.use && MAIL.has(s.host));
  return String(s.auth ?? '').startsWith('env:') || ['passwordEnv', 'bearerEnv', 'tokenEnv'].some((k) => s[k]) || (s.type === 'mcp-events' && s.secretEnv);
}).map((s) => s.type);

/** Whether a URL names something on the internet, as far as its spelling tells. */
function isOutside(text) {
  if (!URL.canParse(text)) return false;
  const { protocol, hostname } = new URL(text); // it also turns 2130706433 into 127.0.0.1
  const host = hostname.replace(/^\[|\]$/g, '');
  if (!['https:', 'http:', 'wss:', 'ws:'].includes(protocol)) return false;
  return isIP(host) ? isPublic(host) : host.includes('.') && !/\.(local|internal|localhost|lan|home|home\.arpa)\.?$/i.test(host);
}

export class Allowed {
  constructor(dir) {
    this.file = path.join(dir, 'allowed-agents.json');
    try {
      this.agents = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {
      this.agents = {};
    }
  }

  get(agent) {
    return Object.hasOwn(this.agents, agent) ? this.agents[agent] : undefined;
  }

  save() {
    mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.agents, null, 2), { mode: 0o600 });
  }

  allow(agent, { most = 10, life = '7d', personal = false } = {}) {
    if (typeof agent !== 'string' || !agent || agent.length > 80) throw new Error('name the agent, as "fourtheye approvals" shows it: claude-code');
    if (!Number.isInteger(most) || most < 1 || most > MOST) throw new Error(`"most" is how many listeners at once, 1 to ${MOST}`);
    if (!(ms(life) > 0 && ms(life) <= LONGEST)) throw new Error('"life" is how long each may run, at most 30d');
    this.agents[agent] = { most, life, personal: personal === true, since: new Date().toISOString() };
    this.save();
    return { agent, ...this.agents[agent] };
  }

  remove(agent) {
    if (!this.get(agent)) return false;
    delete this.agents[agent];
    this.save();
    return true;
  }

  /**
   * Whether `agent` may start this itself. `def` is `raw` as it would run, `mine` the ids it has running, `theirs`
   * whether the id belongs to a listener it did not start. Returns null if nobody allowed the agent anything, or
   * { why } it has to wait, or { definition } to run, with its end and limit set.
   */
  judge(agent, raw, def, { mine, theirs }) {
    const grant = this.get(agent);
    if (!grant) return null;
    const wait = (why) => ({ why });
    if (theirs) return wait(`"${raw.id}" is not one it started`);
    if (!raw.use) return wait('only listeners from the index ("use") are allowed without asking');
    const extra = Object.keys(raw).filter((k) => raw[k] !== undefined && !FIELDS.has(k));
    if (extra.length) return wait(`"${extra.join('", "')}" is not allowed without asking`);
    if (raw.recheck?.run || runsCode(def).length) return wait(raw.recheck?.run ? '"recheck" may not run a command without asking' : 'it would run a command');
    const fine = raw.do !== undefined && def.actions.length && def.actions.every((a) => Object.hasOwn(WAKES, a.type) && Object.keys(a).every((k) => WAKES[a.type].includes(k)));
    if (!fine) return wait('without asking, a listener may only wake an agent session: one "event" or "channel" action and its text');
    const { perHour = DEFAULT_LIMIT.perHour, ...rest } = raw.limit ?? {};
    if (raw.limit === false || !(perHour > 0 && perHour <= DEFAULT_LIMIT.perHour)) return wait(`"limit" can't be over ${DEFAULT_LIMIT.perHour} an hour without asking`);
    if (!grant.personal && def.sources.some((s) => PERSONAL.has(s.type))) return wait('it listens to your own accounts or files');
    if (sendsSecret(raw, def).length) return wait('it would send a password to an address the agent chose');
    if (def.sources.some((s) => s.url !== undefined && !isOutside(s.url))) return wait('it has to be a public address');
    if (!mine.includes(raw.id) && mine.length >= grant.most) return wait(`it may have ${grant.most} listeners at once, and has ${mine.join(', ')}. Removing one makes room`);
    const end = Date.now() + ms(grant.life);
    const asked = raw.until === undefined ? end : Number.isNaN(Date.parse(raw.until)) ? Date.now() + ms(raw.until) : Date.parse(raw.until);
    // A date, since a duration counts from when this id was first used.
    return { definition: { ...raw, limit: { ...rest, perHour }, until: new Date(Math.min(asked, end)).toISOString() } };
  }
}
