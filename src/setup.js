/**
 * `fourtheye setup [claude] [codex] [gemini]`: keep fourtheye running, and connect it to the agents on this computer.
 * `--undo` takes back what it did, and only that: what was there before is left alone.
 *
 * On a Mac it is a launchd agent, on Linux a systemd user service. Either starts it at login and again after a
 * crash. A service has no shell, so it gets today's PATH, and what a listener reads from the environment goes in
 * ~/.fourtheye/env (NAME=value, one a line).
 */
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { api, call } from './client.js';
import { home } from './state.js';
import { sleep } from './util.js';

const CLI = fileURLToPath(new URL('./cli.js', import.meta.url));
const NAME = 'fourtheye';
const notes = () => path.join(home(), 'setup.json'); // what setup did, for --undo

/** What a second fourtheye, with its own port or home, has to be told. */
const own = () => ['FOURTHEYE_HOME', 'FOURTHEYE_PORT'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]);
const env = (flag) => own().flatMap(([k, v]) => [flag, `${k}=${v}`]);
const mcp = () => [process.execPath, CLI, 'mcp'];

async function run(cmd, ...args) {
  try {
    return { ok: true, out: (await promisify(execFile)(cmd, args, { timeout: 60_000 })).stdout };
  } catch (err) {
    const said = String(err.stderr || err.stdout || err.message).trim().split('\n').at(-1);
    return { ok: false, missing: err.code === 'ENOENT', why: said };
  }
}

const AGENTS = {
  claude: {
    title: 'Claude Code',
    has: async () => (await run('claude', 'mcp', 'get', NAME)).ok,
    add: () => ['mcp', 'add', NAME, '-s', 'user', ...env('-e'), '--', ...mcp()],
    remove: ['mcp', 'remove', NAME, '-s', 'user'],
  },
  codex: {
    title: 'Codex',
    has: async () => (await run('codex', 'mcp', 'get', NAME)).ok,
    add: () => ['mcp', 'add', NAME, ...env('--env'), '--', ...mcp()],
    remove: ['mcp', 'remove', NAME],
  },
  gemini: {
    title: 'Gemini CLI',
    async has() { // its own list starts every server to see if it answers
      try {
        return Boolean(JSON.parse(readFileSync(path.join(homedir(), '.gemini', 'settings.json'), 'utf8')).mcpServers?.[NAME]);
      } catch {
        return false;
      }
    },
    add: () => ['mcp', 'add', '-s', 'user', ...env('-e'), NAME, ...mcp()],
    remove: ['mcp', 'remove', NAME, '-s', 'user'],
  },
};

const xml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const unit = (s) => `"${s.replace(/[\\"]/g, '\\$&').replaceAll('%', '%%')}"`; // systemd's quoting
const vars = () => [['PATH', process.env.PATH ?? '/usr/bin:/bin'], ...own()];
const suffix = (mark) => (process.env.FOURTHEYE_PORT ? `${mark}${process.env.FOURTHEYE_PORT}` : ''); // so a second one doesn't replace the first

