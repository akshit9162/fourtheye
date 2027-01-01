/**
 * Standard Webhooks (https://www.standardwebhooks.com), the signature scheme MCP Events
 * webhook delivery uses: HMAC-SHA256 over `id.timestamp.body`, base64, prefixed `v1,`.
 *
 * `verify` checks a delivery; `signedHeaders` signs one we send. `receiver` is the
 * endpoint side shared by the mcp-events source (webhook mode) and the mcp-webhook
 * source: it checks the signature and the timestamp, answers the verification
 * challenge, and answers 2xx only once the listener has taken the delivery.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const SECRET = /^whsec_[A-Za-z0-9+/]+={0,2}$/;

/** A new `whsec_` secret: 32 random bytes. */
export function newSecret() {
  return `whsec_${randomBytes(32).toString('base64')}`;
}

/** The secret's key bytes, or an error naming what is wrong with it (never its value). */
export function secretKey(secret) {
  const key = SECRET.test(secret ?? '') ? Buffer.from(secret.slice('whsec_'.length), 'base64') : null;
  if (!key || key.length < 24 || key.length > 64) throw new Error('a signing secret must be whsec_ followed by base64 of 24 to 64 bytes');
  return key;
}

function hmac(key, id, timestamp, body) {
  return createHmac('sha256', key)
    .update(Buffer.concat([Buffer.from(`${id}.${timestamp}.`), Buffer.isBuffer(body) ? body : Buffer.from(body)]))
    .digest();
}

/** True when any `v1,` signature in the header verifies under any of the secrets. */
export function verify(secrets, { id, timestamp, signature }, body) {
  const given = String(signature).split(' ').filter((s) => s.startsWith('v1,')).map((s) => Buffer.from(s.slice(3), 'base64'));
  return secrets.some((secret) => {
    const want = hmac(Buffer.from(secret.slice('whsec_'.length), 'base64'), id, timestamp, body);
    return given.some((g) => g.length === want.length && timingSafeEqual(g, want));
  });
}

/**
 * Headers for one delivery attempt. Keep `id` the same across retries of one message;
 * the timestamp and signature are new on every call, as the scheme requires.
 */
export function signedHeaders(secret, id, body, now = Date.now()) {
  const timestamp = String(Math.floor(now / 1000));
  return {
    'webhook-id': id,
    'webhook-timestamp': timestamp,
    'webhook-signature': `v1,${hmac(secretKey(secret), id, timestamp, body).toString('base64')}`,
  };
}

/**
 * The receiving end. `handle({ headers, body })` answers one POST; accepted deliveries go
 * on `queue` as `{ msg, subscriptionId, done }` and `onQueued` is called. The answer waits
 * until the consumer calls `done()` (or `done(false)`, to have it sent again), so a delivery the daemon loses is retried by the
 * server; one that takes longer than `holdMs` gets a 503 and comes again.
 */
export function receiver(secrets, { onQueued = () => {}, holdMs = 4000, maxAgeSec = 300 } = {}) {
  const queue = [];
  const handled = new Set(); // webhook-ids answered 2xx, so retries are acknowledged at once
  async function handle({ headers, body }) {
    const sig = { id: headers['webhook-id'], timestamp: headers['webhook-timestamp'], signature: headers['webhook-signature'] };
    if (!sig.id || !sig.timestamp || !sig.signature) return { status: 400, body: { error: 'missing Standard Webhooks headers' } };
    if (!verify(secrets, sig, body)) return { status: 401, body: { error: 'bad signature' } };
    if (Math.abs(Date.now() / 1000 - Number(sig.timestamp)) > maxAgeSec) return { status: 401, body: { error: 'stale webhook-timestamp' } };
    let msg;
    try { msg = JSON.parse(Buffer.from(body).toString('utf8')); } catch { return { status: 400, body: { error: 'body is not JSON' } }; }
    if (msg?.type === 'verification') return { status: 200, body: { challenge: msg.challenge } };
    if (handled.has(sig.id)) return { status: 200, body: { ok: true } };
    const taken = new Promise((done) => queue.push({ msg, subscriptionId: headers['x-mcp-subscription-id'] ?? null, done }));
    onQueued();
    let timer;
    const inTime = await Promise.race([taken.then((ok) => ok !== false), new Promise((r) => { timer = setTimeout(r, holdMs, false); })]);
    clearTimeout(timer);
    if (!inTime) return { status: 503, body: { error: 'still handling the event; retry' } };
    handled.add(sig.id);
    if (handled.size > 5000) handled.delete(handled.values().next().value);
    return { status: 200, body: { ok: true } };
  }
  return { handle, queue };
}
