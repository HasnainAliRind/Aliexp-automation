'use strict';
/**
 * AliExpress Dropshipping API client.
 *
 * Everything that depends on AliExpress request/response details is isolated
 * in this file so it can be corrected without touching the rest of the app.
 *
 * VERIFICATION STATUS. The official AliExpress docs (openservice.aliexpress.com) are rendered by
 * JavaScript and could not be read here. Items below are "corroborated" when several independent
 * third-party implementations agree, and NEVER "live-tested" (no credentials were available).
 *
 *  Corroborated (not official, not live):
 *   - Business calls: POST https://api-sg.aliexpress.com/sync, `method` param, sign_method=sha256,
 *     millisecond timestamp, HMAC-SHA256 uppercase hex over sorted name+value pairs, NO path prefix.
 *   - System calls: https://api-sg.aliexpress.com/rest/auth/token/create and .../refresh,
 *     signed with the API path ("/auth/token/create") prepended to the sign string.
 *   - aliexpress.ds.text.search response:
 *     aliexpress_ds_text_search_response.data.products.selection_search_product[] with
 *     itemId, title, itemMainPic, targetSalePrice, targetOriginalPrice, salePrice, originalPrice,
 *     itemUrl, evaluateRate, orders, score, originMinPrice.currencyCode.
 *   - aliexpress.ds.product.get request params (product_id, ship_to_country, target_currency,
 *     target_language) and the DTO names ae_item_base_info_dto, ae_multimedia_info_dto,
 *     ae_item_sku_info_dtos, ae_item_properties, package_info_dto, logistics_info_dto.
 *  Assumed (unverified):
 *   - `session` is the parameter name for the access token (alternative seen: access_token).
 *   - Accepted values of `local`, `sortBy`; fields inside logistics_info_dto / package_info_dto.
 *   - The alternative token URLs without /rest, used only as a fallback.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { signParams } = require('./signature');

const METHODS = {
  textSearch: 'aliexpress.ds.text.search',
  productGet: 'aliexpress.ds.product.get'
};
const TOKEN_CREATE_PATH = '/auth/token/create';
const TOKEN_REFRESH_PATH = '/auth/token/refresh';

class AliExpressError extends Error {
  /**
   * kind: config | auth | permission | signature | rate_limit | network | timeout | api | parse
   */
  constructor(message, { kind = 'api', code, subCode, retryable = false } = {}) {
    super(message);
    this.name = 'AliExpressError';
    this.kind = kind;
    this.code = code;
    this.subCode = subCode;
    this.retryable = retryable;
  }
}

/** Fatal kinds: retrying other products in the same job is pointless. */
const FATAL_KINDS = new Set(['config', 'auth', 'permission', 'signature']);

