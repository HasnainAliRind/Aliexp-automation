'use strict';
const path = require('path');
const crypto = require('crypto');
const { loadEnv, getConfig, publicConfig } = require('./src/config');
loadEnv();

const express = require('express');
const { createClient, createTokenStore, AliExpressError } = require('./src/aliexpress');
const { createJob, runJob } = require('./src/pipeline');

const config = getConfig();
const tokens = createTokenStore(config);
const client = createClient({ config, tokens });

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '200kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const jobs = new Map();
const oauthStates = new Map(); // state -> expiry
let activeJob = null;

function numOr(v, d) {
  if (v === undefined || v === null || String(v).trim() === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

function sendError(res, err) {
  if (err instanceof AliExpressError) {
    const status = err.kind === 'config' ? 503 : err.kind === 'rate_limit' ? 429 : err.kind === 'auth' || err.kind === 'permission' ? 401 : 502;
    return res.status(status).json({ error: err.message, kind: err.kind });
  }
  console.error('[server] unexpected error:', err && err.message);
  return res.status(500).json({ error: 'Unexpected server error. See the server log.' });
}

app.get('/api/config', (req, res) => {
  res.json({ ...publicConfig(config), aliexpress: { configured: client.isConfigured(), ...tokens.status(), callbackConfigured: Boolean(config.ali.callbackUrl) } });
});

/* ---------------- OAuth ---------------- */
app.get('/auth/aliexpress', (req, res) => {
  try {
    const state = crypto.randomBytes(16).toString('hex');
    oauthStates.set(state, Date.now() + 10 * 60 * 1000);
    res.redirect(client.buildAuthorizeUrl(state));
  } catch (e) { sendError(res, e); }
});

app.get('/auth/callback', async (req, res) => {
  const { code, state } = req.query;
  const exp = oauthStates.get(String(state));
  oauthStates.delete(String(state));
  if (!exp || exp < Date.now()) return res.status(400).send('Invalid or expired OAuth state. Start again from the app.');
  try {
    await client.exchangeCode(String(code || ''));
    res.redirect('/?connected=1');
  } catch (e) {
    console.warn('[oauth] token exchange failed:', e.kind);
    res.status(502).send(`AliExpress authorization failed: ${String(e.message).replace(/[<>&]/g, '')}`);
  }
});

/* ---------------- Search ---------------- */
app.post('/api/search', async (req, res) => {
  const b = req.body || {};
  const keyword = String(b.keyword || '').trim();
  if (!keyword) return res.status(400).json({ error: 'Enter a search keyword.' });
  if (keyword.length > 200) return res.status(400).json({ error: 'Keyword is too long.' });
  const pageIndex = Math.max(1, Math.floor(numOr(b.pageIndex, 1)) || 1);
  const pageSize = Math.min(50, Math.max(1, Math.floor(numOr(b.pageSize, 20)) || 20));
  const minSalePrice = numOr(b.minSalePrice, undefined);
  const maxSalePrice = numOr(b.maxSalePrice, undefined);
  if (Number.isNaN(minSalePrice) || Number.isNaN(maxSalePrice)) return res.status(400).json({ error: 'Price filters must be numbers.' });
  try {
    const out = await client.searchProducts({
      keyword, pageIndex, pageSize,
      countryCode: config.target.country,
      currency: config.target.currency,
      local: config.search.local,
      // sortBy values are not verified; pass through only a sanitized optional string.
      sortBy: typeof b.sortBy === 'string' && /^[\w,.-]{1,40}$/.test(b.sortBy) ? b.sortBy : undefined,
      minSalePrice, maxSalePrice,
      shipFromCountry: b.shipFromCountry ? String(b.shipFromCountry).toUpperCase().slice(0, 2) : undefined
    });
    res.json({ ...out, pageIndex, pageSize });
  } catch (e) { sendError(res, e); }
});

/* ---------------- Processing ---------------- */
app.post('/api/process', (req, res) => {
  const b = req.body || {};
  const list = Array.isArray(b.products) ? b.products : [];
  const seen = new Set();
  const products = [];
  for (const p of list) {
    const id = String((p && p.productId) || '').trim();
    if (!/^\d{5,25}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const url = String((p && p.url) || '');
    products.push({ productId: id, title: String((p && p.title) || '').slice(0, 300), url: /^https?:\/\/[^\s]{1,500}$/i.test(url) ? url : undefined });
  }
  if (!products.length) return res.status(400).json({ error: 'Select at least one product.' });
  if (products.length > config.maxSelect) return res.status(400).json({ error: `Select at most ${config.maxSelect} products.` });
  const markupPercent = numOr(b.markupPercent, config.pricing.markupPercent);
  const shippingBuffer = numOr(b.shippingBuffer, config.pricing.shippingBuffer);
  if (!Number.isFinite(markupPercent) || markupPercent < 0 || markupPercent > 1000) return res.status(400).json({ error: 'Markup must be between 0 and 1000 percent.' });
  if (!Number.isFinite(shippingBuffer) || shippingBuffer < 0) return res.status(400).json({ error: 'Shipping buffer must be 0 or more.' });
  if (activeJob && activeJob.status === 'running') return res.status(409).json({ error: 'A job is already running. Wait for it to finish.', jobId: activeJob.id });

  const job = createJob(crypto.randomBytes(6).toString('hex'), { products, markupPercent, shippingBuffer, includeIncomplete: Boolean(b.includeIncomplete) });
  jobs.set(job.id, job);
  activeJob = job;
  while (jobs.size > 20) jobs.delete(jobs.keys().next().value);
  runJob(job, { client, config }).catch((e) => { console.error('[job] crashed:', e && e.message); job.status = 'failed'; job.error = 'Job crashed unexpectedly.'; });
  res.status(202).json({ jobId: job.id });
});

function publicJob(job) {
  return { id: job.id, status: job.status, percent: job.percent, stages: job.stages, log: job.log.slice(-40), error: job.error, result: job.result, hasXml: Boolean(job.xml), hasCsv: Boolean(job.csv) };
}

app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found (the server may have restarted).' });
  res.json(publicJob(job));
});

app.get('/api/jobs/:id/xml', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || !job.xml) return res.status(404).json({ error: 'No XML available for this job.' });
  res.type('application/xml; charset=utf-8').send(job.xml);
});

