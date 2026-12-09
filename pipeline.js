'use strict';
/**
 * Processing pipeline. Each stage's status changes only when the real work for
 * that stage has finished; the UI polls the job object this module mutates.
 */
const fs = require('fs');
const path = require('path');
const { AliExpressError, FATAL_KINDS } = require('./aliexpress');
const { extractVariants } = require('./normalizer');
const { normalizeProduct } = require('./normalizer');
const { buildFeedEntries, validateEntries, priceFieldFor } = require('./fruugo');
const { generateXml, validateXml } = require('./xmlGenerator');
const { generateCsv } = require('./csvGenerator');
const { summarizeProblems } = require('./validator');
const { validateRules } = require('./pricing');

const STAGES = [
  { key: 'select', label: 'Searching and selecting AliExpress products' },
  { key: 'fetch', label: 'Fetching full product details' },
  { key: 'variants', label: 'Extracting SKU variations' },
  { key: 'normalize', label: 'Normalizing product information' },
  { key: 'pricing', label: 'Applying pricing rules' },
  { key: 'validate', label: 'Validating Fruugo requirements' },
  { key: 'xml', label: 'Generating Fruugo XML feed' },
  { key: 'done', label: 'Processing completed' }
];

function createJob(id, params) {
  return {
    id,
    status: 'running', // running | completed | failed
    percent: 0,
    createdAt: new Date().toISOString(),
    params,
    stages: STAGES.map((s) => ({ ...s, status: 'pending', message: '' })),
    log: [],
    result: null,
    error: null
  };
}

function stage(job, key) { return job.stages.find((s) => s.key === key); }

function setStage(job, key, status, message) {
  const s = stage(job, key);
  s.status = status;
  if (message !== undefined) s.message = message;
  const done = job.stages.filter((x) => x.status === 'completed').length;
  const running = job.stages.some((x) => x.status === 'in_progress') ? 0.5 : 0;
  job.percent = Math.min(100, Math.round(((done + running) / job.stages.length) * 100));
  job.log.push(`${new Date().toISOString().slice(11, 19)} ${s.label}: ${status}${message ? ' - ' + message : ''}`);
}

function failFrom(err) {
  return err instanceof AliExpressError ? err.message : `Unexpected error: ${err && err.message ? err.message : err}`;
}

/**
 * params: { products:[{productId,title?}], markupPercent, shippingBuffer, includeIncomplete }
 */
