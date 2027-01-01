/**
 * Signing in an MCP client, such as ChatGPT, to hear this fourtheye's events from elsewhere. A small OAuth 2.1
 * server: the client registers itself and sends the person here, the page shows a code, and the person
 * approves that code with the `fourtheye` command on this computer. There is no password to steal: someone who
 * only finds the public address gets a page that waits.
 *
 * What a client gets is a token for POST /mcp, where it can list, read and subscribe to events. It can't add
 * listeners or approve anything; that takes the API token. Only hashes of tokens are kept.
 *
 * On only with FOURTHEYE_SHARE=1 and FOURTHEYE_PUBLIC_URL, the https address that reaches this port.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { savePrivate } from './util.js';

const MINUTE = 60_000;
const ACCESS = 60 * MINUTE;
const WAITS = 10 * MINUTE;
const MOST = { waiting: 100, clients: 200, waitingEach: 5, clientsEach: 20 }; // in all, and from one sender
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

const sha = (s) => createHash('sha256').update(String(s)).digest('base64url');
const secret = () => randomBytes(32).toString('base64url');
const escape = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const plain = (s, n) => String(s).replace(/[^\p{L}\p{N} .,_:/@()'-]/gu, '').trim().slice(0, n);

/**
 * Who sent a request that came through a proxy or tunnel, hashed, or null. Only the last address in the header
 * is the proxy's own word. An IPv6 sender has a whole /64 to choose from, so that counts as one.
 */
function senderOf(req) {
  const ip = String(req.headers['x-forwarded-for'] ?? '').split(',').pop().trim().toLowerCase();
  if (!isIP(ip)) return null;
  if (isIP(ip) === 4) return sha(ip);
  const [head, tail = []] = ip.split('::').map((s) => s.split(':').filter(Boolean));
  return sha([...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail].slice(0, 4).join(':'));
}

/** The address clients use, or null when sharing is off. */
export function publicOrigin(env = process.env) {
  if (env.FOURTHEYE_SHARE !== '1') return null;
  const url = URL.canParse(env.FOURTHEYE_PUBLIC_URL ?? '') ? new URL(env.FOURTHEYE_PUBLIC_URL) : null;
  if (!url || url.pathname !== '/' || (url.protocol !== 'https:' && !LOOPBACK.has(url.hostname))) {
    throw new Error('FOURTHEYE_SHARE=1 needs FOURTHEYE_PUBLIC_URL: the https address that reaches this port, without a path');
  }
  return url.origin;
}

export class Connections {
  constructor(dir, origin) {
    this.origin = origin;
    this.file = path.join(dir, 'connections.json');
    this.waiting = new Map(); // the page's own secret -> what it waits for
    this.codes = new Map(); // hash of an authorization code -> what it is good for
    this.answers = new Map(); // hash of a used refresh token -> what it was answered, for a minute
    let saved;
    try {
      saved = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {}
    this.clients = new Map(Object.entries(saved?.clients ?? {}));
  }

  save() {
    savePrivate(this.file, { clients: Object.fromEntries(this.clients) });
  }

  get resource() { return `${this.origin}/mcp`; }
  get challenge() { return `Bearer resource_metadata="${this.origin}/.well-known/oauth-protected-resource/mcp", scope="events"`; }

  /** The client an access token belongs to, or null. */
  who(header = '') {
    const token = /^Bearer (\S+)$/i.exec(header)?.[1];
    if (!token) return null;
    const hashed = sha(token);
    for (const [id, c] of this.clients) if (c.grants?.some((g) => g.access === hashed && g.until > Date.now())) return id;
    return null;
  }

  // For the person, through the API.

  pending() {
    this.sweep();
    return [...this.waiting.values()].filter((w) => w.approved === undefined).map((w) => ({
      id: w.code, type: 'connection', at: new Date(w.at).toISOString(), agent: w.name,
      words: `${w.name} wants to hear the events this fourtheye offers.\nIt will be told at: ${new URL(w.redirect).host}\nSay yes only if a page you opened shows the code ${w.code}`,
    }));
  }

  /** False when no page waits with that code. */
  decide(code, approved) {
    this.sweep();
    const w = [...this.waiting.values()].find((x) => x.code === code && x.approved === undefined);
    if (w) w.approved = approved;
    return Boolean(w);
  }

  list() {
    return [...this.clients].filter(([, c]) => c.grants?.length).map(([id, c]) => ({ id, name: c.name, connected: c.connected }));
  }

  remove(id) {
    const had = this.clients.delete(id);
    if (had) this.save();
    return had;
  }

  sweep() {
    for (const [k, w] of this.waiting) if (Date.now() - w.at > WAITS) this.waiting.delete(k);
    for (const kept of [this.codes, this.answers]) for (const [k, c] of kept) if (Date.now() > c.until) kept.delete(k);
  }

  // For the client and the person's browser.

  /** Answers a request to one of the public addresses; false when it is for none of them. `read` gives the body. */
  async answer(req, res, url, read) {
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
      return true;
    };
    const route = `${req.method} ${url.pathname}`;
    switch (route) {
      case 'GET /.well-known/oauth-protected-resource':
      case 'GET /.well-known/oauth-protected-resource/mcp':
        return json(200, { resource: this.resource, authorization_servers: [this.origin], scopes_supported: ['events'], bearer_methods_supported: ['header'] });
      case 'GET /.well-known/oauth-authorization-server':
        return json(200, {
          issuer: this.origin, authorization_endpoint: `${this.origin}/oauth/authorize`, token_endpoint: `${this.origin}/oauth/token`, registration_endpoint: `${this.origin}/oauth/register`,
          response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'], scopes_supported: ['events'], authorization_response_iss_parameter_supported: true,
        });
      case 'POST /oauth/register':
        try {
          return json(201, this.register(JSON.parse((await read()).toString('utf8')), senderOf(req)));
        } catch (err) {
          return json(400, { error: 'invalid_client_metadata', error_description: err instanceof SyntaxError ? 'not JSON' : err.message });
        }
      case 'POST /oauth/token':
        try {
          return json(200, this.token(Object.fromEntries(new URLSearchParams((await read()).toString('utf8')))));
        } catch (err) {
          return json(400, { error: err.oauth ?? 'invalid_request', error_description: err.message });
        }
      case 'GET /oauth/authorize':
        return this.authorize(res, url.searchParams, senderOf(req));
      case 'GET /oauth/wait':
        return this.wait(res, url.searchParams.get('page'));
      default:
        return false;
    }
  }

