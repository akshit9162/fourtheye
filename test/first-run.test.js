/** What a new user meets: the commands they try first, and the mistakes they make. */
import { tmp, until } from './helpers.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { runAction } from '../src/actions.js';
import { Daemon } from '../src/daemon.js';
import { githubToken } from '../src/github-token.js';

const cli = (args, env = {}) => spawnSync(process.execPath, ['src/cli.js', ...args], { encoding: 'utf8', env: { ...process.env, ...env } });

test('a command that never reads its input does not take fourtheye down', async () => {
  const payload = { data: { text: 'x'.repeat(300_000) } }; // more than a pipe holds, so the write is still going when it exits
  await runAction({ type: 'command', run: 'true' }, payload, 'x');
  await assert.rejects(runAction({ type: 'command', run: 'exit 3' }, payload, 'x'), /exited 3/);
});

test('help and version succeed, and an unknown command says so', () => {
  assert.equal(cli(['--version']).stdout.trim(), JSON.parse(spawnSync('cat', ['package.json'], { encoding: 'utf8' }).stdout).version);
  assert.equal(cli(['--help']).status, 0);
  assert.match(cli(['--help']).stdout, /fourtheye find/);
  const wrong = cli(['frobnicate']);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /no command "frobnicate"/);
  assert.equal(wrong.stdout, '');
  assert.match(cli(['try', 'nope.json']).stderr, /there is no file .*nope\.json/);
});

test('a missing GitHub sign-in says what to do, and is looked for again', async () => {
  const saved = [process.env.PATH, process.env.GITHUB_TOKEN];
  delete process.env.GITHUB_TOKEN;
  const bin = tmp();
  process.env.PATH = bin;
  try {
    await assert.rejects(githubToken(), /gh auth login.*GITHUB_TOKEN/);
    writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\necho made-up-token\n', { mode: 0o755 });
    assert.equal(await githubToken(), 'made-up-token');
  } finally {
    process.env.PATH = saved[0];
    if (saved[1] !== undefined) process.env.GITHUB_TOKEN = saved[1];
  }
});

test('status shows a listener file that could not be used', async () => {
  const dir = tmp();
  writeFileSync(path.join(dir, 'typo.json'), JSON.stringify({ source: { type: 'foldr' }, do: { type: 'log' } }));
  const daemon = await new Daemon({ dir, port: 0, stateDir: tmp() }).start();
  try {
    const child = spawn(process.execPath, ['src/cli.js', 'status'], { env: { ...process.env, FOURTHEYE_PORT: String(daemon.port) } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    await until(() => child.exitCode !== null);
    assert.match(out, /typo\.json NOT RUNNING: .*unknown source type "foldr"/);
  } finally {
    await daemon.stop();
  }
});

test('a second fourtheye on the same port stops before it starts any listener', async () => {
  const dir = tmp();
  const first = await new Daemon({ dir, port: 0, stateDir: tmp() }).start();
  try {
    const home = tmp();
    mkdirSync(path.join(home, 'listeners'));
    writeFileSync(path.join(home, 'listeners', 'x.json'), JSON.stringify({ source: { type: 'webhook' }, do: { type: 'log' } }));
    const child = spawn(process.execPath, ['src/cli.js', 'run'], { env: { ...process.env, FOURTHEYE_HOME: home, FOURTHEYE_PORT: String(first.port) } });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    await until(() => child.exitCode !== null);
    assert.equal(child.exitCode, 1);
    assert.match(err, /^fourtheye: port \d+ is in use, .*fourtheye status/);
    assert.equal(out, '');
  } finally {
    await first.stop();
  }
});
