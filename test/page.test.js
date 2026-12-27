import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { sink, tmp, until } from './helpers.js';
import { Listener, normalize } from '../src/listener.js';
import { readPage } from '../src/page.js';

const ld = (o) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;
const offer = (price, stock = 'InStock') => ({ '@type': 'Offer', price, priceCurrency: 'USD', availability: `https://schema.org/${stock}` });

test('a price and stock state are read from each form shops publish', () => {
  const of = (html) => { const { price, currency, inStock } = readPage(html); return [price, currency, inStock]; };
  assert.deepEqual(of(ld({ '@type': 'Product', offers: offer(120) })), [120, 'USD', true]);
  assert.deepEqual(of(ld({ '@graph': [{ '@type': 'WebSite' }, { '@type': 'Product', offers: [offer('1,299.00', 'OutOfStock')] }] })), [1299, 'USD', false]);
  assert.deepEqual(of(ld({ '@type': 'ProductGroup', hasVariant: [{ offers: offer(22) }, { offers: offer(30) }] })), [22, 'USD', true]);
  assert.deepEqual(of(ld({ offers: { lowPrice: 5, priceCurrency: 'EUR' } })), [5, 'EUR', undefined]);
  assert.deepEqual(of('<meta property="product:price:amount" content="43.20"><meta property="product:price:currency" content="GBP">'), [43.2, 'GBP', undefined]);
  assert.deepEqual(of('<meta itemprop="price" content="287"><link itemprop="availability" href="http://schema.org/SoldOut">'), [287, undefined, false]);
  assert.deepEqual(of(`<script type="application/ld+json">{broken</script><p>$12</p>`), [undefined, undefined, undefined], 'never guessed from the text');
  assert.equal(of(ld({ offers: offer('1.299,00') }))[0], undefined, 'an unclear number is not guessed at');
});

/** Runs a listener on a page that moves to its next version each time the current one has been read twice. */
async function watch(t, def, versions) {
  let n = 0;
  const server = createServer((_, res) => {
    const v = versions[Math.min(Math.floor(n++ / 2), versions.length - 1)];
    res.end(v);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = sink();
  const url = `http://127.0.0.1:${server.address().port}/`;
  const def2 = def.use ? { ...def, with: { url } } : { ...def, source: { type: 'poll', url, read: 'page', ...def.source } };
  const norm = normalize({ id: 'page', ...def2, do: out.action });
  for (const s of norm.sources) Object.assign(s, { every: '5ms', max: '5ms', hostGap: '0ms' });
  const listener = new Listener(norm, { stateDir: tmp() });
  listener.start();
  t.after(async () => { await listener.stop(); server.close(); });
  await until(() => n > versions.length * 2 + 2);
  return { listener, out };
}
const done = async (out, count) => { await until(() => out.read().length >= count); return out.read().map((e) => e.data); };

test('a page wakes for new words, not for new markup, order or ignored lines', async (t) => {
  const { out } = await watch(t, { source: { ignore: '^seen \\d+ times$' } }, [
    '<p>One</p><p>Two</p><p>seen 1 times</p>',
    '<div class="x9"><p>Two</p><p>One</p><script>token=2</script><p>seen 2 times</p></div>',
    '<p>One</p><p>Applications are open</p>',
  ]);
  const [first, ...rest] = await done(out, 1);
  assert.deepEqual([first.added, first.removed, rest.length], ['Applications are open', 'Two', 0]);
});

test('product-price acts once for each drop below the line, the first one included', async (t) => {
  const { out } = await watch(t, { use: 'product-price', when: { 'data.price': { lt: 90 } } }, [100, 80, 75, 120, 70].map((p) => ld({ offers: offer(p) })));
  assert.deepEqual((await done(out, 2)).map((d) => d.price), [80, 70]);
});

test('back-in-stock acts when a sold-out product returns, not when it was there all along', async (t) => {
  const { out } = await watch(t, { use: 'back-in-stock' }, ['InStock', 'OutOfStock', 'InStock'].map((s) => ld({ offers: offer(9, s) })));
  assert.equal((await done(out, 1)).length, 1);
});

test('a page with no readable price keeps failing instead of looking quiet', async (t) => {
  const { listener } = await watch(t, { use: 'product-price' }, ['<p>$12</p>']);
  await until(() => listener.counts.errors >= 3);
  assert.match(listener.health[0].lastError, /doesn't publish its price in a form fourtheye can read/);
  const empty = await watch(t, {}, ['<body><script src="app.js"></script></body>']);
  await until(() => empty.listener.counts.errors >= 3);
  assert.match(empty.listener.health[0].lastError, /drawn by JavaScript/);
});
