import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { sink, tmp, until } from './helpers.js';
import { Daemon } from '../src/daemon.js';
import { refusal } from '../src/sources/webhook.js';

test("webhook: accepts the services' own published signature examples", () => {
  process.env.TEST_SIGN = "It's a Secret to Everybody";
  const check = (header, value, body) => refusal({ secretEnv: 'TEST_SIGN', signatureHeader: header }, { [header.toLowerCase()]: value }, Buffer.from(body));
  // Bitbucket's and GitHub's documentation
  assert.equal(check('X-Hub-Signature', 'sha256=a4771c39fbe90f317c7824e83ddef3caae9cb3d976c214ace1f2937e133263c9', 'Hello World!'), null);
  assert.equal(check('X-Hub-Signature-256', 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17', 'Hello, World!'), null);
  assert.equal(check('X-Shop', createHmac('sha256', process.env.TEST_SIGN).update('{}').digest('base64'), '{}'), null);
  assert.match(check('X-Hub-Signature', 'sha256=a4771c39fbe90f317c7824e83ddef3caae9cb3d976c214ace1f2937e133263c9', 'Hello World?'), /bad or missing/);
  assert.match(refusal({ secretEnv: 'TEST_SIGN', signatureHeader: 'X-Hub-Signature' }, {}, Buffer.from('')), /bad or missing/);
});

test('webhook: the daemon refuses bad signatures, and everything when the secret is not set', async (t) => {
  const daemon = await new Daemon({ dir: tmp(), port: 0, stateDir: tmp() }).start();
  t.after(() => daemon.stop());
  const api = `http://127.0.0.1:${daemon.port}`;
  const out = sink();
  process.env.TEST_SIGN2 = 'k';
  const add = (id, source) => fetch(`${api}/listeners`, { method: 'POST', body: JSON.stringify({ id, source: { type: 'webhook', ...source }, do: out.action }) });
  await add('signed', { secretEnv: 'TEST_SIGN2', signatureHeader: 'X-Hub-Signature' });
  await add('unset', { secretEnv: 'NOT_SET_ANYWHERE' });
  const body = '{"issue":  "é"}';
  const post = (id, headers = {}) => fetch(`${api}/hooks/${id}`, { method: 'POST', headers, body }).then((r) => r.status);
  assert.equal(await post('unset'), 401);
  assert.equal(await post('signed'), 401);
  assert.equal(await post('signed', { 'x-hub-signature': `sha256=${createHmac('sha256', 'other').update(body).digest('hex')}` }), 401);
  assert.equal(await post('signed', { 'x-hub-signature': `sha256=${createHmac('sha256', 'k').update(body).digest('hex')}` }), 202);
  await until(() => out.read().length === 1);
  assert.equal(out.read()[0].data.issue, 'é');
});
