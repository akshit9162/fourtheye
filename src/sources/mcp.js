/**
 * Any MCP server as a source, whether or not it offers events: ask one of its read-only tools, or read
 * one of its resources, every so often, and hear what changed in the answer.
 *
 *   { "type": "mcp", "url": "https://example.com/mcp", "tool": "list_orders",
 *     "arguments": { "region": "eu" }, "items": "orders", "key": "id", "every": "5m" }
 *   { "type": "mcp", "command": "npx -y some-mcp-server", "resource": "file:///notes.txt" }
 *
 * `items` and `key` work as they do for `poll`: with `items` each new entry is an event, without it the
 * answer is one thing that fires when it changes, or when the value at `key` does. `max` asks less often
 * while nothing changes. A server that announces changes to a resource is asked as soon as it does.
 *
 * A tool that doesn't call itself read-only is refused, since it would run again and again;
 * `"readOnly": true` says you know it is safe. Servers that want a sign-in: `fourtheye login mcp <url>`,
 * or `bearerEnv` for one that takes a fixed token.
 */
import { connect } from '../mcp-client.js';
import { hash, ms, sleep } from '../util.js';
import { paramHeaders } from './mcp-events.js';
import { changes } from './poll.js';

async function findTool(mcp, name, opts) {
  const names = [];
  let cursor;
  do {
    const page = await mcp.request('tools/list', cursor ? { cursor } : {}, opts());
    const tool = (page.tools ?? []).find((t) => t.name === name);
    if (tool) return tool;
    names.push(...(page.tools ?? []).map((t) => t.name));
    cursor = page.nextCursor;
  } while (cursor);
  throw new Error(`${mcp.where} has no tool "${name}". It has: ${names.slice(0, 30).join(', ') || 'none'}`);
}

/** What a tool or resource said, as data: its structured content, else the JSON in its text, else the text. */
function dataOf(result) {
  if (result.resultType === 'input_required') throw new Error('it asks for input, which nobody is there to give');
  const parts = result.content ?? result.contents ?? [];
  const text = parts.map((p) => p.text ?? p.resource?.text ?? '').filter(Boolean).join('\n');
  if (result.isError) throw new Error(text || 'the tool failed');
  if (result.structuredContent) return result.structuredContent;
  try {
    const data = JSON.parse(text);
    if (data && typeof data === 'object') return data;
  } catch {}
  return { text };
}

export default async function* mcp(cfg, ctx) {
  if (!cfg.tool === !cfg.resource) throw new Error('mcp needs `tool` or `resource`, and not both');
  const every = ms(cfg.every ?? '5m');
  const max = ms(cfg.max ?? every);
  const server = connect(cfg);
  const listening = new AbortController();
  const signal = AbortSignal.any([ctx.signal, listening.signal]);
  let wake = () => {};
  let told = false; // that it changed, while we were asking
  const nudge = () => { told = true; wake(); };
  const limits = () => ({ signal: AbortSignal.any([signal, AbortSignal.timeout(ms(cfg.timeout ?? '60s'))]) });
  try {
    const { capabilities } = await server.open();
    let ask;
    if (cfg.tool) {
      const tool = await findTool(server, cfg.tool, limits);
      if (tool.annotations?.readOnlyHint !== true && cfg.readOnly !== true) {
        throw new Error(`"${cfg.tool}" doesn't say it is read-only, and it would be called every ${cfg.every ?? '5m'}. If that is safe, add "readOnly": true`);
      }
      const args = cfg.arguments ?? {};
      const headers = server.legacy ? {} : paramHeaders(tool.inputSchema, args);
      ask = () => server.request('tools/call', { name: cfg.tool, arguments: args }, { headers, ...limits() });
    } else {
      ask = () => server.request('resources/read', { uri: cfg.resource }, limits());
      if (capabilities?.resources?.subscribe && !server.legacy) follow(server, cfg.resource, nudge, signal, ctx);
    }
    let interval = every;
    while (!ctx.signal.aborted) {
      told = false;
      const data = dataOf(await ask());
      const text = await hash(JSON.stringify(data));
      let changed = false;
      if (text !== ctx.cursor.answer) {
        changed = true;
        yield* changes(data, text, cfg, ctx, server.where);
        ctx.cursor.answer = text;
      }
      ctx.ok();
      interval = changed ? every : Math.min(max, Math.round(interval * 1.5));
      if (told) continue;
      const early = new AbortController();
      wake = () => early.abort();
      ctx.onNudge?.(wake);
      await sleep(interval, AbortSignal.any([ctx.signal, early.signal]));
      wake = () => {};
    }
  } finally {
    listening.abort();
    server.close();
  }
}

/** Ask at once when the server says the resource changed. Without this the timer still finds it. */
async function follow(server, uri, changed, signal, ctx) {
  while (!signal.aborted) {
    try {
      for await (const msg of server.stream('subscriptions/listen', { notifications: { resourceSubscriptions: [uri] } }, { signal })) {
        if (msg.method === 'notifications/resources/updated') changed();
        if (msg.error) return ctx.log(`no change notices from ${server.where}: ${msg.error.message}`);
      }
    } catch (err) {
      if (!signal.aborted) ctx.log(`change notices from ${server.where} stopped: ${err.message}`);
    }
    await sleep(30_000 + Math.random() * 10_000, signal);
    if (!signal.aborted) changed(); // it may have changed while nobody listened
  }
}
