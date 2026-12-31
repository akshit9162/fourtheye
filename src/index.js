/**
 * The listener index: ready-made sources an agent can search in plain words and fill in.
 * One file per entry in listeners/index, named by its id.
 *
 *   title, wakes   what it is, and the end of the sentence "wake me when …"
 *   tags           other words people use for it
 *   params         { name: { description, example } }, written ${name} in `source`
 *   needs          what the person has to set up first
 *   source, when   as in any listener; `when` can use params too
 *   becomes        as in any listener, used once the listener has a `when`
 *   fields         what an event carries, for writing rules
 *
 * A listener names an entry instead of copying it: { "use": "greenhouse-jobs", "with": { "company": "stripe" } }.
 * It is filled in each time the listener loads, so a fix to an entry reaches every listener that uses it.
 */
import { readdirSync, readFileSync } from 'node:fs';

const DIR = new URL('../listeners/index/', import.meta.url);
let cache;

export function entries() {
  cache ??= readdirSync(DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ id: f.slice(0, -5), ...JSON.parse(readFileSync(new URL(f, DIR), 'utf8')) }));
  return cache;
}

const LITTLE = new Set('a an and any are at be by do for from get gets has i if in is it its let me my new of on or our post posts published publishes tell that the there this to up us wake watch we when whenever with you your someone something'.split(' '));
const words = (text) => (String(text).toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => !LITTLE.has(w));
/** "releases" and "released" both meet "release"; short words must match whole, but for a plural "s". */
const alike = (a, b) => a === b || (Math.min(a.length, b.length) >= 3 && (a === `${b}s` || b === `${a}s`)) || (Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a) || (a.length > 5 && a.slice(0, 5) === b.slice(0, 5))));

/** Entries for a request in plain words, best first. No request lists every entry. */
export function find(request = '', limit = 5) {
  const asked = [...new Set(words(request))];
  if (!asked.length) return entries().map(({ id, title, wakes }) => ({ id, title, wakes }));
  return entries()
    .map((entry) => {
      const strong = words([entry.id, entry.title, ...entry.tags].join(' '));
      const weak = words([entry.wakes, ...Object.values(entry.params ?? {}).map((p) => p.example)].join(' '));
      const score = asked.reduce((n, w) => n + (strong.some((s) => alike(w, s)) ? 3 : weak.some((s) => alike(w, s)) ? 1 : 0), 0);
      return { entry, score };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ entry }) => entry);
}

/** In a URL a value is escaped, except the characters that split a path; a whole URL is left as it is. */
function fill(value, given) {
  if (Array.isArray(value)) return value.map((v) => fill(v, given));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, given)]));
  if (typeof value !== 'string') return value;
  const whole = /^\$\{(\w+)\}$/.exec(value);
  if (whole) return given[whole[1]];
  return value.replace(/\$\{(\w+)\}/g, (_, name) => (value.includes('://') ? encodeURIComponent(given[name]).replace(/%2F/g, '/').replace(/%40/g, '@') : given[name]));
}

/** A definition with `use` becomes one with the entry's source; its own `when` is added to the entry's. */
export function expand(def) {
  if (def.use === undefined) return def;
  const entry = entries().find((e) => e.id === def.use);
  if (!entry) throw new Error(`nothing in the index is called "${def.use}"; search it with find_listeners or fourtheye find`);
  if (def.source || def.sources) throw new Error(`"use" and "source" can't be together: "${def.use}" brings its own source`);
  const given = def.with ?? {};
  const known = Object.keys(entry.params);
  const missing = known.filter((k) => given[k] === undefined || given[k] === '');
  if (missing.length) throw new Error(`"${def.use}" needs "with": ${missing.map((k) => `${k} (${entry.params[k].description}, such as ${entry.params[k].example})`).join('; ')}`);
  const extra = Object.keys(given).filter((k) => !known.includes(k));
  if (extra.length) throw new Error(`"${def.use}" has no ${extra.join(', ')}; it takes ${known.join(', ') || 'nothing'}`);
  const own = entry.when && fill(entry.when, given);
  const when = own && def.when ? { all: [own, def.when] } : def.when ?? own;
  const becomes = def.becomes ?? (when && entry.becomes);
  return { ...def, source: fill(entry.source, given), ...(when && { when }), ...(becomes && { becomes }) };
}
