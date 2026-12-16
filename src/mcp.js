/**
 * An MCP server (stdio) so an agent can manage its own listeners as tools.
 * It talks to the running daemon, so start `fourtheye run` first.
 *
 *   claude mcp add fourtheye -- npx fourtheye mcp
 *
 * With `--channel [name]` it is also a Claude Code channel: messages from
 * `channel` actions arrive in the session as <channel source="fourtheye"> events.
 * Start Claude Code with `--dangerously-load-development-channels server:fourtheye`.
 */
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { api, authHeaders, call } from './client.js';
import { sleep } from './util.js';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const id = { type: 'string', description: 'The listener id' };

const TOOLS = [
  {
    name: 'test_listener',
    description: `Try a listener before adding it. Runs its sources once and returns the events it would have sent, saving nothing and running no action. Takes the same definition as add_listener.
"seen" is what the sources returned and "matched" what passed the "when" rule; "dropped" shows one event the rule rejected. Fix what "problems" says and test again until "ok" is true and the events are the ones you want, then call add_listener.
A poll or github source is fetched once. The others are watched for "seconds", so a quiet source can be fine with no events. A command source does run its command.`,
    inputSchema: {
      type: 'object',
      properties: {
        definition: { type: 'object', description: 'The listener definition' },
        seconds: { type: 'number', description: 'How long to wait for a source that pushes or is slow to answer (default 15, at most 60)' },
      },
      required: ['definition'],
    },
    run: (args) => call('POST', '/test', args),
  },
  {
    name: 'add_listener',
    description: `Start listening for outside events, or replace a listener with the same id. Try it with test_listener first. A listener is JSON:
{ "id": "acme-mail",
  "source": { "type": "imap", "host": "imap.gmail.com", "user": "me@gmail.com", "passwordEnv": "GMAIL_APP_PASSWORD" },
  "when": { "data.from": { "endsWith": "@acme.com" } },
  "agent": { "prompt": "Act only if this email needs a reply today" },
  "until": "7d",
  "do": { "type": "command", "run": "claude -p 'Handle the email on stdin'" } }
Source types: poll (url, items, key, every), websocket, sse, imap, github (notifications), webhook (POST /hooks/<id>), mcp-events (url or command, event, arguments, mode push|poll|webhook), command (each printed line is an event).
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
    name: 'recent_events',
    description: "A listener's latest events: when each arrived, what it was, and what happened to it (no match, agent said no, acted, skipped, error).",
    inputSchema: { type: 'object', properties: { id }, required: ['id'] },
    run: (a) => call('GET', `/listeners/${encodeURIComponent(a.id)}/recent`),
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

const CHANNEL_INSTRUCTIONS = `Events from fourtheye listeners arrive as <channel source="fourtheye" listener="..." source_name="..." key="...">. The body is the event (JSON, or a summary the listener wrote). Each listener exists because the user asked to be told about these events: act on the event as that listener's purpose implies, and tell the user briefly what arrived and what you did. A count attribute means a batch of events.`;

async function answer(msg, channel) {
  switch (msg.method) {
    case 'initialize':
      return {
        // Claude Code does not register channels on newer protocol revisions, so offer a settled one.
        protocolVersion: '2025-06-18',
        capabilities: { tools: {}, ...(channel && { experimental: { 'claude/channel': {} } }) },
        serverInfo: { name: 'fourtheye', version },
        ...(channel && { instructions: CHANNEL_INSTRUCTIONS }),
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

/** Forward the daemon's channel messages as channel notifications, reconnecting while the session lasts. */
async function relay(channel, send, signal) {
  while (!signal.aborted) {
    try {
      const res = await fetch(`${api()}/events?channel=${encodeURIComponent(channel)}`, { headers: authHeaders(), signal });
      let buf = '';
      for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
        buf += chunk;
        let end;
        while ((end = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, end);
          buf = buf.slice(end + 2);
          const data = block.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n');
          if (data) send({ method: 'notifications/claude/channel', params: JSON.parse(data) });
        }
      }
    } catch {}
    await sleep(2000, signal);
  }
}

export function serve(input = process.stdin, output = process.stdout, { channel } = {}) {
  const reply = (obj) => output.write(`${JSON.stringify({ jsonrpc: '2.0', ...obj })}\n`);
  const stop = new AbortController();
  input.on('end', () => stop.abort());
  createInterface({ input }).on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return reply({ id: null, error: { code: -32700, message: 'parse error' } });
    }
    if (msg.id === undefined) {
      if (msg.method === 'notifications/initialized' && channel) relay(channel, reply, stop.signal);
      return;
    }
    try {
      reply({ id: msg.id, result: await answer(msg, channel) });
    } catch (err) {
      reply({ id: msg.id, error: { code: err.code ?? -32603, message: err.message } });
    }
  });
}
