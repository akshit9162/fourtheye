import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sink, tmp, until } from './helpers.js';
import { Listener, normalize } from '../src/listener.js';

const dir = fileURLToPath(new URL('../listeners/examples/', import.meta.url));

test('every example listener definition is valid', () => {
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    assert.doesNotThrow(() => normalize(JSON.parse(readFileSync(dir + f, 'utf8'))), f);
  }
});

test('every listener and local link in the guides works', () => {
  const guides = fileURLToPath(new URL('../docs/guides/', import.meta.url));
  for (const f of readdirSync(guides)) {
    const text = readFileSync(guides + f, 'utf8');
    for (const [, json] of text.matchAll(/```json\n([\s\S]*?)```/g)) {
      const def = JSON.parse(json);
      if (def.id) assert.doesNotThrow(() => normalize(def), f);
    }
    for (const [, link] of text.matchAll(/\]\((\.\.\/[^)#]+)/g)) assert.ok(existsSync(guides + link), `${f}: ${link}`);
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
  // Every third build fails. Which one comes first depends on when the client subscribed.
  assert.deepEqual(got.map((b) => [b.build % 3, b.status]), [[0, 'failed'], [0, 'failed']]);
  assert.equal(got[1].build - got[0].build, 3);
});
