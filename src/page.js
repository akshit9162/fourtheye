/**
 * What a person would see on a web page, and the price and stock state it publishes for search engines.
 * Shops publish those as JSON-LD, meta tags or microdata; a page that has none gives neither.
 */
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s) => s.replace(/&(?:#(\d{1,6})|(amp|lt|gt|quot|apos|nbsp));/g, (_, n, name) => (name ? ENTITIES[name] : String.fromCodePoint(Math.min(+n, 0x10ffff))));

export function htmlText(html) {
  const bare = html
    .replace(/<(style|script|head)\b[\s\S]*?(<\/\1>|$)/gi, '')
    .replace(/<br\b[^>]*>|<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]*(>|$)/g, '');
  return decode(bare).replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
}

const attr = (tag, name) => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag);
  return m ? decode(m[1] ?? m[2]) : undefined;
};

/** The first offer with a price in JSON-LD, at any depth: a product, one in a @graph, or a group's first variant. */
function findOffer(node) {
  if (!node || typeof node !== 'object') return undefined;
  if (node.offers) {
    const offer = [node.offers].flat().find((o) => amount(o?.price ?? o?.lowPrice ?? priceSpec(o)?.price) !== undefined || o?.availability);
    if (offer) return offer;
  }
  for (const child of Object.values(node)) {
    const found = findOffer(child);
    if (found) return found;
  }
  return undefined;
}
const priceSpec = (offer) => [offer?.priceSpecification].flat()[0];

/** 1299, "1299.00" and "1,299.00" are numbers. "1.299,00" is not guessed at. */
function amount(value) {
  const s = String(value ?? '').trim();
  return /^(\d+|\d{1,3}(,\d{3})+)(\.\d+)?$/.test(s) ? Number(s.replaceAll(',', '')) : undefined;
}

function stock(value) {
  const s = String(value ?? '').replace(/[\s_-]/g, '');
  if (/(InStock|LimitedAvailability|OnlineOnly|InStoreOnly)$/i.test(s)) return true;
  if (/(OutOfStock|SoldOut|Discontinued|BackOrder|PreOrder|PreSale|oos)$/i.test(s)) return false;
  return undefined;
}

export function readPage(html, url) {
  let offer;
  for (const [, json] of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { offer = findOffer(JSON.parse(json)); } catch {}
    if (offer) break;
  }
  const tags = html.match(/<[a-z][^>]*\s(?:property|name|itemprop)\s*=[^>]*>/gi) ?? [];
  const tagged = (...names) => {
    const tag = tags.find((t) => names.includes((attr(t, 'property') ?? attr(t, 'name') ?? attr(t, 'itemprop'))?.toLowerCase()));
    return tag && (attr(tag, 'content') ?? attr(tag, 'href'));
  };
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  return {
    url,
    title: title && decode(title).replace(/\s+/g, ' ').trim(),
    price: amount(offer?.price ?? offer?.lowPrice ?? priceSpec(offer)?.price) ?? amount(tagged('product:price:amount', 'og:price:amount', 'price')),
    currency: offer?.priceCurrency ?? priceSpec(offer)?.priceCurrency ?? tagged('product:price:currency', 'og:price:currency', 'pricecurrency'),
    inStock: stock(offer?.availability) ?? stock(tagged('product:availability', 'og:availability', 'availability')),
    text: htmlText(html),
  };
}

/** Lines in one text and not the other, so a list that is only reordered has not changed. */
export function lineChanges(before, after) {
  const was = new Set(before.split('\n'));
  const is = new Set(after.split('\n'));
  return { added: [...is].filter((l) => !was.has(l)).join('\n'), removed: [...was].filter((l) => !is.has(l)).join('\n') };
}
