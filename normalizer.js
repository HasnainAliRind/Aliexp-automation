'use strict';
/**
 * Normalizes a raw aliexpress.ds.product.get result into a Fruugo-oriented
 * product model. Never invents specifications, brands, EANs or categories.
 * Field-name aliases are accepted because the exact response shape could not
 * be verified against a live account (see README).
 */
const { parsePrice } = require('./pricing');

const TITLE_MAX = 80;

/* ----------------------------- text helpers ----------------------------- */

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '(c)', reg: '(r)', trade: '(tm)', ndash: '-', mdash: '-', hellip: '...', rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"' };

function decodeEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeCodePoint(parseInt(d, 10)))
    .replace(/&([a-z]+);/gi, (m, n) => (NAMED[n.toLowerCase()] !== undefined ? NAMED[n.toLowerCase()] : m));
}

function safeCodePoint(n) {
  try { return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ' '; } catch (_) { return ' '; }
}

const SMALL_WORDS = new Set(['a', 'an', 'and', 'as', 'at', 'but', 'by', 'for', 'in', 'of', 'on', 'or', 'the', 'to', 'with', 'x']);

function titleCase(s) {
  return s
    .split(' ')
    .map((w, i) => {
      if (!w) return w;
      // Keep tokens that contain digits and capitals together (e.g. "USB-C", "5G", "4K").
      if (/\d/.test(w) && /[A-Z]/.test(w)) return w;
      const lower = w.toLowerCase();
      if (i > 0 && SMALL_WORDS.has(lower)) return lower;
      return lower.replace(/(^|[-/(])([a-z])/g, (m, p, c) => p + c.toUpperCase());
    })
    .join(' ');
}

const PROMO_PATTERNS = [
  /\b(free|fast|worldwide|global|express)\s+(shipping|delivery)\b/gi,
  /\b(hot|new|top|best)\s*(sale|selling|seller|deal|offer|arrival|arrivals|quality)\b/gi,
  /\b(sale|clearance|discount|promotion|promo|special offer|limited time|big sale|wholesale|dropshipping|drop shipping)\b/gi,
  /\b\d{1,2}\s*%\s*off\b/gi,
  /\b(on sale|in stock|ready to ship|factory (direct|price|outlet)|official store|best price|cheap|lowest price|hot!+)\b/gi,
  /\b(2019|2020|2021|2022|2023|2024|2025|2026|2027)\b/g,
  /[★☆✔✅❤♥🔥⭐💥🎁]+/gu,
  /\bNEW\b/g // shouted "NEW" only; a mixed-case "New" may be part of a brand or product name
];

function cleanTitle(raw, max = TITLE_MAX) {
  let s = decodeEntities(raw);
  s = s.replace(/<[^>]*>/g, ' ');
  for (const re of PROMO_PATTERNS) s = s.replace(re, ' ');
  s = s.replace(/https?:\/\/\S+/gi, ' ');
  s = s.replace(/[|~_*#!]+/g, ' ');
  s = s.replace(/\s*[,;/]\s*([,;/]\s*)+/g, ', '); // collapse ", ,"
  s = s.replace(/\s+/g, ' ').replace(/^[\s,;:.\-–]+|[\s,;:.\-–]+$/g, '');
  // Remove duplicated words (keyword stuffing): keep first occurrence of repeated word runs.
  const seen = new Map();
  const words = [];
  for (const w of s.split(' ')) {
    const k = w.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (k.length > 2) {
      const n = (seen.get(k) || 0) + 1;
      seen.set(k, n);
      if (n > 2) continue; // allow a word at most twice
    }
    words.push(w);
  }
  s = titleCase(words.join(' '));
  if (s.length > max) {
    const cut = s.slice(0, max + 1);
    const idx = cut.lastIndexOf(' ');
    s = (idx > max * 0.6 ? cut.slice(0, idx) : s.slice(0, max)).replace(/[\s,;:.\-–/]+$/g, '');
  }
  return s;
}

const NOISE_LINE = /(free shipping|dropship|wholesale|add to cart|buy now|contact us|whatsapp|wechat|skype|feedback|review|return policy|refund|aliexpress|\bdhl\b|\bups\b|\bfedex\b|payment|warranty claim|customs|tax)/i;

/** Remove tags/scripts/URLs/emails/phones; return plain text with paragraph breaks as \n. */
function htmlToText(html) {
  let s = String(html || '');
  s = s.replace(/<(script|style|noscript|iframe|object|embed)[\s\S]*?<\/\1\s*>/gi, ' ');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<\s*br\s*\/?>|<\/(p|div|li|tr|h[1-6]|ul|ol|table)>/gi, '\n');
  s = s.replace(/<[^>]*>/g, ' ');
  s = decodeEntities(s);
  // A line that carries a URL, email address or phone number is promotional contact text:
  // drop the whole line rather than leaving fragments like "Visit or email or call now!".
  const hasContact = (l) =>
    /https?:\/\/\S+|www\.\S+/i.test(l) || /[\w.+-]+@[\w-]+\.[\w.-]+/.test(l) ||
    (l.match(/\+?\d[\d\s().-]{8,}\d/g) || []).some((m) => m.replace(/\D/g, '').length >= 9);
  s = s.split('\n').filter((l) => !hasContact(l)).join('\n');
  s = s.replace(/[\u200b-\u200f\u2028\u2029\ufeff]/g, '');
  return s
    .split(/\n+/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 2 && !NOISE_LINE.test(l))
    .join('\n');
}

function sentenceCase(line) {
  const t = line.trim();
  if (!t) return t;
  const letters = t.replace(/[^A-Za-z]/g, '');
  const upperRatio = letters ? letters.replace(/[^A-Z]/g, '').length / letters.length : 0;
  const base = upperRatio > 0.6 ? t.toLowerCase() : t;
  return base.charAt(0).toUpperCase() + base.slice(1);
}

/**
 * Build a plain-text description from cleaned source text + real attributes only.
 * Returns { text, wordCount, usedAttributes }.
 */
function buildDescription({ detailHtml, title, properties = [], maxWords = 200 }) {
  const body = htmlToText(detailHtml);
  const lines = body ? body.split('\n').map(sentenceCase) : [];
  const attrLines = properties
    .filter((p) => p.name && p.value)
    .map((p) => `${p.name}: ${p.value}`);
  const parts = [];
  if (lines.length) parts.push(lines.join(' '));
  let text = parts.join(' ').trim();
  const usedAttributes = attrLines.length > 0;
  if (usedAttributes) {
    text = (text ? text + ' ' : '') + 'Specifications: ' + attrLines.join('; ') + '.';
  }
  if (!text && title) text = title + '.';
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length > maxWords) text = words.slice(0, maxWords).join(' ').replace(/[;,:\s]+$/, '') + (/[.!?]$/.test(words[maxWords - 1]) ? '' : '.');
  text = text.replace(/\s+/g, ' ').trim();
  return { text, wordCount: text ? text.split(/\s+/).length : 0, usedAttributes };
}

/* ------------------------------ images --------------------------------- */

function validHttpUrl(u) {
  try {
    const x = new URL(u);
    return x.protocol === 'http:' || x.protocol === 'https:';
  } catch (_) { return false; }
}

function toHttps(u) {
  return String(u).replace(/^http:\/\//i, 'https://');
}

function extractImages(multimedia, limit = 5) {
  const out = [];
  const invalid = [];
  const raw = multimedia && multimedia.image_urls;
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === 'string') list = raw.split(/[;,|\s]+/);
  else if (raw && typeof raw === 'object') list = Object.values(raw).flat();
  for (let u of list) {
    if (typeof u !== 'string' || !u.trim()) continue;
    u = u.trim();
    if (u.startsWith('//')) u = 'https:' + u;
    if (!validHttpUrl(u)) { invalid.push(u); continue; }
    u = toHttps(u);
    if (!out.includes(u)) out.push(u);
  }
  return { images: out.slice(0, limit), invalid, totalFound: out.length };
}

/* ------------------------------ variants -------------------------------- */

const COLOR_RE = /^(colou?rs?|couleur|farbe)$/i;
const SIZE_RE = /^(sizes?|taille|gr[oö](ss|ß)e|shoe size|ring size|clothing size)$/i;

function asList(v) {
  if (v === undefined || v === null || v === '') return [];
  if (Array.isArray(v)) return v;
  if (typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length === 1 && Array.isArray(v[keys[0]])) return v[keys[0]];
    return [v];
  }
  return [v];
}

