'use strict';
/**
 * Dependency-free XML generation and structural validation for the Fruugo feed.
 * (xmlbuilder2 was not installable in the build environment; this module is a
 * small, strict replacement with correct escaping and a well-formedness check.)
 */

// Characters that are illegal in XML 1.0: most C0 controls, U+FFFE, U+FFFF.
const STRIP_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

function stripInvalidChars(s) {
  // Remove control characters, then lone surrogates.
  return String(s).replace(STRIP_RE, '').replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}

function escapeXml(value) {
  return stripInvalidChars(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Order in which fields are written (Fruugo does not require ordering; this keeps output stable). */
const FIELD_ORDER = [
  'ProductId', 'SkuId', 'EAN', 'Brand', 'Category', 'Title', 'Description',
  'Imageurl1', 'Imageurl2', 'Imageurl3', 'Imageurl4', 'Imageurl5',
  'StockStatus', 'StockQuantity', 'Currency', 'Language',
  'NormalPriceWithoutVAT', 'NormalPriceWithVAT', 'DiscountPriceWithoutVAT', 'VATRate',
  'AttributeColor', 'AttributeSize', 'PackageWeight', 'LeadTime', 'Country'
];

/**
 * PROVISIONAL STRUCTURE. Fruugo's public pages document the per-product FIELD NAMES (tag names), and say the
 * same field specification applies to CSV and XML, but I could not read any Fruugo page that states the XML
 * root or per-product wrapper element. <Products>/<Product> is taken from the project brief's illustrative
 * example and is NOT confirmed. Override with FRUUGO_XML_ROOT / FRUUGO_XML_ITEM, and compare against the
 * example files Fruugo gives you during onboarding before submitting a feed URL.
 */
const DEFAULT_STRUCTURE = { root: 'Products', item: 'Product' };
const NAME_RE = /^[A-Za-z][A-Za-z0-9]*$/;

function structure(opts = {}) {
  const root = opts.root || DEFAULT_STRUCTURE.root;
  const item = opts.item || DEFAULT_STRUCTURE.item;
  if (!NAME_RE.test(root) || !NAME_RE.test(item)) throw new Error('XML root/item element names must be simple alphanumeric names');
  return { root, item };
}

function generateXml(entries, opts) {
  const { root, item } = structure(opts);
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', `<${root}>`];
  for (const e of entries) {
    lines.push(`  <${item}>`);
    const extra = Object.keys(e).filter((k) => !FIELD_ORDER.includes(k) && /^Attribute\d{1,2}$/.test(k));
    for (const k of [...FIELD_ORDER, ...extra]) {
      const v = e[k];
      if (v === undefined || v === null || String(v) === '') continue;
      lines.push(`    <${k}>${escapeXml(v)}</${k}>`);
    }
    lines.push(`  </${item}>`);
  }
  lines.push(`</${root}>`, '');
  return lines.join('\n');
}

/**
 * Structural validation of a generated feed (not a Fruugo acceptance check).
 * Returns { valid, errors[], productCount }.
 */
function validateXml(xml, opts) {
  const { root, item } = structure(opts);
  const errors = [];
  if (typeof xml !== 'string' || !xml.trim()) return { valid: false, errors: ['XML is empty'], productCount: 0 };
  if (!xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')) errors.push('Missing XML declaration');
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(xml)) errors.push('Contains characters that are illegal in XML');
  if (/&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(xml)) errors.push('Contains an unescaped ampersand');

  // Tag balance using a stack (the feed has no attributes or self-closing tags).
  const body = xml.replace(/^<\?xml[^>]*\?>\s*/, '');
  const re = /<(\/?)([A-Za-z][A-Za-z0-9]*)>/g;
  const stack = [];
  let m;
  let lastIndex = 0;
  let products = 0;
  while ((m = re.exec(body))) {
    const text = body.slice(lastIndex, m.index);
    if (/[<>]/.test(text)) { errors.push('Stray angle bracket in text content'); break; }
    lastIndex = re.lastIndex;
    if (m[1] === '') {
      stack.push(m[2]);
      if (m[2] === item) products += 1;
    } else {
      const open = stack.pop();
      if (open !== m[2]) { errors.push(`Mismatched tag: expected </${open}> but found </${m[2]}>`); break; }
    }
  }
  if (!errors.length) {
    if (stack.length) errors.push(`Unclosed tag <${stack[stack.length - 1]}>`);
    if (!body.trim().startsWith(`<${root}>`)) errors.push(`Root element must be <${root}>`);
    if (!new RegExp(`</${root}>\\s*$`).test(body)) errors.push(`Missing closing </${root}>`);
  }
  // Pair uniqueness: Fruugo requires unique ProductId + SkuId.
  const pairs = new Set();
  const prodRe = new RegExp(`<${item}>([\\s\\S]*?)</${item}>`, 'g');
  while ((m = prodRe.exec(body))) {
    const pid = (m[1].match(/<ProductId>([\s\S]*?)<\/ProductId>/) || [])[1];
    const sid = (m[1].match(/<SkuId>([\s\S]*?)<\/SkuId>/) || [])[1];
    if (!pid || !sid) { errors.push(`A <${item}> is missing ProductId or SkuId`); break; }
    const key = pid + '\u0001' + sid;
    if (pairs.has(key)) { errors.push(`Duplicate ProductId/SkuId pair: ${pid} / ${sid}`); break; }
    pairs.add(key);
  }
  return { valid: errors.length === 0, errors, productCount: products };
}

module.exports = { escapeXml, generateXml, validateXml, stripInvalidChars, FIELD_ORDER, DEFAULT_STRUCTURE };
