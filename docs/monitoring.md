# Monitoring your sites: synthetic journeys and real-user signals

Two sources turn "the site is broken" into one event an agent can act on, instead of a page for a person.

## Synthetic journeys

Scripted user journeys, run on a schedule from this machine with Playwright.

```json
{
  "id": "shop-journeys",
  "source": { "type": "synthetic", "journeys": "journeys", "every": "5m", "failAfter": 2 },
  "do": [{ "type": "notify" }, { "type": "tidegate", "project": "pr-steward", "agent": "site", "input": {} }]
}
```

`journeys/checkout.mjs`:

```js
export const url = 'https://shop.example.com';
export default async ({ page, url }) => {
  await page.goto(url);
  await page.getByRole('button', { name: 'Add to cart' }).click();
  if (!(await page.getByText('1 item').isVisible())) throw new Error('the cart did not update');
};
```

- A journey fails when it throws or runs past `timeout` (60s). After `failAfter` failures in a row (2, so a
  single blip wakes nobody) one event fires: `{ status: "failing", journey, url, error, screenshot, trace,
  video, since }`. The files stay under `~/.fourtheye/synthetic/<listener>/<journey>/`; open the trace with
  `npx playwright show-trace trace.zip`.
- While it keeps failing, nothing more fires. When it passes again: `{ status: "recovered", journey,
  failedSince, failures }`. Route on `data.status` to tell the two apart.
- **Re-check after a fix:** `curl -X POST localhost:7457/hooks/shop-journeys -d '{"journey":"checkout"}'`
  runs it now and answers `{ results: [{ journey, ok, error }] }`. Whoever shipped the fix (a deploy step,
  an agent's follow-up) learns at once whether it worked, and a pass also fires `recovered`.
- Needs Playwright: `npm i playwright && npx playwright install chromium` in the listener's folder, or
  `"playwright": "/path/to/node_modules/playwright/index.mjs"`.

## Real-user signals (RUM)

What real visitors hit: JavaScript errors, **dead clicks** (a button or link where nothing changed for a
second: the "Stop does nothing" bug no error log shows), **rage clicks** (the same thing three times in a
second), and Web Vitals worse than Google's "poor" line. No cookies, ids, input values or recordings; query
strings are stripped.

The daemon only listens on 127.0.0.1, so browsers send to a small collector you deploy, and fourtheye polls
it:

1. **Collector** (`rum/collector`, a Cloudflare Worker with D1):

   ```sh
   cd rum/collector
   wrangler d1 create fourtheye-rum         # paste the id into wrangler.toml
   wrangler d1 execute fourtheye-rum --remote --file schema.sql
   wrangler secret put RUM_TOKEN
   wrangler deploy
   ```

   It keeps one row per bug per 15-minute window, with a count. A bug is its site, kind, page and target
   (or its error message with numbers blanked), so 300 visitors hitting it is one row, not 300 events.

2. **Snippet** on each site: `<script src="rum.js" data-site="shop" data-to="https://fourtheye-rum.YOU.workers.dev/b" defer></script>`
   (`rum/rum.js`, about 1 KB gzipped). Set `SITES = "shop,site"` in wrangler.toml to refuse other names.

3. **Listener**, only bugs seen 3+ times:

   ```json
   {
     "id": "rum",
     "source": { "type": "poll", "url": "https://fourtheye-rum.YOU.workers.dev/events?min=3",
                 "auth": "env:RUM_TOKEN", "items": "events", "key": "id", "every": "5m" },
     "batch": { "window": "15m" },
     "do": [{ "type": "notify" }]
   }
   ```

   Each event: `{ site, kind, page, count, window, sample }`. The key carries the window, so a bug that
   keeps happening fires again each window it reaches `min`, not on every beacon.

Dead-click detection counts any change anywhere in the page during that second, so it misses some dead
clicks (on a page that is always animating something) and never invents one.