function first(obj, keys) {
  for (const k of keys) if (obj && obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
  return undefined;
}

function cleanAttr(v) {
  return decodeEntities(String(v == null ? '' : v)).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Parse sku_attr like "14:771#Red;5:361386#XL" into [{id, valueId, name}] */
function parseSkuAttr(attr) {
  if (typeof attr !== 'string' || !attr) return [];
  return attr.split(';').map((seg) => {
    const m = seg.match(/^(\d+):(\d+)(?:#(.*))?$/);
    return m ? { propId: m[1], valueId: m[2], name: m[3] ? cleanAttr(m[3]) : '' } : null;
  }).filter(Boolean);
}

function extractVariants(skuDtos, { productId, cfgCurrency, productCurrency } = {}) {
  const list = asList(skuDtos);
  const variants = [];
  const seenIds = new Set();
  list.forEach((s, idx) => {
    if (!s || typeof s !== 'object') return;
    const skuRaw = first(s, ['sku_id', 'id', 'skuId']);
    const warnings = [];
    let skuId = skuRaw !== undefined ? String(skuRaw) : '';
    if (!skuId) {
      skuId = `${productId}-V${idx + 1}`;
      warnings.push('AliExpress provided no SKU id; a positional id was generated and may change between runs.');
    }
    if (seenIds.has(skuId)) {
      skuId = `${skuId}-D${idx + 1}`;
      warnings.push('Duplicate SKU id; suffix added to keep SKU ids unique.');
    }
    seenIds.add(skuId);

    const props = asList(first(s, ['ae_sku_property_dtos', 'ae_sku_property_dto']))
      .filter((p) => p && typeof p === 'object')
      .map((p) => ({
        name: cleanAttr(first(p, ['sku_property_name', 'property_name', 'name'])),
        value: cleanAttr(first(p, ['property_value_definition_name', 'sku_property_value', 'property_value', 'value']))
      }))
      .filter((p) => p.name || p.value);

    const attrSegs = parseSkuAttr(first(s, ['sku_attr', 'skuAttr']));
    let color = '';
    let size = '';
    const other = [];
    for (const p of props) {
      if (COLOR_RE.test(p.name) && !color) color = p.value;
      else if (SIZE_RE.test(p.name) && !size) size = p.value;
      else if (p.name && p.value) other.push({ name: p.name, value: p.value });
    }
    // Fall back to the legacy sku_attr token text only when property DTOs gave nothing.
    if (!props.length && attrSegs.length) {
      const named = attrSegs.filter((a) => a.name);
      if (named.length === 1) other.push({ name: 'Option', value: named[0].name });
      else named.forEach((a, i) => other.push({ name: `Option ${i + 1}`, value: a.name }));
    }

    const offer = parsePrice(first(s, ['offer_sale_price', 'offerSalePrice']));
    const list_ = parsePrice(first(s, ['sku_price', 'skuPrice']));
    const cost = offer || list_ || null;
    // Only sku_available_stock counts as stock. ipm_sku_stock is a different (IPM inventory) figure and is not used.
    const stockRaw = first(s, ['sku_available_stock']);
    const stockNum = stockRaw === undefined ? null : Number(stockRaw);
    const stock = Number.isFinite(stockNum) && stockNum >= 0 ? Math.floor(stockNum) : null;
    const stockFlag = s.sku_stock;
    const available = stock !== null ? stock > 0 : stockFlag === undefined ? null : stockFlag === true || stockFlag === 'true';

    variants.push({
      skuId,
      sourceSkuId: skuRaw !== undefined ? String(skuRaw) : null,
      skuCode: first(s, ['sku_code', 'skuCode']) ? String(first(s, ['sku_code', 'skuCode'])) : null,
      barcode: first(s, ['barcode']) ? String(first(s, ['barcode'])) : null,
      color,
      size,
      otherAttributes: other,
      // All variant attributes as {name, value}, including colour and size, in AliExpress order.
      attributes: props.length ? props : other,
      cost,
      listCost: list_ && offer && list_ > offer ? list_ : null,
      currency: String(first(s, ['currency_code', 'currencyCode']) || productCurrency || '').toUpperCase() || null,
      stock,
      available,
      warnings
    });
  });
  return variants;
}

/* ------------------------------ product --------------------------------- */

function extractProperties(raw) {
  return asList(raw)
    .filter((p) => p && typeof p === 'object')
    .map((p) => ({
      name: cleanAttr(p.attr_name),
      value: cleanAttr([p.attr_value, p.attr_value_unit].filter(Boolean).join(' '))
    }))
    .filter((p) => p.name && p.value);
}

const BRAND_NAMES = /^(brand name|brand|brandname)$/i;
const BRAND_JUNK = /^(none|no brand|n\/a|na|other|others|no|generic|unbranded|oem|no-brand|\(none\))$/i;

/** Brand only when the supplier lists one explicitly; "None"/"Other" is not a brand. */
function findBrand(properties) {
  const p = properties.find((x) => BRAND_NAMES.test(x.name));
  if (!p) return { brand: '', note: 'No brand attribute in AliExpress data' };
  if (BRAND_JUNK.test(p.value.trim())) return { brand: '', note: `AliExpress brand value "${p.value}" is not a real brand` };
  return { brand: p.value.trim(), note: '' };
}

function normalizeProduct(raw, ctx = {}) {
  const base = (raw && raw.ae_item_base_info_dto) || {};
  const multimedia = (raw && raw.ae_multimedia_info_dto) || {};
  const logistics = (raw && raw.logistics_info_dto) || {};
  const pkg = (raw && raw.package_info_dto) || {};
  const warnings = [];

  const productId = String(first(base, ['product_id']) || ctx.productId || '');
  if (!productId) throw new Error('Product has no product_id');
  const feedProductId = `AE-${productId}`;

  const title = cleanTitle(first(base, ['subject', 'title']) || ctx.fallbackTitle || '');
  const properties = extractProperties(raw && raw.ae_item_properties);
  // "Brand Name: None/Other" is not useful product information.
  const descProps = properties.filter((p) => !(BRAND_NAMES.test(p.name) && BRAND_JUNK.test(p.value.trim())));
  const desc = buildDescription({ detailHtml: first(base, ['detail', 'mobile_detail']), title, properties: descProps });
  const { brand, note: brandNote } = findBrand(properties);
  const imgs = extractImages(multimedia);
  if (imgs.invalid.length) warnings.push(`${imgs.invalid.length} invalid image URL(s) ignored`);

  const productCurrency = String(first(base, ['currency_code']) || '').toUpperCase() || null;
  let variants = extractVariants(raw && raw.ae_item_sku_info_dtos, { productId, productCurrency });
  let syntheticSku = false;
  if (!variants.length) {
    syntheticSku = true;
    variants = [{
      skuId: feedProductId, sourceSkuId: null, skuCode: null, barcode: null, color: '', size: '', otherAttributes: [], attributes: [],
      cost: null, listCost: null, currency: productCurrency, stock: null, available: null,
      warnings: ['AliExpress returned no SKU list; a product-level SKU was generated. Price and stock are unknown.']
    }];
  }

  // UNVERIFIED: field names inside package_info_dto/logistics_info_dto and the weight unit (kg assumed) are not
  // documented where I could read them. PackageWeight is therefore only written to the feed on explicit opt-in.
  const weightRaw = first(pkg, ['gross_weight', 'weight']);
  const weightKg = Number(weightRaw);
  const weightG = Number.isFinite(weightKg) && weightKg > 0 ? Math.round(weightKg * 1000) : null;

  return {
    sourceProductId: productId,
    productId: feedProductId,
    title,
    rawTitle: cleanAttr(first(base, ['subject', 'title']) || ''),
    description: desc.text,
    descriptionWords: desc.wordCount,
    images: imgs.images,
    brand,
    brandNote,
    // Fruugo's category tree is not derivable from AliExpress data; the feed category comes from configuration only.
    category: '',
    // Search results give an itemUrl; otherwise the canonical item URL is derived from the product id (not returned by product.get).
    productUrl: ctx.productUrl || `https://www.aliexpress.com/item/${productId}.html`,
    productUrlSource: ctx.productUrl ? 'search' : 'derived',
    categoryId: first(base, ['category_id']) !== undefined ? String(first(base, ['category_id'])) : null,
    rating: first(base, ['avg_evaluation_rating']) ?? null,
    ratingCount: first(base, ['evaluation_count']) ?? null,
    currency: productCurrency,
    productStatus: first(base, ['product_status_type']) || null,
    packageWeightGrams: weightG,
    deliveryDays: first(logistics, ['delivery_time']) ?? null,
    shipToCountry: first(logistics, ['ship_to_country']) || null,
    properties,
    variants,
    syntheticSku,
    warnings
  };
}

module.exports = {
  cleanTitle, decodeEntities, htmlToText, buildDescription, titleCase,
  extractImages, extractVariants, parseSkuAttr, extractProperties, findBrand, normalizeProduct, TITLE_MAX
};