/** How this system keeps a program running: the file that says so, and the commands that start and stop it. */
function service(platform = process.env.FOURTHEYE_PLATFORM ?? process.platform) {
  if (platform === 'darwin') {
    const label = `dev.${NAME}${suffix('.')}`;
    const file = path.join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
    const log = xml(path.join(home(), 'daemon.log'));
    const domain = `gui/${process.getuid()}`;
    return {
      file,
      text: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>${[process.execPath, CLI, 'run'].map((a) => `<string>${xml(a)}</string>`).join('')}</array>
  <key>EnvironmentVariables</key><dict>${vars().map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`).join('')}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
</dict></plist>
`,
      start: [['launchctl', 'bootstrap', domain, file]],
      stop: [['launchctl', 'bootout', `${domain}/${label}`]],
    };
  }
  if (platform === 'linux') {
    const name = `${NAME}${suffix('-')}.service`;
    return {
      file: path.join(homedir(), '.config', 'systemd', 'user', name),
      text: `[Unit]
Description=fourtheye, listeners for AI agents

[Service]
ExecStart=${[process.execPath, CLI, 'run'].map((a) => unit(a).replaceAll('$', '$$$$')).join(' ')}
${vars().map(([k, v]) => `Environment=${unit(`${k}=${v}`)}`).join('\n')}
Restart=always
RestartSec=30

[Install]
WantedBy=default.target
`,
      start: [['systemctl', '--user', 'daemon-reload'], ['systemctl', '--user', 'enable', '--now', name]],
      stop: [['systemctl', '--user', 'disable', '--now', name]],
    };
  }
  return null;
}

const answers = () => call('GET', '/listeners').then(() => true, (err) => !/is not running/.test(err.message));

/** Keep it running. Returns the service file if it made one. */
async function keepRunning(say) {
  if (await answers()) return say(`fourtheye: already running at ${api()}`);
  const byHand = 'Keep "fourtheye run" going yourself instead';
  const s = service();
  if (!s) return say(`fourtheye: setup can't keep it running on ${process.platform}. ${byHand}.`, true);
  mkdirSync(path.dirname(s.file), { recursive: true });
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(s.file, s.text, { flag: 'wx' }); // not over one someone else made
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    return say(`fourtheye: not running, though ${s.file} is there. Start that one, or move it away and run setup again.`, true);
  }
  for (const c of s.start) {
    const r = await run(...c);
    if (r.ok) continue;
    rmSync(s.file, { force: true });
    return say(`fourtheye: ${r.missing ? `this computer has no ${c[0]}` : `${c[0]} said: ${r.why}`}. ${byHand}.`, true);
  }
  for (let i = 0; i < 40; i++) {
    if (await answers()) {
      say(`fourtheye: running, and starts again when you log in (${s.file})`);
      return s.file;
    }
    await sleep(250);
  }
  say(`fourtheye: started, but it doesn't answer yet. See ${path.join(home(), 'daemon.log')}`, true);
  return s.file;
}

async function connect(name, say) {
  const { title, has, add } = AGENTS[name];
  if (await has()) return say(`${title}: already connected`);
  const r = await run(name, ...add());
  if (!r.ok) return say(`${title}: not connected: ${r.why}`, true);
  say(`${title}: connected`);
  return name;
}

const before = () => {
  try {
    return JSON.parse(readFileSync(notes(), 'utf8'));
  } catch {
    return { agents: [] };
  }
};

/** Returns false if something didn't work. `say(line, failed)` prints. */
export async function setup(names, print = console.log) {
  for (const n of names) if (!AGENTS[n]) throw new Error(`setup knows claude, codex and gemini, not "${n}". Any other MCP client can run: fourtheye mcp`);
  if (CLI.includes(`${path.sep}_npx${path.sep}`)) throw new Error('npx may delete this copy, and setup needs one that stays: npm install -g fourtheye, then fourtheye setup');
  let fine = true;
  const say = (line, failed) => { if (failed) fine = false; print(line); };
  const file = await keepRunning(say);
  const found = [];
  for (const n of Object.keys(AGENTS)) if (names.length ? names.includes(n) : !(await run(n, '--version')).missing) found.push(n);
  const added = [];
  for (const n of found) if (await connect(n, say)) added.push(n);
  const done = before();
  mkdirSync(home(), { recursive: true });
  writeFileSync(notes(), JSON.stringify({ service: file ?? done.service, agents: [...new Set([...done.agents, ...added])] }));
  if (!found.length) print('No agent found. Claude Code, Codex and Gemini CLI are connected by themselves; any other MCP client can run: fourtheye mcp');
  else print('\nOpen a new session and say what to watch for: "When Stripe posts a design job, compare it with ~/cv.md and tell me if I should apply."');
  return fine;
}

export async function undo(print = console.log) {
  const done = before();
  let fine = true;
  for (const n of done.agents) {
    const r = await run(n, ...AGENTS[n].remove);
    fine &&= r.ok;
    print(`${AGENTS[n].title}: ${r.ok ? 'disconnected' : `not disconnected: ${r.why}`}`);
  }
  const s = service();
  if (done.service && done.service === s?.file) {
    for (const c of s.stop) await run(...c); // it may have stopped already
    rmSync(s.file, { force: true });
    print('fourtheye: stopped, and no longer starts by itself');
  }
  if (fine) rmSync(notes(), { force: true });
  print(`Your listeners are still in ${path.join(home(), 'listeners')}`);
  return fine;
}
