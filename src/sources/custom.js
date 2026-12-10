/**
 * A source written as code, on the fly: an async generator, inline in a .js
 * listener or in its own module.
 *
 *   source: { type: 'custom', async *run(cfg, ctx) { ...; ctx.ok(); yield { key, data }; } }
 *   { "type": "custom", "module": "./my-source.js" }   // default export is the generator
 *
 * `ctx` gives `signal` (stop), `ok()` / `fail(err)` (health), `cursor` (an
 * object saved between runs) and `log(line)`.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export default async function* custom(cfg, ctx) {
  let run = cfg.run;
  if (!run && cfg.module) {
    const file = path.resolve(cfg.baseDir ?? process.cwd(), cfg.module);
    run = (await import(`${pathToFileURL(file).href}?t=${Date.now()}`)).default;
  }
  if (typeof run !== 'function') throw new Error('custom source needs `run` or `module`');
  yield* run(cfg, ctx);
}
