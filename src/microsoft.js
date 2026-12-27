/**
 * Sign in to Outlook once with a code typed in a browser, then keep an access token fresh.
 *
 *   fourtheye login outlook <application id> [--as work] [--tenant organizations]
 *
 * Saves { clientId, tenant, refreshToken } to $FOURTHEYE_HOME/outlook/<name>.json, readable only by you.
 * It asks for Mail.ReadBasic: sender, subject and date, but not the text of any email.
 * https://learn.microsoft.com/entra/identity-platform/v2-oauth2-device-code
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { home } from './state.js';
import { sleep } from './util.js';

const SCOPE = 'https://graph.microsoft.com/Mail.ReadBasic offline_access';

function file(account) {
  if (!/^[\w-]+$/.test(account)) throw new Error('an Outlook account name can hold letters, digits, - and _');
  return path.join(home(), 'outlook', `${account}.json`);
}

async function post(tenant, endpoint, form) {
  const origin = process.env.FOURTHEYE_LOGIN_API ?? 'https://login.microsoftonline.com';
  const res = await fetch(`${origin}/${encodeURIComponent(tenant)}/oauth2/v2.0/${endpoint}`, {
    method: 'POST',
    body: new URLSearchParams(form),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  const body = await res.json().catch(() => ({}));
  if (res.ok) return body;
  const why = body.error_description?.split(/\r?\n/)[0] ?? body.error ?? `HTTP ${res.status}`;
  throw Object.assign(new Error(`Microsoft sign-in: ${why}`), { code: body.error });
}

function save(account, login) {
  const to = file(account);
  mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  const tmp = `${to}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(login), { mode: 0o600 });
  renameSync(tmp, to);
}

/** `consumers` is Outlook.com, Hotmail and Live; a work or school account uses `organizations` or its tenant id. */
export async function login(clientId, { account = 'default', tenant = 'consumers', show = console.log } = {}) {
  file(account); // refuse a bad name before anyone signs in
  const code = await post(tenant, 'devicecode', { client_id: clientId, scope: SCOPE });
  show(`Open ${code.verification_uri} and enter ${code.user_code}`);
  const deadline = Date.now() + code.expires_in * 1000;
  let wait = (code.interval ?? 5) * 1000;
  while (Date.now() < deadline) {
    await sleep(wait);
    try {
      const got = await post(tenant, 'token', {
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: clientId, device_code: code.device_code,
      });
      return save(account, { clientId, tenant, refreshToken: got.refresh_token });
    } catch (err) {
      if (err.code === 'slow_down') wait += 5000;
      else if (err.code !== 'authorization_pending') throw err;
    }
  }
  throw new Error('Microsoft sign-in: the code expired before it was used; run the command again');
}

const cache = new Map(); // account -> { token, until, refreshToken }, shared by every listener on it

export async function outlookToken(account = 'default', { renew = false } = {}) {
  const as = account === 'default' ? '' : ` --as ${account}`;
  const from = file(account);
  let saved;
  try {
    saved = JSON.parse(readFileSync(from, 'utf8'));
  } catch {
    throw new Error(`not signed in to Outlook: run "fourtheye login outlook <application id>${as}"`);
  }
  const cached = cache.get(account);
  if (!renew && cached?.refreshToken === saved.refreshToken && Date.now() < cached.until) return cached.token;
  let got;
  try {
    got = await post(saved.tenant, 'token', { grant_type: 'refresh_token', client_id: saved.clientId, refresh_token: saved.refreshToken, scope: SCOPE });
  } catch (err) {
    if (err.code === 'invalid_grant') err.message += ` (sign in again: fourtheye login outlook ${saved.clientId}${as})`;
    throw err;
  }
  // Each use returns a newer refresh token, and the old one runs out after 90 days.
  const refreshToken = got.refresh_token ?? saved.refreshToken;
  if (refreshToken !== saved.refreshToken) save(account, { ...saved, refreshToken });
  cache.set(account, { token: got.access_token, until: Date.now() + (got.expires_in - 300) * 1000, refreshToken });
  return got.access_token;
}
