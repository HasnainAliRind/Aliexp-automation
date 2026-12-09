'use strict';
/**
 * Central configuration. Reads environment variables (from .env via dotenv,
 * or from Replit Secrets which are plain environment variables).
 * Nothing in here is ever sent to the browser except via publicConfig().
 */
const fs = require('fs');
const path = require('path');

let envLoaded = false;

function loadEnv() {
  if (envLoaded) return;
  envLoaded = true;
  try {
    require('dotenv').config();
    return;
  } catch (e) {
    if (e.code !== 'MODULE_NOT_FOUND') throw e;
  }
  // Fallback if dotenv is not installed (Node >= 20.12 / 21.7 has loadEnvFile).
  const p = path.join(__dirname, '..', '.env');
  if (fs.existsSync(p) && typeof process.loadEnvFile === 'function') {
    try { process.loadEnvFile(p); } catch (_) { /* ignore malformed .env */ }
  }
}

function num(v, d) {
  if (v === undefined || v === null || String(v).trim() === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

function str(v, d = '') {
  return v === undefined || v === null ? d : String(v).trim();
}

/** First non-empty value among several env var names (AE_* is primary, ALIEXPRESS_* is the legacy alias). */
function pickEnv(env, ...names) {
  for (const n of names) if (env[n] !== undefined && String(env[n]).trim() !== '') return String(env[n]).trim();
  return '';
}

function bool(v) {
  return String(v === undefined || v === null ? '' : v).trim().toLowerCase() === 'true';
}

function getConfig(env = process.env) {
  const targetLanguage = str(env.TARGET_LANGUAGE, 'EN').toUpperCase();
  const targetCurrency = str(env.TARGET_CURRENCY, 'GBP').toUpperCase();
  return {
    port: num(env.PORT, 3000),
    dataDir: path.join(__dirname, '..', 'data'),
    maxSelect: 10,
    ali: {
      appKey: pickEnv(env, 'AE_APP_KEY', 'ALIEXPRESS_APP_KEY'),
      appSecret: pickEnv(env, 'AE_APP_SECRET', 'ALIEXPRESS_APP_SECRET'),
      accessToken: pickEnv(env, 'AE_ACCESS_TOKEN', 'ALIEXPRESS_ACCESS_TOKEN'),
      refreshToken: pickEnv(env, 'AE_REFRESH_TOKEN', 'ALIEXPRESS_REFRESH_TOKEN'),
      callbackUrl: pickEnv(env, 'AE_CALLBACK_URL', 'ALIEXPRESS_CALLBACK_URL'),
      apiUrl: pickEnv(env, 'AE_API_URL', 'ALIEXPRESS_API_URL') || 'https://api-sg.aliexpress.com/sync',
      authorizeUrl: 'https://api-sg.aliexpress.com/oauth/authorize',
      // Tried in order. The /rest form is the primary (IOP SDK convention); the second is the
      // alternative to try if the first answers 404 / non-JSON. Neither is confirmed live.
      tokenCreateUrls: pickEnv(env, 'AE_TOKEN_CREATE_URL')
        ? [pickEnv(env, 'AE_TOKEN_CREATE_URL')]
        : ['https://api-sg.aliexpress.com/rest/auth/token/create', 'https://api-sg.aliexpress.com/auth/token/create'],
      tokenRefreshUrls: pickEnv(env, 'AE_TOKEN_REFRESH_URL')
        ? [pickEnv(env, 'AE_TOKEN_REFRESH_URL')]
        : ['https://api-sg.aliexpress.com/rest/auth/token/refresh', 'https://api-sg.aliexpress.com/auth/token/refresh'],
      // Name of the request parameter that carries the access token on /sync calls.
      // "session" is what the brief and the Java TOP SDK use; one unverified source used "access_token".
      tokenParam: pickEnv(env, 'AE_TOKEN_PARAM') || 'session',
      // Refresh this long before the known expiry time (guidance found: about 30 minutes).
      refreshMarginMs: num(env.AE_REFRESH_MARGIN_MS, 30 * 60 * 1000),
      timeoutMs: num(env.API_TIMEOUT_MS, 20000),
      minIntervalMs: num(env.API_MIN_INTERVAL_MS, 300)
    },
    search: {
      // `local` is sent with the search; the accepted values are not documented where I could read it.
      // Default is language_COUNTRY (e.g. en_GB); override with AE_SEARCH_LOCAL to match what worked for you.
      local: pickEnv(env, 'AE_SEARCH_LOCAL') || `${targetLanguage.toLowerCase()}_${str(env.TARGET_COUNTRY, 'GB').toUpperCase()}`
    },
    target: {
      country: str(env.TARGET_COUNTRY, 'GB').toUpperCase(),
      currency: targetCurrency,
      language: targetLanguage
    },
    pricing: {
      markupPercent: num(env.DEFAULT_MARKUP_PERCENT, 40),
      shippingBuffer: num(env.SHIPPING_BUFFER, 2),
      decimals: Math.max(0, Math.min(4, Math.round(num(env.PRICE_DECIMALS, 2))))
    },
    fruugo: {
      vatRate: num(env.VAT_RATE, 0),
      language: str(env.FEED_LANGUAGE, targetLanguage).toLowerCase(),
      currency: targetCurrency,
      defaultBrand: str(env.FRUUGO_DEFAULT_BRAND),
      defaultCategory: str(env.FRUUGO_DEFAULT_CATEGORY),
      eanExemptionConfirmed: bool(env.FRUUGO_EAN_EXEMPTION_CONFIRMED),
      // false: emit NormalPriceWithoutVAT (+ VATRate). true: treat the computed selling price as VAT-inclusive
      // and emit NormalPriceWithVAT instead. Fruugo allows only one of the two.
      priceIncludesVat: bool(env.FEED_PRICE_INCLUDES_VAT),
      // AliExpress package weight units are not verified, so PackageWeight is only emitted on explicit opt-in.
      includePackageWeight: bool(env.FEED_INCLUDE_PACKAGE_WEIGHT),
      // PROVISIONAL: the XML wrapper element names are not documented on any Fruugo page I could read.
      xmlRoot: str(env.FRUUGO_XML_ROOT, 'Products'),
      xmlItem: str(env.FRUUGO_XML_ITEM, 'Product')
    }
  };
}

/** Values that are safe to show in the browser. Never includes secrets or tokens. */
function publicConfig(cfg) {
  return {
    maxSelect: cfg.maxSelect,
    target: cfg.target,
    pricing: cfg.pricing,
    fruugo: {
      vatRate: cfg.fruugo.vatRate,
      language: cfg.fruugo.language,
      currency: cfg.fruugo.currency,
      defaultBrand: cfg.fruugo.defaultBrand,
      defaultCategory: cfg.fruugo.defaultCategory,
      eanExemptionConfirmed: cfg.fruugo.eanExemptionConfirmed,
      priceIncludesVat: cfg.fruugo.priceIncludesVat
    }
  };
}

module.exports = { loadEnv, getConfig, publicConfig, num, str };
