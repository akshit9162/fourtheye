#!/usr/bin/env node
/**
 * fourtheye <command>
 *
 * fourtheye setup [agent]       start here: keep it running, and connect Claude Code, Codex and Gemini CLI (--undo takes it back)
 * fourtheye run                 run every listener in ~/.fourtheye/listeners
 * fourtheye open                see and manage all of it on a page in your browser
 * fourtheye status              what each listener is doing
 * fourtheye add <file|json>     add or replace a listener on the running daemon
 * fourtheye rm <id>             remove a listener
 * fourtheye find [words]       search the listener index: what can wake an agent, and what to fill in
 * fourtheye try <file> [secs]   run one listener on its own, printing signals instead of acting
 * fourtheye replay <id|file> [7d] [--wait 6h]  when a listener would have woken your agent in the last week, without waking it
 * fourtheye recent [id] [n]     the latest events: when each arrived and what happened to it
 * fourtheye useful <wake>       that wake was worth it, and fourtheye useless <wake>: it was not. `recent` shows each wake's id,
 *                             and `replay` then says what a changed rule would do to the ones you marked
 * fourtheye pause <id>          hold what a listener hears until you resume it
 * fourtheye resume <id>         resume a listener that you or its limit paused; what it held comes as one wake
 * fourtheye approvals           actions waiting for approval, and listeners an agent asked for
 * fourtheye connections         apps signed in to hear your events from elsewhere, such as ChatGPT
 * fourtheye disconnect <id>     sign one out
 * fourtheye approve <id>        say yes to one
 * fourtheye deny <id>           drop one
 * fourtheye allow [agent] [--most 10] [--life 7d] [--personal]  let an agent start some listeners itself: public things
 *                             from the index that only wake it. --personal adds your mail, calendar, files and apps
 * fourtheye disallow <agent>    it asks you again, and what it started stops
 * fourtheye wrote <link|id>     your agent wrote this: don't wake it when it comes back as an event
 * fourtheye wrote --hook        the same, as a Claude Code PostToolUse hook (reads the tool call on stdin)
 * fourtheye login outlook <application id> [--as name] [--tenant id]  sign in once, for `outlook` sources
 * fourtheye login mcp <server url> [--client-id id] [--scope "read"]  sign in to an MCP server in your browser, for `mcp` and `mcp-events` sources
 * fourtheye mcp [--channel [name]]  MCP server (stdio), so agents manage listeners as tools;
 *                             with --channel, also a Claude Code channel for `channel` actions
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { api, call } from './client.js';
import { Daemon, loadDefinition, readJson } from './daemon.js';
import { replay, report } from './replay.js';
import { setup, undo } from './setup.js';
import { home, secureHome } from './state.js';
import { find } from './index.js';
import { Listener } from './listener.js';
import { serve } from './mcp.js';
import { login as loginMcp } from './mcp-auth.js';
import { login } from './microsoft.js';
import { recordWrite, writeFromToolCall } from './writes.js';

const [cmd, ...args] = process.argv.slice(2);
const need = (x, usage) => {
  if (!x) throw new Error(`usage: ${usage}`);
  return encodeURIComponent(x);
};

/** A listener from the listeners folder by its id, whatever its file is called. */
async function installed(id) {
  const dir = path.join(home(), 'listeners');
  for (const f of existsSync(dir) ? readdirSync(dir).filter((n) => /\.(json|js|mjs)$/.test(n)) : []) {
    const def = await loadDefinition(path.join(dir, f)).catch(() => null); // a broken file is another listener's problem
    if (def?.id === id) return def;
  }
  throw new Error(`there is no listener or file called ${id}`);
}

const ALIASES = { remove: 'rm', list: 'status' }; // what people type first

async function markWake(wake, useful) {
  if (!wake) throw new Error(`usage: fourtheye ${useful ? 'useful' : 'useless'} <wake>, with an id from fourtheye recent`);
  for (const { id } of await call('GET', '/listeners')) {
    if (!(await call('GET', `/listeners/${encodeURIComponent(id)}/recent`)).some((e) => e.wake === wake)) continue;
    const { useful: yes, notUseful: no } = await call('POST', `/listeners/${encodeURIComponent(id)}/marks`, { wake, useful });
    return console.log(`${id}: marked ${useful ? 'useful' : 'not useful'}. ${yes} useful and ${no} not so far`);
  }
  throw new Error(`no wake ${wake}; fourtheye recent lists the latest`);
}

