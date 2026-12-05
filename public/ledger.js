/* Promise ledger interface. Plain JavaScript on purpose: no build step, and every string
   from the model or a user goes in through textContent, never innerHTML. */
(function () {
  'use strict';

  var root = document.getElementById('app');
  if (!root) return;

  var state = { promises: [], serverNow: Date.now(), skew: 0, entries: [], chain: null, tokens: { input: 0, output: 0 }, selected: null, error: null, busy: false, preview: false, drawn: false };

  /* ---------- tiny DOM helpers ---------- */
  function h(tag, props) {
    var el = document.createElement(tag);
    var p = props || {};
    Object.keys(p).forEach(function (k) {
      var v = p[k];
      if (v == null || v === false) return;
      if (k === 'class') el.className = v;
      else if (k.indexOf('on') === 0) el.addEventListener(k.slice(2), v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    });
    for (var i = 2; i < arguments.length; i++) append(el, arguments[i]);
    return el;
  }
  function append(el, kid) {
    if (kid == null || kid === false) return;
    if (Array.isArray(kid)) return kid.forEach(function (x) { append(el, x); });
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  function svg(tag, attrs) {
    var el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    Object.keys(attrs || {}).forEach(function (k) { el.setAttribute(k, attrs[k]); });
    for (var i = 2; i < arguments.length; i++) if (arguments[i]) el.append(arguments[i]);
    return el;
  }

  /* ---------- time ---------- */
  function now() { return Date.now() + state.skew; }
  function clock(ms) {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }
  function dayTime(ms) {
    return new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  function span(ms) {
    var s = Math.round(Math.abs(ms) / 1000);
    if (s < 60) return s + ' s';
    var m = Math.round(s / 60);
    if (m < 60) return m + ' min';
    var hr = Math.floor(m / 60);
    if (hr < 48) return hr + ' h ' + (m % 60) + ' min';
    var d = Math.floor(hr / 24);
    return d + ' d ' + (hr % 24) + ' h';
  }

  /* ---------- status wording ---------- */
  var LABEL = { scheduled: 'Waiting', at_risk: 'At risk', kept: 'Kept', late: 'Kept late', dropped: 'Dropped', failed: 'Failed' };
  function cls(status) { return status === 'scheduled' ? 'waiting' : status; }
  function isOpen(p) { return p.status === 'scheduled' || p.status === 'at_risk'; }

  /* ---------- hashing (must match lib/ledger.js) ---------- */
  function canonical(v) {
    if (v === null || typeof v !== 'object') { var j = JSON.stringify(v); return j === undefined ? 'null' : j; }
    if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
    var keys = Object.keys(v).filter(function (k) { return v[k] !== undefined; }).sort();
    return '{' + keys.map(function (k) { return JSON.stringify(k) + ':' + canonical(v[k]); }).join(',') + '}';
  }
  async function sha256(text) {
    var buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buf)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
  }
  async function verifyInBrowser(entries) {
    if (!(window.crypto && crypto.subtle)) return { ok: false, reason: 'This browser cannot compute hashes here. Open the page over https.' };
    var sorted = entries.slice().sort(function (a, b) { return a.seq - b.seq; });
    var prev = '0'.repeat(64);
    for (var i = 0; i < sorted.length; i++) {
      var e = sorted[i];
      if (e.seq !== i + 1) return { ok: false, brokenAt: e.seq, reason: 'an entry is missing before this one' };
      if (e.prevHash !== prev) return { ok: false, brokenAt: e.seq, reason: 'it does not link to the entry before it' };
      var again = await sha256(canonical({ seq: e.seq, ts: e.ts, type: e.type, commitmentId: e.commitmentId == null ? null : e.commitmentId, data: e.data == null ? null : e.data, tokens: e.tokens, prevHash: e.prevHash }));
      if (again !== e.hash) return { ok: false, brokenAt: e.seq, reason: 'its contents were changed after it was written' };
      prev = e.hash;
    }
    return { ok: true, length: sorted.length };
  }

  /* ---------- network ---------- */
  async function api(path, opts) {
    var res = await fetch(path, opts);
    var body = null;
    try { body = await res.json(); } catch (e) { /* non-JSON error page */ }
    if (!res.ok) {
      var msg = (body && body.error) || 'The server answered with HTTP ' + res.status + '.';
      if (body && body.errors && body.errors.length) msg += ' ' + body.errors.join(' ');
      if (body && body.detail) msg += ' (' + body.detail + ')';
      throw new Error(msg);
    }
    return body;
  }

  async function refresh() {
    try {
      var results = await Promise.all([api('/api/promises'), api('/api/ledger')]);
      state.promises = results[0].promises;
      state.skew = results[0].now - Date.now();
      state.entries = results[1].entries;
      state.chain = results[1].chain;
      state.tokens = results[1].tokens;
      state.error = null;
      if (state.selected && !state.promises.some(function (p) { return p.id === state.selected; })) state.selected = null;
      if (!state.selected && state.promises.length) state.selected = state.promises[0].id;
    } catch (err) {
      state.error = "Can't reach the ledger: " + err.message + ' Retrying every few seconds.';
    }
    render();
  }

  /* ---------- static parts, built once so typing is never interrupted ---------- */
  var input = h('textarea', { id: 'promise-text', rows: '2', maxlength: '500', placeholder: 'Email my lecturer the draft in 2 minutes unless he has already replied.' });
  input.addEventListener('input', function () { formError.hidden = true; });
  var makeBtn = h('button', { type: 'submit' }, 'Make this promise');
  var formError = h('div', { class: 'alert', role: 'alert', hidden: true });
  var form = h('form', { class: 'make', onsubmit: onMake },
    h('label', { for: 'promise-text' }, 'What should the agent promise?'),
    h('div', { class: 'make-row' }, input, makeBtn),
    h('p', { class: 'hint' }, 'The agent reads this, picks its own times to check back, and acts at the deadline even if this page is closed.'),
    formError
  );

  var banner = h('div', { class: 'preview-banner', hidden: true }, 'Preview mode: a scripted stand-in plays the agent. No model is called and the clock can be skipped forward.');
  var topError = h('div', { class: 'alert', role: 'status', hidden: true });
  var traceBox = h('section', { class: 'trace', 'aria-labelledby': 'trace-h' });
  var spineBox = h('section', { class: 'spine', 'aria-labelledby': 'spine-h' });
  var detailBox = h('section', { class: 'detail', 'aria-labelledby': 'detail-h' });
  var verifyResult = h('span', { class: 'verify-result', role: 'status' });
  var verifyBtn = h('button', { class: 'quiet small', type: 'button', onclick: onVerify }, 'Re-check every entry in this browser');

  root.append(
    banner,
    h('header', null,
      h('h1', null, 'Promise ledger'),
      h('p', { class: 'lede' }, 'An AI that sets its own reminders to keep its promises, and shows its record.')
    ),
    topError,
    form,
    traceBox,
    h('div', { class: 'board' }, spineBox, detailBox),
    h('footer', { class: 'notes' },
      h('div', { class: 'verify-row' }, verifyBtn, verifyResult),
      h('p', null, 'Each entry in the ledger contains the fingerprint of the one before it, so changing an old entry breaks every later one. The button above recomputes them here instead of trusting the server.'),
      h('p', null, 'Messages in this demo go to a sandbox outbox. Nothing is emailed.')
    )
  );

  /* ---------- actions ---------- */
  async function onMake(ev) {
    ev.preventDefault();
    var text = input.value.trim();
    formError.hidden = true;
    if (!text) { showFormError('Type a promise first, for example: "Email my lecturer the draft in 2 minutes unless he replies."'); return; }
    state.busy = true; makeBtn.disabled = true; makeBtn.textContent = 'Planning';
    try {
      var out = await api('/api/promises', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: text }) });
      input.value = '';
      state.selected = out.commitment.id;
      await refresh();
    } catch (err) {
      showFormError(err.message);
    } finally {
      state.busy = false; makeBtn.disabled = false; makeBtn.textContent = 'Make this promise';
    }
  }
  function showFormError(msg) { formError.textContent = msg; formError.hidden = false; }

  async function onReply(from) {
    try {
      await api('/api/inbox', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from: from, text: 'Got it, thanks.' }) });
      await refresh();
    } catch (err) { state.error = err.message; render(); }
  }

  async function onVerify() {
    verifyBtn.disabled = true; verifyResult.className = 'verify-result'; verifyResult.textContent = 'Checking';
    var r = await verifyInBrowser(state.entries);
    verifyBtn.disabled = false;
    if (r.ok) { verifyResult.className = 'verify-result ok'; verifyResult.textContent = 'All ' + r.length + ' entries re-hashed here. The chain is intact.'; }
    else { verifyResult.className = 'verify-result bad'; verifyResult.textContent = r.brokenAt ? 'Entry ' + r.brokenAt + ' fails: ' + r.reason + '.' : r.reason; }
  }

  /* ---------- the pen trace ---------- */
  function renderTrace() {
    var receipts = state.entries.filter(function (e) { return e.type === 'receipt'; }).sort(function (a, b) { return a.ts - b.ts; });
    var kept = state.promises.filter(function (p) { return p.status === 'kept' || p.status === 'late'; }).length;
    var calls = state.entries.filter(function (e) { return e.tokens && (e.tokens.input || e.tokens.output); }).length;

    // Size the drawing to the real container so text stays readable on a phone.
    var avail = (traceBox.clientWidth || window.innerWidth - 32) - 18;
    var W = Math.max(280, Math.min(720, avail)), H = W < 500 ? 180 : 150, L = 30, R = 12, T = 14, B = 24;
    var t0 = state.entries.length ? state.entries[0].ts : now() - 60000;
    var t1 = Math.max(now(), receipts.length ? receipts[receipts.length - 1].ts : 0, t0 + 60000);
    var yMax = Math.max(kept, 3);
    var x = function (t) { return L + ((t - t0) / (t1 - t0)) * (W - L - R); };
    var y = function (n) { return H - B - (n / yMax) * (H - B - T); };

    var d = 'M ' + x(t0) + ' ' + y(0);
    var dots = [];
    receipts.forEach(function (r, i) {
      d += ' L ' + x(r.ts) + ' ' + y(i) + ' L ' + x(r.ts) + ' ' + y(i + 1);
      dots.push(svg('circle', { class: 'dot', cx: x(r.ts), cy: y(i + 1), r: 4 }));
    });
    d += ' L ' + x(t1) + ' ' + y(receipts.length);

    var grid = [];
    for (var n = 0; n <= yMax; n++) {
      grid.push(svg('line', { class: 'axis', x1: L, x2: W - R, y1: y(n), y2: y(n) }));
      var lab = svg('text', { x: L - 8, y: y(n) + 4, 'text-anchor': 'end' }); lab.textContent = String(n); grid.push(lab);
    }
    var xl = svg('text', { x: L, y: H - 6 }); xl.textContent = dayTime(t0);
    var xr = svg('text', { x: W - R, y: H - 6, 'text-anchor': 'end' }); xr.textContent = 'now';
    var pen = svg('path', { class: 'pen' + (state.drawn ? '' : ' draw'), d: d });
    var chart = svg.apply(null, ['svg', { class: 'chart', viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': kept + ' promises kept so far, plotted over time' }].concat(grid, [xl, xr, pen], dots));

    traceBox.replaceChildren(
      h('h2', { id: 'trace-h' }, 'Promises kept over time'),
      h('div', { class: 'trace-figures' },
        h('div', { class: 'figure' }, h('strong', null, String(kept)), h('span', null, 'kept of ' + state.promises.length + ' made')),
        h('div', { class: 'figure' }, h('strong', null, String(state.tokens.input + state.tokens.output)), h('span', null, 'model tokens, ' + calls + ' calls')),
        h('div', { class: 'figure' }, h('strong', null, state.chain && state.chain.ok ? 'Intact' : (state.chain ? 'Broken' : '-')), h('span', null, state.chain ? state.chain.length + ' ledger entries' : 'no ledger yet'))
      ),
      h('div', { class: 'chart-wrap' }, chart),
      h('p', { class: 'hint chart-note' }, 'The model is called only when a promise is made or the agent wakes up. Between wake-ups, nothing runs and no tokens are spent.')
    );
    if (!state.drawn && pen.getTotalLength) {
      try { pen.style.setProperty('--len', String(Math.ceil(pen.getTotalLength()))); } catch (e) { /* not measurable yet */ }
    }
    state.drawn = true;
  }

  /* ---------- the list ---------- */
  function wakeTicks(p) {
    var wk = (p.wakeups || []).slice().sort(function (a, b) { return a.wakeAt - b.wakeAt; });
    return h('span', { class: 'ticks', 'aria-label': wk.length + ' scheduled wake-ups' }, wk.map(function (w) {
      return h('span', { class: 'tick ' + (w.kind === 'deadline' ? 'deadline ' : '') + (w.status === 'done' ? 'done' : ''), title: (w.kind === 'deadline' ? 'Deadline ' : 'Check ') + dayTime(w.wakeAt) });
    }));
  }
  function rowMeta(p) {
    if (p.status === 'kept' || p.status === 'late') {
      var late = p.result && p.result.latenessMs;
      return 'Done ' + clock(p.result.firedAt) + (late > 1000 ? ', ' + span(late) + ' after the deadline' : ', on time');
    }
    if (p.status === 'dropped') return (p.result && p.result.reason) || 'No longer needed.';
    if (p.status === 'failed') return 'Error: ' + ((p.result && p.result.error) || 'unknown');
    var left = p.dueAt - now();
    return left > 0 ? 'Due ' + dayTime(p.dueAt) + ', in ' + span(left) : 'Due now, waiting for the next wake-up';
  }
  function rowFor(p) {
    return h('button', { class: 'row-btn st-' + cls(p.status), type: 'button', 'aria-current': String(p.id === state.selected), onclick: function () { state.selected = p.id; render(); } },
      h('div', { class: 'row-top' }, h('span', { class: 'row-title' }, p.title), h('span', { class: 'chip ' + cls(p.status) }, LABEL[p.status] || p.status)),
      h('div', { class: 'row-meta' }, rowMeta(p), wakeTicks(p))
    );
  }
  function renderSpine() {
    var open = state.promises.filter(isOpen).sort(function (a, b) { return a.dueAt - b.dueAt; });
    var done = state.promises.filter(function (p) { return !isOpen(p); }).sort(function (a, b) {
      return ((b.result && (b.result.firedAt || b.result.at)) || b.createdAt) - ((a.result && (a.result.firedAt || a.result.at)) || a.createdAt);
    });
    var kids = [h('h2', { id: 'spine-h' }, 'Promises'), h('p', { class: 'hint spine-key' }, 'Circles are checks the agent planned and squares are deadlines. Filled means done.')];
    if (!state.promises.length) {
      kids.push(h('p', { class: 'empty' }, 'No promises yet. Type one above and the agent will plan when to check back and when to act.'));
    } else {
      open.forEach(function (p) { kids.push(rowFor(p)); });
      kids.push(h('div', { class: 'now-line' }, 'Now, ' + clock(now())));
      if (done.length) done.forEach(function (p) { kids.push(rowFor(p)); });
      else kids.push(h('p', { class: 'empty' }, 'Nothing has been settled yet. Finished promises appear here with their receipts.'));
    }
    spineBox.replaceChildren.apply(spineBox, kids);
  }

  /* ---------- the detail ---------- */
  var STEP = { promised: 'Promise made', decision: 'Woke up', at_risk: 'Flagged as at risk', retry: 'Retrying', dropped: 'Dropped', failed: 'Gave up', receipt: 'Done', duplicate_suppressed: 'Duplicate prevented', engine_error: 'Internal error' };
  function describe(e) {
    var d = e.data || {};
    if (e.type === 'promised') return d.note || 'The agent planned its wake-ups.';
    if (e.type === 'decision') return (d.action ? 'Decided to ' + d.action.replace('_', ' ') + '. ' : '') + (d.note || '');
    if (e.type === 'receipt') return 'Receipt ' + ((d.receipt && d.receipt.id) || '') + (d.latenessMs > 1000 ? ', ' + span(d.latenessMs) + ' late.' : ', on time.');
    if (e.type === 'retry') return 'Attempt ' + d.attempt + ' of ' + d.maxAttempts + ' failed (' + d.error + '). Next try ' + clock(d.nextTryAt) + '.';
    if (e.type === 'failed') return 'Gave up after ' + d.attempts + ' attempts: ' + d.error;
    if (e.type === 'dropped') return d.reason || '';
    return d.note || d.message || '';
  }
  function renderDetail() {
    var p = state.promises.filter(function (x) { return x.id === state.selected; })[0];
    if (!p) {
      detailBox.replaceChildren(h('h2', { id: 'detail-h' }, 'Details'), h('p', { class: 'empty' }, 'Pick a promise to see the agent\'s plan, each decision it made, and its receipt.'));
      return;
    }
    var log = state.entries.filter(function (e) { return e.commitmentId === p.id; });
    var receipt = log.filter(function (e) { return e.type === 'receipt'; })[0];
    var wk = (p.wakeups || []).slice().sort(function (a, b) { return a.wakeAt - b.wakeAt; });
    var from = p.condition && p.condition.from;
    var kids = [
      h('div', null, h('h2', { id: 'detail-h' }, p.title), h('p', { class: 'said' }, '"' + p.text + '"')),
      h('div', null, h('span', { class: 'chip ' + cls(p.status) }, LABEL[p.status] || p.status), ' ', h('span', { class: 'row-meta' }, rowMeta(p))),
      h('div', null, h('h3', null, 'The agent\'s own wake-up plan'),
        h('ul', { class: 'plan-list' }, wk.map(function (w) {
          return h('li', null, h('span', { class: 'tick ' + (w.kind === 'deadline' ? 'deadline ' : '') + (w.status === 'done' ? 'done' : '') }), w.kind === 'deadline' ? 'Deadline' : 'Check', ' at ' + dayTime(w.wakeAt), h('span', { class: 'row-meta' }, w.status === 'done' ? 'done' : 'pending'));
        }))),
    ];
    if (receipt) kids.push(h('div', { class: 'receipt' }, 'Receipt: sent to ' + (receipt.data.receipt && receipt.data.receipt.to) + ' at ' + clock(receipt.data.firedAt) + ' (' + ((receipt.data.receipt && receipt.data.receipt.mode) || '') + ', id ' + ((receipt.data.receipt && receipt.data.receipt.id) || '') + ').'));
    if (isOpen(p) && from) kids.push(h('div', null, h('button', { class: 'quiet small', type: 'button', onclick: function () { onReply(from); } }, 'Pretend ' + from + ' replied'), h('p', { class: 'hint' }, 'Sandbox only. At the next wake-up the agent should see the reply and drop the promise.')));
    kids.push(h('div', null, h('h3', null, 'What the agent decided'),
      h('ol', { class: 'log-list' }, log.map(function (e) {
        var tk = e.tokens && (e.tokens.input || e.tokens.output) ? ' ' + (e.tokens.input + e.tokens.output) + ' tokens.' : '';
        return h('li', null, h('div', { class: 'when' }, h('strong', { class: 'step' }, STEP[e.type] || e.type), clock(e.ts)), h('div', { class: 'note' }, describe(e)), tk ? h('div', { class: 'when' }, tk.trim()) : null, h('div', { class: 'hash' }, 'entry ' + e.seq + ', fingerprint ' + e.hash.slice(0, 16)));
      }))));
    detailBox.replaceChildren.apply(detailBox, kids);
  }

  function render() {
    topError.hidden = !state.error;
    topError.textContent = state.error || '';
    renderTrace();
    renderSpine();
    renderDetail();
  }

  fetch('/api/mode').then(function (r) { return r.ok ? r.json() : null; }).then(function (m) { if (m && m.preview) { state.preview = true; banner.hidden = false; } }).catch(function () { /* no mode route in production */ });

  render();
  refresh();
  setInterval(refresh, 4000);
  setInterval(function () { renderSpine(); }, 1000);
})();
