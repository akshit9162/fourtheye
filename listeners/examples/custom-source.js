// A source written on the fly: watch a page and fire when a price drops below a limit.
export default {
  id: 'price-drop',
  source: {
    type: 'custom',
    every: 300_000,
    async *run(cfg, ctx) {
      while (!ctx.signal.aborted) {
        try {
          const res = await fetch('https://api.coinbase.com/v2/prices/BTC-USD/spot');
          const price = Number((await res.json()).data.amount);
          ctx.ok();
          if (price < (ctx.cursor.low ?? Infinity)) {
            ctx.cursor.low = price;
            yield { key: `low-${price}`, data: { price } };
          }
        } catch (err) {
          ctx.fail(err);
        }
        await new Promise((r) => setTimeout(r, cfg.every));
      }
    },
  },
  do: { type: 'notify', text: 'New low: {{data.price}}' },
};
