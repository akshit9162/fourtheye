/**
 * Poll an HTTP URL for things that never push: job boards, prices, notices.
 *
 * Asks every `every`, only whether something changed (ETag / Last-Modified), and
 * spaces requests per host so no site gets hammered. With `max` it asks less and less
 * often while a source is quiet, up to that. A site that fails is left alone for longer.
 *
 *   { "type": "poll", "url": "https://boards-api.greenhouse.io/v1/boards/acme/jobs",
 *     "items": "jobs", "key": "id", "every": "2m", "max": "30m" }
 *
 * `auth: "env:NAME"` sends `Authorization: Bearer $NAME`, so the token stays out of the listener file.
 * `auth: "github"` sends your GitHub token, for GitHub's REST API
 * (5,000 requests an hour, and unchanged answers are free).
 *
 * `items`: dotted path to the array of entries in a JSON response, or "rss"
 * for RSS/Atom feeds. Without it the whole response is one item that fires
 * when its content changes. `key`: dotted path to each entry's stable id, or a list of
 * paths to hear again when one of them changes: ["id", "status"]. Without `items` it is
 * the value to watch, so { "key": "rates.INR" } ignores everything else in the answer.
 *
 * `read: "page"` is for web pages: it fires when the text a person sees changes, not the markup, and
 * gives { url, title, price, currency, inStock, added, removed }. `ignore` is a regex for lines that
 * change without meaning anything, such as a clock. With `key: "price"` only the price counts.
 */
import { githubToken } from '../github-token.js';
import { lineChanges, readPage } from '../page.js';
import { get, hash, ms, sleep } from '../util.js';

const nextAllowed = new Map(); // host -> timestamp

async function spaceHost(url, gap, signal) {
  const host = new URL(url).host;
  const now = Date.now();
  const at = Math.max(now, nextAllowed.get(host) ?? 0);
  nextAllowed.set(host, at + gap);
  if (at > now) await sleep(at - now, signal);
}

