'use strict';
/**
 * MOCKED unit and pipeline tests. They need no AliExpress or Fruugo credentials and
 * never touch the network. They prove our code handles the *assumed* response shapes
 * correctly; they do NOT prove the live AliExpress API behaves that way.
 * Live checks live in tests/live.test.js (skipped unless credentials are set).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { sign, buildSignString, signParams } = require('../src/signature');
const pricing = require('../src/pricing');
const norm = require('../src/normalizer');
const { escapeXml, generateXml, validateXml } = require('../src/xmlGenerator');
const { validateEntry, gtinCheckDigitValid } = require('../src/validator');
const { buildFeedEntries, validateEntries } = require('../src/fruugo');
const ali = require('../src/aliexpress');
const { getConfig } = require('../src/config');
const { createJob, runJob } = require('../src/pipeline');
const { mockProductGet, mockNoSku, mockUsdProduct, mockSearchBody } = require('./fixtures');

const cfgFor = (extra = {}) => {
  const c = getConfig({ TARGET_CURRENCY: 'GBP', TARGET_COUNTRY: 'GB', AE_APP_KEY: 'k', AE_APP_SECRET: 'secret-value', AE_ACCESS_TOKEN: 'token-value-123', ...extra });
  c.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-fruugo-'));
  c.ali.minIntervalMs = 0;
  return c;
};

/* ----------------------------- signature ----------------------------- */
test('signature: matches independently computed HMAC-SHA256 (business call)', () => {
  const p = { app_key: '12345', method: 'aliexpress.ds.text.search', session: 'tok', timestamp: '1700000000000', sign_method: 'sha256', keyWord: 'phone' };
  assert.equal(buildSignString(p), 'app_key12345keyWordphonemethodaliexpress.ds.text.searchsessiontoksign_methodsha256timestamp1700000000000');
  assert.equal(sign(p, 'secret'), '7C8762960A3E05ADCAA2B77AAA61529D05604C320F6924BA02C65C75964421B1');
});
test('signature: system endpoint prepends the API path', () => {
  const p = { app_key: '12345', code: 'abc', timestamp: '1700000000000', sign_method: 'sha256' };
  assert.equal(sign(p, 'secret', { apiPath: '/auth/token/create' }), '641622EF5F49E5DEBC7D23DC926B346026EE3608A4A9FB476E25D7EAD60025E7');
});
test('signature: ignores sign key and empty values, ASCII order (uppercase before lowercase)', () => {
  const a = sign({ b: '2', A: '1', c: '', d: undefined, sign: 'zzz' }, 's');
  const b = sign({ A: '1', b: '2' }, 's');
  assert.equal(a, b);
  assert.equal(buildSignString({ b: '2', A: '1' }), 'A1b2');
  assert.match(a, /^[0-9A-F]{64}$/);
});
test('signature: requires a secret and signParams adds sign', () => {
  assert.throws(() => sign({ a: '1' }, ''), /APP_SECRET/);
  assert.ok(signParams({ a: '1', e: '' }, 'x').sign);
  assert.equal('e' in signParams({ a: '1', e: '' }, 'x'), false);
});

/* ------------------------------ pricing ------------------------------ */
test('pricing: brief example 10 + 2 buffer, 40% markup = 16.80', () => {
  assert.equal(pricing.computePrice(10, { shippingBuffer: 2, markupPercent: 40, decimals: 2 }), 16.8);
  assert.equal(pricing.formatPrice(16.8, 2), '16.80');
});
test('pricing: precision, zero markup, bad input', () => {
  assert.equal(pricing.computePrice(1.005, { shippingBuffer: 0, markupPercent: 0, decimals: 2 }), 1.01);
  assert.equal(pricing.computePrice(3.33, { shippingBuffer: 1, markupPercent: 10, decimals: 0 }), 5);
  assert.throws(() => pricing.computePrice(0, { shippingBuffer: 2, markupPercent: 40 }), /positive/);
  assert.throws(() => pricing.computePrice(5, { shippingBuffer: -1, markupPercent: 40 }), /buffer/);
  assert.throws(() => pricing.computePrice(5, { shippingBuffer: 1, markupPercent: -5 }), /Markup/);
});
test('pricing: parsePrice and currency guard', () => {
  assert.equal(pricing.parsePrice('12.34'), 12.34);
  assert.equal(pricing.parsePrice('1,234.56'), 1234.56);
  assert.equal(pricing.parsePrice('12,34'), 12.34);
  assert.equal(pricing.parsePrice('abc'), null);
  assert.equal(pricing.parsePrice('0'), null);
  assert.throws(() => pricing.assertSameCurrency('USD', 'GBP'), /Currency mismatch/);
  assert.doesNotThrow(() => pricing.assertSameCurrency('gbp', 'GBP'));
});