const commands = {
  async setup(argv) {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { undo: { type: 'boolean' } } });
    if (!(await (values.undo ? undo() : setup(positionals)))) process.exitCode = 1;
  },
  async run() {
    const env = path.join(home(), 'env'); // a service has no shell to get these from; what is set already stays
    if (existsSync(env)) process.loadEnvFile(env);
    const daemon = await new Daemon({ token: secureHome() }).start();
    const stop = async () => { await daemon.stop(); process.exit(0); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  },
  async status() {
    const list = await call('GET', '/listeners');
    const skipped = await call('GET', '/skipped').catch(() => []); // a daemon from before 0.8.1 has no such route
    if (!list.length && !skipped.length) return console.log('no listeners; "fourtheye find" shows what can wake your agent');
    for (const s of skipped) console.log(`${s.file} NOT RUNNING: ${s.error}`);
    for (const l of list) {
      const c = l.counts;
      console.log(`${l.id} [${l.tenant}] ${l.status}${l.until ? ` until ${l.until}` : ''}  events ${c.events}, own ${c.own}, signals ${c.signals}, actions ${c.actions}, skipped ${c.skipped}, errors ${c.errors}`);
      if (l.missing?.deadline) console.log(`  acts if nothing matches by ${l.missing.deadline}${l.missing.last ? `; last seen ${l.missing.last.time}` : ''}`);
      if (l.waiting) console.log(`  ${l.waiting} match${l.waiting === 1 ? '' : 'es'} waiting to be checked again`);
      if (l.working) console.log(`  ${l.working} cloud agent${l.working === 1 ? '' : 's'} still working`);
      if (l.held) console.log(`  holding ${l.held} event${l.held === 1 ? '' : 's'} for one wake later`);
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
    const def = existsSync(arg) ? readJson(arg) : JSON.parse(arg);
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
    let told; // events that shared a wake share its answer
    for (const e of rows.slice(-Number(n))) {
      const mark = e.useful === undefined ? '' : e.useful ? ', useful' : ', not useful';
      console.log(`${e.at}  ${e.l}  ${e.source}  ${e.what}\n    → ${e.outcome}${e.why ? `: ${e.why}` : ''}${e.wake ? `  (wake ${e.wake}${mark})` : ''}`);
      if (e.said && e.wake !== told) console.log(`    it said: ${e.said.replace(/\n/g, '\n      ')}`);
      told = e.wake;
    }
  },
  async open() {
    const { code } = await call('POST', '/ui/code');
    const url = `${api()}/ui#${code}`;
    await promisify(execFile)(process.platform === 'darwin' ? 'open' : 'xdg-open', [url]).catch(() => {}); // no browser here: the address is enough
    console.log(`${url}\n(works once, for a minute)`);
  },
  useful: ([wake]) => markWake(wake, true),
  useless: ([wake]) => markWake(wake, false),
  async pause([id]) {
    const l = await call('POST', `/listeners/${need(id, 'fourtheye pause <id>')}/pause`);
    console.log(`${l.id}: ${l.status}`);
  },
  async resume([id]) {
    const l = await call('POST', `/listeners/${need(id, 'fourtheye resume <id>')}/resume`);
    console.log(`${l.id}: ${l.status}`);
  },
  async approvals() {
    const list = await call('GET', '/approvals');
    if (!list.length) return console.log('nothing waiting for approval');
    for (const p of list) {
      if (p.type === 'connection') {
        console.log(`${p.id}  ${p.words.replaceAll('\n', '\n    ')}`);
        continue;
      }
      if (p.type === 'listener') {
        console.log(`${p.id}  ${p.agent} wants ${p.replaces ? 'to replace the listener' : 'a new listener,'} ${p.listener}  ${p.at}\n    ${p.words.replaceAll('\n', '\n    ')}`);
        continue;
      }
      const what = p.payload.notice ?? (p.payload.batch ? `${p.payload.count} signals` : JSON.stringify(p.payload.data).slice(0, 120));
      console.log(`${p.id}  ${p.listener} → ${p.type}  ${p.at}\n    ${what}`);
    }
  },
  async connections() {
    const list = await call('GET', '/connections');
    if (!list.length) return console.log('no app is connected');
    for (const c of list) console.log(`${c.id}  ${c.name}  since ${c.connected}`);
  },
  async disconnect([id]) {
    await call('DELETE', `/connections/${need(id, 'fourtheye disconnect <id>')}`);
    console.log(`disconnected ${id}`);
  },
  async approve([id]) {
    await call('POST', `/approvals/${need(id, 'fourtheye approve <id>')}`, { approve: true });
    console.log(`approved ${id}`);
  },
  async deny([id]) {
    await call('POST', `/approvals/${need(id, 'fourtheye deny <id>')}`, { approve: false });
    console.log(`denied ${id}`);
  },
  async allow(argv) {
    const { values, positionals: [agent] } = parseArgs({ args: argv, allowPositionals: true, options: { most: { type: 'string' }, life: { type: 'string' }, personal: { type: 'boolean' } } });
    if (!agent) {
      const list = await call('GET', '/allow');
      if (!list.length) return console.log('no agent may start listeners by itself; each one waits for you');
      for (const a of list) console.log(`${a.agent}  up to ${a.most} at once, each for ${a.life}${a.personal ? ', your own accounts and files too' : ''}${a.running.length ? `\n    started: ${a.running.join(', ')}` : ''}`);
      return;
    }
    const a = await call('POST', '/allow', { agent, ...(values.most && { most: Number(values.most) }), life: values.life, personal: values.personal });
    console.log(`${a.agent} may now start up to ${a.most} listeners from the index without asking, each for ${a.life} at most. They can only wake an agent session, and run nothing.`);
    console.log(a.personal ? 'That includes your mail, calendar, files and app notifications.' : 'Your mail, calendar, files and app notifications still need your yes (--personal changes that).');
    console.log(`To take it back: fourtheye disallow ${a.agent}`);
  },
  async disallow([agent]) {
    const r = await call('DELETE', `/allow/${need(agent, 'fourtheye disallow <agent>')}`);
    console.log(`${r.agent} asks you again${r.stopped.length ? `; stopped ${r.stopped.join(', ')}` : ''}`);
  },
  async find(request) {
    const found = find(request.join(' '));
    if (!found.length) return console.log('nothing matches; "fourtheye find" lists everything');
    for (const e of found) {
      console.log(`${e.id}\n    wakes you when ${e.wakes}`);
      const example = Object.fromEntries(Object.entries(e.params ?? {}).map(([k, p]) => [k, p.example]));
      if (e.params) console.log(`    { "use": "${e.id}"${Object.keys(example).length ? `, "with": ${JSON.stringify(example)}` : ''} }`);
      if (e.needs) console.log(`    needs ${e.needs.join('; ')}`);
    }
  },
  async wrote([what]) {
    if (!what) throw new Error('usage: fourtheye wrote <link|id>, or fourtheye wrote --hook');
    if (what !== '--hook') return console.log(`recorded ${recordWrite(what)}`);
    const id = writeFromToolCall(JSON.parse(readFileSync(0, 'utf8')));
    if (id) recordWrite(id);
  },
  async login(argv) {
    const { values, positionals: [service, clientId] } = parseArgs({ args: argv, allowPositionals: true, options: { as: { type: 'string' }, tenant: { type: 'string' }, 'client-id': { type: 'string' }, scope: { type: 'string' } } });
    if (service === 'mcp' && clientId) {
      await loginMcp(clientId, { clientId: values['client-id'], scope: values.scope });
      return console.log(`signed in; "mcp" and "mcp-events" sources can now use ${clientId}`);
    }
    if (service !== 'outlook' || !clientId) throw new Error('usage: fourtheye login outlook <application id> [--as name] [--tenant id], or fourtheye login mcp <server url>');
    await login(clientId, { account: values.as, tenant: values.tenant });
    console.log('signed in; "outlook" sources can now read who emailed you, the subject and the date');
  },
  async mcp(argv) {
    const i = argv.indexOf('--channel');
    const channel = i < 0 ? undefined : argv[i + 1] && !argv[i + 1].startsWith('-') ? argv[i + 1] : 'default';
    serve(process.stdin, process.stdout, { channel });
  },
  async replay(argv) {
    const { values, positionals: [what, span = '7d'] } = parseArgs({ args: argv, allowPositionals: true, options: { wait: { type: 'string' } } });
    if (!what) throw new Error('usage: fourtheye replay <listener id or file> [7d] [--wait 6h]');
    const def = existsSync(what) ? await loadDefinition(path.resolve(what)) : await installed(what);
    console.log(report(await replay(def, { span, wait: values.wait })));
    process.exit(0); // a source that was asked may still hold a connection
  },
  async try([file, secs = '60']) {
    if (!file) throw new Error('usage: fourtheye try <listener file> [seconds]');
    if (!existsSync(file)) throw new Error(`there is no file ${path.resolve(file)}`);
    const def = await loadDefinition(path.resolve(file));
    const text = def.actions.find((a) => a.text)?.text;
    def.actions = [{ type: 'log', ...(text && { text }) }];
    delete def.notice; // the preview is for you, not the agent
    if (def.batch?.auto) delete def.batch;
    delete def.quiet;
    delete def.recheck;
    def.history = false;
    def.emitInitial ??= true;
    def.limit = false; // a first look at a busy source is not a loop
    const listener = new Listener(def, {
      stateDir: mkdtempSync(path.join(tmpdir(), 'fourtheye-try-')),
      onAlert: (t) => console.log(`ALERT ${t}`),
    }).start();
    console.log(`trying ${def.id} for ${secs}s (actions replaced by log; shows what the sources already hold)`);
    await new Promise((r) => setTimeout(r, Number(secs) * 1000));
    await listener.flush(); // a group still waiting for its window
    await listener.stop();
    console.log(JSON.stringify(listener.describe(), null, 2));
    process.exit(0);
  },
};

if (['--version', '-v', 'version'].includes(cmd)) {
  console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  process.exit(0);
}
if (!cmd || ['--help', '-h', 'help'].includes(cmd)) {
  console.log(readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0].replace(/^#!.*\n\/\*\*\n?/, '').replace(/^ \* ?/gm, ''));
  process.exit(0);
}
const name = Object.hasOwn(ALIASES, cmd) ? ALIASES[cmd] : cmd;
const fn = Object.hasOwn(commands, name) && commands[name];
if (!fn) {
  console.error(`fourtheye: there is no command "${cmd}"; "fourtheye help" lists them`);
  process.exit(1);
}
fn(args).catch((err) => {
  console.error(`fourtheye: ${err.message}`);
  process.exit(1);
});
