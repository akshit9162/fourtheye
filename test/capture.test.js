import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmp, until } from './helpers.js';
import { listCaptures, slug, startCapture } from '../src/capture.js';
import { runAction } from '../src/actions.js';

function repo() {
  const dir = tmp();
  const git = (...a) => execFileSync('git', ['-C', dir, ...a]);
  git('init', '-q');
  writeFileSync(path.join(dir, 'm.py'), 'def add(a, b):\n    return a - b\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  return dir;
}

function env(cmd) {
  process.env.FOURTHEYE_CAPTURE_ROOT = tmp();
  process.env.FOURTHEYE_CAPTURE_CMD = cmd;
  process.env.FOURTHEYE_NO_NOTIFY = '1';
}

test('capture: a worktree on its own branch, the agent runs there in the background, done is recorded', async () => {
  env(`sed -i.bak 's/a - b/a + b/' m.py && rm m.py.bak && printf 'status: fixed\\nchanged m.py\\ncheck: add(2,3)' > CAPTURE.md`);
  const src = repo();
  const { dir, branch } = startCapture({ note: 'add() subtracts', repo: src });
  assert.match(branch, /^capture\/add-subtracts-\d{6}$/);
  await until(() => existsSync(path.join(dir, '.capture.done')));
  assert.equal(readFileSync(path.join(dir, '.capture.done'), 'utf8').trim(), 'done');
  assert.match(readFileSync(path.join(dir, 'm.py'), 'utf8'), /a \+ b/);
  assert.match(readFileSync(path.join(src, 'm.py'), 'utf8'), /a - b/, 'the original checkout is untouched');
  assert.equal(execFileSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), 'M m.py', 'capture files stay out of git');
  const [c] = listCaptures();
  assert.equal(c.status, 'done');
  assert.equal(c.note, 'add() subtracts');
  assert.match(c.summary, /status: fixed/);
});

test('capture: a failing agent is recorded as failed, and the prompt reaches it', async () => {
  env('echo "$CAPTURE_PROMPT" > seen.txt; exit 3');
  const { dir } = startCapture({ note: 'make it faster', repo: repo() });
  await until(() => existsSync(path.join(dir, '.capture.done')));
  assert.equal(readFileSync(path.join(dir, '.capture.done'), 'utf8').trim(), 'failed');
  assert.match(readFileSync(path.join(dir, 'seen.txt'), 'utf8'), /"make it faster"[\s\S]*Do not commit, push/);
});

test('capture action: the note comes from the event text; a missing repo is an error', async () => {
  env('true');
  await runAction({ type: 'capture', repo: repo(), text: 'fix {{data.title}}' }, { data: { title: 'login 500' } }, 'issues');
  assert.equal(listCaptures()[0].note, 'fix login 500');
  await assert.rejects(runAction({ type: 'capture', text: 'x' }, { data: {} }, 'issues'), /needs "repo"/);
  assert.match(slug('  !!  ', new Date('2026-12-18T10:20:30Z')), /^note-102030$/);
});
