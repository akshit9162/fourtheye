/**
 * A queue you push into from callbacks (socket messages, child stdout) and
 * read with `for await`. `close(err)` ends the iteration, throwing `err` if given.
 */
export function channel(signal) {
  const items = [];
  let waiting = null;
  let done = false;
  let error = null;

  const wake = () => {
    if (waiting) {
      const w = waiting;
      waiting = null;
      w();
    }
  };
  const close = (err) => {
    if (done) return;
    done = true;
    error = err ?? null;
    wake();
  };
  signal?.addEventListener('abort', () => close(), { once: true });

  return {
    push(item) {
      if (done) return;
      items.push(item);
      wake();
    },
    close,
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (items.length) {
          yield items.shift();
          continue;
        }
        if (done) {
          if (error) throw error;
          return;
        }
        await new Promise((r) => (waiting = r));
      }
    },
  };
}
