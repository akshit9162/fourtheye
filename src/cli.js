#!/usr/bin/env node
/**
 * lookout run                 run every listener in ~/.lookout/listeners
 * lookout status              what each listener is doing
 * lookout add <file|json>     add or replace a listener on the running daemon
 * lookout rm <id>             remove a listener
 * lookout try <file> [secs]   run one listener on its own, printing signals instead of acting
 * lookout resume <id>         resume a listener that its limit paused
 * lookout approvals           actions waiting for approval
 * lookout approve <id>        run one
 * lookout deny <id>           drop one
 * lookout mcp [--channel [name]]  MCP server (stdio), so agents manage listeners as tools;
 *                             with --channel, also a Claude Code channel for `channel` actions
 */
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { call } from './client.js';
import { Daemon, loadDefinition } from './daemon.js';
import { Listener } from './listener.js';
import { serve } from './mcp.js';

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
    if (!arg) throw new Error('usage: lookout add <file.json | JSON>');
    const def = existsSync(arg) ? JSON.parse(readFileSync(arg, 'utf8')) : JSON.parse(arg);
    if (!def.id && existsSync(arg)) def.id = path.basename(arg).replace(/\.json$/, '');
    console.log(JSON.stringify(await call('POST', '/listeners', def), null, 2));
  },
  async rm([id]) {
    if (!id) throw new Error('usage: lookout rm <id>');
    console.log(JSON.stringify(await call('DELETE', `/listeners/${encodeURIComponent(id)}`)));
  },
  async resume([id]) {
    const l = await call('POST', `/listeners/${need(id, 'lookout resume <id>')}/resume`);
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
    await call('POST', `/approvals/${need(id, 'lookout approve <id>')}`, { approve: true });
    console.log(`approved ${id}`);
  },
  async deny([id]) {
    await call('POST', `/approvals/${need(id, 'lookout deny <id>')}`, { approve: false });
    console.log(`denied ${id}`);
  },
  async mcp(argv) {
    const i = argv.indexOf('--channel');
    const channel = i < 0 ? undefined : argv[i + 1] && !argv[i + 1].startsWith('-') ? argv[i + 1] : 'default';
    serve(process.stdin, process.stdout, { channel });
  },
  async try([file, secs = '60']) {
    if (!file) throw new Error('usage: lookout try <listener file> [seconds]');
    const def = await loadDefinition(path.resolve(file));
    const text = def.actions.find((a) => a.text)?.text;
    def.actions = [{ type: 'log', ...(text && { text }) }];
    def.emitInitial ??= true;
    const listener = new Listener(def, {
      stateDir: mkdtempSync(path.join(tmpdir(), 'lookout-try-')),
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
  console.error(`lookout: ${err.message}`);
  process.exit(1);
});
