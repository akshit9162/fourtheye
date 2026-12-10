import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { tmp } from './helpers.js';
import { Daemon } from '../src/daemon.js';

test('an agent manages listeners through the MCP server', async () => {
  const daemon = await new Daemon({ dir: tmp(), port: 0, stateDir: tmp() }).start();
  const child = spawn(process.execPath, ['src/cli.js', 'mcp'], {
    env: { ...process.env, LOOKOUT_PORT: String(daemon.port) },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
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
  assert.equal(init.result.serverInfo.name, 'lookout');
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const { result } = await rpc('tools/list');
  assert.deepEqual(result.tools.map((t) => t.name).sort(), [
    'add_listener', 'decide_approval', 'list_approvals', 'list_listeners', 'remove_listener', 'resume_listener',
  ]);

  const added = await tool('add_listener', { definition: { id: 'deploys', source: { type: 'webhook' }, until: '7d' } });
  assert.equal(added.json.id, 'deploys');
  assert.deepEqual((await tool('list_listeners')).json.map((l) => l.id), ['deploys']);
  const bad = await tool('add_listener', { definition: { id: 'x', source: { type: 'kafka' } } });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /unknown source type "kafka"/);
  assert.equal((await tool('decide_approval', { id: 'missing', approve: true })).isError, true);
  await tool('remove_listener', { id: 'deploys' });
  assert.deepEqual((await tool('list_listeners')).json, []);
  assert.equal((await rpc('nope/method')).error.code, -32601);

  child.kill();
  await daemon.stop();
});
