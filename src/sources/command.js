/**
 * Any program as a source: each line it prints is one event (JSON is parsed).
 * This is how to reach anything without built-in support: Kafka through
 * `kcat -C -b host -t topic -J`, Postgres CDC through `pg_recvlogical` or a
 * Debezium consumer, `tail -F` on a log, a script of your own.
 *
 *   { "type": "command", "run": "kcat -C -b localhost:9092 -t orders -J -u", "key": "key" }
 *
 * The process exiting ends the source; the listener restarts it with backoff.
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { channel } from '../channel.js';
import { get } from '../util.js';

export default async function* command(cfg, ctx) {
  const ch = channel(ctx.signal);
  const child = spawn('/bin/sh', ['-c', cfg.run], {
    cwd: cfg.cwd,
    env: { ...process.env, ...(cfg.env ?? {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.on('spawn', () => ctx.ok());
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (!line.trim()) return;
    let data = line;
    try { data = JSON.parse(line); } catch {}
    const key = cfg.key ? get(data, cfg.key) : undefined;
    ch.push({ key: key === undefined ? undefined : String(key), data });
  });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-500)));
  child.on('error', (err) => ch.close(err));
  child.on('close', (code) =>
    ch.close(ctx.signal.aborted ? undefined : new Error(`"${cfg.run}" exited ${code}${stderr ? `: ${stderr.trim()}` : ''}`)),
  );
  ctx.signal.addEventListener('abort', () => child.kill(), { once: true });
  yield* ch;
}
