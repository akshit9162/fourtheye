/**
 * New email on an IMAP mailbox, pushed as it arrives (IMAP IDLE).
 * Works with Gmail through an app password. Needs `npm install imapflow`.
 *
 *   { "type": "imap", "host": "imap.gmail.com", "user": "me@gmail.com",
 *     "passwordEnv": "GMAIL_APP_PASSWORD", "mailbox": "INBOX" }
 *
 * The password is never in the listener file: `passwordEnv` names an
 * environment variable, or `passwordCommand` prints it, for example
 * `security find-generic-password -s fourtheye-gmail -w` for the macOS Keychain.
 *
 * Event data: account, from, fromName, to, subject, date, messageId, and
 * `text` (what the email says, decoded, first 4,000 characters) when `body: true`.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { channel } from '../channel.js';

const run = promisify(execFile);

/** The mailbox password: from `passwordCommand` (e.g. the macOS Keychain) or the `passwordEnv` variable. */
async function password(cfg) {
  if (cfg.passwordCommand) {
    const { stdout } = await run('/bin/sh', ['-c', cfg.passwordCommand]);
    return stdout.trim();
  }
  return process.env[cfg.passwordEnv ?? ''];
}

/** The part that holds what the person wrote: plain text if there is any, else HTML. */
export function textPart(node) {
  const leaves = [];
  (function walk(n) {
    if (!n || n.disposition === 'attachment') return;
    if (n.childNodes) n.childNodes.forEach(walk);
    else leaves.push(n);
  })(node);
  return leaves.find((n) => n.type === 'text/plain') ?? leaves.find((n) => n.type === 'text/html');
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function htmlText(html) {
  return html
    .replace(/<(style|script|head)\b[\s\S]*?(<\/\1>|$)/gi, '')
    .replace(/<br\b[^>]*>|<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]*(>|$)/g, '')
    .replace(/&(?:#(\d{1,6})|(amp|lt|gt|quot|apos|nbsp));/g, (_, n, name) => (name ? ENTITIES[name] : String.fromCodePoint(Math.min(+n, 0x10ffff))))
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
}

async function emailText(client, msg) {
  const part = textPart(msg.bodyStructure);
  if (!part) return '';
  const html = part.type === 'text/html';
  // HTML spends most of its length on markup, so read more of it to end up with 4,000 characters.
  const { content } = await client.download(String(msg.uid), part.part ?? '1', { uid: true, maxBytes: html ? 200_000 : 16_000 });
  if (!content) return '';
  const chunks = [];
  for await (const c of content) chunks.push(c);
  const text = Buffer.concat(chunks).toString('utf8');
  return (html ? htmlText(text) : text.trim()).slice(0, 4000);
}

export default async function* imap(cfg, ctx) {
  let ImapFlow;
  try {
    ({ ImapFlow } = await import('imapflow'));
  } catch {
    throw new Error('imap sources need the imapflow package: npm install imapflow');
  }
  const pass = await password(cfg);
  if (!pass) throw new Error('no mailbox password: set passwordEnv or passwordCommand');

  const client = new ImapFlow({
    host: cfg.host,
    port: cfg.port ?? 993,
    secure: cfg.secure ?? true,
    auth: { user: cfg.user, pass },
    logger: false,
  });
  const ch = channel(ctx.signal);
  client.on('error', (err) => ch.close(err));
  client.on('close', () => ch.close(ctx.signal.aborted ? undefined : new Error(`IMAP connection to ${cfg.host} closed`)));
  ctx.signal.addEventListener('abort', () => client.logout().catch(() => {}), { once: true });

  await client.connect();
  const lock = await client.getMailboxLock(cfg.mailbox ?? 'INBOX');
  // Start from what is already there: only mail that arrives from now on fires.
  if (ctx.cursor.lastUid === undefined) ctx.cursor.lastUid = client.mailbox.uidNext - 1;
  ctx.ok();

  let fetching = Promise.resolve();
  const fetchNew = () =>
    (fetching = fetching.then(async () => {
      const messages = [];
      const query = { envelope: true, uid: true, bodyStructure: Boolean(cfg.body) };
      for await (const msg of client.fetch(`${ctx.cursor.lastUid + 1}:*`, query, { uid: true })) {
        if (msg.uid > ctx.cursor.lastUid) messages.push(msg);
      }
      for (const msg of messages) {
        const env = msg.envelope ?? {};
        const text = cfg.body ? await emailText(client, msg) : undefined; // not inside fetch: the connection is busy there
        ctx.cursor.lastUid = msg.uid;
        ch.push({
          key: `${cfg.user}:${cfg.mailbox ?? 'INBOX'}:${msg.uid}`,
          data: {
            account: cfg.user,
            from: env.from?.[0]?.address,
            fromName: env.from?.[0]?.name,
            to: (env.to ?? []).map((a) => a.address),
            subject: env.subject,
            date: env.date,
            messageId: env.messageId,
            ...(cfg.body && { text }),
          },
        });
      }
      ctx.ok();
      // Listen again at once: left alone, imapflow waits 15 seconds after each command.
      client.idle().catch(() => {}); // a lost connection reaches ch through 'close'
    }).catch((err) => ch.close(err)));

  client.on('exists', fetchNew);
  fetchNew(); // anything that arrived while disconnected
  try {
    yield* ch;
  } finally {
    lock.release();
  }
}
