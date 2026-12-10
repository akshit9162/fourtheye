/**
 * An MCP server (stdio) so an agent can manage its own listeners as tools.
 * It talks to the running daemon, so start `lookout run` first.
 *
 *   claude mcp add lookout -- npx lookout mcp
 */
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { call } from './client.js';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const id = { type: 'string', description: 'The listener id' };

const TOOLS = [
  {
    name: 'add_listener',
    description: `Start listening for outside events, or replace a listener with the same id. A listener is JSON:
{ "id": "acme-mail",
  "source": { "type": "imap", "host": "imap.gmail.com", "user": "me@gmail.com", "passwordEnv": "GMAIL_APP_PASSWORD" },
  "when": { "data.from": { "endsWith": "@acme.com" } },
  "agent": { "prompt": "Act only if this email needs a reply today" },
  "until": "7d",
  "do": { "type": "command", "run": "claude -p 'Handle the email on stdin'" } }
Source types: poll (url, items, key, every), websocket, sse, imap, github (notifications), webhook (POST /hooks/<id>), command (each printed line is an event).
"when" rules: eq, ne, in, contains, startsWith, endsWith, regex, gt, lt, exists, combined with any/all/not. "agent" asks a model whether each event matters.
Actions: command (payload on stdin), webhook, notify, log, tidegate. Add "approve": true to an action to hold it for a person's approval.
Optional: batch { window, max }, limit { perHour, perDay } (default 60 an hour; reaching it pauses the listener), alertAfter, expectEvery.`,
    inputSchema: {
      type: 'object',
      properties: { definition: { type: 'object', description: 'The listener definition, with an id' } },
      required: ['definition'],
    },
    run: ({ definition }) => call('POST', '/listeners', definition),
  },
  {
    name: 'list_listeners',
    description: 'Every listener: status (running, paused, expired), health of each source, counts, and actions waiting for approval.',
    inputSchema: { type: 'object', properties: {} },
    run: () => call('GET', '/listeners'),
  },
  {
    name: 'remove_listener',
    description: 'Stop a listener and delete it.',
    inputSchema: { type: 'object', properties: { id }, required: ['id'] },
    run: (a) => call('DELETE', `/listeners/${encodeURIComponent(a.id)}`),
  },
  {
    name: 'resume_listener',
    description: 'Resume a listener that reached its limit and paused. Check first that it is not stuck in a loop.',
    inputSchema: { type: 'object', properties: { id }, required: ['id'] },
    run: (a) => call('POST', `/listeners/${encodeURIComponent(a.id)}/resume`),
  },
  {
    name: 'list_approvals',
    description: 'Actions held for approval, with the event that triggered each.',
    inputSchema: { type: 'object', properties: {} },
    run: () => call('GET', '/approvals'),
  },
  {
    name: 'decide_approval',
    description: 'Run (approve: true) or drop (approve: false) an action held for approval. Only do this when the person has said so.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, approve: { type: 'boolean' } },
      required: ['id', 'approve'],
    },
    run: (a) => call('POST', `/approvals/${encodeURIComponent(a.id)}`, { approve: a.approve }),
  },
];

async function answer(msg) {
  switch (msg.method) {
    case 'initialize':
      return {
        protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'lookout', version },
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS.map(({ run, ...t }) => t) };
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === msg.params?.name);
      if (!tool) throw Object.assign(new Error(`unknown tool ${msg.params?.name}`), { code: -32602 });
      try {
        const out = await tool.run(msg.params.arguments ?? {});
        return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: err.message }], isError: true };
      }
    }
    default:
      throw Object.assign(new Error(`method not found: ${msg.method}`), { code: -32601 });
  }
}

export function serve(input = process.stdin, output = process.stdout) {
  const reply = (obj) => output.write(`${JSON.stringify({ jsonrpc: '2.0', ...obj })}\n`);
  createInterface({ input }).on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return reply({ id: null, error: { code: -32700, message: 'parse error' } });
    }
    if (msg.id === undefined) return; // a notification
    try {
      reply({ id: msg.id, result: await answer(msg) });
    } catch (err) {
      reply({ id: msg.id, error: { code: err.code ?? -32603, message: err.message } });
    }
  });
}
