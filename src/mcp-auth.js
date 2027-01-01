/**
 * Sign in to an MCP server in your browser once, then keep its access token fresh.
 *
 *   fourtheye login mcp <server url> [--client-id id] [--scope "read"]
 *
 * OAuth 2.1 as the MCP authorization spec has it: the server names its authorization server, we
 * register there as a public client, and a code comes back to a port on this computer (PKCE, and the
 * token is asked for this one server). Saved in $FOURTHEYE_HOME/mcp-auth, readable only by you.
 * https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { home } from './state.js';
import { savePrivate } from './util.js';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const WAIT = 5 * 60_000;

const fileOf = (server) => path.join(home(), 'mcp-auth', `${createHash('sha256').update(new URL(server).href).digest('hex').slice(0, 24)}.json`);

function load(server) {
  try {
    return JSON.parse(readFileSync(fileOf(server), 'utf8'));
  } catch {
    return null;
  }
}

const save = (server, login) => savePrivate(fileOf(server), login);

/** Passwords and tokens go over these, so nothing but https, or this computer. */
function safe(url, what) {
  const u = new URL(url);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) throw new Error(`${what} is not https: ${url}`);
  return u.href;
}

async function getJson(url) {
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) }).catch(() => null);
  return res?.ok ? res.json().catch(() => null) : null;
}

/** The well-known addresses for something at `url`: with its path after the name, then without. */
const wellKnown = (url, name) => {
  const { origin, pathname } = new URL(url);
  const at = pathname.replace(/\/+$/, '');
  return [...new Set([`${origin}/.well-known/${name}${at}`, `${origin}/.well-known/${name}`])];
};

async function first(urls, fits) {
  for (const url of urls) {
    const found = await getJson(url);
    if (found && fits(found)) return found;
  }
  return null;
}

/** Ask the server who signs people in for it, and that one where. */
async function discover(server) {
  const res = await fetch(server, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }), signal: AbortSignal.timeout(20_000),
  });
  await res.body?.cancel();
  const challenge = res.headers.get('www-authenticate') ?? '';
  const said = (name) => new RegExp(`${name}="([^"]+)"`).exec(challenge)?.[1];
  const covers = (m) => {
    if (!m.resource || !m.authorization_servers?.length) return false;
    const [a, b] = [new URL(m.resource), new URL(server)];
    return a.origin === b.origin && `${b.pathname}/`.startsWith(`${a.pathname.replace(/\/+$/, '')}/`);
  };
  const resource = await first([said('resource_metadata'), ...wellKnown(server, 'oauth-protected-resource')].filter(Boolean), covers);
  const issuer = safe(resource?.authorization_servers[0] ?? new URL(server).origin, 'the sign-in server'); // older servers sign in by themselves
  const same = (m) => m.issuer && new URL(m.issuer).href === issuer && m.authorization_endpoint && m.token_endpoint;
  const meta = await first([...wellKnown(issuer, 'oauth-authorization-server'), ...wellKnown(issuer, 'openid-configuration'), `${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`], same);
  if (!meta) throw new Error(`${server} doesn't say how to sign in (HTTP ${res.status}). If it takes a fixed token, use "bearerEnv" in the listener`);
  if (!meta.code_challenge_methods_supported?.includes('S256')) throw new Error(`${issuer} doesn't support PKCE, which a safe sign-in needs`);
  const scopes = said('scope')?.split(' ') ?? resource?.scopes_supported ?? [];
  if (meta.scopes_supported?.includes('offline_access')) scopes.push('offline_access');
  return { meta, resource: resource?.resource ?? server, scope: [...new Set(scopes)].join(' ') };
}

