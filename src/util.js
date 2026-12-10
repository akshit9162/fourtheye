/** Small shared helpers: durations, dotted paths, rule matching. */

const UNITS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** "30s", "5m", "2h", "7d", "1w" or a number of milliseconds → milliseconds. */
export function ms(value) {
  if (typeof value === 'number') return value;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)\s*$/.exec(String(value));
  if (!m) throw new Error(`not a duration: ${JSON.stringify(value)} (use e.g. 30s, 5m, 2h, 7d)`);
  return Number(m[1]) * UNITS[m[2]];
}

/** Read `a.b.0.c` from an object; undefined when any step is missing. */
export function get(obj, path) {
  if (path === undefined || path === '' || path === '.') return obj;
  let cur = obj;
  for (const part of String(path).split('.')) {
    if (cur == null) return undefined;
    cur = cur[part];
  }
  return cur;
}

const OPS = {
  eq: (v, x) => v === x,
  ne: (v, x) => v !== x,
  in: (v, x) => Array.isArray(x) && x.includes(v),
  contains: (v, x) =>
    typeof v === 'string'
      ? v.toLowerCase().includes(String(x).toLowerCase())
      : Array.isArray(v) && v.includes(x),
  startsWith: (v, x) => typeof v === 'string' && v.toLowerCase().startsWith(String(x).toLowerCase()),
  endsWith: (v, x) => typeof v === 'string' && v.toLowerCase().endsWith(String(x).toLowerCase()),
  regex: (v, x) => typeof v === 'string' && new RegExp(x, 'i').test(v),
  gt: (v, x) => v > x,
  gte: (v, x) => v >= x,
  lt: (v, x) => v < x,
  lte: (v, x) => v <= x,
  exists: (v, x) => (v !== undefined && v !== null) === Boolean(x),
};

/**
 * Deterministic filter. A rule is an object of `path: condition` pairs that
 * must all hold. A condition is a literal (equality) or an object of operators
 * from OPS. `any` / `all` / `not` combine rules.
 *
 *   { "data.from": { "endsWith": "@acmecorp.com" }, "data.subject": { "regex": "invoice|urgent" } }
 *   { "any": [ {...}, {...} ] }
 */
export function matches(rule, event) {
  if (!rule) return true;
  if (Array.isArray(rule.any)) return rule.any.some((r) => matches(r, event));
  if (Array.isArray(rule.all)) return rule.all.every((r) => matches(r, event));
  if (rule.not) return !matches(rule.not, event);
  return Object.entries(rule).every(([path, cond]) => {
    const value = get(event, path);
    if (cond === null || typeof cond !== 'object' || Array.isArray(cond)) return value === cond;
    return Object.entries(cond).every(([op, arg]) => {
      const fn = OPS[op];
      if (!fn) throw new Error(`unknown rule operator "${op}" (known: ${Object.keys(OPS).join(', ')})`);
      return fn(value, arg);
    });
  });
}

export const sleep = (millis, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(resolve, millis);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });

/** Stable short hash for content keys. */
export async function hash(text) {
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}
