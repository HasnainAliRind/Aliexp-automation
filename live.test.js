'use strict';
/**
 * LIVE integration tests. These call the real AliExpress API and are SKIPPED unless
 * AE_APP_KEY, AE_APP_SECRET and AE_ACCESS_TOKEN are set.
 * Run with:  npm run test:live      (optionally LIVE_KEYWORD="phone stand")
 *
 * They are the only tests that can confirm the request parameters and response
 * shapes assumed in src/aliexpress.js. They do not touch Fruugo (V1 has no Fruugo API calls).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadEnv, getConfig } = require('../src/config');
loadEnv();
const { createClient, createTokenStore } = require('../src/aliexpress');
const { normalizeProduct } = require('../src/normalizer');

const cfg = getConfig();
const have = cfg.ali.appKey && cfg.ali.appSecret && cfg.ali.accessToken;
const opts = { skip: have ? false : 'AliExpress credentials not set - live tests skipped' };

const client = createClient({ config: cfg, tokens: createTokenStore(cfg, { file: require('path').join(require('os').tmpdir(), 'ae-live-tokens.json') }) });
let firstId;

test('LIVE aliexpress.ds.text.search returns products', opts, async () => {
  const out = await client.searchProducts({
    keyword: process.env.LIVE_KEYWORD || 'phone stand', pageSize: 5, pageIndex: 1,
    countryCode: cfg.target.country, currency: cfg.target.currency, local: cfg.search.local
  });
  console.log('live search items:', out.items.length, 'sample:', JSON.stringify(out.items[0] || null).slice(0, 300));
  assert.ok(out.items.length > 0, 'no products parsed - the search response shape may differ from the parser assumptions');
  firstId = out.items[0].productId;
});

test('LIVE aliexpress.ds.product.get returns normalizable data', opts, async (t) => {
  if (!firstId) return t.skip('no product id from search');
  const raw = await client.getProduct(firstId, { shipToCountry: cfg.target.country, targetCurrency: cfg.target.currency, targetLanguage: cfg.target.language });
  console.log('live product top-level keys:', Object.keys(raw).join(', '));
  const p = normalizeProduct(raw, { productId: firstId });
  console.log('live normalized:', p.title, '| variants:', p.variants.length, '| images:', p.images.length);
  assert.ok(p.title);
  assert.ok(p.variants.length >= 1);
});
