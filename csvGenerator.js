'use strict';
/**
 * CSV rendering of the same feed entries as the XML.
 * Fruugo's Formats page states that CSV (comma or semicolon separated) and XML "conform to the same field
 * specification", so the header names are the Fruugo field names. PROVISIONAL: header-row rules and encoding
 * expectations are not stated on any page I could read; confirm against Fruugo's example CSV before submitting.
 */
const { FIELD_ORDER } = require('./xmlGenerator');
const { stripInvalidChars } = require('./xmlGenerator');

function csvCell(v, delimiter) {
  const s = stripInvalidChars(v == null ? '' : v).replace(/\r?\n/g, ' ');
  return new RegExp(`["${delimiter}]`).test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function generateCsv(entries, { delimiter = ',' } = {}) {
  const attr = new Set();
  const used = new Set();
  for (const e of entries) {
    for (const k of Object.keys(e)) {
      if (e[k] === undefined || e[k] === null || String(e[k]) === '') continue;
      if (/^Attribute\d{1,2}$/.test(k)) attr.add(k);
      used.add(k);
    }
  }
  const attrCols = [...attr].sort((a, b) => Number(a.slice(9)) - Number(b.slice(9)));
  const cols = [...FIELD_ORDER.filter((c) => used.has(c)), ...attrCols];
  const lines = [cols.join(delimiter)];
  for (const e of entries) lines.push(cols.map((c) => csvCell(e[c], delimiter)).join(delimiter));
  return lines.join('\r\n') + '\r\n';
}

module.exports = { generateCsv, csvCell };
