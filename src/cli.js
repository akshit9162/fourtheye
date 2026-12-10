#!/usr/bin/env node
/**
 * lookout run                 run every listener in ~/.lookout/listeners
 * lookout status              what each listener is doing
 * lookout add <file|json>     add or replace a listener on the running daemon
 * lookout rm <id>             remove a listener
 * lookout try <file> [secs]   run one listener on its own, printing signals instead of acting
 */
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Daemon, loadDefinition } from './daemon.js';
import { Listener } from './listener.js';

const [cmd, ...args] = process.argv.slice(2);
const api = `http://127.0.0.1:${process.env.LOOKOUT_PORT ?? 7457}`;
const auth = process.env.LOOKOUT_TOKEN ? { authorization: `Bearer ${process.env.LOOKOUT_TOKEN}` } : {};

async function call(method, route, body) {
  const res = await fetch(`${api}${route}`, {
    method,
    headers: { 'content-type': 'application/json', ...auth },
    body: body && JSON.stringify(body),
  }).catch(() => {
    throw new Error(`lookout is not running at ${api} (start it with: lookout run)`);
  });
  const out = await res.json();
  if (!res.ok) throw new Error(out.error ?? `HTTP ${res.status}`);
  return out;
}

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
      console.log(`${l.id} [${l.tenant}] ${l.status}${l.until ? ` until ${l.until}` : ''}  events ${c.events}, signals ${c.signals}, actions ${c.actions}, errors ${c.errors}`);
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
