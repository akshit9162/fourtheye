/**
 * New email in an Outlook.com or Microsoft 365 folder, by asking Microsoft Graph what changed.
 * Needs no public address: Graph's own notifications need one, a validation reply and renewal.
 *
 *   { "type": "outlook", "folder": "junkemail", "every": "20s", "account": "work" }
 *
 * `folder` is a well-known name (inbox, junkemail, archive, ...), the name of a top-level folder as
 * Outlook shows it, or a folder id; default inbox. `account` is the name given to `--as`.
 * Sign in first with `fourtheye login outlook <application id>` (see microsoft.js).
 *
 * Event data: id, from, fromName, to, subject, date, messageId, link.
 */
import { outlookToken } from '../microsoft.js';
import { ms, sleep } from '../util.js';

const FIELDS = 'subject,from,toRecipients,receivedDateTime,internetMessageId,webLink';
const origin = () => process.env.FOURTHEYE_GRAPH_API ?? 'https://graph.microsoft.com';

function firstPage(folder, since) {
  const url = new URL(`${origin()}/v1.0/me/mailFolders/${encodeURIComponent(folder)}/messages/delta`);
  url.searchParams.set('changeType', 'created');
  url.searchParams.set('$select', FIELDS);
  url.searchParams.set('$filter', `receivedDateTime ge ${since}`);
  return url.href;
}

async function getPage(url, account, signal, renew = false) {
  if (new URL(url).origin !== new URL(origin()).origin) throw new Error('outlook: refusing to send the token outside Microsoft Graph');
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${await outlookToken(account, { renew })}` },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  if (res.status === 401 && !renew) return getPage(url, account, signal, true);
  const body = await res.json().catch(() => ({}));
  if (res.ok) return body;
  throw Object.assign(new Error(`outlook: HTTP ${res.status} ${body.error?.message ?? ''}`.trim()), {
    badFolder: ['ErrorInvalidIdMalformed', 'ErrorItemNotFound'].includes(body.error?.code),
    expired: res.status === 410 || /^syncState/i.test(body.error?.code ?? ''),
    retryAfter: Number(res.headers.get('retry-after')) * 1000 || 0,
  });
}

/** Graph takes a well-known name or an id, so look up a name that a person made, such as "Invoices". */
async function folderId(name, account, signal) {
  const shown = new Set();
  let url = `${origin()}/v1.0/me/mailFolders?$select=displayName&$top=100`;
  while (url) {
    const page = await getPage(url, account, signal);
    for (const f of page.value) {
      if (f.displayName.toLowerCase() === name.toLowerCase()) return f.id;
      shown.add(f.displayName);
    }
    url = page['@odata.nextLink'];
  }
  throw new Error(`outlook: no top-level folder called "${name}"; there is ${[...shown].join(', ')}`);
}

export default async function* outlook(cfg, ctx) {
  const folder = cfg.folder ?? 'inbox';
  const every = ms(cfg.every ?? '20s'); // Graph allows 10,000 requests in 10 minutes for each mailbox
  const max = Math.max(every, ms('5m'));
  // Graph's clock, to the second. Mail that was already there is never listed.
  ctx.cursor.since ??= new Date(ctx.lookBack ?? Date.now()).toISOString().replace(/\.\d+Z$/, 'Z');
  let wait = every;
  let id = folder;

  while (!ctx.signal.aborted) {
    try {
      const page = await getPage(ctx.cursor.link ?? firstPage(id, ctx.cursor.since), cfg.account, ctx.signal);
      if (!ctx.cursor.link && !ctx.lookBack) ctx.ok(); // the first page holds only what came since we started
      for (const m of page.value ?? []) {
        // Deletions and read/unread changes are listed too, without the fields of a message.
        if (m['@removed'] || !m.receivedDateTime || m.receivedDateTime < ctx.cursor.since) continue;
        const from = m.from?.emailAddress;
        yield {
          key: m.id,
          data: {
            id: m.id,
            from: from?.address,
            fromName: from?.name,
            to: (m.toRecipients ?? []).map((r) => r.emailAddress?.address),
            subject: m.subject,
            date: m.receivedDateTime,
            messageId: m.internetMessageId,
            link: m.webLink,
          },
        };
      }
      // Only now: after a crash the same page is read again, and seen keys drop the repeats.
      ctx.cursor.link = page['@odata.nextLink'] ?? page['@odata.deltaLink'];
      if (page['@odata.nextLink']) continue;
      ctx.ok(); // not after each page: more of the same answer may follow
      wait = every;
    } catch (err) {
      if (ctx.signal.aborted) return;
      if (err.expired && ctx.cursor.link) {
        delete ctx.cursor.link; // start over from `since`
        continue;
      }
      if (err.badFolder && id === folder) {
        try {
          id = await folderId(folder, cfg.account, ctx.signal);
          continue;
        } catch (lookup) {
          err = lookup;
        }
      }
      ctx.fail(err);
      wait = Math.max(Math.min(max, wait * 2), err.retryAfter ?? 0);
    }
    await (ctx.rest ? ctx.rest(wait) : sleep(wait, ctx.signal));
  }
}