/* ---------------------------- normalization --------------------------- */
test('normalizer: title cleaning', () => {
  const t = norm.cleanTitle(mockProductGet.ae_item_base_info_dto.subject);
  assert.ok(!/hot sale|free shipping|2024|new/i.test(t), t);
  assert.ok(t.includes('&'), 'entities decoded: ' + t);
  assert.ok(t.length <= 80);
  assert.ok(!/HOT|SALE/.test(t));
  assert.equal((t.match(/Headphones/g) || []).length <= 2, true);
  assert.equal(norm.cleanTitle('x'.repeat(10) + ' ' + 'word '.repeat(40)).length <= 80, true);
});
test('normalizer: description strips scripts, urls, emails, phones, promo lines', () => {
  const d = norm.buildDescription({ detailHtml: mockProductGet.ae_item_base_info_dto.detail, title: 'T', properties: norm.extractProperties(mockProductGet.ae_item_properties) });
  assert.ok(!/<|alert|https?:|@|\+86|whatsapp|free shipping/i.test(d.text), d.text);
  assert.match(d.text, /Lightweight over-ear headphones/);
  assert.match(d.text, /Battery Life: 20 hours/);
  assert.match(d.text, /Bluetooth 5\.0 pairing with phones & tablets/);
  assert.ok(!/visit|call now|email/i.test(d.text), 'contact lines dropped whole: ' + d.text);
  assert.equal(d.usedAttributes, true);
});
test('normalizer: description never invents specs when source is empty', () => {
  const d = norm.buildDescription({ detailHtml: '', title: 'Simple Desk Lamp', properties: [] });
  assert.equal(d.text, 'Simple Desk Lamp.');
});
test('normalizer: images - https preferred, invalid dropped, deduped, max 5', () => {
  const r = norm.extractImages(mockProductGet.ae_multimedia_info_dto);
  assert.equal(r.images.length, 5);
  assert.ok(r.images.every((u) => u.startsWith('https://')));
  assert.equal(new Set(r.images).size, 5);
  assert.equal(r.invalid.length, 3); // "not a url" splits on whitespace into 3 invalid fragments
});
test('normalizer: brand "None" is not treated as a brand', () => {
  const p = norm.normalizeProduct(mockProductGet);
  assert.equal(p.brand, '');
  assert.ok(!/Brand Name/.test(p.description), 'junk brand not echoed in description');
  assert.match(p.brandNote, /not a real brand/);
  assert.equal(norm.findBrand([{ name: 'Brand Name', value: 'Acme' }]).brand, 'Acme');
});

/* ----------------------------- SKU variants --------------------------- */
test('variants: extraction of ids, colour, size, price, stock', () => {
  const v = norm.extractVariants(mockProductGet.ae_item_sku_info_dtos, { productId: '1', productCurrency: 'GBP' });
  assert.equal(v.length, 3);
  assert.equal(v[0].skuId, '12000030001');
  assert.equal(v[0].color, 'Black');
  assert.equal(v[0].size, 'Large');
  assert.equal(v[0].cost, 10);
  assert.equal(v[0].listCost, 12);
  assert.equal(v[0].stock, 20);
  assert.equal(v[1].stock, 0);
  assert.equal(v[1].available, false);
  assert.equal(v[2].cost, null); // unparseable price is not guessed
});
test('variants: no SKU list yields one stable product-level SKU; sku_attr parsing', () => {
  const p = norm.normalizeProduct(mockNoSku);
  assert.equal(p.syntheticSku, true);
  assert.equal(p.variants.length, 1);
  assert.equal(p.variants[0].skuId, 'AE-1005009999999');
  assert.deepEqual(norm.parseSkuAttr('14:771#Red;5:361386#XL').map((x) => x.name), ['Red', 'XL']);
  assert.deepEqual(norm.extractVariants([], {}), []);
  assert.deepEqual(norm.extractVariants(undefined, {}), []);
});
test('variants: duplicate sku ids stay unique', () => {
  const v = norm.extractVariants([{ sku_id: '1', offer_sale_price: '1' }, { sku_id: '1', offer_sale_price: '1' }], { productId: 'P' });
  assert.notEqual(v[0].skuId, v[1].skuId);
});

