// `fourtheye setup`: kept running, and connected to the agents on this computer. Every program here is a stand-in.
import { tmp } from './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { Daemon } from '../src/daemon.js';

const CLI = path.resolve('src/cli.js');

/** A home and a PATH with only the given programs in it. Each writes down how it was called. */
function computer(programs) {
  const home = tmp();
  const bin = path.join(home, 'bin');
  const calls = path.join(home, 'calls');
  mkdirSync(bin);
  for (const [name, body] of Object.entries(programs)) writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${calls}'\n${body}\n`, { mode: 0o755 });
  return { home, bin, calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []) };
}
// Starts what the service file says, as launchd and systemd would.
const startsIt = (file) => `case "$*" in *bootstrap*|*enable*) node=$(command -v true); (FOURTHEYE_PORT=$TEST_PORT FOURTHEYE_HOME=$TEST_HOME '${process.execPath}' '${CLI}' run > /dev/null 2>&1 & echo $! > '${file}');; esac; case "$*" in *bootout*|*disable*) kill $(cat '${file}' 2>/dev/null) 2>/dev/null;; esac; exit 0`;

async function port() {
  const d = await new Daemon({ dir: tmp(), port: 0, stateDir: tmp() }).start();
  const { port: p } = d;
  await d.stop();
  return p;
}
const setup = (c, p, args = [], platform = 'darwin') => promisify(execFile)(process.execPath, [CLI, 'setup', ...args], {
  env: { HOME: c.home, PATH: `${c.bin}:/usr/bin:/bin`, FOURTHEYE_HOME: path.join(c.home, 'my "eye" & home'), FOURTHEYE_PORT: String(p), TEST_PORT: String(p), TEST_HOME: path.join(c.home, 'my "eye" & home'), FOURTHEYE_PLATFORM: platform },
});

for (const platform of ['darwin', 'linux']) {
  test(`setup on ${platform} keeps fourtheye running and connects the agents it finds, and --undo takes it all back`, async (t) => {
    const pid = path.join(tmp(), 'pid');
    const c = computer({ launchctl: startsIt(pid), systemctl: startsIt(pid), claude: 'case "$*" in *get*) exit 1;; esac', codex: 'case "$*" in *get*) exit 1;; esac', gemini: '' });
    t.after(() => { try { process.kill(Number(readFileSync(pid, 'utf8'))); } catch {} });
    const p = await port();
    const { stdout } = await setup(c, p, [], platform);
    assert.match(stdout, /running, and starts again/);
    for (const name of ['Claude Code', 'Codex', 'Gemini CLI']) assert.match(stdout, new RegExp(`${name}: connected`));
    assert.match(stdout, /When Stripe posts/);
    const calls = c.calls();
    const mine = `${process.execPath} ${CLI} mcp`;
    assert.ok(calls.some((l) => l.startsWith('claude mcp add fourtheye -s user -e FOURTHEYE_') && l.endsWith(`-- ${mine}`)), calls.join('\n'));
    assert.ok(calls.some((l) => l.startsWith('codex mcp add fourtheye --env FOURTHEYE_') && l.endsWith(`-- ${mine}`)));
    assert.ok(calls.some((l) => l.startsWith('gemini mcp add -s user -e FOURTHEYE_') && l.endsWith(`fourtheye ${mine}`)));
    const file = path.join(c.home, platform === 'darwin' ? `Library/LaunchAgents/dev.fourtheye.${p}.plist` : `.config/systemd/user/fourtheye-${p}.service`);
    const text = readFileSync(file, 'utf8');
    assert.ok(text.includes(CLI));
    assert.ok(text.includes(platform === 'darwin' ? 'my &quot;eye&quot; &amp; home' : 'my \\"eye\\" & home'), text);
    if (platform === 'darwin' && process.platform === 'darwin') await promisify(execFile)('/usr/bin/plutil', ['-lint', file]);

    const undone = await setup(c, p, ['--undo'], platform);
    assert.match(undone.stdout, /Your listeners are still in/);
    assert.equal(existsSync(file), false);
    for (const l of ['claude mcp remove fourtheye -s user', 'codex mcp remove fourtheye', 'gemini mcp remove fourtheye -s user']) assert.ok(c.calls().includes(l), l);
  });
}

test('setup leaves a fourtheye that already runs, and an agent that is already connected, as they are', async (t) => {
  const c = computer({ launchctl: '', claude: '', codex: 'case "$*" in *get*) exit 1;; esac' });
  const d = await new Daemon({ dir: tmp(), port: 0, stateDir: tmp() }).start();
  t.after(() => d.stop());
  const { stdout } = await setup(c, d.port, ['claude']);
  assert.match(stdout, /already running/);
  assert.match(stdout, /Claude Code: already connected/);
  assert.doesNotMatch(stdout, /Codex/);
  await setup(c, d.port, ['--undo']);
  assert.deepEqual(c.calls(), ['claude mcp get fourtheye']);
});

test('setup says what it could not do, and how to do it by hand', async () => {
  const none = computer({});
  const p = await port();
  const { stdout } = await setup(none, p, [], 'linux').catch((e) => e);
  assert.match(stdout, /fourtheye run/);
  assert.match(stdout, /No agent found/);
  const c = computer({ launchctl: 'echo "Bootstrap failed: 5" >&2; exit 5', claude: 'case "$*" in *get*) exit 1;; esac; echo "bad config" >&2; exit 1' });
  const failed = await setup(c, p).catch((e) => e);
  assert.equal(failed.code, 1);
  assert.match(failed.stdout, /Bootstrap failed: 5/);
  assert.match(failed.stdout, /Claude Code: not connected: bad config/);
  await assert.rejects(setup(c, p, ['emacs']), /knows claude, codex and gemini/);
});

test('what a service needs and a shell would have told it is read from the env file', async (t) => {
  const home = tmp();
  mkdirSync(path.join(home, 'listeners'));
  const out = path.join(home, 'out');
  writeFileSync(path.join(home, 'env'), 'SHOP_TOKEN=from-the-file\nTAKEN=file\n');
  writeFileSync(path.join(home, 'listeners', 'a.json'), JSON.stringify({ source: { type: 'command', run: 'echo \'{"a":1}\'; sleep 20' }, do: { type: 'command', run: `echo $SHOP_TOKEN $TAKEN > '${out}'` } }));
  const p = await port();
  const child = execFile(process.execPath, [CLI, 'run'], { env: { ...process.env, FOURTHEYE_HOME: home, FOURTHEYE_PORT: String(p), TAKEN: 'shell' } });
  t.after(() => child.kill());
  const { until } = await import('./helpers.js');
  await until(() => existsSync(out) && readFileSync(out, 'utf8').trim());
  assert.equal(readFileSync(out, 'utf8').trim(), 'from-the-file shell');
});
