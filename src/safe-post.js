/**
 * POST to an address someone else chose, without letting it reach into this computer or its network:
 * https only, the name is resolved and checked at the moment of connecting, the connection goes to the
 * address that was checked, and redirects are not followed.
 */
import { lookup as resolve } from 'node:dns';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';

const RESERVED = new BlockList(); // IANA special-purpose addresses: not on the public internet
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) RESERVED.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) RESERVED.addSubnet(net, bits, 'ipv6');
const GLOBAL6 = new BlockList();
GLOBAL6.addSubnet('2000::', 3, 'ipv6'); // everything else in IPv6, mapped IPv4 included, is not public

export function isPublic(ip) {
  const v = isIP(ip);
  if (v === 4) return !RESERVED.check(ip, 'ipv4');
  return v === 6 && GLOBAL6.check(ip, 'ipv6') && !RESERVED.check(ip, 'ipv6');
}

/** The callback address as a URL, or an error saying what is wrong with it. */
export function callbackUrl(text) {
  const url = URL.canParse(text) ? new URL(text) : null;
  if (url?.protocol !== 'https:') throw new Error('the callback must be an https address');
  if (url.username || url.password || url.hash) throw new Error('the callback address must not hold a password or a #fragment');
  return url;
}

/** Node's own errors have a `reason` too, which can name what is at the address. */
class Failure extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

/** Resolves to { status, body }; rejects with a `reason` that says nothing about what is at the address. */
export function safePost(to, headers, body, { timeout = 10_000, allow = isPublic, lookup = resolve, ca } = {}) {
  return new Promise((done, fail) => {
    const url = callbackUrl(to);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(host) && !allow(host)) return fail(new Failure('connection_refused'));
    const checked = (name, opts, cb) => lookup(name, { ...opts, all: true }, (err, found) => {
      if (err) return cb(err);
      if (!found.length || !found.every((a) => allow(a.address))) return cb(new Failure('connection_refused'));
      return opts.all ? cb(null, found) : cb(null, found[0].address, found[0].family);
    });
    const req = request(url, { method: 'POST', agent: false, lookup: checked, ca, headers: { ...headers, 'content-length': Buffer.byteLength(body) } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        text += c;
        if (text.length > 10_000) res.destroy(); // an answer is a few words
      });
      res.on('close', () => { clearTimeout(timer); done({ status: res.statusCode, body: text }); });
    });
    const timer = setTimeout(() => req.destroy(new Failure('timeout')), timeout);
    req.on('error', (err) => {
      clearTimeout(timer);
      fail(err instanceof Failure ? err : new Failure(/CERT|TLS|SSL|ALTNAME|SIGNED|EPROTO/i.test(err.code ?? '') ? 'tls_error' : 'connection_refused'));
    });
    req.end(body);
  });
}