/* ------------------------------ XML ----------------------------------- */
test('xml: escaping', () => {
  assert.equal(escapeXml(`a & b < c > d "e" 'f'`), 'a &amp; b &lt; c &gt; d &quot;e&quot; &apos;f&apos;');
  assert.equal(escapeXml('ok\u0000\u0008text￾'), 'oktext');
  assert.equal(escapeXml('emoji \u{1F600} fine'), 'emoji \u{1F600} fine');
});
test('xml: generation, escaping inside values and validation', () => {
  const xml = generateXml([{ ProductId: 'AE-1', SkuId: 'AE-1-1', Title: 'Tom & Jerry <Mug>', Description: 'x', NormalPriceWithoutVAT: '16.80', VATRate: '0', Imageurl1: 'https://a/b?c=1&d=2', EAN: '' }]);
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<Products>'));
  assert.match(xml, /<Title>Tom &amp; Jerry &lt;Mug&gt;<\/Title>/);
  assert.match(xml, /<Imageurl1>https:\/\/a\/b\?c=1&amp;d=2<\/Imageurl1>/);
  assert.ok(!xml.includes('<EAN>'), 'empty fields are omitted');
  assert.deepEqual(validateXml(xml), { valid: true, errors: [], productCount: 1 });
});
test('xml: validator rejects malformed, unescaped and duplicate content', () => {
  assert.equal(validateXml('').valid, false);
  assert.equal(validateXml('<?xml version="1.0" encoding="UTF-8"?><Products><Product></Products>').valid, false);
  assert.equal(validateXml('<?xml version="1.0" encoding="UTF-8"?><Products><Product><ProductId>a & b</ProductId><SkuId>1</SkuId></Product></Products>').valid, false);
  const dup = '<?xml version="1.0" encoding="UTF-8"?>\n<Products><Product><ProductId>a</ProductId><SkuId>1</SkuId></Product><Product><ProductId>a</ProductId><SkuId>1</SkuId></Product></Products>\n';
  assert.match(validateXml(dup).errors[0], /Duplicate/);
});

/* --------------------------- required fields -------------------------- */
const goodEntry = () => ({
  ProductId: 'AE-1', SkuId: 'AE-1-1', EAN: '4006381333931', Brand: 'Acme', Category: 'Home & Garden > Lighting', Title: 'Lamp', Description: 'A lamp. '.repeat(25), DescriptionWords: 50,
  Imageurl1: 'https://x/y.jpg', StockStatus: 'INSTOCK', StockQuantity: 3, NormalPriceWithoutVAT: '16.80', VATRate: '0'
});
test('validator: complete entry passes; gaps are reported, not invented', () => {
  assert.equal(validateEntry(goodEntry()).ok, true);
  const bad = validateEntry({ ...goodEntry(), EAN: '', Brand: '', Category: '', Imageurl1: undefined, NormalPriceWithoutVAT: undefined });
  assert.equal(bad.ok, false);
  const fields = bad.problems.filter((p) => p.severity === 'blocking').map((p) => p.field);
  for (const f of ['EAN', 'Brand', 'Category', 'Imageurl1', 'NormalPriceWithoutVAT']) assert.ok(fields.includes(f), f);
});
test('validator: GTIN checks and EXCEP warning', () => {
  assert.equal(gtinCheckDigitValid('4006381333931'), true);
  assert.equal(gtinCheckDigitValid('4006381333932'), false);
  assert.equal(validateEntry({ ...goodEntry(), EAN: '4006381333932' }).ok, false);
  assert.equal(validateEntry({ ...goodEntry(), EAN: '123' }).ok, false);
  const ex = validateEntry({ ...goodEntry(), EAN: 'EXCEP' });
  assert.equal(ex.ok, true);
  assert.ok(ex.problems.some((p) => p.field === 'EAN' && p.severity === 'warning'));
  assert.equal(validateEntry({ ...goodEntry(), StockStatus: 'MAYBE' }).ok, false);
  assert.equal(validateEntry({ ...goodEntry(), VATRate: '20%' }).ok, false);
});
test('feed: EAN is never auto-set to EXCEP unless confirmed; brand/category never invented', () => {
  const rules = { markupPercent: 40, shippingBuffer: 2, decimals: 2 };
  const p = norm.normalizeProduct(mockProductGet);
  const def = buildFeedEntries(p, rules, cfgFor());
  assert.ok(def.entries.every((e) => e.fields.EAN === ''));
  assert.ok(def.entries.every((e) => e.fields.Brand === '' && e.fields.Category === ''));
  const conf = buildFeedEntries(p, rules, cfgFor({ FRUUGO_EAN_EXEMPTION_CONFIRMED: 'true', FRUUGO_DEFAULT_CATEGORY: 'Electronics > Audio', FRUUGO_DEFAULT_BRAND: 'MyBrand' }));
  assert.ok(conf.entries.every((e) => e.fields.EAN === 'EXCEP' && e.fields.Brand === 'MyBrand'));
});
test('feed: prices, stock, unavailable SKUs kept as OUTOFSTOCK, bad price flagged', () => {
  const rules = { markupPercent: 40, shippingBuffer: 2, decimals: 2 };
  const cfg = cfgFor({ FRUUGO_EAN_EXEMPTION_CONFIRMED: 'true', FRUUGO_DEFAULT_CATEGORY: 'Electronics > Audio', FRUUGO_DEFAULT_BRAND: 'MyBrand' });
  const { entries, unavailableVariants } = buildFeedEntries(norm.normalizeProduct(mockProductGet), rules, cfg);
  validateEntries(entries);
  assert.equal(entries.length, 3);
  assert.equal(entries[0].fields.NormalPriceWithoutVAT, '16.80');
  assert.equal(entries[0].fields.StockStatus, 'INSTOCK');
  assert.equal(entries[0].fields.SkuId, 'AE-1005006123456-12000030001');
  assert.equal(entries[0].fields.PackageWeight, undefined, 'weight unit unverified: off by default');
  assert.equal(entries[1].fields.StockStatus, 'OUTOFSTOCK');
  assert.equal(entries[1].fields.NormalPriceWithoutVAT, '18.90'); // (11.5+2)*1.4
  assert.equal(unavailableVariants, 1);
  assert.equal(entries[2].ok, false);
  assert.ok(entries[2].problems.some((p) => p.field === 'NormalPriceWithoutVAT'));
  assert.equal(entries[0].ok, true);
});
test('feed: currency mismatch is blocked, never silently converted', () => {
  const rules = { markupPercent: 40, shippingBuffer: 2, decimals: 2 };
  const { entries } = buildFeedEntries(norm.normalizeProduct(mockUsdProduct), rules, cfgFor());
  validateEntries(entries);
  assert.equal(entries[0].fields.NormalPriceWithoutVAT, undefined);
  assert.match(entries[0].problems.find((p) => p.field === 'NormalPriceWithoutVAT').message, /Currency mismatch/);
});

