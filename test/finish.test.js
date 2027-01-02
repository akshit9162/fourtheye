// Whether a cloud agent finished: asked of the services that can say.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fakeSource, tmp, until } from './helpers.js';
import { Listener, normalize } from '../src/listener.js';

process.env.FOURTHEYE_RUN_CHECK_MS = '40';
Object.assign(process.env, { GEMINI_API_KEY: 'made-up-g', CHATGPT_AGENT_TOKEN: 'made-up-o', CLAUDE_ROUTINE_TOKEN: 'made-up-c' });

/** A stand-in for all three services. `says.now` is how a run stands; a number is an HTTP error. */
async function service(t) {
  const says = { now: { status: 'in_progress' } };
  const asked = [];
  const http = createServer(async (req, res) => {
    for await (const _ of req);
    const send = (code, body) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.method === 'POST') {
      if (req.url.includes('/trigger')) return send(202, { conversation_url: 'https://chatgpt.com/c/1', ...(req.headers['openai-beta'] === 'workspace_agent_runs=v1' && { agent_trigger_run_id: 'apirun_1' }) });
      if (req.url.includes('/fire')) return send(200, { claude_code_session_url: 'https://claude.ai/code/session_1' });
      return send(200, { id: 'int_1', status: 'in_progress' });
    }
    asked.push({ url: req.url, key: req.headers['x-goog-api-key'] ?? req.headers.authorization });
    typeof says.now === 'number' ? send(says.now, {}) : send(200, says.now);
  });
  await new Promise((r) => http.listen(0, '127.0.0.1', r));
  process.env.FOURTHEYE_AGENT_API = `http://127.0.0.1:${http.address().port}`;
  t.after(() => http.close());
  return { says, asked };
}

const gemini = { type: 'agent', service: 'gemini', prompt: 'Look it up' };
const chatgpt = { type: 'agent', service: 'chatgpt', agent: 'agtch_1' };
function wake(action, { dir = tmp(), ...more } = {}) {
  const mail = fakeSource();
  const alerts = [];
  const l = new Listener(normalize({ id: 'f', source: mail.source, notice: true, batch: false, do: action, ...more }), { stateDir: dir, onAlert: (m) => alerts.push(m) }).start();
  return { l, mail, alerts, dir, said: () => l.state.recent[0]?.outcome ?? '' };
}
const event = { key: 'a', data: { title: 'hi' } };

for (const [name, action, url, key] of [
  ['gemini', gemini, '/v1beta/interactions/int_1', 'made-up-g'],
  ['chatgpt', chatgpt, '/v1/workspace_agents/agtch_1/runs/apirun_1', 'Bearer made-up-o'],
]) {
  test(`${name}: a wake has gone through only once the agent finished`, async (t) => {
    const { says, asked } = await service(t);
    const { l, mail, alerts, said } = wake(action);
    mail.send(event);
    await until(() => asked.length >= 2);
    assert.equal(said(), 'acted, the agent is working');
    assert.equal(l.state.through, null);
    assert.equal(l.describe().working, 1);
    assert.deepEqual(asked[0], { url, key });

    says.now = { status: 'completed' };
    await until(() => said() === 'acted, the agent finished');
    assert.ok(l.state.through);
    assert.equal(l.describe().working, undefined);
    assert.deepEqual(alerts, []);
    const n = asked.length;
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(asked.length, n, 'it is not asked about again');
    await l.stop();
  });
}

test('a run that failed is told, and the next notice goes on from before it', async (t) => {
  const { says } = await service(t);
  says.now = { status: 'failed', error: { code: 'run_failed' } };
  const { l, mail, alerts, said } = wake(chatgpt);
  mail.send(event);
  await until(() => said().startsWith('action failed'));
  assert.equal(said(), 'action failed: the chatgpt agent failed (run_failed)');
  assert.match(alerts[0], /f: the chatgpt agent failed \(run_failed\).*not started again.*chatgpt\.com\/c\/1/);
  assert.equal(alerts.length, 1);
  assert.equal(l.state.through, null);
  await l.stop();
});

test('a run that waits for the person, or takes too long, is told once and still followed', async (t) => {
  const { says } = await service(t);
  says.now = { status: 'requires_action' };
  const a = wake(gemini);
  a.mail.send(event);
  await until(() => a.said() === 'acted, the agent waits for you');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(a.alerts.length, 1);

  says.now = { status: 'in_progress' };
  const b = wake({ ...gemini, finish: '100ms' });
  b.mail.send(event);
  await until(() => b.alerts.length);
  assert.match(b.alerts[0], /has not finished after 100ms/);
  says.now = { status: 'completed' };
  await until(() => a.said() === 'acted, the agent finished' && b.said() === 'acted, the agent finished');
  assert.equal(b.alerts.length, 1);
  await Promise.all([a.l.stop(), b.l.stop()]);
});

test('a restart does not lose a run, and an outage at the service is not a failure', async (t) => {
  const { says, asked } = await service(t);
  says.now = 503;
  const first = wake(gemini);
  first.mail.send(event);
  await until(() => asked.length >= 2);
  assert.equal(first.said(), 'acted, the agent is working');
  await first.l.stop();
  says.now = { status: 'completed' };
  const again = wake(gemini, { dir: first.dir });
  await until(() => again.said() === 'acted, the agent finished');
  assert.ok(again.l.state.through);
  assert.deepEqual([...first.alerts, ...again.alerts], []);
  await again.l.stop();
});

test('a run the service no longer knows is said to be unknown, not finished', async (t) => {
  const { says } = await service(t);
  says.now = 404;
  const { l, mail, alerts, said } = wake(gemini);
  mail.send(event);
  await until(() => said() === 'acted, whether the agent finished is unknown');
  assert.equal(alerts.length, 1);
  assert.equal(l.state.through, null);
  await l.stop();
});

test('a Claude routine cannot be asked, so it counts once it started and the history says so', async (t) => {
  const { asked } = await service(t);
  const { l, mail, said } = wake({ type: 'agent', service: 'claude', agent: 'trig_1' });
  mail.send(event);
  await until(() => said().startsWith('acted'));
  assert.equal(said(), 'acted');
  assert.ok(l.state.through);
  assert.equal(asked.length, 0);
  await l.stop();
});

test('one agent finishing does not hide that another action of the same wake failed', async (t) => {
  const { says } = await service(t);
  for (const order of [[{ type: 'command', run: 'exit 1' }, gemini], [gemini, { type: 'command', run: 'exit 1' }]]) {
    says.now = { status: 'in_progress' };
    const { l, mail, said } = wake(order);
    mail.send(event);
    await until(() => said().startsWith('action failed'));
    says.now = { status: 'completed' };
    await until(() => !l.state.runs.length);
    assert.match(said(), /^action failed: command/);
    assert.equal(l.state.through, null);
    await l.stop();
  }
});

test('"finish" has to be a time', () => {
  assert.throws(() => normalize({ id: 'x', source: { type: 'webhook' }, do: { ...gemini, finish: 'soon' } }), /finish/);
});
