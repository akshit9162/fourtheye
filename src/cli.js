#!/usr/bin/env node
/**
 * fourtheye run                 run every listener in ~/.fourtheye/listeners
 * fourtheye status              what each listener is doing
 * fourtheye add <file|json>     add or replace a listener on the running daemon
 * fourtheye rm <id>             remove a listener
 * fourtheye try <file> [secs]   run one listener on its own, printing signals instead of acting
 * fourtheye recent [id] [n]     the latest events: when each arrived and what happened to it
 * fourtheye resume <id>         resume a listener that its limit paused
 * fourtheye approvals           actions waiting for approval
 * fourtheye approve <id>        run one
 * fourtheye deny <id>           drop one
 * fourtheye capture [-C repo] "note"  a worktree with an agent's first attempt at the note, in the background;
 *                             you hear back only if it fails
 * fourtheye captures          every capture: running, done or failed
 * fourtheye mcp [--channel [name]]  MCP server (stdio), so agents manage listeners as tools;
 *                             with --channel, also a Claude Code channel for `channel` actions
 */
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { call } from './client.js';
import { Daemon, loadDefinition } from './daemon.js';
import { Listener } from './listener.js';
import { serve } from './mcp.js';
import { listCaptures, startCapture } from './capture.js';

const [cmd, ...args] = process.argv.slice(2);
const need = (x, usage) => {
  if (!x) throw new Error(`usage: ${usage}`);
  return encodeURIComponent(x);
};

const commands = {
  async run() {
    const daemon = await new Daemon().start();
    const stop = async () => { await daemon.stop(); process.exit(0); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  },
  async status() {
    const list = await call('GET', '/listeners');
    if (!list.length) return console.log('no listeners');
    for (const l of list) {
      const c = l.counts;
      console.log(`${l.id} [${l.tenant}] ${l.status}${l.until ? ` until ${l.until}` : ''}  events ${c.events}, signals ${c.signals}, actions ${c.actions}, skipped ${c.skipped}, errors ${c.errors}`);
      if (l.paused) console.log(`  paused ${l.paused.at}: ${l.paused.reason}`);
      for (const p of l.pending) console.log(`  waiting for approval: ${p.type} (${p.id})`);
      for (const s of l.sources) {
        const health = s.failingSince ? `FAILING since ${s.failingSince}: ${s.lastError}` : s.okAt ? `ok ${s.okAt}` : 'not connected yet';
        console.log(`  ${s.name ?? s.type}: ${health}`);
      }
    }
  },
  async add([arg]) {
    if (!arg) throw new Error('usage: fourtheye add <file.json | JSON>');
    const def = existsSync(arg) ? JSON.parse(readFileSync(arg, 'utf8')) : JSON.parse(arg);
    if (!def.id && existsSync(arg)) def.id = path.basename(arg).replace(/\.json$/, '');
    console.log(JSON.stringify(await call('POST', '/listeners', def), null, 2));
  },
  async rm([id]) {
    if (!id) throw new Error('usage: fourtheye rm <id>');
    console.log(JSON.stringify(await call('DELETE', `/listeners/${encodeURIComponent(id)}`)));
  },
  async recent([id, n = '15']) {
    const ids = id ? [id] : (await call('GET', '/listeners')).map((l) => l.id);
    const rows = [];
    for (const l of ids) for (const e of await call('GET', `/listeners/${encodeURIComponent(l)}/recent`)) rows.push({ l, ...e });
    rows.sort((a, b) => a.at.localeCompare(b.at));
    if (!rows.length) return console.log('no events yet');
    for (const e of rows.slice(-Number(n))) {
      console.log(`${e.at}  ${e.l}  ${e.source}  ${e.what}\n    → ${e.outcome}${e.why ? `: ${e.why}` : ''}`);
    }
  },
  async resume([id]) {
    const l = await call('POST', `/listeners/${need(id, 'fourtheye resume <id>')}/resume`);
    console.log(`${l.id}: ${l.status}`);
  },
  async approvals() {
    const list = await call('GET', '/approvals');
    if (!list.length) return console.log('nothing waiting for approval');
    for (const p of list) {
      const what = p.payload.batch ? `${p.payload.count} signals` : JSON.stringify(p.payload.data).slice(0, 120);
      console.log(`${p.id}  ${p.listener} → ${p.type}  ${p.at}\n    ${what}`);
    }
  },
  async approve([id]) {
    await call('POST', `/approvals/${need(id, 'fourtheye approve <id>')}`, { approve: true });
    console.log(`approved ${id}`);
  },
  async deny([id]) {
    await call('POST', `/approvals/${need(id, 'fourtheye deny <id>')}`, { approve: false });
    console.log(`denied ${id}`);
  },
  async capture(argv) {
    const i = argv.indexOf('-C');
    const repo = i < 0 ? process.cwd() : path.resolve(argv[i + 1] ?? '.');
    const note = argv.filter((_, k) => i < 0 || (k !== i && k !== i + 1)).join(' ');
    if (!note.trim()) throw new Error('usage: fourtheye capture [-C repo] "note"');
    console.log(`captured → ${startCapture({ note, repo }).dir}`);
  },
  async captures() {
    const list = listCaptures();
    if (!list.length) return console.log('no captures');
    for (const c of list) console.log(`${c.status.padEnd(8)} ${c.name}
    ${c.note}${c.summary ? `\n    ${c.summary}` : ''}`);
  },
  async mcp(argv) {
    const i = argv.indexOf('--channel');
    const channel = i < 0 ? undefined : argv[i + 1] && !argv[i + 1].startsWith('-') ? argv[i + 1] : 'default';
    serve(process.stdin, process.stdout, { channel });
  },
  async try([file, secs = '60']) {
    if (!file) throw new Error('usage: fourtheye try <listener file> [seconds]');
    const def = await loadDefinition(path.resolve(file));
    const text = def.actions.find((a) => a.text)?.text;
    def.actions = [{ type: 'log', ...(text && { text }) }];
    def.emitInitial ??= true;
    def.limit = false; // a first look at a busy source is not a loop
    const listener = new Listener(def, {
      stateDir: mkdtempSync(path.join(tmpdir(), 'fourtheye-try-')),
      onAlert: (t) => console.log(`ALERT ${t}`),
    }).start();
    console.log(`trying ${def.id} for ${secs}s (actions replaced by log; shows what the sources already hold)`);
    await new Promise((r) => setTimeout(r, Number(secs) * 1000));
    await listener.stop();
    console.log(JSON.stringify(listener.describe(), null, 2));
    process.exit(0);
  },
};

const fn = commands[cmd];
if (!fn) {
  console.log(readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0].replace(/^#!.*\n\/\*\*\n?/, '').replace(/^ \* ?/gm, ''));
  process.exit(cmd ? 1 : 0);
}
fn(args).catch((err) => {
  console.error(`fourtheye: ${err.message}`);
  process.exit(1);
});