/* ------------------------- AliExpress client (mock fetch) -------------- */
const quietLogger = { log() {}, warn() {} };
const mkClient = (responses, cfg = cfgFor()) => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, body: Object.fromEntries(new URLSearchParams(opts.body)), headers: opts.headers });
    const r = responses.shift();
    if (r instanceof Error) throw r;
    return { status: r.status || 200, text: async () => JSON.stringify(r.json) };
  };
  const tokens = ali.createTokenStore(cfg, { file: path.join(cfg.dataDir, 't.json') });
  return { client: ali.createClient({ config: cfg, tokens, fetchImpl, logger: quietLogger, sleep: async () => {} }), calls, cfg, tokens };
};

test('client: signed POST form request with documented common params', async () => {
  const { client, calls, cfg } = mkClient([{ json: { aliexpress_ds_text_search_response: mockSearchBody } }]);
  const out = await client.searchProducts({ keyword: 'phone', pageSize: 20, pageIndex: 1, countryCode: 'GB', currency: 'GBP', local: 'en_GB' });
  const c = calls[0];
  assert.equal(c.url, 'https://api-sg.aliexpress.com/sync');
  assert.equal(c.headers['Content-Type'], 'application/x-www-form-urlencoded;charset=utf-8');
  assert.equal(c.body.method, 'aliexpress.ds.text.search');
  assert.equal(c.body.app_key, 'k');
  assert.equal(c.body.session, 'token-value-123');
  assert.equal(c.body.sign_method, 'sha256');
  assert.equal(c.body.keyWord, 'phone');
  assert.equal('minSalePrice' in c.body, false); // undefined params are not sent
  const { sign: s, ...rest } = c.body;
  assert.equal(s, sign(rest, cfg.ali.appSecret));
  assert.equal(out.items.length, 2);
  assert.equal(out.items[0].image, 'https://ae01.alicdn.com/kf/a1.jpg');
  assert.equal(out.items[1].price, '7.20');
  assert.equal(c.body.local, 'en_GB');
});
test('client: parses product.get and sends required parameters', async () => {
  const { client, calls } = mkClient([{ json: { aliexpress_ds_product_get_response: { rsp_code: '200', result: mockProductGet } } }]);
  const r = await client.getProduct('1005006123456', { shipToCountry: 'GB', targetCurrency: 'GBP', targetLanguage: 'EN' });
  assert.equal(r.ae_item_base_info_dto.product_id, 1005006123456);
  assert.deepEqual([calls[0].body.product_id, calls[0].body.ship_to_country, calls[0].body.target_currency, calls[0].body.target_language], ['1005006123456', 'GB', 'GBP', 'EN']);
});
test('client: error classification (signature, permission, rate limit, auth, config)', async () => {
  const run = async (resp, cfg) => {
    const { client } = mkClient(resp, cfg);
    try { await client.getProduct('1', {}); return null; } catch (e) { return e; }
  };
  assert.equal((await run([{ json: { error_response: { code: 'IncompleteSignature', msg: 'The request signature does not conform' } } }])).kind, 'signature');
  assert.equal((await run([{ json: { error_response: { code: 'InsufficientPermission', msg: 'App does not have permission' } } }])).kind, 'permission');
  assert.equal((await run([{ json: { error_response: { code: 'ApiCallLimit', msg: 'rate limit' } } }, { json: { error_response: { code: 'ApiCallLimit', msg: 'rate limit' } } }, { json: { error_response: { code: 'ApiCallLimit', msg: 'rate limit' } } }])).kind, 'rate_limit');
  assert.equal((await run([{ json: { error_response: { code: 'IllegalAccessToken', msg: 'invalid access token' } } }])).kind, 'auth');
  assert.equal((await run([], cfgFor({ AE_APP_SECRET: '' }))).kind, 'config');
});
test('client: retries rate limits then succeeds; maps timeout/network; HTTP 429', async () => {
  const ok = { json: { aliexpress_ds_product_get_response: { result: mockNoSku } } };
  const { client, calls } = mkClient([{ json: { error_response: { code: 'ApiCallLimit', msg: 'flow control' } } }, ok]);
  await client.getProduct('1', {});
  assert.equal(calls.length, 2);
  const te = Object.assign(new Error('t'), { name: 'TimeoutError' });
  const t = mkClient([te, te, te]);
  await assert.rejects(() => t.client.getProduct('1', {}), (e) => e.kind === 'timeout');
  const h = mkClient([{ status: 429, json: {} }, { status: 429, json: {} }, { status: 429, json: {} }]);
  await assert.rejects(() => h.client.getProduct('1', {}), (e) => e.kind === 'rate_limit');
});
test('client: expired token triggers refresh then retries once', async () => {
  const cfg = cfgFor({ AE_REFRESH_TOKEN: 'refresh-value-456' });
  const { client, calls } = mkClient([
    { json: { error_response: { code: 'IllegalAccessToken', msg: 'access token expired' } } },
    { json: { access_token: 'new-access-token', refresh_token: 'new-refresh', expires_in: 3600 } },
    { json: { aliexpress_ds_product_get_response: { result: mockNoSku } } }
  ], cfg);
  await client.getProduct('1', {});
  assert.equal(calls[1].url, 'https://api-sg.aliexpress.com/rest/auth/token/refresh');
  assert.equal(calls[1].body.refresh_token, 'refresh-value-456');
  assert.equal(calls[2].body.session, 'new-access-token');
  // refresh request signed with API path prefix
  const { sign: s, ...rest } = calls[1].body;
  assert.equal(s, sign(rest, cfg.ali.appSecret, { apiPath: '/auth/token/refresh' }));
});
test('client: secrets never appear in error messages', async () => {
  const { client } = mkClient([{ json: { error_response: { code: 'X', msg: 'bad token token-value-123 and secret-value' } } }]);
  try { await client.getProduct('1', {}); assert.fail('should throw'); } catch (e) {
    assert.ok(!e.message.includes('token-value-123') && !e.message.includes('secret-value'), e.message);
  }
});
test('client: search parser tolerates unknown shapes', () => {
  assert.deepEqual(ali.parseSearchResponse({ foo: 1 }).items, []);
  assert.equal(ali.parseSearchResponse({ a: { b: [{ productId: 5, subject: 'S' }] } }).items[0].productId, '5');
});

