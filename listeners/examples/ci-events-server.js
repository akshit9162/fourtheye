#!/usr/bin/env node
// A tiny MCP server with one event type, "build.finished", over stdio, for the
// tutorial in docs/tutorial-mcp-events.md. It speaks only what the tutorial
// needs from the Events extension: discovery, events/list and push delivery
// with events/stream. Every BUILD_EVERY_MS (default 3s) a build finishes;
// every third one fails.
import { createInterface } from 'node:readline';

const EXT = 'io.modelcontextprotocol/events';
const SUB = 'io.modelcontextprotocol/subscriptionId';
const builds = []; // the event log; a cursor is the index of the next build
const streams = new Map(); // events/stream request id -> send(build, index)
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);

const methods = {
  'server/discover': () => ({
    resultType: 'complete',
    supportedVersions: ['2026-07-28'],
    capabilities: { extensions: { [EXT]: {} } },
    _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'ci-events', version: '0.1.0' } },
  }),
  'events/list': () => ({
    resultType: 'complete',
    events: [{
      name: 'build.finished',
      description: 'A CI build finished, passed or failed',
      delivery: ['push'],
      inputSchema: { type: 'object', properties: {} },
      payloadSchema: { type: 'object', properties: { build: { type: 'number' }, branch: { type: 'string' }, status: { enum: ['passed', 'failed'] } } },
    }],
  }),
};

function openStream(id, params) {
  const note = (method, p) => send({ jsonrpc: '2.0', method, params: { ...p, _meta: { [SUB]: id } } });
  const from = params.cursor == null ? builds.length : Number(params.cursor);
  note('notifications/events/active', { cursor: String(from), truncated: false, heartbeatMs: 30_000 });
  const deliver = (b, i) => note('notifications/events/event', { eventId: `build-${b.build}`, name: 'build.finished', timestamp: b.at, data: b, cursor: String(i + 1) });
  builds.slice(from).forEach((b, k) => deliver(b, from + k)); // replay what the client missed
  streams.set(id, deliver);
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'notifications/cancelled') return streams.delete(msg.params.requestId);
  if (msg.method === 'events/stream') return openStream(msg.id, msg.params ?? {});
  if (msg.id === undefined) return; // other notifications
  const fn = methods[msg.method];
  send(fn ? { jsonrpc: '2.0', id: msg.id, result: fn(msg.params ?? {}) } : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
}).on('close', () => process.exit(0));

let n = 0;
setInterval(() => {
  n += 1;
  const b = { build: n, branch: 'main', status: n % 3 === 0 ? 'failed' : 'passed', at: new Date().toISOString() };
  builds.push(b);
  for (const deliver of streams.values()) deliver(b, builds.length - 1);
}, Number(process.env.BUILD_EVERY_MS ?? 3000));
