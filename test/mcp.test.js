import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { tmp } from './helpers.js';
import { Daemon } from '../src/daemon.js';

test('an agent manages listeners through the MCP server', async (t) => {
  const daemon = await new Daemon({ dir: tmp(), port: 0, stateDir: tmp() }).start();
  const child = spawn(process.execPath, ['src/cli.js', 'mcp'], {
    env: { ...process.env, FOURTHEYE_PORT: String(daemon.port) },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => { child.kill(); return daemon.stop(); }); // also when a check fails, or the run never ends
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let next = 1;
  const rpc = async (method, params) => {
    const id = next++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const reply = JSON.parse((await replies.next()).value);
    assert.equal(reply.id, id);
    return reply;
  };
  const tool = async (name, args = {}) => {
    const { result } = await rpc('tools/call', { name, arguments: args });
    return { ...result, json: result.isError ? null : JSON.parse(result.content[0].text) };
  };

  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(init.result.serverInfo.name, 'fourtheye');
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const { result } = await rpc('tools/list');
  assert.deepEqual(result.tools.map((t) => t.name).sort(), [
    'add_listener', 'decide_approval', 'find_listeners', 'list_approvals', 'list_listeners', 'read_event', 'recent_events', 'remove_listener', 'replay_listener', 'resume_listener', 'test_listener',
  ]);

  const added = await tool('add_listener', { definition: { id: 'deploys', source: { type: 'webhook' }, until: '7d' } });
  assert.equal(added.json.id, 'deploys');
  // It waits for the person, who answers from the command line.
  await fetch(`http://127.0.0.1:${daemon.port}/approvals/${added.json.approval}`, { method: 'POST', body: '{"approve":true}' });
  assert.deepEqual((await tool('list_listeners')).json.map((l) => l.id), ['deploys']);
  const bad = await tool('add_listener', { definition: { id: 'x', source: { type: 'kafka' } } });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /unknown source type "kafka"/);
  assert.equal((await tool('decide_approval', { id: 'missing', approve: true })).isError, true);
  await tool('remove_listener', { id: 'deploys' });
  assert.deepEqual((await tool('list_listeners')).json, []);
  assert.equal((await rpc('nope/method')).error.code, -32601);

  assert.equal((await tool('find_listeners', { request: 'a CI build fails' })).json[0].id, 'github-failed-runs');
});

test('channel actions reach a connected session, and wait for one when none is connected', async () => {
  const daemon = await new Daemon({ dir: tmp(), port: 0, stateDir: tmp() }).start();
  const api = `http://127.0.0.1:${daemon.port}`;
  const post = (route, body) => fetch(`${api}${route}`, { method: 'POST', body: JSON.stringify(body) });
  await post('/listeners', { id: 'ci', source: { type: 'webhook' }, do: { type: 'channel', channel: 'test' } });
  await post('/hooks/ci', { build: 1, state: 'failed' }); // no session yet: waits

  const child = spawn(process.execPath, ['src/cli.js', 'mcp', '--channel', 'test'], {
    env: { ...process.env, FOURTHEYE_PORT: String(daemon.port) },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  try {
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const read = async () => JSON.parse((await lines.next()).value);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
    const init = await read();
    assert.deepEqual(init.result.capabilities.experimental, { 'claude/channel': {} });
    assert.match(init.result.instructions, /<channel source="fourtheye"/);
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');

    const first = await read();
    assert.equal(first.method, 'notifications/claude/channel');
    assert.equal(JSON.parse(first.params.content).build, 1);
    assert.deepEqual(first.params.meta, { listener: 'ci', source_name: 'webhook' });
    await post('/hooks/ci', { build: 2, state: 'failed' });
    const second = await read();
    assert.equal(JSON.parse(second.params.content).build, 2);

  } finally {
    child.kill();
    await daemon.stop();
  }
});

test('a session whose event stream the daemon refuses is told so once, not left silent', async () => {
  const daemon = await new Daemon({ dir: tmp(), port: 0, stateDir: tmp(), token: 'right' }).start();
  const child = spawn(process.execPath, ['src/cli.js', 'mcp', '--channel', 'test'], {
    env: { ...process.env, FOURTHEYE_PORT: String(daemon.port), FOURTHEYE_HOME: tmp(), FOURTHEYE_TOKEN: 'wrong' },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  try {
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const read = async () => JSON.parse((await lines.next()).value);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
    await read();
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');

    const silent = new Promise((_, reject) => setTimeout(() => reject(new Error('the refusal was not reported within 5 s')), 5000).unref());
    const notice = await Promise.race([read(), silent]);
    assert.equal(notice.method, 'notifications/claude/channel');
    assert.deepEqual(notice.params.meta, { source_name: 'fourtheye', problem: 'refused' });
    assert.match(notice.params.content, /refused this session's event stream \(HTTP 401/);
    assert.match(notice.params.content, /Reconnect fourtheye with \/mcp/);

    // The relay keeps retrying every 2 s; nothing more is sent while the refusal is the same.
    const next = lines.next();
    const quiet = await Promise.race([next.then(() => 'sent'), new Promise((r) => setTimeout(() => r('quiet'), 4500))]);
    assert.equal(quiet, 'quiet');
  } finally {
    child.kill();
    await daemon.stop();
  }
});