  register({ client_name: name, redirect_uris: redirects }, from = null) {
    const fits = (u) => URL.canParse(u) && !new URL(u).hash && (new URL(u).protocol === 'https:' || (new URL(u).protocol === 'http:' && LOOPBACK.has(new URL(u).hostname)));
    if (!Array.isArray(redirects) || !redirects.length || redirects.length > 10 || !redirects.every((u) => typeof u === 'string' && u.length < 2000 && fits(u))) throw new Error('redirect_uris must be https addresses');
    // Anyone can register, so make room by forgetting those nobody approved, oldest first: a sender's own
    // when it has many, then anyone's. Not one whose sign-in is going on.
    this.sweep();
    const busy = new Set([...this.waiting.values(), ...this.codes.values()].map((w) => w.client));
    const idle = [...this.clients].filter(([id, c]) => !c.grants?.length && !busy.has(id));
    const own = from ? idle.filter(([, c]) => c.from === from) : [];
    for (const [id] of own.slice(0, Math.max(0, own.length - MOST.clientsEach + 1))) this.clients.delete(id);
    for (const [id] of idle) {
      if (this.clients.size < MOST.clients) break;
      this.clients.delete(id);
    }
    if (this.clients.size >= MOST.clients) throw new Error('too many clients');
    const id = `client_${randomBytes(12).toString('hex')}`;
    this.clients.set(id, { name: plain(name ?? '', 60) || 'An app', redirects, ...(from && { from }) });
    this.save();
    return { client_id: id, client_name: this.clients.get(id).name, redirect_uris: redirects, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' };
  }

  page(res, status, title, text, { refresh } = {}) {
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    });
    res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">${refresh ? `<meta http-equiv="refresh" content="${refresh}">` : ''}<title>${escape(title)}</title><style>body{font:17px/1.5 system-ui,sans-serif;max-width:34rem;margin:12vh auto;padding:0 1.2rem;color:#111;background:#fff}code{display:block;padding:.8rem 1rem;background:#f2f2f2;border-radius:8px;overflow-wrap:anywhere}@media(prefers-color-scheme:dark){body{color:#eee;background:#111}code{background:#222}}</style><h1>${escape(title)}</h1>${text}</html>`);
    return true;
  }

  authorize(res, q, from = null) {
    const client = this.clients.get(q.get('client_id'));
    const redirect = q.get('redirect_uri');
    // Without a known client and one of its own addresses, there is nobody to send the browser back to.
    if (!client || !client.redirects.includes(redirect)) return this.page(res, 400, 'This link is not right', '<p>fourtheye doesn’t know the app that sent you here. Start again from the app.</p>');
    const back = (error, why) => this.sendBack(res, { redirect, state: q.get('state') }, { error, error_description: why });
    if (q.get('response_type') !== 'code') return back('unsupported_response_type', 'only code');
    if (q.get('code_challenge_method') !== 'S256' || !/^[\w-]{43}$/.test(q.get('code_challenge') ?? '')) return back('invalid_request', 'PKCE with S256 is required');
    if (q.has('resource') && q.get('resource') !== this.resource && q.get('resource') !== this.origin) return back('invalid_target', `this server is ${this.resource}`);
    this.sweep();
    const own = from ? [...this.waiting].filter(([, w]) => w.from === from) : [];
    for (const [k] of own.slice(0, Math.max(0, own.length - MOST.waitingEach + 1))) this.waiting.delete(k);
    if (this.waiting.size >= MOST.waiting) return back('temporarily_unavailable', 'too many sign-ins are waiting');
    const page = secret();
    const code = randomBytes(4).toString('hex');
    this.waiting.set(page, { at: Date.now(), from, code, name: client.name, client: q.get('client_id'), redirect, state: q.get('state'), challenge: q.get('code_challenge') });
    res.writeHead(303, { location: `/oauth/wait?page=${page}`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end();
    return true;
  }

  wait(res, page) {
    this.sweep();
    const w = this.waiting.get(page);
    if (!w) return this.page(res, 404, 'This sign-in is over', '<p>It was used or ran out. Start again from the app.</p>');
    if (w.approved === undefined) {
      return this.page(res, 200, `Connect ${w.name}?`, `<p>${escape(w.name)} will hear the events your fourtheye offers. It can’t change anything.</p><p>To allow it, run this on the computer fourtheye runs on:</p><code>fourtheye approve ${w.code}</code><p>This page goes on by itself.</p>`, { refresh: 2 });
    }
    this.waiting.delete(page);
    if (!w.approved) return this.sendBack(res, w, { error: 'access_denied' });
    const code = secret();
    this.codes.set(sha(code), { client: w.client, redirect: w.redirect, challenge: w.challenge, until: Date.now() + MINUTE });
    return this.sendBack(res, w, { code });
  }

  sendBack(res, { redirect, state }, fields) {
    const to = new URL(redirect);
    for (const [k, v] of Object.entries({ ...fields, ...(state !== null && state !== undefined && { state }), iss: this.origin })) if (v !== undefined) to.searchParams.set(k, v);
    res.writeHead(303, { location: to.href, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end();
    return true;
  }

  token(f) {
    const no = (oauth, why) => Object.assign(new Error(why), { oauth });
    this.sweep();
    if (f.resource && f.resource !== this.resource && f.resource !== this.origin) throw no('invalid_target', `this server is ${this.resource}`);
    if (f.grant_type === 'authorization_code') {
      const key = sha(f.code ?? '');
      const c = this.codes.get(key);
      const client = c && this.clients.get(c.client);
      if (c?.grant) { // used twice: one of the two users stole it
        if (client) client.grants = client.grants.filter((g) => g.id !== c.grant);
        this.codes.delete(key);
        this.save();
      }
      if (!client || c.grant || c.client !== f.client_id || c.redirect !== f.redirect_uri || sha(f.code_verifier ?? '') !== c.challenge) throw no('invalid_grant', 'that code is not good here');
      c.grant = randomBytes(8).toString('hex');
      client.connected = new Date().toISOString();
      const grant = { id: c.grant };
      client.grants = [...(client.grants ?? []), grant].slice(-5); // signing in again leaves the last few working
      return this.issue(grant);
    }
    if (f.grant_type === 'refresh_token') {
      const client = this.clients.get(f.client_id);
      const given = sha(f.refresh_token ?? '');
      const grant = client?.grants?.find((g) => g.refresh === given || g.before?.hash === given);
      if (!grant) throw no('invalid_grant', 'sign in again');
      // The one before is good for a minute more, in case its answer was lost. Later, it is a stolen copy.
      if (grant.refresh !== given && Date.now() > grant.before.until) {
        client.grants = client.grants.filter((g) => g !== grant);
        this.save();
        throw no('invalid_grant', 'sign in again');
      }
      // Two of its workers may have sent the same one: both get the same answer, or the first would be signed out.
      const same = this.answers.get(given);
      if (same) return same.answer;
      if (grant.refresh !== given) return this.issue(grant); // we restarted since, and keep only hashes
      const until = Date.now() + MINUTE;
      grant.before = { hash: given, until };
      const answer = this.issue(grant);
      this.answers.set(given, { answer, until });
      return answer;
    }
    throw no('unsupported_grant_type', 'authorization_code or refresh_token');
  }

  issue(grant) {
    const [access, refresh] = [secret(), secret()];
    Object.assign(grant, { access: sha(access), refresh: sha(refresh), until: Date.now() + ACCESS });
    this.save();
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS / 1000, refresh_token: refresh, scope: 'events' };
  }
}