async function form(url, fields) {
  const res = await fetch(safe(url, 'the token address'), { method: 'POST', body: new URLSearchParams(fields), headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
  const body = await res.json().catch(() => ({}));
  if (res.ok && body.access_token) return body;
  throw Object.assign(new Error(`sign-in: ${body.error_description ?? body.error ?? `HTTP ${res.status}`}`), { code: body.error });
}

const kept = (got) => ({ accessToken: got.access_token, until: Date.now() + Math.max(0, (got.expires_in ?? 3600) - 60) * 1000 });

const openBrowser = (url) => {
  const [cmd, ...args] = process.platform === 'darwin' ? ['open', url] : process.platform === 'win32' ? ['rundll32', 'url.dll,FileProtocolHandler', url] : ['xdg-open', url];
  execFile(cmd, args, () => {}); // the address is printed too
};

export async function login(server, { clientId, scope: only, open = openBrowser, show = console.log } = {}) {
  safe(server, 'the server');
  const { meta, resource, scope: all } = await discover(server);
  const scope = only ?? all;
  const state = randomBytes(16).toString('hex');
  const verifier = randomBytes(32).toString('base64url');

  let answer;
  const answered = new Promise((resolve) => { answer = resolve; });
  const listener = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname !== '/callback') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' }).end('You can close this page and go back to fourtheye.');
    if (url.searchParams.get('state') === state) answer(url.searchParams);
  });
  await new Promise((r) => listener.listen(0, '127.0.0.1', r));
  let timer;
  try {
    const redirect = `http://127.0.0.1:${listener.address().port}/callback`;
    clientId ??= await register(meta, redirect);
    const ask = new URL(safe(meta.authorization_endpoint, 'the sign-in page'));
    const fields = {
      response_type: 'code', client_id: clientId, redirect_uri: redirect, state, resource, ...(scope && { scope }),
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    };
    for (const [k, v] of Object.entries(fields)) ask.searchParams.set(k, v);
    show(`Sign in here if your browser doesn't open: ${ask.href}`);
    Promise.resolve(open(ask.href)).catch(() => {});
    const back = await Promise.race([answered, new Promise((_, no) => { timer = setTimeout(() => no(new Error('nobody signed in within 5 minutes; run the command again')), WAIT); })]);
    // RFC 9207: an answer mixed in from another server must not get our code redeemed here.
    const iss = back.get('iss');
    if (iss ? iss !== meta.issuer : meta.authorization_response_iss_parameter_supported) throw new Error('the answer came from another sign-in server, so it was refused');
    if (back.get('error')) throw new Error(`sign-in: ${back.get('error_description') ?? back.get('error')}`);
    const got = await form(meta.token_endpoint, { grant_type: 'authorization_code', code: back.get('code') ?? '', redirect_uri: redirect, client_id: clientId, code_verifier: verifier, resource });
    save(server, { resource, tokenEndpoint: meta.token_endpoint, clientId, refreshToken: got.refresh_token, ...kept(got) });
  } finally {
    clearTimeout(timer);
    listener.close();
    listener.closeAllConnections();
  }
}

async function register(meta, redirect) {
  if (!meta.registration_endpoint) throw new Error(`${meta.issuer} doesn't let apps register themselves. Register one there with the address http://127.0.0.1/callback, then add --client-id <its id>`);
  const res = await fetch(safe(meta.registration_endpoint, 'the registration address'), {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(20_000),
    body: JSON.stringify({ client_name: 'fourtheye', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', application_type: 'native' }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.client_id) throw new Error(`${meta.issuer} didn't accept the registration: ${body.error_description ?? body.error ?? `HTTP ${res.status}`}`);
  return body.client_id;
}

const renewing = new Map(); // server -> promise: a refresh token is often good only once

/** The saved access token for this exact server address, renewed when it is over or `refused`. Null if not signed in. */
export async function mcpToken(server, { refused } = {}) {
  const saved = load(server);
  if (!saved) return null;
  if (saved.accessToken !== refused && Date.now() < saved.until) return saved.accessToken;
  if (!saved.refreshToken) return null;
  if (!renewing.has(server)) {
    renewing.set(server, form(saved.tokenEndpoint, { grant_type: 'refresh_token', refresh_token: saved.refreshToken, client_id: saved.clientId, resource: saved.resource })
      .then((got) => {
        const now = { ...saved, refreshToken: got.refresh_token ?? saved.refreshToken, ...kept(got) };
        save(server, now);
        return now.accessToken;
      }, (err) => {
        if (err.code === 'invalid_grant') return null; // ended by the server: sign in again
        throw err;
      })
      .finally(() => renewing.delete(server)));
  }
  return renewing.get(server);
}
