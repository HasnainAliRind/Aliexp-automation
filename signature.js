'use strict';
/**
 * AliExpress Open Platform request signing (HMAC-SHA256).
 *
 *  1. Collect all non-empty request parameters except `sign`.
 *  2. Sort parameter names ascending (plain code-unit order = ASCII order).
 *  3. Concatenate name + value for each, with no separators.
 *  4. System (REST) endpoints, e.g. /auth/token/create, are signed with the API
 *     path prepended to that string. Business endpoints on the /sync gateway
 *     (the API name travels in the `method` parameter) have no prefix.
 *  5. HMAC-SHA256 with the App Secret, output as UPPERCASE hex.
 *
 * NOTE: step 4 follows the convention described in the project brief and the
 * AliExpress IOP SDKs. It has not been confirmed against a live account here.
 */
const crypto = require('crypto');

function isEmpty(v) {
  return v === undefined || v === null || String(v) === '';
}

/** Drop empty values and the `sign` key. Values are returned untouched. */
function compactParams(params) {
  const out = {};
  for (const k of Object.keys(params || {})) {
    if (k === 'sign' || isEmpty(params[k])) continue;
    out[k] = params[k];
  }
  return out;
}

function buildSignString(params, apiPath = '') {
  const clean = compactParams(params);
  const keys = Object.keys(clean).sort();
  return String(apiPath || '') + keys.map((k) => k + String(clean[k])).join('');
}

function sign(params, appSecret, { apiPath = '' } = {}) {
  if (!appSecret) throw new Error('Cannot sign request: APP_SECRET is not configured');
  return crypto
    .createHmac('sha256', appSecret)
    .update(buildSignString(params, apiPath), 'utf8')
    .digest('hex')
    .toUpperCase();
}

/** Returns a new params object (empty values removed) including `sign`. */
function signParams(params, appSecret, opts = {}) {
  const clean = compactParams(params);
  return { ...clean, sign: sign(clean, appSecret, opts) };
}

module.exports = { sign, signParams, buildSignString, compactParams };
