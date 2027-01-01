/**
 * Webhook delivery of what `event` actions hear, for MCP clients that can't hold a connection open.
 * ChatGPT takes events no other way.
 *
 * A subscription is on disk with its place in the feed, so a restart or an outage at the other end loses
 * nothing the feed still keeps. Its events go out one at a time and in order: the next waits until this one
 * is taken or given up. A lifetime is never endless, so one nobody renews ends by itself.
 *
 * The MCP Events spec and OpenAI's guide disagree in four places. A client that declares the spec's
 * extension gets the spec; any other gets what ChatGPT expects, as ChatGPT doesn't say who it is:
 *   webhook-id     an id of our own            the eventId
 *   callback error -32027                      -32015
 *   gap, ended     sent as control messages    not sent, as ChatGPT doesn't take them
 *   unsubscribe    unknown is an error         always succeeds
 * https://developers.openai.com/plugins/build/mcp-events
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { logLine } from './actions.js';
import { callbackUrl, safePost } from './safe-post.js';
import { secretKey, signedHeaders } from './standard-webhooks.js';
import { canonical, savePrivate } from './util.js';

const DAY = 86_400_000;
const TTL = { least: 60_000, most: DAY };
const RETRY = [5_000, 30_000, 120_000, 600_000]; // and the last one again until it is given up
const GIVE_UP_5XX = 3_600_000;
const OLD_SECRET = 5 * 60_000;
const MOST = 100; // subscriptions for one client
const MOST_BYTES = 256 * 1024;

export const SCHEMA_CHANGED = { code: -32026, message: 'Unsupported', data: { feature: 'inputSchema', reason: 'schema_changed' } };

const category = (status) => (status >= 500 ? 'http_5xx' : 'http_4xx');

export class Webhooks {
  /**
   * `begin(params)` checks a name, arguments and cursor and gives { feed, at, truncated }.
   * `known(principal)` says whether a client still has access.
   * `view(name, args, occurrence)` is the event as this subscriber gets it, or null when its filters leave it out.
   */
  constructor(dir, { begin, view, known = () => true, post = safePost, retry = RETRY }) {
    this.file = path.join(dir, 'event-subscriptions.json');
    Object.assign(this, { begin, view, known, post, retry });
    this.running = new Map(); // subscription id -> what stops its deliveries
    let saved;
    try {
      saved = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {}
    this.salt = saved?.salt ?? randomBytes(32).toString('base64');
    this.subs = new Map((saved?.subs ?? []).map((s) => [s.id, s]));
  }

  save() {
    savePrivate(this.file, { salt: this.salt, subs: [...this.subs.values()] });
  }

  idOf(principal, { name, arguments: args = {}, delivery }) {
    return `sub_${createHash('sha256').update(canonical([principal, delivery?.url, name, args ?? {}])).digest('hex').slice(0, 24)}`;
  }

  /** `invalid(code, message, data)` makes the error to throw. */
  async subscribe(principal, params, spec, invalid) {
    const { name, arguments: args, delivery, ttlMs } = params;
    if (delivery?.mode !== 'webhook') throw invalid(-32602, 'delivery.mode must be "webhook"');
    try {
      callbackUrl(delivery.url);
      secretKey(delivery.secret);
    } catch (err) {
      throw invalid(-32602, err.message);
    }
    if (ttlMs != null && !(Number.isFinite(ttlMs) && ttlMs > 0)) throw invalid(-32602, 'ttlMs must be a positive number or null');
    const start = this.begin(params);
    const id = this.idOf(principal, params);
    this.expire();
    let sub = this.subs.get(id);
    if (!sub) {
      const mine = [...this.subs.values()].filter((s) => s.principal === principal);
      if (mine.length >= MOST) throw invalid(-32025, `no more than ${MOST} subscriptions`, { limit: 'subscriptions', max: MOST });
      const made = { id, principal, url: delivery.url, name, arguments: args ?? {}, secret: delivery.secret, spec, cursor: start.feed.cursor(start.at) };
      // Nobody gets events who didn't agree to them: an address can be anyone's.
      if (!mine.some((s) => s.url === delivery.url)) await this.verify(made, invalid);
      if (!this.known(principal)) throw invalid(-32024, 'Forbidden', { reason: 'Access revoked' }); // while we asked the callback
      sub = this.subs.get(id) ?? made; // the same request may have come twice meanwhile
    }
    const truncated = sub.cursor === start.feed.cursor(start.at) && start.truncated;
    if (sub.secret !== delivery.secret) Object.assign(sub, { old: { secret: sub.secret, until: Date.now() + OLD_SECRET }, secret: delivery.secret });
    sub.until = Date.now() + Math.min(TTL.most, Math.max(TTL.least, ttlMs ?? TTL.most));
    const status = sub.sent !== undefined || sub.lastError
      ? { deliveryStatus: { active: !sub.waiting, lastDeliveryAt: sub.sent ?? null, lastError: sub.lastError ?? null } } : {};
    this.subs.set(id, sub);
    this.save();
    this.stop(id); // a renewal is a sign of life: try at once what was waiting
    this.run(sub);
    return { resultType: 'complete', id, refreshBefore: new Date(sub.until).toISOString(), cursor: sub.cursor, truncated, ...status };
  }

  unsubscribe(principal, params, spec, invalid) {
    const id = this.idOf(principal, params);
    if (spec && !this.subs.has(id)) throw invalid(-32023, 'No such subscription', { kind: 'subscription' });
    this.drop(id);
    return { resultType: 'complete' };
  }

  drop(id) {
    this.stop(id);
    if (this.subs.delete(id)) this.save();
  }

  /** Everything of a client whose access was taken back. */
  async dropAll(principal) {
    const ended = [...this.subs.values()].filter((s) => s.principal === principal);
    for (const s of ended) this.drop(s.id);
    await Promise.all(ended.map((s) => this.control(s, 'terminated', { error: { code: -32024, message: 'Forbidden', data: { reason: 'Access revoked' } } })));
  }

  expire() {
    for (const s of [...this.subs.values()]) if (s.until <= Date.now()) this.drop(s.id);
  }

  async verify(sub, invalid) {
    const challenge = randomBytes(24).toString('base64url');
    const refused = (reason) => invalid(sub.spec ? -32027 : -32015, 'CallbackEndpointError', { reason });
    let answer;
    try {
      answer = await this.send(sub, `msg_verification_${randomBytes(12).toString('hex')}`, JSON.stringify({ type: 'verification', challenge }));
    } catch (err) {
      throw refused(err.reason ?? 'connection_refused');
    }
    if (answer.status < 200 || answer.status > 299) throw refused(category(answer.status));
    let said;
    try {
      said = JSON.parse(answer.body).challenge;
    } catch {}
    const [a, b] = [Buffer.from(String(said)), Buffer.from(challenge)];
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw refused('challenge_failed');
  }

  send(sub, id, body) {
    const headers = signedHeaders(sub.secret, id, body);
    if (sub.old?.until > Date.now()) headers['webhook-signature'] += ` ${signedHeaders(sub.old.secret, id, body)['webhook-signature']}`;
    return this.post(sub.url, { 'content-type': 'application/json', ...headers, 'x-mcp-subscription-id': sub.id }, body);
  }

  /** Tell a client that keeps to the spec about its subscription. Sent once: it learns the same when it renews. */
  async control(sub, type, data) {
    if (sub.spec) await this.send(sub, `msg_${type}_${randomBytes(12).toString('hex')}`, JSON.stringify({ type, ...data })).catch(() => {});
  }

  start() {
    this.expire();
    for (const s of this.subs.values()) this.run(s);
    this.timer = setInterval(() => this.expire(), 60_000);
    this.timer.unref();
  }

  close() {
    clearInterval(this.timer);
    for (const id of [...this.running.keys()]) this.stop(id);
  }

  stop(id) {
    this.running.get(id)?.abort();
    this.running.delete(id);
  }

  /** Call when the event types changed: what can no longer be subscribed to ends. */
  async changed() {
    for (const s of [...this.subs.values()]) {
      try {
        this.begin(s);
      } catch ({ rpc }) {
        this.drop(s.id);
        const error = rpc?.code === -32023 ? rpc : SCHEMA_CHANGED;
        await this.control(s, 'terminated', { error });
      }
    }
  }

  run(sub) {
    this.deliverAll(sub).catch((err) => logLine(`deliveries of ${sub.name} stopped: ${err.message}`)); // a full disk, say
  }

  async deliverAll(sub) {
    const stop = new AbortController();
    this.running.set(sub.id, stop);
    const { signal } = stop;
    const pause = (ms) => new Promise((r) => {
      const t = setTimeout(r, ms);
      t.unref();
      signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
    });
    while (!signal.aborted && sub.until > Date.now()) {
      let place;
      try {
        place = this.begin(sub);
      } catch {
        return; // its listener is gone; changed() ends the subscription
      }
      const { feed, at, truncated } = place;
      if (truncated) {
        sub.cursor = feed.cursor(at);
        this.save();
        await this.control(sub, 'gap', { cursor: sub.cursor });
      }
      const [found] = feed.from(at, 1);
      if (!found) {
        await new Promise((r) => {
          const wake = () => { feed.watchers.delete(wake); r(); };
          feed.watchers.add(wake);
          signal.addEventListener('abort', wake, { once: true });
          if (feed.end > at) wake();
        });
        continue;
      }
      const event = this.view(sub.name, sub.arguments, found, MOST_BYTES / 2);
      if (event && !(await this.deliver(sub, event, feed.cursor(at), pause, signal))) return;
      if (signal.aborted) return;
      sub.cursor = feed.cursor(at + 1);
      this.save();
    }
  }

  /** True once it is taken or given up; false when stopped first. */
  async deliver(sub, event, cursor, pause, signal) {
    const id = sub.spec ? `msg_${createHmac('sha256', this.salt).update(`${sub.id} ${cursor}`).digest('base64url')}` : event.eventId;
    const body = JSON.stringify({ ...event, cursor });
    const began = Date.now();
    for (let n = 0; !signal.aborted && sub.until > Date.now(); n++) {
      let error;
      let final = false;
      try {
        const { status } = await this.send(sub, id, body);
        if (status >= 200 && status < 300) {
          Object.assign(sub, { sent: new Date().toISOString(), lastError: null, waiting: false });
          return true;
        }
        error = category(status);
        // It is there and said no. "Too early", "too many" and "timed out" mean later.
        final = status < 500 ? ![408, 425, 429].includes(status) : Date.now() - began > GIVE_UP_5XX;
      } catch (err) {
        error = err.reason ?? 'connection_refused';
      }
      if (signal.aborted) return false; // a renewal took over, and sends this one again
      Object.assign(sub, { lastError: error, waiting: !final });
      this.save();
      if (final) return true;
      await pause(this.retry[Math.min(n, this.retry.length - 1)]);
    }
    return false;
  }
}
