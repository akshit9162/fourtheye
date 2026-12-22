import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sink, tmp, until } from './helpers.js';
import { Listener, normalize } from '../src/listener.js';

const dir = fileURLToPath(new URL('../listeners/examples/', import.meta.url));

test('every example listener definition is valid', () => {
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    assert.doesNotThrow(() => normalize(JSON.parse(readFileSync(dir + f, 'utf8'))), f);
  }
});

test('the MCP Events tutorial: only failed builds wake the agent', async () => {
  const def = JSON.parse(readFileSync(dir + 'ci-failed-build.json', 'utf8'));
  const out = sink();
  def.source.command = `node '${dir}ci-events-server.js'`;
  def.source.env = { BUILD_EVERY_MS: '30' };
  def.do = out.action;
  const l = new Listener(normalize(def), { stateDir: tmp() }).start();
  await until(() => out.read().length >= 2);
  await l.stop();
  const got = out.read().slice(0, 2).map((s) => s.data.data);
  assert.deepEqual(got.map((b) => [b.build, b.status]), [[3, 'failed'], [6, 'failed']]);
});