/* ------------------------------ pipeline ------------------------------ */
function fakeClient(map, { fatalOn } = {}) {
  const tokens = { status: () => ({ connected: true, canRefresh: false }) };
  return {
    isConfigured: () => true,
    tokens,
    async getProduct(id) {
      if (fatalOn === id) throw new ali.AliExpressError('Token invalid', { kind: 'auth' });
      if (!(id in map)) throw new ali.AliExpressError('No product data', { kind: 'api' });
      return map[id];
    }
  };
}

test('pipeline: partial failure keeps successful products; stages reflect real work', async () => {
  const cfg = cfgFor({ FRUUGO_EAN_EXEMPTION_CONFIRMED: 'true', FRUUGO_DEFAULT_CATEGORY: 'Electronics > Audio', FRUUGO_DEFAULT_BRAND: 'MyBrand' });
  const job = createJob('t1', { products: [{ productId: '1005006123456', title: 'H' }, { productId: '1005000000001', title: 'Missing' }, { productId: '1005009999999', title: 'Lamp' }], markupPercent: 40, shippingBuffer: 2, includeIncomplete: false });
  const client = fakeClient({ 1005006123456: mockProductGet, 1005009999999: mockNoSku });
  await runJob(job, { client, config: cfg });
  assert.equal(job.status, 'completed');
  assert.equal(job.percent, 100);
  assert.ok(job.stages.every((s) => s.status === 'completed'), JSON.stringify(job.stages.map((s) => [s.key, s.status])));
  const r = job.result;
  assert.equal(r.totalSelected, 3);
  assert.equal(r.failed, 1);
  assert.equal(r.totalSkus, 4);
  assert.equal(r.validSkus, 2); // two good SKUs of the headphones; bad-price SKU and price-less lamp are flagged
  assert.equal(r.xml.valid, true);
  assert.equal(r.xml.entries, 2);
  assert.ok(job.xml.includes('<SkuId>AE-1005006123456-12000030001</SkuId>'));
  assert.ok(!job.xml.includes('1005009999999'), 'lamp has no price and must not be written as a complete entry');
  assert.ok(fs.existsSync(path.join(cfg.dataDir, 'latest-feed.xml')));
  assert.match(r.notice, /does not mean Fruugo has accepted/);
});
test('pipeline: default config (no EAN/brand/category) yields no feed but a full report', async () => {
  const cfg = cfgFor();
  const job = createJob('t2', { products: [{ productId: '1005006123456' }], markupPercent: 40, shippingBuffer: 2, includeIncomplete: false });
  await runJob(job, { client: fakeClient({ 1005006123456: mockProductGet }), config: cfg });
  assert.equal(job.status, 'completed');
  assert.equal(job.stages.find((s) => s.key === 'xml').status, 'failed');
  assert.equal(job.xml, undefined);
  assert.equal(job.result.xml.generated, false);
  assert.ok(job.result.missingFields.some((m) => m.field === 'EAN'));
  assert.ok(job.result.missingFields.some((m) => m.field === 'Category'));
  assert.equal(job.result.needsAttention, 1);
});
test('pipeline: includeIncomplete produces a valid but DRAFT-flagged feed', async () => {
  const cfg = cfgFor();
  const job = createJob('t3', { products: [{ productId: '1005006123456' }], markupPercent: 40, shippingBuffer: 2, includeIncomplete: true });
  await runJob(job, { client: fakeClient({ 1005006123456: mockProductGet }), config: cfg });
  assert.equal(job.result.xml.draft, true);
  assert.equal(job.result.xml.valid, true);
  assert.ok(!job.xml.includes('<EAN>'));
});
test('pipeline: fatal auth error stops fetching remaining products and fails the job clearly', async () => {
  const cfg = cfgFor();
  const job = createJob('t4', { products: [{ productId: '1005000000001' }, { productId: '1005000000002' }], markupPercent: 40, shippingBuffer: 2 });
  await runJob(job, { client: fakeClient({}, { fatalOn: '1005000000001' }), config: cfg });
  assert.equal(job.status, 'failed');
  assert.equal(job.stages.find((s) => s.key === 'fetch').status, 'failed');
  assert.equal(job.stages.find((s) => s.key === 'variants').status, 'pending');
  assert.match(job.error, /Token invalid/);
});
test('pipeline: invalid pricing rules fail at stage 1 without calling AliExpress', async () => {
  const job = createJob('t5', { products: [{ productId: '1005000000001' }], markupPercent: -1, shippingBuffer: 2 });
  await runJob(job, { client: fakeClient({}), config: cfgFor() });
  assert.equal(job.status, 'failed');
  assert.equal(job.stages[0].status, 'failed');
});

