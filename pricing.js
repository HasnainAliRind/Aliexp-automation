'use strict';
/**
 * Pricing engine.
 *   Fruugo Price = (AliExpress Cost + Shipping Buffer) x (1 + Markup% / 100)
 *
 * Currency handling is explicit: this module never converts currencies.
 * assertSameCurrency() is used by the pipeline to refuse mixed currencies,
 * because no trusted exchange-rate source is configured in V1.
 */

class PricingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PricingError';
  }
}

/** Parse "12.34", 12.34, "1,234.56", "12,34" into a positive number, else null. */
function parsePrice(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  let s = String(value).replace(/[^\d.,-]/g, '');
  if (!s) return null;
  if (s.includes(',') && s.includes('.')) s = s.replace(/,/g, '');
  else if (/,\d{1,2}$/.test(s) && !s.includes('.')) s = s.replace(',', '.');
  else s = s.replace(/,/g, '');
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function roundTo(value, decimals) {
  const f = Math.pow(10, decimals);
  // Small epsilon guards against binary floating point artefacts (e.g. 16.799999999999997).
  return Math.round((value + Number.EPSILON) * f + 1e-9) / f;
}

function validateRules({ shippingBuffer, markupPercent, decimals = 2 }) {
  if (!Number.isFinite(shippingBuffer) || shippingBuffer < 0) {
    throw new PricingError('Shipping buffer must be a number >= 0');
  }
  if (!Number.isFinite(markupPercent) || markupPercent < 0 || markupPercent > 1000) {
    throw new PricingError('Markup percentage must be a number between 0 and 1000');
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 4) {
    throw new PricingError('Decimal precision must be an integer between 0 and 4');
  }
}

function computePrice(cost, rules) {
  validateRules(rules);
  if (!Number.isFinite(cost) || cost <= 0) {
    throw new PricingError('AliExpress cost must be a positive number');
  }
  const { shippingBuffer, markupPercent, decimals = 2 } = rules;
  const raw = (cost + shippingBuffer) * (1 + markupPercent / 100);
  return roundTo(raw, decimals);
}

function formatPrice(value, decimals = 2) {
  return Number(value).toFixed(decimals);
}

function assertSameCurrency(sourceCurrency, targetCurrency) {
  const a = String(sourceCurrency || '').toUpperCase();
  const b = String(targetCurrency || '').toUpperCase();
  if (a && b && a !== b) {
    throw new PricingError(
      `Currency mismatch: AliExpress returned ${a} but the feed currency is ${b}. ` +
        'No exchange-rate source is configured, so the price was not converted.'
    );
  }
}

module.exports = { PricingError, parsePrice, roundTo, computePrice, formatPrice, assertSameCurrency, validateRules };
