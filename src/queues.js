/**
 * Write an event to a message queue with the Node standard library only: Redis Streams
 * (XADD, over RESP) and NATS (PUB or HPUB, over its text protocol). Both open one
 * connection per write and close it, which suits fourtheye's rate of a few events a
 * minute; a busy feed belongs on a `command` action with the queue's own client.
 *
 * Kafka, SQS and Pub/Sub speak binary or signed HTTP protocols that need a client
 * library; for them, use a `command` action (kcat, aws sqs send-message).
 */
import net from 'node:net';
import tls from 'node:tls';

const TIMEOUT = 10_000;

/** Open a TCP or TLS connection and read replies as they arrive. */
function open(url, { tlsWanted, servername }) {
  const port = Number(url.port) || (url.protocol.startsWith('redis') ? 6379 : 4222);
  const host = url.hostname;
  const socket = tlsWanted ? tls.connect({ host, port, servername: servername ?? host }) : net.connect({ host, port });
  return wrap(socket);
}

function wrap(socket) {
  let buf = Buffer.alloc(0);
  let waiting = null;
  let failure = null;
  const kick = () => { const w = waiting; waiting = null; w?.(); };
  socket.on('data', (d) => { buf = Buffer.concat([buf, d]); kick(); });
  socket.on('error', (e) => { failure = e; kick(); });
  socket.on('close', () => { failure ??= new Error('connection closed'); kick(); });
  socket.setTimeout(TIMEOUT, () => socket.destroy(new Error('timed out')));
  return {
    socket,
    write: (b) => socket.write(b),
    /** Wait until `take(buf)` returns [value, bytesUsed]; it returns null while incomplete. */
    async read(take) {
      for (;;) {
        const got = take(buf);
        if (got) { buf = buf.subarray(got[1]); return got[0]; }
        if (failure) throw failure;
        await new Promise((r) => { waiting = r; });
      }
    },
    close: () => socket.end(),
  };
}

// ---- Redis -----------------------------------------------------------------------

const resp = (args) => Buffer.concat([
  Buffer.from(`*${args.length}\r\n`),
  ...args.flatMap((a) => { const b = Buffer.from(String(a)); return [Buffer.from(`$${b.length}\r\n`), b, Buffer.from('\r\n')]; }),
]);

/** One RESP reply: simple string, error, integer or bulk string. */
function respReply(buf) {
  const end = buf.indexOf('\r\n');
  if (end < 0) return null;
  const line = buf.subarray(1, end).toString();
  switch (buf[0]) {
    case 0x2b: case 0x3a: return [line, end + 2]; // + and :
    case 0x2d: return [new Error(`Redis: ${line}`), end + 2]; // -
    case 0x24: { // $
      const n = Number(line);
      if (n < 0) return [null, end + 2];
      if (buf.length < end + 2 + n + 2) return null;
      return [buf.subarray(end + 2, end + 2 + n).toString(), end + 2 + n + 2];
    }
    default: return [new Error(`Redis: unexpected reply ${JSON.stringify(buf.subarray(0, 20).toString())}`), buf.length];
  }
}

/**
 * XADD one entry to a stream. `fields` is an object of strings. Returns the entry id.
 * `url` is redis://[user@]host[:port][/db] or rediss:// for TLS.
 */
export async function redisXadd({ url, stream, fields, password, maxLen }) {
  const u = new URL(url);
  if (!['redis:', 'rediss:'].includes(u.protocol)) throw new Error('redis url must start with redis:// or rediss://');
  const conn = open(u, { tlsWanted: u.protocol === 'rediss:' });
  try {
    const cmds = [];
    if (password !== undefined) cmds.push(u.username ? ['AUTH', decodeURIComponent(u.username), password] : ['AUTH', password]);
    const db = u.pathname.replace(/^\//, '');
    if (db) cmds.push(['SELECT', db]);
    const trim = maxLen ? ['MAXLEN', '~', String(maxLen)] : [];
    cmds.push(['XADD', stream, ...trim, '*', ...Object.entries(fields).flat()]);
    conn.write(Buffer.concat(cmds.map(resp)));
    let last;
    for (let i = 0; i < cmds.length; i++) {
      last = await conn.read(respReply);
      if (last instanceof Error) throw last;
    }
    return last;
  } finally {
    conn.close();
  }
}

// ---- NATS ------------------------------------------------------------------------

/** One protocol line (without CRLF). */
const natsLine = (buf) => {
  const end = buf.indexOf('\r\n');
  return end < 0 ? null : [buf.subarray(0, end).toString(), end + 2];
};

/**
 * Publish one message. `url` is nats://host[:port] or tls://host[:port]; a server that
 * requires TLS is upgraded after its INFO line, as the protocol does. With `msgId` and a
 * server that supports headers, the message carries `Nats-Msg-Id`, so JetStream drops a
 * retried duplicate. Waits for the server's PONG, so a refused publish is an error.
 */
export async function natsPublish({ url, subject, payload, msgId, token, user, password }) {
  const u = new URL(url);
  if (!['nats:', 'tls:'].includes(u.protocol)) throw new Error('nats url must start with nats:// or tls://');
  if (!/^[^\s*>]+$/.test(subject ?? '')) throw new Error('a NATS subject has no spaces or wildcards');
  let conn = open(u, { tlsWanted: false });
  try {
    const first = await conn.read(natsLine);
    if (!first.startsWith('INFO ')) throw new Error(`NATS: expected INFO, got ${first.slice(0, 60)}`);
    const info = JSON.parse(first.slice(5));
    if (u.protocol === 'tls:' || info.tls_required) {
      conn.socket.removeAllListeners('data');
      conn.socket.setTimeout(0);
      const secure = tls.connect({ socket: conn.socket, servername: u.hostname });
      conn = wrap(secure);
      await new Promise((r, j) => { secure.once('secureConnect', r); secure.once('error', j); });
    }
    const connect = { verbose: false, pedantic: false, name: 'fourtheye', lang: 'node', version: '1', protocol: 1, headers: Boolean(info.headers) };
    if (token !== undefined) connect.auth_token = token;
    if (user !== undefined) Object.assign(connect, { user, pass: password });
    const body = Buffer.from(payload);
    let pub;
    if (msgId && info.headers) {
      const head = Buffer.from(`NATS/1.0\r\nNats-Msg-Id: ${String(msgId).replace(/[\r\n]/g, '')}\r\n\r\n`);
      pub = Buffer.concat([Buffer.from(`HPUB ${subject} ${head.length} ${head.length + body.length}\r\n`), head, body, Buffer.from('\r\n')]);
    } else {
      pub = Buffer.concat([Buffer.from(`PUB ${subject} ${body.length}\r\n`), body, Buffer.from('\r\n')]);
    }
    conn.write(Buffer.concat([Buffer.from(`CONNECT ${JSON.stringify(connect)}\r\n`), pub, Buffer.from('PING\r\n')]));
    for (;;) {
      const line = await conn.read(natsLine);
      if (line === 'PONG') return;
      if (line.startsWith('-ERR')) throw new Error(`NATS: ${line.slice(5).trim()}`);
      if (line === 'PING') conn.write('PONG\r\n');
      // +OK and INFO updates need no answer
    }
  } finally {
    conn.close();
  }
}
