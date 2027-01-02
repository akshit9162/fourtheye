/**
 * Who may use the local page. `fourtheye open` gets a code that works once, for a minute, and puts it in the
 * address after the #, which browsers don't send or log. The page trades it for a key of its own, good for half a
 * day and only for what the page does. The key is kept by the page and sent as a header: a cookie would also go to
 * every other server on this computer, since cookies ignore the port.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

const CODE_LIFE = 60_000;
const KEY_LIFE = 12 * 3_600_000;
const FILES = { '': ['index.html', 'text/html; charset=utf-8'], 'app.js': ['app.js', 'text/javascript'], 'style.css': ['style.css', 'text/css'], 'logo.svg': ['logo.svg', 'image/svg+xml'] };
const HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};
/** All that its key can do. It can't add a listener or allow an agent. */
const MAY = [
  /^GET \/overview$/,
  /^GET \/listeners\/[^/]+\/recent$/,
  /^POST \/listeners\/[^/]+\/(pause|resume|marks)$/,
  /^DELETE \/listeners\/[^/]+$/,
  /^POST \/approvals\/[^/]+$/,
  /^DELETE \/allow\/[^/]+$/,
];

export class UiAccess {
  codes = new Map(); // code or key -> when it ends
  keys = new Map();

  make(where, life) {
    const now = Date.now();
    for (const [k, end] of where) if (end < now) where.delete(k);
    const made = randomBytes(24).toString('hex');
    where.set(made, now + life);
    return made;
  }

  code() {
    return this.make(this.codes, CODE_LIFE);
  }

  /** A key for a code, which is then used up; null if it is not one, or too old. */
  trade(code) {
    const fine = this.codes.get(code) > Date.now();
    this.codes.delete(code);
    return fine ? this.make(this.keys, KEY_LIFE) : null;
  }

  has(authorization = '') {
    return this.keys.get(authorization.replace(/^Bearer /, '')) > Date.now();
  }
}

export const mayUi = (method, pathname) => MAY.some((r) => r.test(`${method} ${pathname}`));

/** A file of the page as [body, headers], or null. */
export function uiFile(name = '') {
  const found = Object.hasOwn(FILES, name) && FILES[name];
  return found ? [readFileSync(new URL(`./ui/${found[0]}`, import.meta.url)), { ...HEADERS, 'content-type': found[1] }] : null;
}