app.get('/api/jobs/:id/download', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || !job.xml) return res.status(404).json({ error: 'No XML available for this job.' });
  res.set('Content-Disposition', `attachment; filename="fruugo-feed-${job.id}.xml"`);
  res.type('application/xml; charset=utf-8').send(job.xml);
});

app.get('/api/jobs/:id/download.csv', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || !job.csv) return res.status(404).json({ error: 'No CSV available for this job.' });
  res.set('Content-Disposition', `attachment; filename="fruugo-feed-${job.id}.csv"`);
  res.type('text/csv; charset=utf-8').send(job.csv);
});

app.get('/api/jobs/:id/report', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || !job.result) return res.status(404).json({ error: 'No report available.' });
  res.set('Content-Disposition', `attachment; filename="report-${job.id}.json"`);
  res.json(job.result);
});

// Optional public feed URL: latest feed written to data/ (needs persistent storage + public hosting).
app.get('/feed.xml', (req, res) => {
  const f = path.join(config.dataDir, 'latest-feed.xml');
  res.type('application/xml; charset=utf-8').sendFile(f, (err) => { if (err && !res.headersSent) res.status(404).json({ error: 'No feed generated yet.' }); });
});

const port = config.port;
app.listen(port, '0.0.0.0', () => {
  console.log(`AliExpress to Fruugo V1 listening on 0.0.0.0:${port}`);
  if (!client.isConfigured()) console.log('AliExpress credentials not set - set AE_APP_KEY and AE_APP_SECRET.');
});

module.exports = app;
