#!/usr/bin/env node
// A stdio MCP Events server whose first push stream heartbeats a few times and
// then goes silent without closing, like a hung proxy. It never announces its
// heartbeat interval. Later streams deliver one event, so a client only sees it
// if it noticed the silence and reconnected.
import { createInterface } from 'node:readline';

const EXT = 'io.modelcontextprotocol/events';
const SUB = 'io.modelcontextprotocol/subscriptionId';
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
let streams = 0;

createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === 'server/discover') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { extensions: { [EXT]: {} } } } });
  }
  if (msg.method === 'events/list') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { resultType: 'complete', events: [{ name: 'tick', delivery: ['push'], inputSchema: { type: 'object' } }] } });
  }
  if (msg.method === 'events/stream') {
    const note = (method, params) => send({ jsonrpc: '2.0', method, params: { ...params, _meta: { [SUB]: msg.id } } });
    const first = ++streams === 1;
    note('notifications/events/active', { cursor: first ? 'c0' : msg.params.cursor, truncated: false });
    if (first) {
      let beats = 0;
      const t = setInterval(() => {
        note('notifications/events/heartbeat', { cursor: 'c0' });
        if (++beats === 4) clearInterval(t); // then silence, stream left open
      }, Number(process.env.BEAT_MS ?? 100));
    } else {
      note('notifications/events/event', { eventId: 'e1', name: 'tick', timestamp: new Date().toISOString(), data: { resumedFrom: msg.params.cursor }, cursor: 'c1' });
    }
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
}).on('close', () => process.exit(0));
