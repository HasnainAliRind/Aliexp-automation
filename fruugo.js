'use strict';
/**
 * Builds Fruugo feed entries (one per SKU variant) from normalized products.
 *
 * V1 does NOT call any Fruugo API. Fruugo ingests a hosted XML feed through
 * its merchant integration process; generating the file proves nothing about
 * listing or approval.
 *
 * Nothing mandatory is invented: EAN, Brand and Category are left empty (and
 * reported by the validator) unless real data or an explicit configuration
 * value exists.
 */
const { computePrice, formatPrice, assertSameCurrency, PricingError } = require('./pricing');
const { validateEntry, GTIN_RE, gtinCheckDigitValid } = require('./validator');

/** Which Fruugo price element carries the selling price (Fruugo accepts one of the two, not both). */
function priceFieldFor(cfg) {
  return cfg.fruugo.priceIncludesVat ? 'NormalPriceWithVAT' : 'NormalPriceWithoutVAT';
}

function resolveEan(variant, fruugoCfg) {
  if (variant.barcode && GTIN_RE.test(variant.barcode) && gtinCheckDigitValid(variant.barcode)) {
    return { ean: variant.barcode, source: 'supplier barcode' };
  }
  if (fruugoCfg.eanExemptionConfirmed) return { ean: 'EXCEP', source: 'configured exemption' };
  return { ean: '', source: 'none' };
}

/**
 * @param product   result of normalizeProduct()
 * @param rules     { shippingBuffer, markupPercent, decimals }
 * @param cfg       app config (cfg.target, cfg.fruugo)
 * @returns { entries: [{fields, problems, ok, variantNotes}], unavailableVariants }
 */
function buildFeedEntries(product, rules, cfg) {
  const entries = [];
  let unavailableVariants = 0;
  const multiVariant = product.variants.length > 1;
  const priceField = priceFieldFor(cfg);

  for (const v of product.variants) {
    const extraProblems = [];
    const notes = [...(v.warnings || [])];

    // Price (explicit currency handling, no silent conversion).
    let price;
    const sourceCurrency = v.currency || product.currency;
    if (v.cost == null) {
      extraProblems.push({ field: priceField, severity: 'blocking', message: 'No usable AliExpress price for this SKU' });
    } else {
      try {
        if (!sourceCurrency) {
          throw new PricingError('AliExpress did not state the price currency, so it cannot be checked against the feed currency.');
        }
        assertSameCurrency(sourceCurrency, cfg.target.currency);
        price = formatPrice(computePrice(v.cost, rules), rules.decimals);
      } catch (e) {
        if (!(e instanceof PricingError)) throw e;
        extraProblems.push({ field: priceField, severity: 'blocking', message: e.message });
      }
    }

    // Stock: unavailable SKUs are kept and marked OUTOFSTOCK, never dropped silently.
    let stockStatus;
    let stockQuantity;
    if (v.stock !== null) {
      stockQuantity = v.stock;
      stockStatus = v.stock > 0 ? 'INSTOCK' : 'OUTOFSTOCK';
    } else if (v.available === false) {
      stockQuantity = 0;
      stockStatus = 'OUTOFSTOCK';
    } else if (v.available === true) {
      stockStatus = 'INSTOCK';
      notes.push('AliExpress gave no stock quantity; only an in-stock flag.');
    }
    if (stockStatus === 'OUTOFSTOCK') {
      unavailableVariants += 1;
      notes.push('SKU is out of stock on AliExpress; included as OUTOFSTOCK.');
    }

    const { ean, source: eanSource } = resolveEan(v, cfg.fruugo);
    const brand = product.brand || cfg.fruugo.defaultBrand || '';

    const fields = {
      ProductId: product.productId,
      SkuId: product.syntheticSku ? product.productId : `${product.productId}-${v.skuId}`,
      EAN: ean,
      Brand: brand,
      Category: cfg.fruugo.defaultCategory || '',
      Title: product.title,
      Description: product.description,
      DescriptionWords: product.descriptionWords,
      StockStatus: stockStatus,
      StockQuantity: stockQuantity,
      Currency: cfg.fruugo.currency,
      Language: cfg.fruugo.language,
      [priceField]: price,
      VATRate: String(cfg.fruugo.vatRate),
      AttributeColor: v.color || undefined,
      AttributeSize: v.size || undefined,
      // Unit of AliExpress weight is unverified, so this is written only when explicitly enabled.
      PackageWeight: cfg.fruugo.includePackageWeight ? product.packageWeightGrams || undefined : undefined
    };
    product.images.forEach((u, i) => { fields['Imageurl' + (i + 1)] = u; });
    (v.otherAttributes || []).slice(0, 10).forEach((a, i) => {
      fields['Attribute' + (i + 1)] = `${a.name}: ${a.value}`;
    });

    if (eanSource === 'supplier barcode') notes.push('EAN taken from the AliExpress barcode field (check it is a genuine GTIN).');

    entries.push({ fields, pricingProblems: extraProblems, multiVariant, problems: [], ok: false, notes });
  }
  return { entries, unavailableVariants };
}

/** Stage 6: validate built entries against the Fruugo field spec (mutates and returns entries). */
function validateEntries(entries) {
  for (const e of entries) {
    const r = validateEntry(e.fields, { requireVariantAttributes: e.multiVariant });
    // A specific pricing reason replaces the validator's generic message for the same field.
    const specific = new Set(e.pricingProblems.map((p) => p.field));
    e.problems = [...r.problems.filter((p) => !specific.has(p.field)), ...e.pricingProblems];
    e.ok = !e.problems.some((p) => p.severity === 'blocking');
  }
  return entries;
}

module.exports = { buildFeedEntries, validateEntries, resolveEan, priceFieldFor };