function redact(text, secrets = []) {
  let out = String(text == null ? '' : text);
  for (const s of secrets) {
    if (s && String(s).length >= 6) out = out.split(String(s)).join('[redacted]');
  }
  return out
    .replace(/(access_token|refresh_token|session|sign|app_secret|secret)=([^&\s"']+)/gi, '$1=[redacted]')
    .replace(/("(?:access_token|refresh_token|session|sign|app_secret)"\s*:\s*")[^"]*(")/gi, '$1[redacted]$2');
}

function classifyError(code, msg, subCode, subMsg) {
  const text = [code, msg, subCode, subMsg].filter((x) => x !== undefined && x !== null).join(' | ');
  let kind = 'api';
  if (/signature|invalid.?sign|\bsign\b/i.test(text)) kind = 'signature';
  else if (/limit|frequen|throttl|too many|flow.?control|quota/i.test(text)) kind = 'rate_limit';
  else if (/no permission|insufficient|not authori[sz]ed|api.*(not|no).*(access|permission)|app.*permission|forbidden/i.test(text)) kind = 'permission';
  else if (/access.?token|session|expired|illegal.?access|invalid.?token|unauthori[sz]ed|login/i.test(text)) kind = 'auth';
  const friendly = {
    signature: 'AliExpress rejected the request signature. Check AE_APP_KEY / AE_APP_SECRET and that the system clock is correct.',
    rate_limit: 'AliExpress rate limit reached. Wait a moment and try again.',
    permission: 'This AliExpress app does not have permission to call this API method. Check the app type (Drop Shipping) and approved APIs in the AliExpress developer console.',
    auth: 'The AliExpress access token is missing, invalid or expired. Re-authorize the app (Connect AliExpress) or update the token.',
    api: 'AliExpress returned an error.'
  }[kind];
  const detail = [msg, subMsg].filter(Boolean).join(' - ');
  return new AliExpressError(`${friendly}${detail ? ` (${detail})` : ''}${code ? ` [code: ${code}]` : ''}`, {
    kind,
    code: code !== undefined ? String(code) : undefined,
    subCode: subCode !== undefined ? String(subCode) : undefined,
    retryable: kind === 'rate_limit'
  });
}

/* ------------------------------------------------------------------ */
/* Response helpers                                                     */
/* ------------------------------------------------------------------ */

/** Unwrap TOP/XML-style single-key list wrappers: {x_dto: [..]} -> [..]; {} -> []. */
function asArray(v) {
  if (v === undefined || v === null || v === '') return [];
  if (Array.isArray(v)) return v;
  if (typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length === 1 && Array.isArray(v[keys[0]])) return v[keys[0]];
    return [v];
  }
  return [v];
}

/**
 * Take a parsed JSON response of a sync (business) call and return its payload.
 * Handles: {error_response}, {<method>_response:{...}}, and top-level {code,message}.
 */
function extractEnvelope(json, method) {
  if (!json || typeof json !== 'object') {
    throw new AliExpressError('AliExpress returned a response that is not JSON.', { kind: 'parse' });
  }
  if (json.error_response) {
    const e = json.error_response;
    throw classifyError(e.code, e.msg || e.message, e.sub_code, e.sub_msg);
  }
  const expected = String(method || '').replace(/\./g, '_') + '_response';
  const key = json[expected] !== undefined ? expected : Object.keys(json).find((k) => k.endsWith('_response'));
  if (!key) {
    const topCode = json.code;
    if (topCode !== undefined && String(topCode) !== '0' && String(topCode) !== '00') {
      throw classifyError(topCode, json.message || json.msg, json.sub_code, json.sub_msg);
    }
    return json;
  }
  const body = json[key];
  if (body && typeof body === 'object') {
    const hasPayload = body.result !== undefined || body.data !== undefined;
    const code = body.rsp_code !== undefined ? body.rsp_code : body.code;
    const okCode = code === undefined || /^(0|00|200|success|ok)$/i.test(String(code));
    if (!hasPayload && !okCode) {
      throw classifyError(code, body.rsp_msg || body.msg || body.message, body.sub_code, body.sub_msg);
    }
  }
  return body;
}

function pick(obj, keys) {
  for (const k of keys) {
    if (obj && obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
  }
  return undefined;
}

function absUrl(u) {
  if (!u || typeof u !== 'string') return null;
  const t = u.trim();
  if (t.startsWith('//')) return 'https:' + t;
  return /^https?:\/\//i.test(t) ? t : null;
}

const ID_KEYS = ['itemId', 'item_id', 'productId', 'product_id', 'id'];

/** Breadth-first search for the first array of objects that look like products. */
function findProductArray(root) {
  const queue = [root];
  let guard = 0;
  while (queue.length && guard++ < 500) {
    const cur = queue.shift();
    if (Array.isArray(cur)) {
      if (cur.length && cur.every((x) => x && typeof x === 'object') && cur.some((x) => ID_KEYS.some((k) => x[k] !== undefined))) {
        return cur;
      }
      cur.forEach((x) => x && typeof x === 'object' && queue.push(x));
    } else if (cur && typeof cur === 'object') {
      Object.values(cur).forEach((x) => x && typeof x === 'object' && queue.push(x));
    }
  }
  return [];
}

/** Money value from a search item; numbers and strings are kept as text for display. */
function moneyText(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'object') return null;
  return String(v);
}

/** Locate the product list at the corroborated path, falling back to a structural search. */
function locateSearchList(body) {
  const direct = body && body.data && body.data.products && body.data.products.selection_search_product;
  const list = asArray(direct).filter((x) => x && typeof x === 'object');
  if (list.length) return { list, viaKnownPath: true };
  return { list: findProductArray(body), viaKnownPath: false };
}

/**
 * Parse an aliexpress.ds.text.search payload (the object inside aliexpress_ds_text_search_response).
 * Field names follow the corroborated sample; unknown fields become null (shown as "-" in the UI).
 *   itemId, title, itemMainPic, targetSalePrice, targetOriginalPrice, salePrice, originalPrice,
 *   itemUrl, evaluateRate, orders, score, originMinPrice.currencyCode
 */
function parseSearchResponse(body) {
  const { list, viaKnownPath } = locateSearchList(body);
  const items = list
    .map((p) => {
      const id = pick(p, ID_KEYS);
      if (id === undefined) return null;
      // Prefer the target-currency price; fall back to the source-currency one.
      const price = pick(p, ['targetSalePrice', 'salePrice', 'sale_price', 'price', 'minPrice']);
      const original = pick(p, ['targetOriginalPrice', 'originalPrice', 'original_price']);
      const cur = p.originMinPrice && typeof p.originMinPrice === 'object' ? p.originMinPrice.currencyCode : undefined;
      return {
        productId: String(id),
        title: String(pick(p, ['title', 'subject', 'itemTitle', 'productTitle']) || '').trim(),
        image: absUrl(pick(p, ['itemMainPic', 'imageUrl', 'image_url', 'mainImage', 'productMainImageUrl', 'image'])),
        price: moneyText(price),
        originalPrice: moneyText(original),
        currency: String(pick(p, ['targetCurrency', 'currency', 'salePriceCurrency']) || cur || '').toUpperCase() || null,
        stock: pick(p, ['stock', 'availableStock', 'quantity']) ?? null, // search does not normally return stock
        rating: pick(p, ['evaluateRate', 'evaluate_rate', 'avgRating', 'rating']) ?? null, // evaluateRate is a percentage string
        score: p.score ?? null,
        orders: pick(p, ['orders', 'sales', 'tradeCount', 'soldCount']) ?? null,
        url: absUrl(pick(p, ['itemUrl', 'productDetailUrl', 'url']))
      };
    })
    .filter(Boolean);
  const meta = body && typeof body === 'object' ? findMeta(body) : {};
  return {
    items,
    totalCount: meta.totalCount ?? null,
    pageIndex: meta.pageIndex ?? null,
    pageSize: meta.pageSize ?? null,
    // false means the list was found by structure, not at the corroborated path: re-check against a real response.
    viaKnownPath
  };
}

function findMeta(root) {
  const out = {};
  const queue = [root];
  let guard = 0;
  while (queue.length && guard++ < 200) {
    const cur = queue.shift();
    if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
      for (const k of ['totalCount', 'pageIndex', 'pageSize']) {
        if (out[k] === undefined && cur[k] !== undefined && typeof cur[k] !== 'object') out[k] = cur[k];
      }
      Object.values(cur).forEach((x) => x && typeof x === 'object' && queue.push(x));
    }
  }
  return out;
}

/** Extract { access_token, refresh_token, ... } from a token API response (flat or wrapped). */
/**
 * Normalise an expiry value to epoch milliseconds. The format is not documented where I could read it, so:
 * a small number is a duration in seconds, ~10 digits is epoch seconds, ~13 digits is epoch milliseconds.
 */
function toEpochMs(v, now = Date.now()) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n < 1e9) return now + n * 1000; // seconds from now
  if (n < 1e11) return n * 1000; // epoch seconds
  return n; // epoch milliseconds
}

function parseTokenResponse(json) {
  const candidates = [json, json && json.data, json && json.result, json && json.token_result].filter(Boolean);
  for (const c of candidates) {
    if (c && c.access_token) {
      const expireAt = c.expire_time ? toEpochMs(c.expire_time) : toEpochMs(c.expires_in);
      const refreshExpireAt = c.refresh_token_valid_time ? toEpochMs(c.refresh_token_valid_time) : toEpochMs(c.refresh_expires_in);
      return {
        accessToken: String(c.access_token),
        refreshToken: c.refresh_token ? String(c.refresh_token) : '',
        expireAt,
        refreshExpireAt
      };
    }
  }
  const code = json && (json.code || json.error_code || (json.error_response && json.error_response.code));
  const msg = json && (json.message || json.msg || json.error_description || (json.error_response && json.error_response.msg));
  throw classifyError(code || 'TOKEN_ERROR', msg || 'No access_token in token response', undefined, undefined);
}

/* ------------------------------------------------------------------ */
/* Token storage (server side only; never sent to the browser)          */
/* ------------------------------------------------------------------ */

function createTokenStore(config, { file } = {}) {
  const filePath = file || path.join(config.dataDir, 'tokens.json');
  let state = {
    accessToken: config.ali.accessToken || '',
    refreshToken: config.ali.refreshToken || '',
    expireAt: null,
    refreshExpireAt: null,
    source: config.ali.accessToken ? 'env' : 'none'
  };
  try {
    if (fs.existsSync(filePath)) {
      const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (saved && saved.accessToken) state = { ...saved, source: 'file' };
    }
  } catch (_) { /* ignore unreadable token file */ }

  return {
    get: () => ({ ...state }),
    set(next) {
      state = { ...state, ...next, source: 'oauth' };
      try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, JSON.stringify(state), { mode: 0o600 });
      } catch (_) { /* persistence is best effort (read-only FS) */ }
    },
    /** Safe status for the UI: no token values. */
    status() {
      const connected = Boolean(state.accessToken);
      return {
        connected,
        source: state.source,
        expiresAt: state.expireAt ? new Date(state.expireAt).toISOString() : null,
        expired: Boolean(state.expireAt && Date.now() > state.expireAt),
        canRefresh: Boolean(state.refreshToken) && !(state.refreshExpireAt && Date.now() > state.refreshExpireAt),
        refreshExpiresAt: state.refreshExpireAt ? new Date(state.refreshExpireAt).toISOString() : null
      };
    }
  };
}

