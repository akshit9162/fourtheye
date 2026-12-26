import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fakeSource, sink, tmp, until } from './helpers.js';
import { Listener, normalize } from '../src/listener.js';
import { recordWrite, writeFromToolCall, wrote } from '../src/writes.js';

process.env.FOURTHEYE_OWN_WAIT_MS = '400';
const CLI = new URL('../src/cli.js', import.meta.url).pathname;
const link = (n) => `https://github.com/Acme/app/pull/7#issuecomment-${n}`;
// The same account posts both: only the comment id tells the agent's from its owner's.
const comment = (n, extra = {}) => ({
  key: `c${n}`,
  data: { action: 'created', comment: { html_url: link(n), user: { login: 'owner' }, body: `comment ${n}`, ...extra } },
});

function start(def = {}) {
  const src = fakeSource();
  const out = sink();
  const l = new Listener(normalize({ id: 'pr', source: src.source, do: out.action, ...def }), { stateDir: tmp(), onAlert: () => {} }).start();
  return { src, out, l };
}

test("the agent's own comment is dropped, its owner's from the same account wakes it", async () => {
  recordWrite(link(1));
  const { src, out, l } = start();
  src.send(comment(1));
  src.send(comment(2));
  await until(() => out.read().length === 1);
  assert.equal(out.read()[0].data.comment.body, 'comment 2');
  assert.equal(l.describe().counts.own, 1);
  assert.equal(l.state.recent[0].outcome, 'own write');
  await l.stop();
});

test('no model is asked about an own write', async () => {
  const asked = path.join(tmp(), 'asked');
  recordWrite(link(10));
  const { src, l } = start({ agent: { prompt: 'x', command: `touch '${asked}'; echo '{"act": true}'` } });
  src.send(comment(10));
  await until(() => l.counts.own === 1);
  assert.equal(existsSync(asked), false);
  await l.stop();
});

test('a comment that arrives just before its write is recorded is still recognised', async () => {
  const { src, l } = start();
  src.send(comment(20, { created_at: new Date().toISOString() }));
  setTimeout(() => recordWrite(link(20)), 100);
  await until(() => l.counts.own === 1);
  await l.stop();
});

test("a person's edit of the agent's comment wakes it", async () => {
  recordWrite(link(30));
  const { src, out, l } = start();
  src.send({ ...comment(30), data: { ...comment(30).data, action: 'edited' } });
  await until(() => out.read().length === 1);
  await l.stop();
});

test('a comment on a pull request the agent opened wakes it', async () => {
  recordWrite('https://github.com/acme/app/pull/7');
  const { src, out, l } = start();
  src.send({ key: 'p', data: { action: 'created', issue: { html_url: 'https://github.com/acme/app/pull/7' }, comment: { html_url: link(40) } } });
  await until(() => out.read().length === 1);
  await l.stop();
});

test('`own` names the id of another service, or turns this off', async () => {
  recordWrite('1798307485.000200');
  const slack = start({ own: { id: 'data.ts' } });
  slack.src.send({ key: 's', data: { ts: '1798307485.000200' } });
  await until(() => slack.l.counts.own === 1);
  await slack.l.stop();
  recordWrite(link(50));
  const off = start({ own: false });
  off.src.send(comment(50));
  await until(() => off.out.read().length === 1);
  await off.l.stop();
});

test('a write is known by its API link too, and forgotten after a week', () => {
  recordWrite('https://api.github.com/repos/acme/app/issues/comments/60');
  assert.equal(wrote('github:acme/app:comment:60'), true);
  const old = path.join(process.env.FOURTHEYE_HOME, 'writes', '2020-01-01.jsonl');
  mkdirSync(path.dirname(old), { recursive: true });
  writeFileSync(old, '{"id":"old"}\n');
  assert.equal(wrote('old'), false);
  assert.equal(existsSync(old), false);
});

const bash = (command, stdout) => ({ tool_name: 'Bash', tool_input: { command }, tool_response: { stdout, stderr: '' } });
const reply = JSON.stringify({ url: 'https://api.github.com/repos/acme/app/pulls/comments/9', html_url: 'https://github.com/acme/app/pull/7#discussion_r9' });

test('the hook records posts', () => {
  assert.equal(writeFromToolCall(bash("gh pr comment 7 --body 'done'", `${link(70)}\n`)), 'github:acme/app:comment:70');
  assert.equal(writeFromToolCall(bash('gh api repos/acme/app/pulls/7/comments/3/replies -f body=ok', reply)), 'github:acme/app:review-comment:9');
  assert.equal(writeFromToolCall({ tool_name: 'mcp__github__add_issue_comment', tool_input: {}, tool_response: [{ type: 'text', text: JSON.stringify({ url: link(71) }) }] }), 'github:acme/app:comment:71');
});

test("the hook never records other people's comments the agent only read", () => {
  const one = `${link(80)}\n`;
  for (const call of [
    bash('gh pr view 7 --comments', one),
    bash('gh api repos/acme/app/issues/7/comments', one),
    bash('gh api -X GET repos/acme/app/issues/7/comments -f per_page=1', one),
    bash('gh pr comment 7 --body ok && gh api repos/acme/app/issues/7/comments --jq .[].html_url', one),
    bash('gh pr comment 7 --body ok', `${link(80)}\n${link(81)}\n`),
    { tool_name: 'mcp__github__get_issue_comments', tool_response: one },
    { tool_name: 'mcp__github__get_comments_for_review_created', tool_response: one },
    { tool_name: 'Read', tool_response: one },
    {},
  ]) assert.equal(writeFromToolCall(call), null, JSON.stringify(call));
});

test('`fourtheye wrote --hook` reads the tool call Claude Code sends', () => {
  const r = spawnSync(process.execPath, [CLI, 'wrote', '--hook'], { input: JSON.stringify(bash('gh issue comment 7 -b hi', link(90))), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(wrote('github:acme/app:comment:90'), true);
});
