#!/usr/bin/env node
// A fourtheye for the MCP conformance suite to grade (its events-* scenarios): three event types that
// keep firing, and the suite's optional controls for what no request can ask for. Delivery is the real
// one: callbacks stay refused unless they are public, except at an origin the suite names, which has to
// be this computer.
//
//   PORT=3000 EVENTS_RECEIVER_CA_DIR=/tmp/ca node test/conformance-server.js
//
// The suite doesn't declare the events extension, which makes it look like ChatGPT, whose rules differ
// (see src/event-webhooks.js). DECLARE=1 adds the declaration to each request, to grade the spec's side.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Daemon } from '../src/daemon.js';
import { isPublic, safePost } from '../src/safe-post.js';

const dir = mkdtempSync(path.join(tmpdir(), 'ft-conformance-'));
const every = Number(process.env.EVERY_MS ?? 1000);
const allowed = new Set();
const ca = () => {
  const file = path.join(process.env.EVENTS_RECEIVER_CA_DIR ?? '', 'ca.pem');
  return existsSync(file) ? readFileSync(file) : undefined;
};
const post = (url, headers, body) => safePost(url, headers, body, { ca: ca(), allow: allowed.has(new URL(url).origin) ? () => true : isPublic });

const listener = (id, filters = { region: 'data.region' }) => `export default { id: ${JSON.stringify(id)}, limit: false,
  source: { type: 'custom', async *run(cfg, ctx) {
    ctx.ok();
    for (let n = 1; !ctx.signal.aborted; n++) {
      await new Promise((r) => setTimeout(r, ${every}));
      yield { key: \`${id}-\${Date.now()}-\${n}\`, data: { n, region: n % 2 ? 'eu' : 'us' } };
    }
  } },
  do: { type: 'event', description: 'A test event', filters: ${JSON.stringify(filters)} } };\n`;
const file = (id) => path.join(dir, `${id}.js`);
for (const id of ['tick.one', 'tick.two', 'tick.three']) writeFileSync(file(id), listener(id));

const daemon = new Daemon({ dir, stateDir: path.join(dir, 'state'), port: Number(process.env.PORT ?? 3000), callbacks: { post } });
const remove = async (id) => {
  rmSync(file(id), { force: true });
  await daemon.sync();
};
let added = 0;
const controls = {
  events_conformance_allow_callback_origin({ origin }) { allowed.add(new URL(origin).origin); return 'ok'; },
  async events_conformance_catalog({ op, name }) {
    if (op === 'remove') { await remove(name); return 'ok'; }
    const filters = { add: undefined, extend: { region: 'data.region', number: 'data.n' }, retype: { number: 'data.n' } };
    if (!Object.hasOwn(filters, op)) throw new Error(`no op ${op}`);
    const id = op === 'add' ? `added.${++added}` : name;
    writeFileSync(file(id), listener(id, filters[op]));
    await daemon.sync();
    return `ok: ${id}`;
  },
  async events_conformance_terminate({ name }) { await remove(name); return 'ok'; },
  events_conformance_subscription_state({ id }) {
    const s = daemon.events.webhooks.subs.get(id);
    return s ? (s.waiting ? 'suspended' : 'active') : 'absent';
  },
};
const answer = daemon.events.answer.bind(daemon.events);
daemon.events.answer = async (method, params = {}, principal) => {
  if (process.env.DECLARE === '1' && params._meta) params._meta['io.modelcontextprotocol/clientCapabilities'] = { extensions: { 'io.modelcontextprotocol/events': {} } };
  if (method === 'tools/list') {
    const out = await answer(method, params, principal);
    return { ...out, tools: [...out.tools, ...Object.keys(controls).map((name) => ({ name, description: 'For the conformance suite', inputSchema: { type: 'object' } }))] };
  }
  if (method === 'tools/call' && controls[params.name]) return { resultType: 'complete', content: [{ type: 'text', text: await controls[params.name](params.arguments ?? {}) }] };
  return answer(method, params, principal);
};
await daemon.start();
