'use strict';
/**
 * Validates feed entries against the Fruugo field specification
 * (https://fruugo.atlassian.net/wiki/spaces/RR/pages/67608211/Field+Specification).
 *
 * Mandatory per that page: ProductId, SkuId, EAN, Brand, Category, Imageurl1,
 * StockStatus or StockQuantity, Title, Description, NormalPriceWithoutVAT (or
 * NormalPriceWithVAT; only one of the two), VATRate. AttributeColor / AttributeSize are mandatory when the
 * product comes in multiple colours / sizes.
 *
 * Items without a value are reported as problems; they are NOT filled in with
 * invented data. A feed entry with `blocking` problems is excluded from the XML
 * unless includeIncomplete is requested.
 */

const STOCK_STATUSES = ['INSTOCK', 'OUTOFSTOCK', 'NOTAVAILABLE'];
const GTIN_RE = /^(\d{8}|\d{12}|\d{13}|\d{14})$/;

function isHttpUrl(u) {
  try { const x = new URL(u); return x.protocol === 'https:' || x.protocol === 'http:'; } catch (_) { return false; }
}

/** GS1 check digit for GTIN-8/12/13/14. */
function gtinCheckDigitValid(code) {
  const digits = code.split('').map(Number);
  const check = digits.pop();
  let sum = 0;
  digits.reverse().forEach((d, i) => { sum += d * (i % 2 === 0 ? 3 : 1); });
  return (10 - (sum % 10)) % 10 === check;
}

/**
 * entry: a feed entry as produced by buildFeedEntries().
 * options: { requireVariantAttributes: boolean }
 * Returns { ok, problems:[{field, severity:'blocking'|'warning', message}] }
 */
function validateEntry(entry, options = {}) {
  const problems = [];
  const block = (field, message) => problems.push({ field, severity: 'blocking', message });
  const warn = (field, message) => problems.push({ field, severity: 'warning', message });

  if (!entry.ProductId) block('ProductId', 'ProductId is missing');
  if (!entry.SkuId) block('SkuId', 'SkuId is missing');

  if (!entry.EAN) {
    block('EAN', 'EAN/GTIN is missing. AliExpress does not supply one. Provide a valid GTIN, or EXCEP only if you are a manufacturer eligible for the exemption (set FRUUGO_EAN_EXEMPTION_CONFIRMED=true).');
  } else if (entry.EAN === 'EXCEP') {
    warn('EAN', 'EAN is EXCEP (GTIN exemption). Fruugo only accepts this for eligible manufacturers - confirm eligibility with Fruugo.');
  } else if (!GTIN_RE.test(entry.EAN)) {
    block('EAN', `EAN "${entry.EAN}" is not 8, 12, 13 or 14 digits`);
  } else if (!gtinCheckDigitValid(entry.EAN)) {
    block('EAN', `EAN "${entry.EAN}" fails the GTIN check-digit test`);
  }

  if (!entry.Brand) block('Brand', 'Brand is missing (no real brand in the AliExpress data and FRUUGO_DEFAULT_BRAND is not set)');
  if (!entry.Category) block('Category', 'Fruugo category path is missing. It must match the Fruugo category tree; set FRUUGO_DEFAULT_CATEGORY or map categories manually.');
  if (!entry.Title) block('Title', 'Title is empty after cleaning');
  else if (entry.Title.length > 150) warn('Title', `Title is ${entry.Title.length} characters; check Fruugo length limits`);
  if (!entry.Description) block('Description', 'Description is empty');
  else if (entry.DescriptionWords !== undefined && entry.DescriptionWords < 20) warn('Description', `Description is short (${entry.DescriptionWords} words); AliExpress provided little usable text`);

  if (!entry.Imageurl1) block('Imageurl1', 'No valid primary image URL');
  for (let i = 1; i <= 5; i++) {
    const v = entry['Imageurl' + i];
    if (v && !isHttpUrl(v)) block('Imageurl' + i, `Imageurl${i} is not a valid URL`);
    else if (v && !/^https:/i.test(v)) warn('Imageurl' + i, `Imageurl${i} is not HTTPS`);
  }
  if (entry.Imageurl1) warn('Imageurl1', 'Image size/background (min 500x500, white background, no watermark) has not been verified');

  if (entry.StockStatus === undefined && entry.StockQuantity === undefined) block('StockStatus', 'Either StockStatus or StockQuantity is required');
  if (entry.StockStatus !== undefined && !STOCK_STATUSES.includes(entry.StockStatus)) block('StockStatus', `StockStatus must be one of ${STOCK_STATUSES.join(', ')}`);
  if (entry.StockQuantity !== undefined && !(Number.isInteger(Number(entry.StockQuantity)) && Number(entry.StockQuantity) >= 0)) block('StockQuantity', 'StockQuantity must be a whole number >= 0');

  const hasExcl = entry.NormalPriceWithoutVAT !== undefined && entry.NormalPriceWithoutVAT !== null && entry.NormalPriceWithoutVAT !== '';
  const hasIncl = entry.NormalPriceWithVAT !== undefined && entry.NormalPriceWithVAT !== null && entry.NormalPriceWithVAT !== '';
  const priceField = hasIncl && !hasExcl ? 'NormalPriceWithVAT' : 'NormalPriceWithoutVAT';
  const price = hasIncl && !hasExcl ? entry.NormalPriceWithVAT : entry.NormalPriceWithoutVAT;
  if (hasExcl && hasIncl) block('NormalPriceWithoutVAT', 'Provide either NormalPriceWithoutVAT or NormalPriceWithVAT, not both');
  else if (!hasExcl && !hasIncl) block(priceField, 'Price is missing or could not be calculated');
  else if (!/^\d+(\.\d+)?$/.test(String(price)) || Number(price) <= 0) block(priceField, `Price "${price}" is not a positive number`);

  if (entry.VATRate === undefined || entry.VATRate === null || entry.VATRate === '') block('VATRate', 'VATRate is missing');
  else if (!/^\d+(\.\d+)?$/.test(String(entry.VATRate))) block('VATRate', 'VATRate must be numeric without symbols');

  if (entry.DiscountPriceWithoutVAT !== undefined && Number(entry.DiscountPriceWithoutVAT) >= Number(price)) {
    warn('DiscountPriceWithoutVAT', 'Discount price is not lower than the normal price');
  }
  if (entry.PackageWeight !== undefined && !/^\d+$/.test(String(entry.PackageWeight))) block('PackageWeight', 'PackageWeight must be whole grams');

  if (options.requireVariantAttributes) {
    if (!entry.AttributeColor && !entry.AttributeSize) {
      warn('Attributes', 'Product has several variants but this SKU has no colour or size attribute');
    }
  }

  return { ok: !problems.some((p) => p.severity === 'blocking'), problems };
}

function summarizeProblems(results) {
  const byField = {};
  for (const r of results) {
    for (const p of r.problems) {
      const key = `${p.severity}:${p.field}`;
      byField[key] = byField[key] || { field: p.field, severity: p.severity, message: p.message, count: 0 };
      byField[key].count += 1;
    }
  }
  return Object.values(byField).sort((a, b) => (a.severity === b.severity ? b.count - a.count : a.severity === 'blocking' ? -1 : 1));
}

module.exports = { validateEntry, summarizeProblems, gtinCheckDigitValid, STOCK_STATUSES, GTIN_RE };
