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
 * `text` (the first 4,000 characters) when `body: true`.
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
      const query = { envelope: true, uid: true };
      if (cfg.body) query.source = { start: 0, maxLength: 4000 };
      for await (const msg of client.fetch(`${ctx.cursor.lastUid + 1}:*`, query, { uid: true })) {
        if (msg.uid <= ctx.cursor.lastUid) continue;
        ctx.cursor.lastUid = msg.uid;
        const env = msg.envelope ?? {};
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
            ...(msg.source && { text: msg.source.toString('utf8') }),
          },
        });
      }
      ctx.ok();
    }).catch((err) => ch.close(err)));

  client.on('exists', fetchNew);
  fetchNew(); // anything that arrived while disconnected
  try {
    yield* ch;
  } finally {
    lock.release();
  }
}
