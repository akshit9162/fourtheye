/**
 * A small MCP server for tests: one read-only tool, one that isn't, and a resource. Speaks the
 * stateless protocol (`era: "modern"`) or the older one that starts with `initialize`. With
 * `login: true` it wants an OAuth token from its own authorization server.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

export async function mcpServer({ era = 'modern', login = false, capabilities = {}, methods = {}, issFails = false, refresh = true } = {}) {
  const state = { orders: [{ id: 1, status: 'new' }], note: 'first', seen: [], sessions: new Set(), tokens: new Map(), clients: new Map(), codes: new Map(), refreshes: new Map(), toolResult: null };
  const streams = new Set();
  const tools = [
    { name: 'list_orders', inputSchema: { type: 'object', properties: { region: { type: 'string', 'x-mcp-header': 'Region' } } }, annotations: { readOnlyHint: true } },
    { name: 'make_order', inputSchema: { type: 'object' } },
  ];
  const caps = { tools: {}, resources: { subscribe: true }, ...capabilities };
  const answers = {
    'tools/list': () => ({ tools }),
    'tools/call': ({ name, arguments: args }) => state.toolResult ?? ({ structuredContent: { region: args?.region, orders: state.orders }, content: [{ type: 'text', text: 'see structured' }], name }),
    'resources/read': ({ uri }) => ({ contents: [{ uri, mimeType: 'text/plain', text: state.note }] }),
    ...methods,
  };
  let base;
  const issue = (clientId) => {
    const token = randomBytes(8).toString('hex');
    state.tokens.set(token, clientId);
    const more = refresh ? { refresh_token: randomBytes(8).toString('hex') } : {};
    if (refresh) state.refreshes.set(more.refresh_token, clientId);
    return { access_token: token, token_type: 'Bearer', expires_in: 3600, ...more };
  };
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const json = (code, value, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(value)); };
    const url = new URL(req.url, base);
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp') return json(200, { resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ['orders'] });
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, code_challenge_methods_supported: ['S256'], authorization_response_iss_parameter_supported: true, scopes_supported: ['orders', 'offline_access'] });
    }
    if (url.pathname === '/register') {
      const id = `client-${state.clients.size}`;
      state.clients.set(id, JSON.parse(body));
      return json(201, { client_id: id, ...JSON.parse(body) });
    }
    if (url.pathname === '/authorize') { // the person says yes at once
      const q = Object.fromEntries(url.searchParams);
      state.asked = q;
      const code = randomBytes(6).toString('hex');
      state.codes.set(code, q);
      const back = new URL(q.redirect_uri);
      for (const [k, v] of Object.entries({ code, state: q.state, iss: issFails ? 'https://evil.example' : base })) back.searchParams.set(k, v);
      res.writeHead(302, { location: back.href });
      return res.end();
    }
    if (url.pathname === '/token') {
      const q = Object.fromEntries(new URLSearchParams(body));
      if (q.grant_type === 'refresh_token') {
        const client = state.refreshes.get(q.refresh_token);
        state.refreshes.delete(q.refresh_token); // each is good once
        return client === q.client_id && client ? json(200, issue(client)) : json(400, { error: 'invalid_grant' });
      }
      const asked = state.codes.get(q.code);
      state.codes.delete(q.code);
      const right = asked && asked.client_id === q.client_id && asked.redirect_uri === q.redirect_uri && q.resource === `${base}/mcp`
        && createHash('sha256').update(q.code_verifier).digest('base64url') === asked.code_challenge;
      return right ? json(200, issue(q.client_id)) : json(400, { error: 'invalid_grant' });
    }
    if (url.pathname !== '/mcp') return json(404, {});
    if (login && !state.tokens.has((req.headers.authorization ?? '').replace('Bearer ', ''))) {
      return json(401, {}, { 'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="orders"` });
    }
    const msg = JSON.parse(body);
    state.seen.push({ method: msg.method, params: msg.params, headers: req.headers });
    const reply = (out) => json(200, { jsonrpc: '2.0', id: msg.id, ...out });
    const fail = (http, code, message) => json(http, { jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } });
    if (era === 'modern') {
      if (msg.method === 'server/discover') return reply({ result: { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: caps } });
      if (msg.method === 'subscriptions/listen') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const s = { uris: msg.params.notifications.resourceSubscriptions ?? [], send: (m) => res.write(`data: ${JSON.stringify(m)}\n\n`) };
        s.send({ jsonrpc: '2.0', method: 'notifications/subscriptions/acknowledged', params: { notifications: msg.params.notifications } });
        streams.add(s);
        return req.on('close', () => streams.delete(s));
      }
    } else {
      if (msg.method === 'initialize') {
        const id = randomBytes(6).toString('hex');
        state.sessions.add(id);
        res.setHeader('mcp-session-id', id);
        return reply({ result: { protocolVersion: '2025-06-18', capabilities: caps, serverInfo: { name: 'old', version: '1' } } });
      }
      const session = req.headers['mcp-session-id'];
      if (!session) return fail(400, -32000, 'Bad Request: no valid session ID provided');
      if (!state.sessions.has(session)) return fail(404, -32001, 'Session not found');
      if (msg.method === 'notifications/initialized') { res.writeHead(202); return res.end(); }
      if (req.headers['mcp-protocol-version'] !== '2025-06-18') return fail(400, -32000, 'Bad version');
    }
    const fn = answers[msg.method];
    return fn ? reply({ result: fn(msg.params ?? {}) }) : fail(404, -32601, 'Method not found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  return {
    url: `${base}/mcp`, state, streams,
    calls: (method) => state.seen.filter((r) => r.method === method),
    updated: (uri) => { for (const s of streams) if (s.uris.includes(uri)) s.send({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri } }); },
    close: () => { server.closeAllConnections(); server.close(); },
  };
}
