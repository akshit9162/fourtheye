/**
 * Receive MCP Events webhook deliveries for subscriptions that another client made:
 * fourtheye as the endpoint, or forward proxy, that the Events extension leaves to
 * deployers. The client subscribes with a callback URL that reaches this daemon's
 * /hooks/<listener id> and a secret it also gave this listener; the listener's actions
 * then pass each delivery on (a signed `webhook`, `redis`, `nats`, a command...).
 *
 *   { "type": "mcp-webhook", "secretsEnv": "GATEWAY_SECRETS" }
 *
 * `secretsEnv` names a variable holding one or more `whsec_` secrets, separated by
 * spaces or commas (several during a rotation, or one per subscribing client). Every
 * delivery's Standard Webhooks signature must verify under one of them.
 *
 * The verification challenge is answered here and not passed on, as the spec says.
 * Events arrive with their `eventId`, `cursor` and the `X-MCP-Subscription-Id`, which
 * the subscribing client needs to dedupe and to resume; `gap` and `terminated` control
 * envelopes arrive as events of that type. The 2xx waits for the listener, so a
 * delivery the daemon loses is retried by the server.
 */
import { receiver, secretKey } from '../standard-webhooks.js';

export default async function* mcpWebhook(cfg, ctx) {
  if (!ctx.serve) throw new Error('mcp-webhook sources need the daemon (fourtheye run)');
  if (!cfg.secretsEnv) throw new Error('mcp-webhook needs `secretsEnv`: the variable that holds the whsec_ secrets');
  const secrets = String(process.env[cfg.secretsEnv] ?? '').split(/[\s,]+/).filter(Boolean);
  if (!secrets.length) throw new Error(`mcp-webhook: ${cfg.secretsEnv} is empty`);
  for (const s of secrets) secretKey(s);

  let wake = () => {};
  const { handle, queue } = receiver(secrets, { onQueued: () => wake() });
  const stopServing = ctx.serve(handle);
  ctx.ok();
  try {
    while (!ctx.signal.aborted) {
      if (!queue.length) {
        let resume;
        await new Promise((r) => {
          resume = wake = r;
          ctx.signal.addEventListener('abort', r, { once: true });
        });
        ctx.signal.removeEventListener('abort', resume);
        wake = () => {};
        continue;
      }
      const { msg, subscriptionId, done } = queue.shift();
      const sub = subscriptionId ?? 'unknown';
      if (msg?.type === 'gap' || msg?.type === 'terminated') {
        yield { key: `${sub}:${msg.type}:${msg.cursor ?? msg.error?.message ?? ''}`, type: msg.type, data: { subscriptionId, ...msg } };
      } else if (msg && !msg.type && msg.eventId !== undefined) {
        // An eventId is unique only within one subscription, so the key carries both.
        yield { key: `${sub}:${msg.eventId}`, type: msg.name, data: { subscriptionId, ...msg } };
      } else {
        ctx.log(`mcp-webhook: ignored a delivery with no eventId and no known type (${String(msg?.type ?? 'none').slice(0, 40)})`);
      }
      ctx.save?.(); // what the answer promises is on disk
      done();
    }
  } finally {
    stopServing();
    for (const { done } of queue.splice(0)) done(false); // not handled: the server sends them again
  }
}
