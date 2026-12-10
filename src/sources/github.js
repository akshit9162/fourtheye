/**
 * GitHub notifications for the signed-in user: review comments, CI, mentions,
 * on any repo, including ones you don't own (webhooks can't reach those).
 * Polls as often as GitHub allows (X-Poll-Interval, usually 60s); an unchanged
 * answer (304) does not count against the rate limit.
 *
 *   { "type": "github", "participating": false }
 *
 * Token: $GITHUB_TOKEN, else `gh auth token`.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { sleep } from '../util.js';

const run = promisify(execFile);

async function token() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  const { stdout } = await run('gh', ['auth', 'token']);
  return stdout.trim();
}

export default async function* github(cfg, ctx) {
  const auth = await token();
  let wait = 60;
  while (!ctx.signal.aborted) {
    const url = new URL('https://api.github.com/notifications');
    if (cfg.participating) url.searchParams.set('participating', 'true');
    if (cfg.all) url.searchParams.set('all', 'true');
    const headers = {
      authorization: `Bearer ${auth}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'lookout/0.1',
    };
    if (ctx.cursor.lastModified) headers['if-modified-since'] = ctx.cursor.lastModified;
    try {
      const res = await fetch(url, {
        headers,
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]),
      });
      wait = Number(res.headers.get('x-poll-interval')) || wait;
      if (res.status === 304) {
        ctx.ok();
      } else if (!res.ok) {
        throw new Error(`GitHub notifications: HTTP ${res.status}`);
      } else {
        ctx.cursor.lastModified = res.headers.get('last-modified') ?? ctx.cursor.lastModified;
        for (const n of await res.json()) {
          yield {
            key: `${n.id}@${n.updated_at}`,
            data: {
              repo: n.repository?.full_name,
              type: n.subject?.type,
              title: n.subject?.title,
              url: n.subject?.url,
              reason: n.reason,
              updatedAt: n.updated_at,
            },
          };
        }
        ctx.ok();
      }
    } catch (err) {
      if (ctx.signal.aborted) return;
      ctx.fail(err);
    }
    await sleep(wait * 1000, ctx.signal);
  }
}