async function runJob(job, { client, config }) {
  const { products, includeIncomplete } = job.params;
  const rules = { markupPercent: job.params.markupPercent, shippingBuffer: job.params.shippingBuffer, decimals: config.pricing.decimals };
  const selected = new Map(products.map((p) => [p.productId, p]));
  const xmlOpts = { root: config.fruugo.xmlRoot, item: config.fruugo.xmlItem };
  const report = [];
  const rep = (id) => {
    let r = report.find((x) => x.sourceProductId === id);
    if (!r) { r = { sourceProductId: id, title: '', status: 'pending', variants: 0, validVariants: 0, messages: [], problems: [] }; report.push(r); }
    return r;
  };
  let currentStage = 'select';

  try {
    // 1. Selection + connection check
    setStage(job, 'select', 'in_progress', `Checking ${products.length} selected product(s) and the AliExpress connection`);
    validateRules({ ...rules });
    if (!client.isConfigured()) throw new AliExpressError('AliExpress is not configured. Set AE_APP_KEY and AE_APP_SECRET.', { kind: 'config' });
    const ts = client.tokens.status();
    if (!ts.connected && !ts.canRefresh) throw new AliExpressError('No AliExpress access token. Connect AliExpress first.', { kind: 'auth' });
    products.forEach((p) => { rep(p.productId).title = p.title || ''; });
    setStage(job, 'select', 'completed', `${products.length} product(s) selected`);

    // 2. Fetch details (sequential to respect rate limits)
    currentStage = 'fetch';
    setStage(job, 'fetch', 'in_progress', 'Fetching 0/' + products.length);
    const raws = new Map();
    let n = 0;
    let fatal = null;
    for (const p of products) {
      n += 1;
      const r = rep(p.productId);
      if (fatal) { r.status = 'failed'; r.messages.push('Skipped: ' + fatal.message); continue; }
      try {
        raws.set(p.productId, await client.getProduct(p.productId, {
          shipToCountry: config.target.country, targetCurrency: config.target.currency, targetLanguage: config.target.language
        }));
      } catch (e) {
        r.status = 'failed';
        r.messages.push(failFrom(e));
        if (e instanceof AliExpressError && FATAL_KINDS.has(e.kind)) fatal = e;
      }
      setStage(job, 'fetch', 'in_progress', `Fetched ${n}/${products.length}`);
    }
    if (!raws.size) throw Object.assign(new Error(fatal ? fatal.message : 'No product details could be fetched.'), { alreadyFriendly: true });
    setStage(job, 'fetch', 'completed', `${raws.size} of ${products.length} product(s) fetched`);

    // 3. SKU variations
    currentStage = 'variants';
    setStage(job, 'variants', 'in_progress', 'Reading SKU data');
    let skuTotal = 0;
    for (const [id, raw] of raws) {
      const base = raw.ae_item_base_info_dto || {};
      const v = extractVariants(raw.ae_item_sku_info_dtos, { productId: id, productCurrency: base.currency_code });
      skuTotal += v.length;
      if (!v.length) rep(id).messages.push('No SKU variations returned; a product-level SKU will be used.');
    }
    setStage(job, 'variants', 'completed', `${skuTotal} SKU variation(s) found`);

    // 4. Normalize
    currentStage = 'normalize';
    setStage(job, 'normalize', 'in_progress', 'Cleaning titles, descriptions and images');
    const normalized = [];
    for (const [id, raw] of raws) {
      const r = rep(id);
      try {
        const np = normalizeProduct(raw, { productId: id, fallbackTitle: r.title, productUrl: (selected.get(id) || {}).url });
        normalized.push(np);
        r.title = np.title || r.title;
        r.productUrl = np.productUrl;
        r.variants = np.variants.length;
        np.warnings.forEach((w) => r.messages.push(w));
        if (np.brandNote) r.messages.push(np.brandNote);
      } catch (e) {
        r.status = 'failed';
        r.messages.push('Normalization failed: ' + failFrom(e));
      }
    }
    setStage(job, 'normalize', 'completed', `${normalized.length} product(s) normalized`);

    // 5. Pricing
    currentStage = 'pricing';
    setStage(job, 'pricing', 'in_progress', `Markup ${rules.markupPercent}%, shipping buffer ${rules.shippingBuffer}`);
    const built = [];
    let unavailable = 0;
    for (const np of normalized) {
      const b = buildFeedEntries(np, rules, config);
      unavailable += b.unavailableVariants;
      built.push({ np, entries: b.entries });
    }
    const priced = built.reduce((a, b) => a + b.entries.filter((e) => e.fields[priceFieldFor(config)]).length, 0);
    const totalEntries = built.reduce((a, b) => a + b.entries.length, 0);
    setStage(job, 'pricing', 'completed', `${priced} of ${totalEntries} SKU(s) priced in ${config.target.currency}`);

    // 6. Validation
    currentStage = 'validate';
    setStage(job, 'validate', 'in_progress', 'Checking mandatory Fruugo fields');
    const allEntries = [];
    for (const b of built) {
      validateEntries(b.entries);
      const r = rep(b.np.sourceProductId);
      r.validVariants = b.entries.filter((e) => e.ok).length;
      r.problems = summarizeProblems(b.entries);
      b.entries.forEach((e) => e.notes.forEach((m) => { if (!r.messages.includes(m)) r.messages.push(m); }));
      r.status = r.validVariants === b.entries.length ? 'ok' : r.validVariants > 0 ? 'partial' : 'needs_attention';
      allEntries.push(...b.entries);
    }
    const validCount = allEntries.filter((e) => e.ok).length;
    const summary = summarizeProblems(allEntries);
    setStage(job, 'validate', 'completed', `${validCount} of ${allEntries.length} SKU(s) meet all mandatory fields`);

    // 7. XML
    currentStage = 'xml';
    setStage(job, 'xml', 'in_progress', 'Building XML');
    const included = allEntries.filter((e) => e.ok || includeIncomplete);
    let xmlInfo = { generated: false, valid: false, errors: [], productCount: 0, draft: false, file: null };
    if (!included.length) {
      setStage(job, 'xml', 'failed', 'No SKU met the mandatory Fruugo fields, so no feed was written. Re-run with "Include entries needing attention" to get a draft, or supply the missing data.');
    } else {
      const xml = generateXml(included.map((e) => e.fields), xmlOpts);
      const check = validateXml(xml, xmlOpts);
      xmlInfo = { generated: true, valid: check.valid, errors: check.errors, productCount: check.productCount, draft: included.some((e) => !e.ok), file: null };
      if (!check.valid) {
        setStage(job, 'xml', 'failed', 'Generated XML failed validation: ' + check.errors.join('; '));
      } else {
        try {
          fs.mkdirSync(config.dataDir, { recursive: true });
          const f = path.join(config.dataDir, `feed-${job.id}.xml`);
          fs.writeFileSync(f, xml, 'utf8');
          fs.writeFileSync(path.join(config.dataDir, 'latest-feed.xml'), xml, 'utf8');
          xmlInfo.file = f;
        } catch (_) { /* file persistence is optional; XML is kept in memory */ }
        job.xml = xml;
        job.csv = generateCsv(included.map((e) => e.fields));
        setStage(job, 'xml', 'completed', `${check.productCount} SKU entr${check.productCount === 1 ? 'y' : 'ies'} written` + (xmlInfo.draft ? ' (DRAFT: includes entries with missing mandatory fields)' : ''));
      }
    }

    // 8. Done
    const failedProducts = report.filter((r) => r.status === 'failed' || r.status === 'needs_attention').length;
    job.result = {
      totalSelected: products.length,
      processed: report.filter((r) => r.status === 'ok' || r.status === 'partial').length,
      failed: report.filter((r) => r.status === 'failed').length,
      needsAttention: report.filter((r) => r.status === 'needs_attention').length,
      partial: report.filter((r) => r.status === 'partial').length,
      totalSkus: allEntries.length,
      validSkus: validCount,
      unavailableSkus: unavailable,
      missingFields: summary,
      xml: { generated: xmlInfo.generated, valid: xmlInfo.valid, draft: xmlInfo.draft, entries: xmlInfo.productCount, errors: xmlInfo.errors },
      report,
      feed: {
        provisional: true,
        structure: { root: xmlOpts.root, item: xmlOpts.item },
        note: `PROVISIONAL feed structure: Fruugo's public pages document the field names but I could not read the XML wrapper elements, so <${xmlOpts.root}><${xmlOpts.item}> comes from the project brief. Compare with Fruugo's example files before submitting.`
      },
      notice: 'The feed file was generated locally and its structure is provisional. This does not mean Fruugo has accepted or listed any product; feed acceptance is a separate step with Fruugo.'
    };
    const xmlOk = stage(job, 'xml').status === 'completed';
    setStage(job, 'done', 'completed', xmlOk ? 'Feed ready to download' : 'Finished without a feed - see the report');
    job.percent = 100;
    job.status = 'completed';
    void failedProducts;
  } catch (err) {
    const msg = err.alreadyFriendly ? err.message : failFrom(err);
    setStage(job, currentStage, 'failed', msg);
    job.error = msg;
    job.status = 'failed';
    job.result = job.result || {
      totalSelected: products.length, processed: 0, failed: report.length, needsAttention: 0, partial: 0, totalSkus: 0, validSkus: 0,
      unavailableSkus: 0, missingFields: [], xml: { generated: false, valid: false, draft: false, entries: 0, errors: [] }, report,
      notice: 'Processing stopped before a feed could be generated.'
    };
  }
}

module.exports = { STAGES, createJob, runJob };
