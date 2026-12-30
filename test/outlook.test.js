import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { sink, tmp, until } from './helpers.js';
import { Listener, normalize } from '../src/listener.js';
import { login } from '../src/microsoft.js';

const saved = () => path.join(process.env.FOURTHEYE_HOME, 'outlook', 'default.json');
const later = (s = 60) => new Date(Date.now() + s * 1000).toISOString();
const mail = (id, extra = {}) => ({
  id, subject: `Subject ${id}`, receivedDateTime: later(), internetMessageId: `<${id}@x>`, webLink: `https://outlook.live.com/${id}`,
  from: { emailAddress: { address: 'spam@example.com', name: 'Spam' } }, toRecipients: [{ emailAddress: { address: 'me@outlook.com' } }], ...extra,
});

/** Stands in for Microsoft's sign-in and Graph. `rounds` are answers to the list request, in order; then empty ones. */
async function microsoft(t, rounds = []) {
  const seen = { lists: [], forms: [], tokens: 0 };
  let pending = 1;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const url = new URL(req.url, 'http://x');
    const send = (status, body, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
    if (url.pathname.endsWith('/devicecode')) {
      seen.forms.push(Object.fromEntries(new URLSearchParams(raw)));
      return send(200, { device_code: 'd', user_code: 'ABC123', verification_uri: 'https://microsoft.com/link', expires_in: 900, interval: 0.01 });
    }
    if (url.pathname.endsWith('/token')) {
      const form = Object.fromEntries(new URLSearchParams(raw));
      seen.forms.push({ ...form, path: url.pathname });
      if (form.device_code && pending-- > 0) return send(400, { error: 'authorization_pending' });
      if (form.refresh_token === 'revoked') return send(400, { error: 'invalid_grant', error_description: 'AADSTS70000: expired\r\nTrace' });
      return send(200, { access_token: `access-${++seen.tokens}`, refresh_token: `refresh-${seen.tokens}`, expires_in: 3600 });
    }
    seen.lists.push({ url, token: req.headers.authorization });
    const next = rounds.shift() ?? { value: [] };
    const link = (k) => next[k] && { [`@odata.${k}`]: `${base}/v1.0/${next[k]}` };
    if (next.status) return send(next.status, { error: { code: next.code, message: 'no' } }, next.headers);
    send(200, { value: next.value, ...(link('nextLink') ?? link('deltaLink') ?? { '@odata.deltaLink': `${base}/v1.0/delta-end` }), ...next.raw });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  Object.assign(process.env, { FOURTHEYE_LOGIN_API: base, FOURTHEYE_GRAPH_API: base });
  t.after(() => { delete process.env.FOURTHEYE_LOGIN_API; delete process.env.FOURTHEYE_GRAPH_API; server.closeAllConnections(); server.close(); });
  return seen;
}

function listen(t, stateDir = tmp(), source = {}) {
  const out = sink();
  const l = new Listener(normalize({ id: 'junk', source: { type: 'outlook', folder: 'junkemail', every: '20ms', ...source }, do: out.action }), { stateDir }).start();
  t.after(() => l.stop());
  return { l, subjects: () => out.read().map((e) => e.data.subject), read: out.read };
}

test('signing in waits for the code to be entered and keeps the sign-in private', async (t) => {
  const seen = await microsoft(t);
  const shown = [];
  await login('app-1', { show: (line) => shown.push(line) });
  assert.match(shown[0], /microsoft\.com\/link and enter ABC123/);
  assert.equal(seen.forms[0].scope, 'https://graph.microsoft.com/Mail.ReadBasic offline_access');
  assert.equal(seen.forms.at(-1).path, '/consumers/oauth2/v2.0/token');
  assert.deepEqual(JSON.parse(readFileSync(saved(), 'utf8')), { clientId: 'app-1', tenant: 'consumers', refreshToken: 'refresh-1' });
  assert.equal(statSync(saved()).mode & 0o777, 0o600);
});

test('new mail acts once; old mail, deletions and read changes do not', async (t) => {
  const seen = await microsoft(t, [
    { value: [mail('a')], nextLink: 'page-2' },
    { value: [mail('b')], deltaLink: 'delta-1' },
    { value: [{ id: 'a', '@removed': { reason: 'deleted' } }, { id: 'b', isRead: true }, mail('old', { receivedDateTime: '2020-01-01T00:00:00Z' }), mail('b'), mail('c')], deltaLink: 'delta-2' },
  ]);
  await login('app-1', { show() {} });
  const { subjects, read } = listen(t);
  await until(() => seen.lists.length > 5 && subjects().length >= 3);
  assert.deepEqual(subjects().sort(), ['Subject a', 'Subject b', 'Subject c']);
  const { from, to, link } = read()[0].data;
  assert.deepEqual([from, to, link.startsWith('https://outlook')], ['spam@example.com', ['me@outlook.com'], true]);
  const first = seen.lists[0].url;
  assert.equal(first.pathname, '/v1.0/me/mailFolders/junkemail/messages/delta');
  assert.match(first.searchParams.get('$filter'), /^receivedDateTime ge \d{4}-.*\dZ$/);
  assert.deepEqual(seen.lists.slice(1, 4).map((x) => x.url.pathname), ['/v1.0/page-2', '/v1.0/delta-1', '/v1.0/delta-2']);
});

test('an expired token is renewed, and an expired list starts over without repeats', async (t) => {
  const seen = await microsoft(t, [
    { status: 401 },
    { value: [mail('a')], deltaLink: 'delta-1' },
    { status: 410, code: 'syncStateNotFound' },
    { value: [mail('a'), mail('b')], deltaLink: 'delta-2' },
  ]);
  await login('app-1', { show() {} });
  const { subjects } = listen(t);
  await until(() => subjects().length >= 2 && seen.lists.length > 5);
  assert.deepEqual(subjects().sort(), ['Subject a', 'Subject b']);
  assert.notEqual(seen.lists[0].token, seen.lists[1].token);
  assert.match(seen.lists[3].url.pathname, /junkemail/);
});

test('mail that came while fourtheye was stopped is delivered after a restart', async (t) => {
  const seen = await microsoft(t, [{ value: [], deltaLink: 'delta-1' }]);
  await login('app-1', { show() {} });
  const stateDir = tmp();
  const one = listen(t, stateDir);
  await until(() => seen.lists.length > 2); // the third request shows the second answer was saved
  await one.l.stop();
  const before = seen.lists.length;
  const two = listen(t, stateDir);
  await until(() => seen.lists.length > before);
  assert.equal(seen.lists[before].url.pathname, '/v1.0/delta-end');
  await two.l.stop();
});

test('problems say what to do, and the token stays with Microsoft', async (t) => {
  await microsoft(t, [{ value: [], raw: { '@odata.deltaLink': 'https://evil.example/x' } }]);
  await login('app-1', { show() {} });
  const { l } = listen(t);
  await until(() => /refusing to send the token/.test(l.describe().sources[0].lastError));
  await l.stop();
  writeFileSync(saved(), JSON.stringify({ clientId: 'app-1', tenant: 'consumers', refreshToken: 'revoked' }));
  const again = listen(t);
  await until(() => /AADSTS70000: expired \(sign in again: fourtheye login outlook app-1\)/.test(again.l.describe().sources[0].lastError));
  await again.l.stop();
  rmSync(saved());
  const never = listen(t);
  await until(() => /not signed in to Outlook: run "fourtheye login outlook/.test(never.l.describe().sources[0].lastError));
});

test('a folder is found by the name Outlook shows, and a wrong name lists the real ones', async (t) => {
  const bad = { status: 400, code: 'ErrorInvalidIdMalformed' };
  const folders = { value: [{ id: 'F1', displayName: 'Inbox' }, { id: 'F2', displayName: 'Invoices' }], raw: { '@odata.deltaLink': undefined } };
  const seen = await microsoft(t, [bad, folders, { value: [mail('a')], deltaLink: 'd' }]);
  await login('app-1', { show() {} });
  const { l, subjects } = listen(t, undefined, { folder: 'invoices' });
  await until(() => subjects().length === 1);
  assert.equal(seen.lists[2].url.pathname, '/v1.0/me/mailFolders/F2/messages/delta');
  await l.stop();
  await microsoft(t, [bad, folders]);
  await login('app-1', { show() {} });
  const wrong = listen(t, undefined, { folder: 'Recepits' });
  await until(() => /no top-level folder called "Recepits"; there is Inbox, Invoices/.test(wrong.l.describe().sources[0].lastError));
});

test('two accounts keep separate sign-ins', async (t) => {
  const seen = await microsoft(t);
  await login('app-1', { show() {} });
  await login('app-2', { account: 'work', tenant: 'organizations', show() {} });
  listen(t, undefined, { account: 'work' });
  await until(() => seen.lists.length > 0);
  assert.equal(seen.forms.at(-1).client_id, 'app-2');
  assert.equal(seen.forms.at(-1).path, '/organizations/oauth2/v2.0/token');
  await assert.rejects(login('app-1', { account: '../x' }), /can hold letters/);
});
