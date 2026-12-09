'use strict';
(function () {
  const $ = (id) => document.getElementById(id);
  const state = { cfg: null, products: new Map(), selected: new Map(), jobId: null, poll: null };

  /** Build DOM nodes without innerHTML so API data can never inject markup. */
  function el(tag, props, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v; else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null) n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return n;
  }
  const show = (n, on = true) => { n.hidden = !on; };

  async function api(path, opts) {
    let res;
    try { res = await fetch(path, opts); } catch (_) { throw new Error('Cannot reach the server.'); }
    let data = null;
    try { data = await res.json(); } catch (_) { /* non-JSON */ }
    if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
    return data;
  }

  /* ---------- config / connection ---------- */
  async function loadConfig() {
    try {
      state.cfg = await api('/api/config');
    } catch (e) { $('conn').textContent = e.message; return; }
    const c = state.cfg, a = c.aliexpress;
    $('selMax').textContent = c.maxSelect;
    $('markup').value = c.pricing.markupPercent;
    $('buffer').value = c.pricing.shippingBuffer;
    $('curLabel').textContent = c.target.currency;
    const conn = $('conn');
    conn.className = 'conn';
    conn.replaceChildren();
    if (!a.configured) {
      conn.classList.add('bad');
      conn.textContent = 'AliExpress credentials missing';
      banner('Set AE_APP_KEY and AE_APP_SECRET (Replit Secrets), then restart.');
    } else if (!a.connected) {
      conn.classList.add('bad');
      conn.append('Not authorized ');
      if (a.callbackConfigured) conn.append(el('a', { href: '/auth/aliexpress', text: 'Connect AliExpress' }));
      else conn.append('(set AE_ACCESS_TOKEN or AE_CALLBACK_URL)');
    } else if (a.expired && !a.canRefresh) {
      conn.classList.add('bad');
      conn.append('Token expired ');
      if (a.callbackConfigured) conn.append(el('a', { href: '/auth/aliexpress', text: 'Reconnect' }));
    } else {
      conn.classList.add('ok');
      conn.textContent = 'AliExpress token present (not verified until a call succeeds)';
    }
    if (new URLSearchParams(location.search).get('connected')) banner('AliExpress authorization completed.');
  }
  function banner(msg) { const b = $('banner'); b.textContent = msg; show(b); }

  /* ---------- search ---------- */
  $('searchForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    show($('searchError'), false);
    show($('searchLoading'), true);
    $('searchBtn').disabled = true;
    try {
      const body = {
        keyword: $('keyword').value.trim(),
        pageSize: $('pageSize').value,
        minSalePrice: $('minPrice').value,
        maxSalePrice: $('maxPrice').value,
        shipFromCountry: $('shipFrom').value.trim()
      };
      const data = await api('/api/search', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      renderResults(data);
    } catch (e) {
      const n = $('searchError'); n.textContent = e.message; show(n);
    } finally {
      show($('searchLoading'), false);
      $('searchBtn').disabled = false;
    }
  });

  function renderResults(data) {
    state.products.clear();
    state.selected.clear();
    const box = $('results');
    box.replaceChildren();
    show($('resultsSection'));
    if (!data.items.length) {
      box.append(el('p', { class: 'hint', text: 'No products found, or the response did not contain products in a recognised shape. Check the server log and the README note on the search response format.' }));
    }
    for (const p of data.items) {
      state.products.set(p.productId, p);
      const cb = el('input', { type: 'checkbox', 'aria-label': 'Select ' + (p.title || p.productId) });
      cb.addEventListener('change', () => toggle(p, cb));
      const card = el('div', { class: 'p', 'data-id': p.productId },
        el('div', { class: 'img' }, p.image ? el('img', { src: p.image, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }) : 'No image'),
        el('div', { class: 'body' },
          el('div', { class: 't', text: p.title || '(no title)' }),
          el('div', { class: 'price' },
            p.price ? `${p.price}${p.currency ? ' ' + p.currency : ' (currency not stated)'}` : 'Price: -',
            p.originalPrice && p.originalPrice !== p.price ? el('s', { class: 'orig', text: ' ' + p.originalPrice }) : null),
          el('div', { class: 'm', text: `ID ${p.productId}` }),
          el('div', { class: 'm', text: `Stock: ${p.stock ?? '-'}  |  Rating: ${fmtRating(p.rating)}  |  Orders: ${p.orders ?? '-'}` }),
          safeUrl(p.url) ? el('a', { class: 'm', href: safeUrl(p.url), target: '_blank', rel: 'noopener noreferrer', text: 'View on AliExpress' }) : null),
        el('label', { class: 'pick' }, cb, 'Select'));
      box.append(card);
    }
    updateSel();
    $('resultsSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /** Only http(s) links are ever rendered as hrefs. */
  function safeUrl(u) { return typeof u === 'string' && /^https?:\/\//i.test(u) ? u : null; }
  /** evaluateRate arrives as a percentage string such as "90.2"; anything else is shown as given. */
  function fmtRating(r) {
    if (r === null || r === undefined || r === '') return '-';
    return /^\d+(\.\d+)?%?$/.test(String(r)) ? String(r).replace(/%?$/, '%') : String(r);
  }

  function toggle(p, cb) {
    const max = state.cfg ? state.cfg.maxSelect : 10;
    if (cb.checked) {
      if (state.selected.size >= max) { cb.checked = false; alert(`You can select at most ${max} products.`); return; }
      state.selected.set(p.productId, p);
    } else state.selected.delete(p.productId);
    cb.closest('.p').classList.toggle('sel', cb.checked);
    updateSel();
  }
  function updateSel() {
    $('selCount').textContent = state.selected.size;
    $('processBtn').disabled = state.selected.size === 0;
  }

  /* ---------- processing ---------- */
  $('processBtn').addEventListener('click', async () => {
    show($('jobError'), false); show($('finalSection'), false); show($('xmlView'), false);
    $('processBtn').disabled = true;
    try {
      const out = await api('/api/process', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          products: [...state.selected.values()].map((p) => ({ productId: p.productId, title: p.title, url: p.url })),
          markupPercent: $('markup').value, shippingBuffer: $('buffer').value, includeIncomplete: $('includeIncomplete').checked
        })
      });
      state.jobId = out.jobId;
      show($('progressSection'));
      $('progressSection').scrollIntoView({ behavior: 'smooth' });
      startPolling();
    } catch (e) {
      show($('progressSection')); const n = $('jobError'); n.textContent = e.message; show(n);
      $('processBtn').disabled = state.selected.size === 0;
    }
  });

  function startPolling() {
    clearInterval(state.poll);
    const tick = async () => {
      try {
        const job = await api('/api/jobs/' + state.jobId);
        renderJob(job);
        if (job.status !== 'running') { clearInterval(state.poll); $('processBtn').disabled = state.selected.size === 0; renderFinal(job); }
      } catch (e) {
        clearInterval(state.poll);
        const n = $('jobError'); n.textContent = e.message; show(n);
        $('processBtn').disabled = state.selected.size === 0;
      }
    };
    tick();
    state.poll = setInterval(tick, 700);
  }

  const ICON = { pending: '', in_progress: '', completed: '✓', failed: '✕' };
  const LABEL = { pending: 'Pending', in_progress: 'In progress', completed: 'Completed', failed: 'Failed' };
  function renderJob(job) {
    $('barFill').style.width = job.percent + '%';
    $('pct').textContent = job.percent + '%';
    document.querySelector('.bar').setAttribute('aria-valuenow', job.percent);
    $('stages').replaceChildren(...job.stages.map((s, i) =>
      el('li', { class: s.status },
        el('span', { class: 'ic', text: ICON[s.status] }),
        el('div', null, el('div', { class: 'st', text: `${i + 1}. ${s.label} - ${LABEL[s.status]}` }), s.message ? el('div', { class: 'msg', text: s.message }) : null))));
    if (job.error) { const n = $('jobError'); n.textContent = job.error; show(n); }
  }

  /* ---------- final ---------- */
  function renderFinal(job) {
    const r = job.result;
    if (!r) return;
    show($('finalSection'));
    const stat = (n, label) => el('div', { class: 'stat' }, el('b', { text: String(n) }), el('span', { text: label }));
    $('stats').replaceChildren(
      stat(r.totalSelected, 'Products selected'), stat(r.processed, 'Processed (all or some SKUs valid)'),
      stat(r.needsAttention, 'Need attention'), stat(r.failed, 'Failed to fetch/process'),
      stat(r.totalSkus, 'SKU variations generated'), stat(r.validSkus, 'SKUs meeting mandatory fields'),
      stat(r.unavailableSkus, 'Out-of-stock SKUs'),
      stat(!r.xml.generated ? 'Not generated' : r.xml.valid ? (r.xml.draft ? 'Draft, valid XML' : 'Valid XML') : 'Invalid', 'XML feed status'));
    $('notice').textContent = r.notice;

    const m = $('missing');
    m.replaceChildren();
    if (r.missingFields.length) {
      m.append(el('h3', { text: 'Missing or invalid Fruugo fields' }),
        el('div', { class: 'tablewrap' }, el('table', null,
          el('thead', null, el('tr', null, ['Field', 'Severity', 'SKUs', 'Detail'].map((h) => el('th', { text: h })))),
          el('tbody', null, r.missingFields.map((f) => el('tr', null, el('td', { text: f.field }), el('td', null, el('span', { class: 'tag ' + f.severity, text: f.severity })), el('td', { text: String(f.count) }), el('td', { text: f.message })))))));
    }
    const dl = $('dlBtn'), vw = $('viewBtn'), rp = $('repBtn'), csv = $('csvBtn');
    show(dl, job.hasXml); show(vw, job.hasXml); show(rp, true); show(csv, job.hasCsv);
    csv.href = `/api/jobs/${job.id}/download.csv`;
    const prov = $('provisional');
    prov.textContent = r.feed && r.feed.provisional ? r.feed.note : '';
    show(prov, Boolean(r.feed && r.feed.provisional));
    dl.href = `/api/jobs/${job.id}/download`;
    rp.href = `/api/jobs/${job.id}/report`;
    vw.onclick = async () => {
      const pre = $('xmlView');
      if (!pre.hidden) { show(pre, false); vw.textContent = 'View XML'; return; }
      try {
        const res = await fetch(`/api/jobs/${job.id}/xml`);
        pre.textContent = await res.text(); show(pre); vw.textContent = 'Hide XML';
      } catch (_) { pre.textContent = 'Could not load XML.'; show(pre); }
    };

    $('report').replaceChildren(el('div', { class: 'tablewrap' }, el('table', null,
      el('thead', null, el('tr', null, ['Product', 'Status', 'SKUs (valid/total)', 'Notes'].map((h) => el('th', { text: h })))),
      el('tbody', null, r.report.map((p) => el('tr', null,
        el('td', null, el('div', { text: p.title || '(untitled)' }), el('div', { class: 'hint', text: 'ID ' + p.sourceProductId }), safeUrl(p.productUrl) ? el('a', { class: 'hint', href: safeUrl(p.productUrl), target: '_blank', rel: 'noopener noreferrer', text: 'AliExpress page' }) : null),
        el('td', null, el('span', { class: 'tag ' + p.status, text: p.status.replace('_', ' ') })),
        el('td', { text: `${p.validVariants}/${p.variants}` }),
        el('td', null, [...p.messages, ...p.problems.filter((x) => x.severity === 'blocking').map((x) => `${x.field}: ${x.message}`)].slice(0, 8).map((t) => el('div', { class: 'hint', text: t })))))))));
    $('finalSection').scrollIntoView({ behavior: 'smooth' });
  }

  loadConfig();
})();