/* ------------------------------- config ------------------------------- */
test('config: public config exposes no secrets', () => {
  const { publicConfig } = require('../src/config');
  const json = JSON.stringify(publicConfig(cfgFor()));
  assert.ok(!/secret-value|token-value|app_?key/i.test(json));
  assert.equal(JSON.stringify(mockSearchBody).length > 0, true);
});

/* ===================== audit round: corrections ===================== */
test('config: AE_* is primary, ALIEXPRESS_* is a legacy alias', () => {
  assert.equal(getConfig({ AE_APP_KEY: 'new', ALIEXPRESS_APP_KEY: 'old' }).ali.appKey, 'new');
  assert.equal(getConfig({ ALIEXPRESS_APP_KEY: 'old' }).ali.appKey, 'old');
  const c = getConfig({ AE_APP_KEY: 'a', AE_APP_SECRET: 'b', AE_ACCESS_TOKEN: 'c', AE_REFRESH_TOKEN: 'd' });
  assert.deepEqual([c.ali.appKey, c.ali.appSecret, c.ali.accessToken, c.ali.refreshToken], ['a', 'b', 'c', 'd']);
  assert.deepEqual(c.ali.tokenCreateUrls, ['https://api-sg.aliexpress.com/rest/auth/token/create', 'https://api-sg.aliexpress.com/auth/token/create']);
  assert.equal(c.ali.tokenParam, 'session');
  assert.equal(c.ali.refreshMarginMs, 30 * 60 * 1000);
});
test('search parser: corroborated response shape, all requested fields', () => {
  const r = ali.parseSearchResponse(mockSearchBody);
  assert.equal(r.viaKnownPath, true);
  assert.equal(r.totalCount, 2);
  const a = r.items[0];
  assert.deepEqual([a.productId, a.title, a.price, a.originalPrice, a.currency, a.rating, a.orders, a.url],
    ['1005006123456', 'Headphones', '10.00', '14.00', 'GBP', '96.0', '500+', 'https://www.aliexpress.com/item/1005006123456.html']);
  assert.equal(a.image, 'https://ae01.alicdn.com/kf/a1.jpg');
  assert.equal(r.items[1].originalPrice, null);
  assert.equal(r.items[1].currency, null);
  assert.equal(ali.parseSearchResponse({ data: { products: { selection_search_product: { itemId: 9, title: 'X' } } } }).items.length, 1);
  assert.equal(ali.parseSearchResponse({ weird: [{ itemId: 7 }] }).viaKnownPath, false);
});
test('tokens: expiry formats and response parsing', () => {
  const now = 1700000000000;
  assert.equal(ali.toEpochMs(3600, now), now + 3600000); // duration in seconds
  assert.equal(ali.toEpochMs(1700003600, now), 1700003600000); // epoch seconds
  assert.equal(ali.toEpochMs(1700003600000, now), 1700003600000); // epoch ms
  assert.equal(ali.toEpochMs('abc', now), null);
  const t = ali.parseTokenResponse({ access_token: 'a', refresh_token: 'r', expire_time: 1900000000000, refresh_token_valid_time: 1900100000000 });
  assert.deepEqual([t.accessToken, t.refreshToken, t.expireAt, t.refreshExpireAt], ['a', 'r', 1900000000000, 1900100000000]);
  assert.throws(() => ali.parseTokenResponse({ code: 'IllegalRequest', message: 'bad code' }), /bad code/);
});
test('oauth: token create falls back to the alternative endpoint on 404, signed with the API path', async () => {
  const { client, calls, cfg } = mkClient([{ status: 404, json: {} }, { json: { access_token: 'new-tok', refresh_token: 'new-ref', expires_in: 3600 } }]);
  await client.exchangeCode('abc');
  assert.deepEqual(calls.map((c) => c.url), ['https://api-sg.aliexpress.com/rest/auth/token/create', 'https://api-sg.aliexpress.com/auth/token/create']);
  const { sign: sg, ...rest } = calls[1].body;
  assert.equal(sg, sign(rest, cfg.ali.appSecret, { apiPath: '/auth/token/create' }));
  assert.equal(client.tokens.get().accessToken, 'new-tok');
  assert.equal(client.tokens.status().expired, false);
});
test('oauth: other errors do not trigger endpoint fallback', async () => {
  const { client, calls } = mkClient([{ json: { error_response: { code: 'InvalidCode', msg: 'code is invalid' } } }]);
  await assert.rejects(() => client.exchangeCode('abc'));
  assert.equal(calls.length, 1);
});
test('client: token parameter name is configurable (session by default)', async () => {
  const ok = { json: { aliexpress_ds_product_get_response: { result: mockNoSku } } };
  const alt = mkClient([ok], cfgFor({ AE_TOKEN_PARAM: 'access_token' }));
  await alt.client.getProduct('1', {});
  assert.equal(alt.calls[0].body.access_token, 'token-value-123');
  assert.equal('session' in alt.calls[0].body, false);
});
test('client: refreshes proactively inside the 30 minute margin, not before', async () => {
  const ok = { json: { aliexpress_ds_product_get_response: { result: mockNoSku } } };
  const cfg = cfgFor({ AE_REFRESH_TOKEN: 'refresh-value-456' });
  const soon = mkClient([{ json: { access_token: 'fresh', expires_in: 7200 } }, ok], cfg);
  soon.tokens.set({ accessToken: 'old', refreshToken: 'refresh-value-456', expireAt: Date.now() + 10 * 60 * 1000 });
  await soon.client.getProduct('1', {});
  assert.match(soon.calls[0].url, /token\/refresh$/);
  assert.equal(soon.calls[1].body.session, 'fresh');
  const later = mkClient([ok], cfg);
  later.tokens.set({ accessToken: 'still-good', refreshToken: 'refresh-value-456', expireAt: Date.now() + 2 * 3600 * 1000 });
  await later.client.getProduct('1', {});
  assert.equal(later.calls.length, 1);
});
test('client: an expired refresh token asks for re-authorization instead of calling AliExpress', async () => {
  const cfg = cfgFor({ AE_REFRESH_TOKEN: 'refresh-value-456' });
  const m = mkClient([], cfg);
  m.tokens.set({ accessToken: 'old', refreshToken: 'refresh-value-456', expireAt: Date.now() - 1000, refreshExpireAt: Date.now() - 1000 });
  await assert.rejects(() => m.client.getProduct('1', {}), (e) => e.kind === 'auth' && /refresh token has expired/.test(e.message));
  assert.equal(m.calls.length, 0);
});
test('variants: only sku_available_stock counts as stock (ipm_sku_stock is ignored); attributes list kept', () => {
  const v = norm.extractVariants([{ sku_id: '1', offer_sale_price: '2', ipm_sku_stock: 99 }], { productId: 'P' });
  assert.equal(v[0].stock, null);
  assert.equal(v[0].available, null);
  const w = norm.extractVariants(mockProductGet.ae_item_sku_info_dtos, { productId: 'P' });
  assert.deepEqual(w[0].attributes, [{ name: 'Color', value: 'Black' }, { name: 'Size', value: 'Large' }]);
});
test('feed: unknown stock is reported as a missing field, never invented', () => {
  const cfg = cfgFor({ FRUUGO_EAN_EXEMPTION_CONFIRMED: 'true', FRUUGO_DEFAULT_CATEGORY: 'C', FRUUGO_DEFAULT_BRAND: 'B' });
  const raw = { ae_item_base_info_dto: { product_id: 5, subject: 'Thing', currency_code: 'GBP' }, ae_multimedia_info_dto: { image_urls: 'https://x/y.jpg' }, ae_item_sku_info_dtos: [{ sku_id: '1', offer_sale_price: '5', currency_code: 'GBP' }] };
  const { entries } = buildFeedEntries(norm.normalizeProduct(raw), { markupPercent: 40, shippingBuffer: 2, decimals: 2 }, cfg);
  validateEntries(entries);
  assert.equal(entries[0].fields.StockStatus, undefined);
  assert.ok(entries[0].problems.some((p) => p.field === 'StockStatus' && p.severity === 'blocking'));
});
test('normalizer: product URL from search is kept, otherwise derived from the id', () => {
  assert.equal(norm.normalizeProduct(mockNoSku, { productUrl: 'https://www.aliexpress.com/item/1.html' }).productUrl, 'https://www.aliexpress.com/item/1.html');
  const p = norm.normalizeProduct(mockNoSku);
  assert.equal(p.productUrl, 'https://www.aliexpress.com/item/1005009999999.html');
  assert.equal(p.productUrlSource, 'derived');
  assert.equal(p.category, '');
});
test('feed: package weight only with explicit opt-in', () => {
  const rules = { markupPercent: 40, shippingBuffer: 2, decimals: 2 };
  const on = buildFeedEntries(norm.normalizeProduct(mockProductGet), rules, cfgFor({ FEED_INCLUDE_PACKAGE_WEIGHT: 'true' }));
  assert.equal(on.entries[0].fields.PackageWeight, 350);
});
test('feed: VAT-inclusive price option emits NormalPriceWithVAT only', () => {
  const cfg = cfgFor({ FEED_PRICE_INCLUDES_VAT: 'true', FRUUGO_EAN_EXEMPTION_CONFIRMED: 'true', FRUUGO_DEFAULT_CATEGORY: 'C', FRUUGO_DEFAULT_BRAND: 'B' });
  const { entries } = buildFeedEntries(norm.normalizeProduct(mockProductGet), { markupPercent: 40, shippingBuffer: 2, decimals: 2 }, cfg);
  validateEntries(entries);
  assert.equal(entries[0].fields.NormalPriceWithVAT, '16.80');
  assert.equal(entries[0].fields.NormalPriceWithoutVAT, undefined);
  assert.equal(entries[0].ok, true);
  assert.match(generateXml([entries[0].fields]), /<NormalPriceWithVAT>16\.80<\/NormalPriceWithVAT>/);
  assert.equal(validateEntry({ ...goodEntry(), NormalPriceWithVAT: '5.00' }).ok, false); // both price fields -> blocked
  assert.equal(validateEntry({ ...goodEntry(), NormalPriceWithoutVAT: undefined, NormalPriceWithVAT: '5.00' }).ok, true);
});
test('xml: wrapper element names are configurable (provisional structure) and validated with the same names', () => {
  const xml = generateXml([{ ProductId: 'a', SkuId: '1' }], { root: 'Feed', item: 'Item' });
  assert.ok(xml.includes('<Feed>') && xml.includes('<Item>'));
  assert.equal(validateXml(xml, { root: 'Feed', item: 'Item' }).valid, true);
  assert.equal(validateXml(xml).valid, false); // default Products/Product does not match
  assert.throws(() => generateXml([], { root: 'bad name', item: 'x' }), /alphanumeric/);
});
test('csv: same fields as XML, header from used columns, RFC 4180 quoting', () => {
  const { generateCsv } = require('../src/csvGenerator');
  const csv = generateCsv([
    { ProductId: 'AE-1', SkuId: 'AE-1-1', Title: 'Mug, "large"', Description: 'line1\nline2', NormalPriceWithoutVAT: '16.80', Attribute1: 'Material: Steel' },
    { ProductId: 'AE-1', SkuId: 'AE-1-2', Title: 'Mug', NormalPriceWithoutVAT: '17.00' }
  ]);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines[0], 'ProductId,SkuId,Title,Description,NormalPriceWithoutVAT,Attribute1');
  assert.equal(lines[1], 'AE-1,AE-1-1,"Mug, ""large""",line1 line2,16.80,Material: Steel');
  assert.equal(lines[2], 'AE-1,AE-1-2,Mug,,17.00,');
});
test('pipeline: product URL flows into the report, CSV is produced, feed is flagged provisional', async () => {
  const cfg = cfgFor({ FRUUGO_EAN_EXEMPTION_CONFIRMED: 'true', FRUUGO_DEFAULT_CATEGORY: 'Electronics > Audio', FRUUGO_DEFAULT_BRAND: 'MyBrand' });
  const job = createJob('t6', { products: [{ productId: '1005006123456', title: 'H', url: 'https://www.aliexpress.com/item/1005006123456.html' }], markupPercent: 40, shippingBuffer: 2, includeIncomplete: false });
  await runJob(job, { client: fakeClient({ 1005006123456: mockProductGet }), config: cfg });
  assert.equal(job.result.report[0].productUrl, 'https://www.aliexpress.com/item/1005006123456.html');
  assert.ok(job.csv.startsWith('ProductId,SkuId,EAN,Brand,Category,Title'));
  assert.equal(job.result.feed.provisional, true);
  assert.match(job.result.feed.note, /PROVISIONAL/);
});