/* ------------------------------------------------------------------ */
/* Client                                                               */
/* ------------------------------------------------------------------ */

function createClient({ config, tokens, fetchImpl, logger = console, sleep } = {}) {
  const doFetch = fetchImpl || ((...a) => fetch(...a));
  const wait = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const ali = config.ali;
  const secrets = () => [ali.appSecret, tokens.get().accessToken, tokens.get().refreshToken];
  let lastCallAt = 0;

  function isConfigured() {
    return Boolean(ali.appKey && ali.appSecret);
  }

  function requireConfigured() {
    if (!isConfigured()) {
      throw new AliExpressError('AliExpress is not configured. Set AE_APP_KEY and AE_APP_SECRET.', { kind: 'config' });
    }
  }

  async function throttle() {
    const gap = ali.minIntervalMs - (Date.now() - lastCallAt);
    if (gap > 0) await wait(gap);
    lastCallAt = Date.now();
  }

  /** POST form-encoded and return parsed JSON. Maps transport failures to AliExpressError. */
  async function post(url, params, label) {
    await throttle();
    const started = Date.now();
    let res;
    try {
      res = await doFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8', Accept: 'application/json' },
        body: new URLSearchParams(params).toString(),
        signal: AbortSignal.timeout(ali.timeoutMs)
      });
    } catch (e) {
      const timedOut = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
      logger.warn(`[aliexpress] ${label} failed after ${Date.now() - started}ms: ${timedOut ? 'timeout' : 'network error'}`);
      throw new AliExpressError(
        timedOut ? `AliExpress did not respond within ${Math.round(ali.timeoutMs / 1000)}s.` : 'Could not reach AliExpress (network error).',
        { kind: timedOut ? 'timeout' : 'network', retryable: true }
      );
    }
    const text = await res.text();
    logger.log(`[aliexpress] ${label} -> HTTP ${res.status} in ${Date.now() - started}ms`);
    let json;
    try {
      json = JSON.parse(text);
    } catch (_) {
      if (res.status === 429) throw new AliExpressError('AliExpress rate limit reached (HTTP 429).', { kind: 'rate_limit', retryable: true });
      throw new AliExpressError(`AliExpress returned non-JSON (HTTP ${res.status}).`, { kind: 'parse' });
    }
    if (res.status === 429) throw new AliExpressError('AliExpress rate limit reached (HTTP 429).', { kind: 'rate_limit', retryable: true });
    if (res.status === 404) throw new AliExpressError('AliExpress endpoint not found (HTTP 404).', { kind: 'endpoint' });
    return json;
  }

  /** Try each URL in order; move on only when the endpoint itself looks wrong (404 / non-JSON). */
  async function postFirst(urls, params, label) {
    let lastErr;
    for (const url of urls) {
      try {
        return await post(url, params, label);
      } catch (e) {
        lastErr = e;
        if (!(e instanceof AliExpressError) || (e.kind !== 'endpoint' && e.kind !== 'parse')) throw e;
        logger.warn(`[aliexpress] ${label}: ${e.kind} at ${new URL(url).pathname}; trying next endpoint`);
      }
    }
    throw lastErr;
  }

  async function refreshAccessToken() {
    requireConfigured();
    const cur = tokens.get();
    if (!cur.refreshToken) throw new AliExpressError('The access token expired and no refresh token is available. Re-authorize the app.', { kind: 'auth' });
    if (cur.refreshExpireAt && Date.now() > cur.refreshExpireAt) {
      throw new AliExpressError('The AliExpress refresh token has expired. Re-authorize the app (Connect AliExpress).', { kind: 'auth' });
    }
    const params = signParams(
      { app_key: ali.appKey, refresh_token: cur.refreshToken, timestamp: String(Date.now()), sign_method: 'sha256' },
      ali.appSecret,
      { apiPath: TOKEN_REFRESH_PATH }
    );
    const json = await postFirst(ali.tokenRefreshUrls, params, 'token.refresh');
    const parsed = parseTokenResponse(json);
    tokens.set({ ...parsed, refreshToken: parsed.refreshToken || cur.refreshToken });
    return true;
  }

  async function exchangeCode(code) {
    requireConfigured();
    if (!code) throw new AliExpressError('Missing authorization code.', { kind: 'auth' });
    const params = signParams(
      { app_key: ali.appKey, code, timestamp: String(Date.now()), sign_method: 'sha256' },
      ali.appSecret,
      { apiPath: TOKEN_CREATE_PATH }
    );
    const json = await postFirst(ali.tokenCreateUrls, params, 'token.create');
    const parsed = parseTokenResponse(json);
    tokens.set(parsed);
    return true;
  }

  function buildAuthorizeUrl(state) {
    requireConfigured();
    if (!ali.callbackUrl) throw new AliExpressError('AE_CALLBACK_URL is not set.', { kind: 'config' });
    const q = new URLSearchParams({
      response_type: 'code',
      force_auth: 'true',
      redirect_uri: ali.callbackUrl,
      client_id: ali.appKey,
      state: state || ''
    });
    return `${ali.authorizeUrl}?${q.toString()}`;
  }

  async function ensureSession() {
    const s = tokens.get();
    if (!s.accessToken && !s.refreshToken) {
      throw new AliExpressError('No AliExpress access token. Click "Connect AliExpress" or set AE_ACCESS_TOKEN.', { kind: 'auth' });
    }
    const expired = s.expireAt && Date.now() > s.expireAt - ali.refreshMarginMs;
    if ((!s.accessToken || expired) && s.refreshToken) await refreshAccessToken();
    return tokens.get().accessToken;
  }

  /** Call a business method on the /sync gateway with retry/refresh handling. */
  async function callSync(method, bizParams) {
    requireConfigured();
    let refreshed = false;
    let attempt = 0;
    for (;;) {
      try {
        const session = await ensureSession();
        const signed = signParams(
          { app_key: ali.appKey, method, [ali.tokenParam]: session, timestamp: String(Date.now()), sign_method: 'sha256', ...bizParams },
          ali.appSecret
        );
        const json = await post(ali.apiUrl, signed, method);
        return extractEnvelope(json, method);
      } catch (err) {
        if (!(err instanceof AliExpressError)) throw err;
        err.message = redact(err.message, secrets());
        if (err.kind === 'auth' && !refreshed && tokens.get().refreshToken) {
          refreshed = true;
          try { await refreshAccessToken(); continue; } catch (e2) { throw e2 instanceof AliExpressError ? e2 : err; }
        }
        if (err.retryable && attempt < 2) {
          attempt += 1;
          const backoff = err.kind === 'rate_limit' ? 1500 * attempt : 500 * attempt;
          logger.warn(`[aliexpress] ${method} ${err.kind}; retry ${attempt} in ${backoff}ms`);
          await wait(backoff);
          continue;
        }
        throw err;
      }
    }
  }

  async function searchProducts(opts) {
    const body = await callSync(METHODS.textSearch, {
      keyWord: opts.keyword,
      pageSize: opts.pageSize,
      pageIndex: opts.pageIndex,
      countryCode: opts.countryCode,
      currency: opts.currency,
      local: opts.local,
      sortBy: opts.sortBy,
      minSalePrice: opts.minSalePrice,
      maxSalePrice: opts.maxSalePrice,
      shipFromCountry: opts.shipFromCountry
    });
    return parseSearchResponse(body);
  }

  async function getProduct(productId, opts) {
    const body = await callSync(METHODS.productGet, {
      product_id: productId,
      ship_to_country: opts.shipToCountry,
      target_currency: opts.targetCurrency,
      target_language: opts.targetLanguage
    });
    const result = body && (body.result !== undefined ? body.result : body.data !== undefined ? body.data : body);
    if (!result || typeof result !== 'object' || !Object.keys(result).length) {
      throw new AliExpressError(`AliExpress returned no product data for ID ${productId} (the product may be unavailable in the target country).`, { kind: 'api' });
    }
    return result;
  }

  return { isConfigured, searchProducts, getProduct, exchangeCode, refreshAccessToken, buildAuthorizeUrl, tokens, newState: () => crypto.randomBytes(16).toString('hex') };
}

module.exports = {
  METHODS,
  AliExpressError,
  FATAL_KINDS,
  createClient,
  createTokenStore,
  extractEnvelope,
  parseSearchResponse,
  parseTokenResponse,
  toEpochMs,
  classifyError,
  asArray,
  redact
};
