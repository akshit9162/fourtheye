import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.FOURTHEYE_HOME = mkdtempSync(path.join(tmpdir(), 'fourtheye-test-home-'));
process.env.FOURTHEYE_NO_NOTIFY = '1';
process.env.FOURTHEYE_TICK_MS = '25';

export const tmp = (prefix = 'fourtheye-test-') => mkdtempSync(path.join(tmpdir(), prefix));

/** An action that appends each payload as one JSON line to a file, and a reader for it. */
export function sink() {
  const file = path.join(tmp(), 'out.jsonl');
  return {
    action: { type: 'command', run: `line=$(cat); printf '%s\\n' "$line" >> '${file}'` }, // one write, so two at once don't mix
    read: () =>
      existsSync(file)
        ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
        : [],
  };
}

export async function until(check, timeout = 10000) {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeout) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A source you feed by hand, like a mailbox you can drop emails into. */
export function fakeSource() {
  const queue = [];
  let wake;
  return {
    send(ev) {
      queue.push(ev);
      wake?.();
    },
    source: {
      type: 'custom',
      async *run(cfg, ctx) {
        ctx.ok();
        while (!ctx.signal.aborted) {
          if (queue.length) yield queue.shift();
          else await new Promise((r) => { wake = r; ctx.signal.addEventListener('abort', r, { once: true }); });
        }
      },
    },
  };
}
