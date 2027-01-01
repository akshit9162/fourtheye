/**
 * Whether an email really comes from the address it shows. Anyone can write any "From", so the server that
 * took the email in checks it (SPF, DKIM, DMARC) and writes what it found in an Authentication-Results header.
 *
 * Only the topmost such header can be that server's: one further down may have come with the email. And it
 * must name a server of this mailbox, or a forger's own header would do where the server writes none.
 */
const TAKES_IN = { // IMAP host -> who signs its results, where the names differ
  'imap.gmail.com': 'google.com',
  'imap.googlemail.com': 'google.com',
  'imap.fastmail.com': 'messagingengine.com',
  'imap.mail.yahoo.com': 'yahoo.com',
};

/**
 * The mail host's own domain: "imap.acme.co.uk" gives "acme.co.uk". A host not named after its service stands
 * for itself, since how much of a name one owner has can't be told from the name.
 */
function domain(host) {
  const name = host.toLowerCase().replace(/\.$/, '');
  const parent = name.replace(/^(imap|mail|mx|pop|pop3|smtp|webmail|secure|mailbox)[\w-]*\./, '');
  return parent.includes('.') && !/^(ac|co|com|edu|gov|net|or|org)\.\w\w$/.test(parent) ? parent : name;
}
const under = (name, parent) => name === parent || name.endsWith(`.${parent}`);

/**
 * True: checked and right. False: a fake, by the rules of the sender's own domain. Null: nothing here can tell.
 * A check can fail for real email too, as mailing lists change what they pass on. So it is a fake only where
 * the domain asks for such email to be refused (`p=reject`) or set aside (`p=quarantine`).
 */
export function verifiedSender(headers, from, { host, authserv } = {}) {
  const text = String(headers ?? '').replace(/\r?\n[ \t]+/g, ' ');
  const line = text.split(/\r?\n/).find((l) => /^authentication-results:/i.test(l));
  if (!line || !from?.includes('@')) return null;
  const [who, ...results] = line.slice(line.indexOf(':') + 1).replace(/\([^()]*\)/g, ' ').split(';').map((s) => s.trim());
  const server = who.split(/\s/)[0].toLowerCase();
  const expected = authserv?.toLowerCase() ?? TAKES_IN[host] ?? domain(host ?? '');
  if (!expected || !under(server, expected)) return null;
  const sender = from.split('@').pop().toLowerCase();
  const of = (method) => results.filter((r) => new RegExp(`^${method}\\s*=`, 'i').test(r));
  const dmarc = /^dmarc\s*=\s*(\w+)/i.exec(of('dmarc')[0] ?? '')?.[1].toLowerCase();
  if (dmarc === 'pass') return true;
  if (dmarc === 'fail') return /\bdmarc\s*=\s*fail\b[^;]*?\b(?:p|policy\.published-domain-policy|action)\s*=\s*(?:o?reject|quarantine)\b/i.test(line) ? false : null;
  // No DMARC for this domain: a signature by the sender's own domain is as good.
  const signed = of('dkim').some((r) => {
    const by = /\bheader\.(?:d=|i=[^@\s]*@)([\w.-]+)/i.exec(r)?.[1].toLowerCase();
    return /^dkim\s*=\s*pass\b/i.test(r) && by && by.includes('.') && under(sender, by);
  });
  return signed || null;
}
