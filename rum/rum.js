/* fourtheye RUM: errors, dead clicks, rage clicks and poor Web Vitals from real visitors. No cookies,
 * no ids, no input values, no recordings. A click is dead when nothing in the page changed and the URL
 * stayed put for 1s; any change anywhere in that second counts, so it misses some dead clicks, never invents one. <script src="rum.js" data-site="shop" data-to="https://COLLECTOR/b" defer></script> */
(() => {
  const me = document.currentScript, to = me?.dataset.to, site = me?.dataset.site;
  if (!to || !site || !navigator.sendBeacon) return;
  const q = [], send = () => { if (q.length) navigator.sendBeacon(to, JSON.stringify({ site, page: location.pathname, events: q.splice(0, 20) })); };
  const add = (e) => { q.push(e); if (q.length >= 20) send(); };
  const name = (el) => (el.getAttribute('aria-label') || el.innerText || el.id || el.tagName).trim().slice(0, 60) + ' <' + el.tagName.toLowerCase() + '>';
  addEventListener('error', (e) => add({ kind: 'error', message: e.message, source: (e.filename || '') + ':' + e.lineno }));
  addEventListener('unhandledrejection', (e) => add({ kind: 'error', message: String(e.reason?.message || e.reason), source: 'promise' }));
  let changes = 0; new MutationObserver((m) => { changes += m.length; }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  const clicks = [];
  addEventListener('click', (e) => {
    const el = e.target.closest?.('a,button,[role=button],input[type=submit],input[type=button],summary,label');
    if (!el) return;
    const now = Date.now(), t = name(el);
    clicks.push({ t, now }); while (clicks.length && now - clicks[0].now > 1000) clicks.shift();
    if (clicks.filter((c) => c.t === t).length === 3) add({ kind: 'rage_click', target: t });
    const before = changes, href = location.href;
    setTimeout(() => { if (changes === before && location.href === href && document.visibilityState === 'visible') add({ kind: 'dead_click', target: t }); }, 1000);
  }, true);
  const v = { lcp: 0, cls: 0, inp: 0 }, po = (type, f) => { try { new PerformanceObserver((l) => l.getEntries().forEach(f)).observe({ type, buffered: true }); } catch {} };
  po('largest-contentful-paint', (e) => { v.lcp = e.startTime; });
  po('layout-shift', (e) => { if (!e.hadRecentInput) v.cls += e.value; });
  po('event', (e) => { v.inp = Math.max(v.inp, e.duration); });
  const flush = () => {
    for (const [k, lim] of [['lcp', 4000], ['cls', 0.25], ['inp', 500]]) if (v[k] > lim) { add({ kind: 'vital', name: k, value: v[k] }); v[k] = 0; }
    send();
  };
  addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
  addEventListener('pagehide', flush);
  setInterval(send, 15000);
})();
