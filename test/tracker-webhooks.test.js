import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { sink, tmp, until } from './helpers.js';
import { Daemon } from '../src/daemon.js';

const SECRET = 'tracker-secret';
const signed = (header) => (body) => ({ [header]: `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}` });
const jira = (id, from, to, field = 'status') => ({
  headers: { 'X-Atlassian-Webhook-Identifier': id },
  body: { webhookEvent: 'jira:issue_updated', issue: { key: id }, changelog: { items: [{ field: 'assignee', toString: 'Ana' }, { field, fromString: from, toString: to }] } },
});

/** One index entry on a real daemon: what gets through when these deliveries arrive in order. */
async function run(t, use, given, sign, deliveries, id) {
  process.env.FOURTHEYE_HOOK_SECRET = SECRET;
  const daemon = await new Daemon({ dir: tmp(), port: 0, stateDir: tmp() }).start();
  t.after(() => daemon.stop());
  const api = `http://127.0.0.1:${daemon.port}`;
  const out = sink();
  const added = await fetch(`${api}/listeners`, { method: 'POST', body: JSON.stringify({ id: 'hook', use, with: given, do: out.action }) });
  assert.ok(added.ok, await added.text());
  assert.equal((await fetch(`${api}/hooks/hook`, { method: 'POST', body: '{}' })).status, 401);
  for (const { headers = {}, body } of deliveries) {
    const raw = JSON.stringify(body);
    const res = await fetch(`${api}/hooks/hook`, { method: 'POST', headers: { ...sign(raw), ...headers }, body: raw });
    assert.equal(res.status, 202);
  }
  const last = id(deliveries.at(-1).body);
  await until(() => out.read().some((s) => id(s.data) === last));
  return out.read().map((s) => id(s.data));
}

test('jira-issue-moved: only a move to that status, and a retried delivery acts once', async (t) => {
  const got = await run(t, 'jira-issue-moved', { status: 'Ready for dev' }, signed('X-Hub-Signature'), [
    jira('A-1', 'To do', 'Ready for dev'),
    jira('A-1', 'To do', 'Ready for dev'),
    jira('A-2', 'Ready for dev', 'In progress'),
    jira('A-3', '', 'Ready for dev', 'summary'),
    jira('A-4', 'To do', 'Ready for dev'),
  ], (b) => b.issue.key);
  assert.deepEqual(got, ['A-1', 'A-4']);
});

test('bitbucket-events: the event is named in a header', async (t) => {
  const push = (key, uuid, title) => ({ headers: { 'X-Event-Key': key, 'X-Request-UUID': uuid }, body: { pullrequest: { title } } });
  const got = await run(t, 'bitbucket-events', { event: 'pullrequest:created' }, signed('X-Hub-Signature'), [
    push('pullrequest:created', '1', 'one'),
    push('pullrequest:created', '1', 'one'),
    push('pullrequest:updated', '2', 'two'),
    push('pullrequest:created', '3', 'three'),
  ], (b) => b.pullrequest.title);
  assert.deepEqual(got, ['one', 'three']);
});

test('azure-devops-events: a secret header, since Azure DevOps does not sign', async (t) => {
  const ev = (id, eventType) => ({ body: { id, eventType } });
  const got = await run(t, 'azure-devops-events', { event: 'git.pullrequest.created' }, () => ({ 'x-fourtheye-secret': SECRET }), [
    ev('1', 'git.pullrequest.created'), ev('1', 'git.pullrequest.created'), ev('2', 'workitem.updated'), ev('3', 'git.pullrequest.created'),
  ], (b) => b.id);
  assert.deepEqual(got, ['1', '3']);
});

test('linear-events: a bare hex signature', async (t) => {
  const ev = (id, type) => ({ headers: { 'Linear-Delivery': id }, body: { type, url: id } });
  const sign = (raw) => ({ 'Linear-Signature': createHmac('sha256', SECRET).update(raw).digest('hex') });
  const got = await run(t, 'linear-events', { type: 'Issue' }, sign, [ev('1', 'Issue'), ev('1', 'Issue'), ev('2', 'Comment'), ev('3', 'Issue')], (b) => b.url);
  assert.deepEqual(got, ['1', '3']);
});
