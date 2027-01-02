// What others wrote reaches this page, so it is only ever set as text, never as HTML.
const $ = (id) => document.getElementById(id);

/** An element: h('p', { class: 'x', onclick: fn }, 'text', child, ...). */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

// The key

const KEY = 'fourtheye-key';
async function signIn() {
  const code = location.hash.slice(1);
  if (!code) return;
  history.replaceState(null, '', location.pathname);
  const res = await fetch('/ui/key', { method: 'POST', body: JSON.stringify({ code }) });
  if (res.ok) sessionStorage.setItem(KEY, (await res.json()).key);
}

async function ask(method, route, body) {
  const res = await fetch(route, { method, headers: { authorization: `Bearer ${sessionStorage.getItem(KEY)}` }, body: body && JSON.stringify(body) });
  const out = await res.json();
  if (res.status === 401) throw Object.assign(new Error('closed'), { closed: true });
  if (!res.ok) throw new Error(out.error);
  return out;
}

// Words

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
function ago(t) {
  const s = (Date.now() - new Date(t)) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
function ends(t) {
  const d = (new Date(t) - Date.now()) / 86_400_000;
  if (d < 0) return 'over';
  if (d < 1) return `ends in ${Math.max(1, Math.round(d * 24))}h`;
  return d < 60 ? `ends in ${Math.round(d)}d` : `ends ${new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}`;
}
const TYPES = { imap: 'email', outlook: 'Outlook', poll: 'web', github: 'GitHub', folder: 'folder', notifications: 'app notifications', mcp: 'MCP server', 'mcp-events': 'MCP events', 'mcp-webhook': 'MCP events', sse: 'live stream', websocket: 'live stream', custom: 'custom source' };
const heard = (l) => l.from?.replaceAll('-', ' ') ?? [...new Set(l.sources.map((s) => s.name ?? TYPES[s.type] ?? s.type))].slice(0, 3).join(', ') + (l.sources.length > 3 ? ` and ${l.sources.length - 3} more` : '');
const state = (l) => (l.status !== 'running' ? l.status : l.sources.some((s) => s.failingSince) ? 'failing' : 'running');
const SAYS = { running: 'Listening', failing: 'Not hearing everything', paused: 'Paused', expired: 'Over', done: 'Over', starting: 'Starting' };

// Actions

let busy = false;
async function act(work) {
  busy = true;
  try {
    await work();
  } catch (err) {
    if (err.closed) return closed();
    note = err.message;
  } finally {
    busy = false;
  }
  await refresh();
}

function sure(title, text, yes) {
  const d = $('sure');
  d.querySelector('h2').textContent = title;
  d.querySelector('p').textContent = text;
  d.querySelector('.danger').textContent = yes;
  d.returnValue = 'no';
  d.showModal();
  return new Promise((r) => d.addEventListener('close', () => r(d.returnValue === 'yes'), { once: true }));
}

const at = (id) => `/listeners/${encodeURIComponent(id)}`;
async function remove(l) {
  const over = ['expired', 'done'].includes(l.status);
  const rest = 'What it heard this week is deleted. Its file is kept in the state/removed folder.';
  if (await sure(`${over ? 'Remove' : 'Stop'} ${l.id}?`, over ? rest : `It stops listening. ${rest}`, over ? 'Remove it' : 'Stop it')) act(() => ask('DELETE', at(l.id)));
}

// Parts

let open = null; // the listener whose events are shown
let events = [];
let note = '';

function bars(week) {
  const top = Math.max(...week, 1);
  const total = week.reduce((a, b) => a + b, 0);
  return h('div', { class: 'bars', role: 'img', 'aria-label': `${count(total, 'wake')} in the last 7 days` },
    week.map((n) => h('i', { class: n ? `h${Math.ceil((n / top) * 5)}` : 'h0', title: count(n, 'wake') })));
}

function waiting(w) {
  const decide = (approve) => act(() => ask('POST', `/approvals/${encodeURIComponent(w.id)}`, { approve }));
  return h('article', { class: 'ask' },
    h('h3', {}, w.title),
    w.at && h('p', { class: 'dim' }, `Asked ${ago(w.at)}`),
    h('pre', {}, w.words),
    h('div', { class: 'buttons' }, h('button', { class: 'yes', onclick: () => decide(true) }, 'Allow'), h('button', { onclick: () => decide(false) }, 'No')));
}

async function toggle(id) {
  open = open === id ? null : id;
  events = open ? await ask('GET', `${at(id)}/recent`).catch(() => []) : [];
  draw();
}

function marks(e) {
  const set = (useful) => act(() => ask('POST', `${at(open)}/marks`, { wake: e.wake, useful: e.useful === useful ? null : useful }));
  const one = (useful, text) => h('button', { 'aria-pressed': String(e.useful === useful), 'aria-label': `${text}: ${e.what}`, onclick: () => set(useful) }, text);
  return h('div', { class: 'marks' }, one(true, 'Useful'), one(false, 'Not useful'));
}

/** Events that came as one wake share its answer, so only the newest of them asks. */
function event(e, i, all) {
  const asks = e.wake && all.findIndex((x) => x.wake === e.wake) === i;
  return h('li', {}, h('time', { datetime: e.at }, ago(e.at)), h('div', {}, h('p', {}, e.what), h('p', { class: 'dim' }, e.outcome + (e.why ? `: ${e.why}` : '')), e.said && h('blockquote', {}, e.said), asks && marks(e)));
}

function listener(l) {
  const s = state(l);
  const total = l.week.reduce((a, b) => a + b, 0);
  const shown = open === l.id;
  const facts = [heard(l), l.startedBy ? `started by ${l.startedBy}` : 'yours', l.until && ends(l.until), l.acts && `acts if nothing comes by ${new Date(l.acts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`, l.held && `holding ${count(l.held, 'event')}`, l.checking && `checking ${l.checking} again`, l.marked && `${l.marked.useful} of ${count(l.marked.useful + l.marked.notUseful, 'marked wake')} useful`];
  const bad = l.sources.filter((x) => x.failingSince);
  return h('li', { class: `listener ${s}` },
    h('button', { class: 'row', 'aria-expanded': String(shown), onclick: () => toggle(l.id) },
      h('span', { class: 'dot', title: SAYS[s] }),
      h('span', { class: 'who' }, h('strong', {}, l.id), h('span', { class: 'dim' }, facts.filter(Boolean).join(' · '))),
      h('span', { class: 'last dim' }, l.last ? `${ago(l.last.at)}: ${l.last.what}` : 'Nothing heard yet'),
      h('span', { class: 'woke' }, bars(l.week), h('span', { class: 'dim' }, total ? count(total, 'wake') : 'no wakes'))),
    l.look && h('p', { class: 'look' }, l.look),
    shown && h('div', { class: 'more' },
      h('p', {}, h('strong', {}, SAYS[s]), l.paused ? `: ${l.paused.reason}` : ''),
      bad.map((x) => h('p', { class: 'bad' }, `${x.name ?? x.type}: ${String(x.lastError).split('\n')[0].slice(0, 200)}`)),
      events.length ? h('ol', { class: 'events' }, events.slice(-12).reverse().map(event)) : h('p', { class: 'dim' }, 'Nothing heard yet.'),
      h('div', { class: 'buttons' },
        l.status === 'paused' && h('button', { class: 'yes', onclick: () => act(() => ask('POST', `${at(l.id)}/resume`)) }, l.held ? `Resume, and send the ${l.held} it held` : 'Resume'),
        l.status === 'running' && h('button', { onclick: () => act(() => ask('POST', `${at(l.id)}/pause`)) }, 'Pause'),
        h('button', { class: 'danger', onclick: () => remove(l) }, ['expired', 'done'].includes(l.status) ? 'Remove' : 'Stop'))));
}

function agent(a) {
  const stop = async () => {
    if (await sure(`Make ${a.agent} ask again?`, a.running.length ? `This also stops what it started: ${a.running.join(', ')}.` : 'It has nothing running now.', 'Make it ask')) act(() => ask('DELETE', `/allow/${encodeURIComponent(a.agent)}`));
  };
  return h('li', { class: 'agent' }, h('div', {}, h('strong', {}, a.agent), h('p', { class: 'dim' }, `May start ${a.most} listeners at once, each for ${a.life}${a.personal ? ', your own accounts and files too' : ''}. ${a.running.length ? `Running: ${a.running.join(', ')}` : 'None running.'}`)), h('button', { onclick: stop }, 'Make it ask again'));
}

const section = (title, ...inside) => h('section', {}, h('h2', {}, title), ...inside);

let data;
function draw() {
  const { listeners, waiting: asks, agents, broken } = data;
  const order = { failing: 0, running: 1, starting: 1, paused: 2, expired: 3, done: 3 };
  const sorted = listeners.toSorted((a, b) => order[state(a)] - order[state(b)] || b.week.reduce((x, y) => x + y, 0) - a.week.reduce((x, y) => x + y, 0) || a.id.localeCompare(b.id));
  const on = listeners.filter((l) => l.status === 'running').length;
  const wakes = listeners.reduce((n, l) => n + l.week.reduce((a, b) => a + b, 0), 0);
  const since = Math.min(...listeners.map((l) => l.countedSince));
  $('headline').textContent = on ? `Listening to ${count(on, 'thing')}` : 'Not listening to anything';
  $('summary').textContent = `${count(wakes, 'wake')} ${Date.now() - since < 6 * 86_400_000 ? `since ${new Date(since).toLocaleDateString(undefined, { day: 'numeric', month: 'long' })}` : 'in the last 7 days'}${asks.length ? `, and ${count(asks.length, 'thing')} waiting for you` : ''}`;
  document.title = asks.length ? `(${asks.length}) fourtheye` : 'fourtheye';
  const focused = document.activeElement?.closest?.('.listener')?.querySelector('strong')?.textContent;
  $('main').replaceChildren(...[
    note && h('p', { class: 'bad note', role: 'alert' }, note),
    asks.length > 0 && section('Waiting for your yes', asks.map(waiting)),
    broken.length > 0 && section('Not running', broken.map((b) => h('p', { class: 'bad' }, `${b.file}: ${b.error}`))),
    section('Listeners', listeners.length ? h('ul', { class: 'list' }, sorted.map(listener)) : h('p', { class: 'empty' }, 'Tell your agent what to watch for: "When Stripe posts a design job, compare it with my CV." It will show up here.')),
    agents.length > 0 && section('Agents that may start their own', h('ul', { class: 'list' }, agents.map(agent))),
  ].filter(Boolean));
  if (focused) [...document.querySelectorAll('.listener')].find((x) => x.querySelector('strong').textContent === focused)?.querySelector('.row').focus({ preventScroll: true });
  note = '';
}

let timer;
function closed(text = 'This page is closed. Open it again from your terminal:') {
  clearInterval(timer);
  sessionStorage.removeItem(KEY);
  $('headline').textContent = 'fourtheye';
  $('summary').textContent = '';
  $('main').replaceChildren(h('section', { class: 'empty' }, h('p', {}, text), h('pre', {}, 'fourtheye open')));
}

let before = '';
async function refresh() {
  try {
    data = await ask('GET', '/overview');
    if (open && data.listeners.some((l) => l.id === open)) events = await ask('GET', `${at(open)}/recent`);
    else open = null;
  } catch (err) {
    if (err.closed) return closed();
    $('summary').textContent = 'fourtheye is not answering. Is it running?';
    return;
  }
  // Nothing is redrawn under someone who is reading or about to click, unless it changed. Times move once a minute.
  const now = JSON.stringify([data, events, note, Math.floor(Date.now() / 60_000)]);
  if (now !== before) draw();
  before = now;
}

await signIn();
if (sessionStorage.getItem(KEY)) {
  await refresh();
  timer = setInterval(() => { if (!document.hidden && !busy && !$('sure').open) refresh(); }, 3000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
} else closed();
