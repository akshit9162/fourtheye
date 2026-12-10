/**
 * Receive events pushed to fourtheye: POST /hooks/<listener id> on the daemon.
 * For services that can call a URL (Stripe, Slack, your own scripts, a tunnel).
 *
 *   { "type": "webhook", "secretEnv": "ACME_HOOK_SECRET", "key": "id" }
 *
 * With `secretEnv`, a request must send that variable's value in the
 * `x-fourtheye-secret` header. The daemon checks it before the event arrives here.
 */
import { get } from '../util.js';

export default async function* webhook(cfg, ctx) {
  if (!ctx.inbox) throw new Error('webhook sources need the daemon (fourtheye run)');
  ctx.ok();
  for await (const data of ctx.inbox) {
    const key = cfg.key ? get(data, cfg.key) : undefined;
    yield { key: key === undefined ? undefined : String(key), data };
  }
}
