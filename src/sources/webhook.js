/**
 * Receive events pushed to fourtheye: POST /hooks/<listener id> on the daemon.
 * For services that can call a URL (Stripe, Slack, your own scripts, a tunnel).
 *
 *   { "type": "webhook", "secretEnv": "ACME_HOOK_SECRET", "key": "id" }
 *
 * With `secretEnv`, a request must send that variable's value in the `x-fourtheye-secret`
 * header. Services that sign instead (GitHub, Bitbucket, Shopify) name their header:
 *
 *   { "type": "webhook", "secretEnv": "BITBUCKET_SECRET", "signatureHeader": "X-Hub-Signature" }
 *
 * Some services say what happened, or number each delivery, only in a header:
 *
 *   "typeHeader": "X-Event-Key"        becomes the event's `type`, for rules: { "type": "pullrequest:created" }
 *   "keyHeader": "X-Request-UUID"      a delivery that is sent again acts once
 *
 * The daemon calls `refusal` before an event arrives here.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { get } from '../util.js';

/** Compare without telling, by the time it takes, how much was right. */
export const same = (a, b) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

/** Why a request must be refused, or null when it is genuine or the source has no secret. */
export function refusal(cfg, headers, raw) {
  if (!cfg.secretEnv) return cfg.signatureHeader ? 'signatureHeader needs secretEnv' : null;
  const secret = process.env[cfg.secretEnv];
  if (!secret) return `${cfg.secretEnv} is not set, so nothing can be accepted`;
  if (!cfg.signatureHeader) return same(String(headers['x-fourtheye-secret'] ?? ''), secret) ? null : 'bad or missing x-fourtheye-secret';
  // HMAC-SHA256 of the exact bytes received, as hex (with or without "sha256=") or base64.
  const given = String(headers[cfg.signatureHeader.toLowerCase()] ?? '').replace(/^sha256=/i, '');
  const want = createHmac('sha256', secret).update(raw).digest();
  return same(given.toLowerCase(), want.toString('hex')) || same(given, want.toString('base64')) ? null : `bad or missing ${cfg.signatureHeader}`;
}

export default async function* webhook(cfg, ctx) {
  if (!ctx.inbox) throw new Error('webhook sources need the daemon (fourtheye run)');
  ctx.ok();
  const header = (headers, name) => (name ? headers[name.toLowerCase()] : undefined);
  for await (const request of ctx.inbox) {
    const { data, headers } = request;
    const key = header(headers, cfg.keyHeader) ?? (cfg.key ? get(data, cfg.key) : undefined);
    yield { key: key === undefined ? undefined : String(key), data, type: header(headers, cfg.typeHeader), request };
  }
}