export function parseFeed(xml) {
  const blocks = xml.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/g) ?? [];
  const tag = (block, name) => {
    const m = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`).exec(block);
    return m ? m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/, '$1').trim() : undefined;
  };
  return blocks.map((b) => ({
    title: tag(b, 'title'),
    link: tag(b, 'link') || /<link[^>]*href="([^"]+)"/.exec(b)?.[1],
    id: tag(b, 'guid') || tag(b, 'id'),
    published: tag(b, 'pubDate') || tag(b, 'published') || tag(b, 'updated'),
    summary: tag(b, 'description') || tag(b, 'summary') || tag(b, 'content'),
  }));
}

/** The value at `key`, or the values at a list of them. Undefined unless every one is there. */
function keyOf(item, key) {
  if (!key) return undefined;
  const values = [key].flat().map((k) => get(item, k));
  if (values.some((v) => v == null)) return undefined;
  return values.map((v) => (typeof v === 'object' ? JSON.stringify(v) : v)).join('|');
}

const PAGE_CAP = 200_000; // characters of a page's text kept to compare with, and
const CHANGE_CAP = 20_000; // of a change handed on

/** The page as data, and the value to compare: the one at `key`, or its text. */
async function pageOf(html, cfg, ctx) {
  const { text: all, ...page } = readPage(html, cfg.url);
  const skip = cfg.ignore && new RegExp(cfg.ignore, 'i');
  const text = (skip ? all.split('\n').filter((l) => !skip.test(l)).join('\n') : all).slice(0, PAGE_CAP);
  if (cfg.key) return { data: page, watched: keyOf(page, cfg.key) };
  if (!text) throw new Error(`${cfg.url} has no text without a browser: it is drawn by JavaScript`);
  const { added, removed } = lineChanges(ctx.cursor.text ?? '', text);
  ctx.cursor.text = text;
  return { data: { ...page, added: added.slice(0, CHANGE_CAP), removed: removed.slice(0, CHANGE_CAP) }, watched: added || removed ? await hash(text) : ctx.cursor.watched };
}

/** One thing that fires when `watched` is not what it was. */
function* whole(data, watched, ctx) {
  // Not the value alone: a page that goes back to an earlier state has changed again.
  const before = ctx.cursor.watched;
  ctx.cursor.watched = watched; // first: the yield lasts as long as the agent works, and a restart then must not see it as new
  if (watched !== before) yield { key: `${watched}@${Date.now()}`, data };
}

/** What an answer holds by `items` and `key`: its entries, or itself when it (hashed) or the value at `key` changed. */
export async function* changes(body, hashed, cfg, ctx, where) {
  if (!cfg.items) {
    const watched = cfg.key ? keyOf(body, cfg.key) : hashed;
    if (watched === undefined) throw new Error(`"key": "${cfg.key}" is not in the answer from ${where}`);
    return yield* whole(body, watched, ctx);
  }
  const list = get(body, cfg.items) ?? [];
  if (get(body, cfg.items) == null) {
    const why = `"items": "${cfg.items}" is not in the answer, which has: ${Object.keys(body ?? {}).slice(0, 20).join(', ') || 'nothing'}`;
    if (ctx.strict) throw new Error(why); // or a wrong path would pass for nothing having come
    ctx.log?.(why);
  }
  if (!Array.isArray(list)) throw new Error(`"${cfg.items}" is not an array in ${where}`);
  for (const item of list) {
    const key = keyOf(item, cfg.key) ?? (typeof item === 'object' ? await hash(JSON.stringify(item)) : item);
    yield { key: String(key), data: item };
  }
}

export default async function* poll(cfg, ctx) {
  const every = ms(cfg.every ?? '1m');
  const max = ms(cfg.max ?? every);
  const rest = ctx.rest ?? ((n) => sleep(n, ctx.signal));
  const gap = ms(cfg.hostGap ?? '1s');
  let interval = every;

  while (!ctx.signal.aborted) {
    await spaceHost(cfg.url, gap, ctx.signal);
    if (ctx.signal.aborted) return;
    const headers = { 'user-agent': 'fourtheye/0.1', ...(cfg.headers ?? {}) };
    if (ctx.cursor.etag) headers['if-none-match'] = ctx.cursor.etag;
    if (ctx.cursor.lastModified) headers['if-modified-since'] = ctx.cursor.lastModified;
    if (cfg.auth === 'github' && new URL(cfg.url).origin !== 'https://api.github.com') throw new Error(`poll: your GitHub token is only sent to https://api.github.com, not to ${new URL(cfg.url).origin}`);
    if (cfg.auth === 'github') headers.authorization = `Bearer ${await githubToken()}`;
    else if (typeof cfg.auth === 'string' && cfg.auth.startsWith('env:')) {
      const token = process.env[cfg.auth.slice(4)];
      if (!token) throw new Error(`poll: ${cfg.auth.slice(4)} is not set (auth "${cfg.auth}")`);
      headers.authorization = `Bearer ${token}`;
    }

    let changed = false;
    try {
      const res = await fetch(cfg.url, {
        method: cfg.method ?? 'GET',
        headers,
        body: cfg.body === undefined ? undefined : JSON.stringify(cfg.body),
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(ms(cfg.timeout ?? '30s'))]),
      });
      if (res.status === 304) {
        ctx.ok();
      } else if (!res.ok) {
        const after = res.headers.get('retry-after');
        throw Object.assign(new Error(`HTTP ${res.status} from ${cfg.url}`), { after: after && (Number(after) * 1000 || Date.parse(after) - Date.now()) });
      } else {
        ctx.cursor.etag = res.headers.get('etag') ?? undefined;
        ctx.cursor.lastModified = res.headers.get('last-modified') ?? undefined;
        const text = await res.text();
        const bodyHash = await hash(text);
        if (bodyHash !== ctx.cursor.bodyHash) {
          ctx.cursor.bodyHash = bodyHash;
          changed = true;
          if (cfg.items === 'rss') {
            for (const item of parseFeed(text)) yield { key: item.id ?? item.link, data: item };
          } else if (cfg.items) {
            yield* changes(JSON.parse(text), bodyHash, cfg, ctx, cfg.url);
          } else {
            let data = text;
            if (cfg.read === 'page') {
              let watched;
              ({ data, watched } = await pageOf(text, cfg, ctx));
              if (watched === undefined) throw new Error(`${cfg.url} doesn't publish its ${[cfg.key].flat().join(' or ')} in a form fourtheye can read`);
              changed = watched !== ctx.cursor.watched; // new markup around the same text is a quiet page
              yield* whole(data, watched, ctx);
            } else {
              try { data = JSON.parse(text); } catch {}
              yield* changes(data, bodyHash, cfg, ctx, cfg.url);
            }
          }
        }
        ctx.ok();
      }
      interval = changed ? every : Math.min(max, Math.round(interval * 1.5));
    } catch (err) {
      if (ctx.signal.aborted) return;
      // An answer that could not be used must not count as seen, or the next identical one looks healthy.
      delete ctx.cursor.bodyHash;
      delete ctx.cursor.etag;
      delete ctx.cursor.lastModified;
      ctx.fail(err);
      interval = Math.max(Math.min(Math.max(max, ms('30m')), interval * 2), Math.min(err.after || 0, ms('6h')));
    }
    await rest(interval);
  }
}
