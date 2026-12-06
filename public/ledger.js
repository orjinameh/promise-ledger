/* Promise ledger interface. Plain JavaScript on purpose: no build step, and every string
   from the model or a user goes in through textContent, never innerHTML. */
(function () {
  'use strict';

  var root = document.getElementById('app');
  if (!root) return;

  var state = { promises: [], serverNow: Date.now(), skew: 0, entries: [], showcase: null, keyUnsaved: false, chain: null, tokens: { input: 0, output: 0 }, selected: null, error: null, busy: false, preview: false, drawn: false, tools: null, serverHeldKeys: false };

  /* ---------- visitor key: made here, kept here, sent as a header ---------- */
  var KEY_RE = /^[A-Za-z0-9_-]{32,128}$/;
  function getOwnerKey() {
    try {
      var saved = localStorage.getItem('pl_owner');
      if (saved && KEY_RE.test(saved)) return saved;
    } catch (e) { /* storage blocked */ }
    var bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    var key = btoa(String.fromCharCode.apply(null, bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    try { localStorage.setItem('pl_owner', key); } catch (e) { state.keyUnsaved = true; }
    return key;
  }
  var ownerKey = getOwnerKey();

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
  var LABEL = { needs_setup: 'Needs a key', scheduled: 'Waiting', at_risk: 'At risk', kept: 'Kept', late: 'Kept late', dropped: 'Dropped', failed: 'Failed' };
  function cls(status) { return status === 'scheduled' ? 'waiting' : status; }
  function isOpen(p) { return p.status === 'needs_setup' || p.status === 'scheduled' || p.status === 'at_risk'; }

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
      var again = await sha256(canonical({ chain: e.chain, seq: e.seq, ts: e.ts, type: e.type, commitmentId: e.commitmentId == null ? null : e.commitmentId, data: e.data == null ? null : e.data, tokens: e.tokens, prevHash: e.prevHash }));
      if (again !== e.hash) return { ok: false, brokenAt: e.seq, reason: 'its contents were changed after it was written' };
      prev = e.hash;
    }
    return { ok: true, length: sorted.length };
  }

  /* ---------- network ---------- */
  async function api(path, opts) {
    opts = opts || {};
    opts.headers = Object.assign({ 'x-owner': ownerKey }, opts.headers || {});
    var res = await fetch(path, opts);
    var body = null;
    try { body = await res.json(); } catch (e) { /* non-JSON error page */ }
    if (!res.ok) {
      var msg = (body && body.error) || 'The server answered with HTTP ' + res.status + '.';
      if (body && body.errors && body.errors.length) msg += ' ' + body.errors.join(' ');
      if (body && body.detail) msg += ' (' + body.detail + ')';
      var failure = new Error(msg);
      failure.body = body;
      throw failure;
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
    api('/api/showcase').then(function (sc) { state.showcase = sc; renderShowcase(); }).catch(function () { /* optional */ });
  }

  /* ---------- static parts, built once so typing is never interrupted ---------- */
  var input = h('textarea', { id: 'promise-text', rows: '2', maxlength: '500', placeholder: 'Message me on Telegram in 2 minutes to submit my draft.' });
  input.addEventListener('input', function () { formError.hidden = true; wishBox.hidden = true; });
  var makeBtn = h('button', { type: 'submit' }, 'Make this promise');
  var formError = h('div', { class: 'alert', role: 'alert', hidden: true });
  var wishText = '', wishReason = '';
  var wishMsg = h('p', { class: 'hint', role: 'status' });
  var wishYes = h('button', { class: 'quiet small', type: 'button' }, 'Yes, log this request');
  var wishNo = h('button', { class: 'quiet small', type: 'button' }, 'No thanks');
  var wishBox = h('div', { class: 'wish', hidden: true },
    h('strong', null, 'Help the builder fix this?'),
    h('p', null, 'I can log this request so the builder can see what people ask for that I cannot do yet, and add it as a feature. It is stored encrypted, only the builder can read it, and it is not linked to you. Only your request and my reason are sent.'),
    h('div', { class: 'key-actions' }, wishYes, wishNo), wishMsg);
  wishYes.addEventListener('click', async function () {
    wishYes.disabled = true; wishNo.disabled = true;
    try {
      await api('/api/wishes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: wishText, reason: wishReason }) });
      wishMsg.textContent = 'Logged. Thank you.';
      wishYes.hidden = true; wishNo.hidden = true;
    } catch (e) { wishMsg.textContent = e.message; wishYes.disabled = false; wishNo.disabled = false; }
  });
  wishNo.addEventListener('click', function () { wishBox.hidden = true; });
  var form = h('form', { class: 'make', onsubmit: onMake },
    h('label', { for: 'promise-text' }, 'What should the agent promise?'),
    h('div', { class: 'make-row' }, input, makeBtn),
    h('p', { class: 'hint' }, 'The agent reads this, picks its own tool and its own times to check back, and acts at the deadline with this page closed. If it cannot do what you ask, it says so instead of promising.'),
    formError,
    wishBox
  );

  var banner = h('div', { class: 'preview-banner', hidden: true }, 'Preview mode: a scripted stand-in plays the model and tool servers. Nothing is sent anywhere and the clock can be skipped forward.');
  var topError = h('div', { class: 'alert', role: 'status', hidden: true });
  var traceBox = h('section', { class: 'trace', 'aria-labelledby': 'trace-h' });
  var spineBox = h('section', { class: 'spine', 'aria-labelledby': 'spine-h' });
  var detailBox = h('section', { class: 'detail', 'aria-labelledby': 'detail-h' });
  var showcaseBox = h('section', { class: 'showcase', 'aria-labelledby': 'showcase-h', hidden: true });
  var keyInput = h('input', { type: 'text', readonly: true, value: ownerKey, 'aria-label': 'Your private key', class: 'keyfield' });
  var restoreInput = h('input', { type: 'text', 'aria-label': 'Key to use instead', placeholder: 'Paste a saved key', class: 'keyfield' });
  var keyMsg = h('p', { class: 'hint', role: 'status' });
  var keyPanel = h('details', { class: 'keybox' },
    h('summary', null, 'Your private key'),
    h('p', null, 'Your promises are private to this browser. This key is how the server knows they are yours, and it keeps only a fingerprint of it. If you clear this browser\'s data you lose access to your promises, unless you saved the key.'),
    keyInput,
    h('div', { class: 'key-actions' },
      h('button', { class: 'quiet small', type: 'button', onclick: function () {
        if (navigator.clipboard) navigator.clipboard.writeText(ownerKey).then(function () { keyMsg.textContent = 'Copied. Keep it somewhere only you can read.'; }, function () { keyInput.select(); keyMsg.textContent = 'Select the key above and copy it yourself.'; });
        else { keyInput.select(); keyMsg.textContent = 'Select the key above and copy it yourself.'; }
      } }, 'Copy key')),
    h('label', { for: '' }, 'Use a different key'),
    restoreInput,
    h('div', { class: 'key-actions' },
      h('button', { class: 'quiet small', type: 'button', onclick: function () {
        var k = restoreInput.value.trim();
        if (!KEY_RE.test(k)) { keyMsg.textContent = 'That is not a valid key. It should be 32 to 128 letters, numbers, dashes or underscores.'; return; }
        try { localStorage.setItem('pl_owner', k); location.reload(); } catch (e) { keyMsg.textContent = 'This browser would not save the key. Allow site storage and try again.'; }
      } }, 'Use this key')),
    keyMsg
  );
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
    showcaseBox,
    h('footer', { class: 'notes' },
      h('div', { class: 'verify-row' }, verifyBtn, verifyResult),
      h('p', null, 'Each entry in the ledger contains the fingerprint of the one before it, so changing an old entry breaks every later one. The button above recomputes them here instead of trusting the server.'),
      keyPanel,
      h('p', null, 'The demo outbox delivers to no one, and its receipts say so. Real tools (phone push, Telegram, email) send only after you hand over a key for that one promise.'), state.build ? h('p', { class: 'hint' }, 'Running commit ' + state.build + '. Compare it with the latest commit in the repository.') : null
    )
  );

  /* ---------- tools, keys and the optional vault ---------- */
  function b64(buf) { return btoa(String.fromCharCode.apply(null, new Uint8Array(buf))); }
  function unb64(t) { return Uint8Array.from(atob(t), function (c) { return c.charCodeAt(0); }).buffer; }
  async function vaultKey(pass, salt) {
    var base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: salt, iterations: 250000, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  function vaultRaw() { try { return JSON.parse(localStorage.getItem('pl_vault') || 'null'); } catch (e) { return null; } }
  async function vaultOpen(pass) {
    var v = vaultRaw();
    if (!v) return {};
    try {
      var key = await vaultKey(pass, unb64(v.salt));
      var plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(v.iv) }, key, unb64(v.data));
      return JSON.parse(new TextDecoder().decode(plain));
    } catch (e) { throw new Error('That passphrase does not open the saved keys.'); }
  }
  async function vaultSave(pass, tool, values) {
    var all = await vaultOpen(pass);
    all[tool] = values;
    var salt = crypto.getRandomValues(new Uint8Array(16));
    var iv = crypto.getRandomValues(new Uint8Array(12));
    var key = await vaultKey(pass, salt);
    var data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, new TextEncoder().encode(JSON.stringify(all)));
    try {
      localStorage.setItem('pl_vault', JSON.stringify({ salt: b64(salt), iv: b64(iv), data: b64(data) }));
      var names = Object.keys(all);
      localStorage.setItem('pl_tools', JSON.stringify(names));
    } catch (e) { throw new Error('This browser would not save the keys. Allow site storage and try again.'); }
  }
  function savedTools() { try { return JSON.parse(localStorage.getItem('pl_tools') || '[]'); } catch (e) { return []; } }

  var dlg = h('dialog', { class: 'connect', 'aria-labelledby': 'connect-h' });
  dlg.addEventListener('click', function (ev) { if (ev.target === dlg) dlg.close(); });
  document.body.append(dlg);

  function openConnect(p) {
    var spec = state.tools && p.action && state.tools[p.action.kind];
    if (!spec) return;
    var err = h('div', { class: 'alert', role: 'alert', hidden: true });
    var fail = function (m) { err.textContent = m; err.hidden = false; };
    var inputs = {};
    var fieldEls = spec.fields.map(function (f) {
      var el = h('input', { type: f.secret ? 'password' : 'text', autocomplete: 'off', spellcheck: 'false', id: 'f-' + f.name, class: 'keyfield' });
      inputs[f.name] = el;
      return h('div', { class: 'field' }, h('label', { for: 'f-' + f.name }, f.label), el, h('p', { class: 'hint' }, f.help));
    });
    function collect() {
      var values = {};
      for (var i = 0; i < spec.fields.length; i++) {
        var f = spec.fields[i], v = inputs[f.name].value.trim();
        if (!v) { fail(f.label + ' is required.'); return null; }
        if (!new RegExp(f.pattern).test(v)) { fail(f.label + ' does not look right.'); return null; }
        if (f.not && new RegExp(f.not, f.notFlags || '').test(v)) { fail(f.label + ' ' + f.notMessage); return null; }
        values[f.name] = v;
      }
      return values;
    }
    async function send(values, btn) {
      btn.disabled = true;
      try {
        await api('/api/promises/' + encodeURIComponent(p.id) + '/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool: p.action.kind, mode: 'escrow', secret: values }) });
        dlg.close();
        await refresh();
      } catch (e) { fail(e.message); btn.disabled = false; }
    }
    var remember = h('input', { type: 'checkbox', id: 'remember' });
    var pass = h('input', { type: 'password', id: 'pass', autocomplete: 'off', class: 'keyfield', placeholder: 'For example: quiet-lantern-orbit-seven' });
    var passWrap = h('div', { class: 'passwrap', hidden: true }, h('label', { for: 'pass' }, 'Choose a passphrase'), pass, h('p', { class: 'hint' }, 'Three or four random words work well. At least 8 characters. If you forget it, paste the key again and choose a new one.'));
    remember.addEventListener('change', function () { passWrap.hidden = !remember.checked; });
    var go = h('button', { type: 'button' }, 'Hand over for this promise');
    go.addEventListener('click', async function () {
      err.hidden = true;
      var values = collect(); if (!values) return;
      if (remember.checked) {
        if (pass.value.length < 8) return fail('Use a passphrase of at least 8 characters to save keys in this browser.');
        try { await vaultSave(pass.value, p.action.kind, values); } catch (e) { return fail(e.message); }
      }
      send(values, go);
    });
    var saved = savedTools().indexOf(p.action.kind) >= 0;
    var unlockPass = h('input', { type: 'password', id: 'unlock', autocomplete: 'off', class: 'keyfield', placeholder: 'Passphrase' });
    var unlockBtn = h('button', { class: 'quiet', type: 'button' }, 'Use the saved key');
    unlockBtn.addEventListener('click', async function () {
      err.hidden = true;
      try {
        var all = await vaultOpen(unlockPass.value);
        if (!all[p.action.kind]) return fail('No saved key for ' + spec.label + '.');
        send(all[p.action.kind], unlockBtn);
      } catch (e) { fail(e.message); }
    });
    var body = [
      h('h2', { id: 'connect-h' }, 'Hand over your ' + spec.label + ' key'),
      h('p', null, 'This promise has to be kept while this page is closed, so the server needs the key for it.' + (p.offsets ? ' Your countdown (' + span(p.offsets.dueMs) + ') starts when you hand it over.' : '')),
      h('div', { class: 'safety' },
        h('strong', null, 'How safe is that?'),
        h('ul', null,
          h('li', null, 'The server seals the key (AES-256-GCM) before storing it, tied to this one promise and your private key.'),
          h('li', null, 'It is used once, at the deadline, then deleted. It also expires on its own a day after the deadline, and you can take it back at any time.'),
          h('li', null, 'It never appears in the ledger, the logs, an API response, or anything the model reads.'),
          h('li', null, 'The code is public, so you can read exactly what it does. What it cannot prove is that the live server runs that code, or that nobody can read the database or settings while a key is held. The commit shown at the bottom of this page tells you which version is running.'),
          h('li', null, 'So give it the least you can: a throwaway or test account, or a key that can only do this one job, and revoke it as soon as the promise ends.'))),
    ];
    if (saved) body.push(h('div', { class: 'field' }, h('label', { for: 'unlock' }, 'You saved a ' + spec.label + ' key in this browser'), unlockPass, h('div', { class: 'key-actions' }, unlockBtn)), h('p', { class: 'hint' }, 'Or enter a new one:'));
    body.push.apply(body, fieldEls);
    body.push(
      h('div', { class: 'field check' },
        h('div', null, remember, h('label', { for: 'remember' }, 'Remember this key on this device (optional)')),
        h('p', { class: 'hint' }, 'Saves the key in this browser, locked with a passphrase you choose, so next time you only type the passphrase. The server never sees it. Skip this if you do not want the key stored here.'),
        passWrap),
      err,
      h('div', { class: 'key-actions' }, go, h('button', { class: 'quiet', type: 'button', onclick: function () { dlg.close(); } }, 'Not now'))
    );
    if (!state.serverHeldKeys) { body = [h('h2', { id: 'connect-h' }, 'This server cannot hold keys'), h('p', null, 'The person running it has not set ESCROW_SECRET, so real tools cannot be used while you are away.'), h('button', { class: 'quiet', type: 'button', onclick: function () { dlg.close(); } }, 'Close')]; }
    dlg.replaceChildren.apply(dlg, body);
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
  }

  async function onRevoke(p) {
    try {
      await api('/api/promises/' + encodeURIComponent(p.id) + '/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool: p.action.kind, mode: 'revoke' }) });
      await refresh();
    } catch (e) { state.error = e.message; render(); }
  }

  /* ---------- actions ---------- */
  async function onMake(ev) {
    ev.preventDefault();
    var text = input.value.trim();
    formError.hidden = true;
    if (!text) { showFormError('Type a promise first, for example: "Message me on Telegram in 2 minutes to submit my draft."'); return; }
    state.busy = true; makeBtn.disabled = true; makeBtn.textContent = 'Planning';
    try {
      var out = await api('/api/promises', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: text }) });
      input.value = '';
      state.selected = out.commitment.id;
      await refresh();
      if (out.commitment.status === 'needs_setup') openConnect(out.commitment);
    } catch (err) {
      showFormError(err.message);
      if (err.body && err.body.cannot && err.body.wishlist) {
        wishText = text; wishReason = err.body.reason || '';
        wishMsg.textContent = ''; wishYes.hidden = false; wishNo.hidden = false; wishYes.disabled = false; wishNo.disabled = false;
        wishBox.hidden = false;
      }
    } finally {
      state.busy = false; makeBtn.disabled = false; makeBtn.textContent = 'Make this promise';
    }
  }
  function showFormError(msg) { formError.textContent = msg; formError.hidden = false; }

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
    if (p.status === 'needs_setup') return p.offsets
      ? 'Needs your ' + ((p.needs && p.needs.label) || 'tool') + ' key. The countdown starts when you hand it over.'
      : 'Needs your ' + ((p.needs && p.needs.label) || 'tool') + ' key before ' + dayTime(p.dueAt) + ', or it cannot be kept.';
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

  /* ---------- what to do when something fails ---------- */
  function fixFor(p) {
    var e = String((p.result && p.result.error) || '');
    var tool = p.action && p.action.kind;
    if (/rejected the login/i.test(e)) return ['Gmail, Yahoo, iCloud and Zoho need an app password, not your normal password.', 'For Gmail: turn on 2-Step Verification, then create an app password in your Google Account security settings and use the 16 letters it shows.', 'Make the promise again and hand over the new app password.'];
    if (/refused the recipient|valid recipient/i.test(e)) return ['The mail server refused the address the email was going to. Check the address in your promise for typos.', 'Then make the promise again.'];
    if (/nodemailer/i.test(e)) return ['The server this app runs on is missing its email package. If you run this app, run npm install and redeploy.'];
    if (/could not be reached|HTTP 5\d\d/i.test(e)) return ['The service could not be reached. This is usually temporary.', 'Make the promise again in a minute.'];
    if (/HTTP 401|HTTP 403|unauthori|invalid api key/i.test(e)) return ['The service rejected the key. Check it is correct, still active, and allowed to send.', 'Make the promise again and hand over a fresh key.'];
    if (/chat not found|bot was blocked|forbidden/i.test(e)) return ['Open your bot in Telegram and press Start, so it is allowed to message you.', 'Check the chat ID is the number of that chat.', 'Then make the promise again.'];
    if (/never connected|never provided|was not connected/i.test(e)) return ['No key was handed over before the deadline, so the agent could not act.', 'Make the promise again and hand over the key when asked.'];
    if (/timed out|network|fetch|ENOTFOUND|ECONN/i.test(e)) return ['The service could not be reached. This is usually temporary.', 'Make the promise again in a minute.'];
    return tool ? ['Nothing was sent. Check the error above, fix what it names, then make the promise again.'] : null;
  }

  /* ---------- the detail ---------- */
  var STEP = { clock_started: 'Countdown started', connected: 'Connection', promised: 'Promise made', decision: 'Woke up', at_risk: 'Flagged as at risk', retry: 'Retrying', dropped: 'Dropped', failed: 'Gave up', receipt: 'Done', duplicate_suppressed: 'Duplicate prevented', engine_error: 'Internal error' };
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
    var kids = [
      h('div', null, h('h2', { id: 'detail-h' }, p.title), h('p', { class: 'said' }, '"' + p.text + '"')),
      h('div', null, h('span', { class: 'chip ' + cls(p.status) }, LABEL[p.status] || p.status), ' ', h('span', { class: 'row-meta' }, rowMeta(p))),
      h('div', null, h('h3', null, 'The agent\'s own wake-up plan'),
        !wk.length && p.offsets ? h('p', { class: 'hint' }, 'The agent plans its checks once the key is in, so the time you asked for ("' + span(p.offsets.dueMs) + '") counts from then.') : null,
        h('ul', { class: 'plan-list' }, wk.map(function (w) {
          return h('li', null, h('span', { class: 'tick ' + (w.kind === 'deadline' ? 'deadline ' : '') + (w.status === 'done' ? 'done' : '') }), w.kind === 'deadline' ? 'Deadline' : 'Check', ' at ' + dayTime(w.wakeAt), h('span', { class: 'row-meta' }, w.status === 'done' ? 'done' : 'pending'));
        }))),
    ];
    if (receipt) {
      var rc = receipt.data.receipt || {};
      kids.push(h('div', { class: 'receipt' }, rc.delivered === false
        ? 'Receipt: written to the demo outbox at ' + clock(receipt.data.firedAt) + '. It was delivered to no one (id ' + (rc.id || '') + ').'
        : 'Receipt: sent to ' + (rc.to || '') + ' at ' + clock(receipt.data.firedAt) + ' (' + (rc.mode || '') + ', id ' + (rc.id || '') + ').'));
    }
    if (p.status === 'failed') {
      var steps = fixFor(p);
      if (steps) kids.push(h('div', { class: 'fix' }, h('strong', null, 'What you can do'), h('ul', null, steps.map(function (t) { return h('li', null, t); })),
        h('button', { class: 'quiet small', type: 'button', onclick: function () { input.value = p.text; input.focus(); window.scrollTo({ top: 0, behavior: 'smooth' }); } }, 'Make it again')));
    }
    var spec = state.tools && p.action && state.tools[p.action.kind];
    if (p.status === 'needs_setup' && spec) kids.push(h('div', null, h('button', { type: 'button', onclick: function () { openConnect(p); } }, 'Hand over the ' + spec.label + ' key'), h('p', { class: 'hint' }, 'Without it the agent cannot keep this promise while you are away, and it will say so at the deadline.')));
    if (isOpen(p) && p.connection && p.connection.mode === 'escrow') kids.push(h('div', null, h('button', { class: 'quiet small', type: 'button', onclick: function () { onRevoke(p); } }, 'Take the key back from the server'), h('p', { class: 'hint' }, 'The server deletes its copy now. The promise then needs a key again.')));
    kids.push(h('div', null, h('h3', null, 'What the agent decided'),
      h('ol', { class: 'log-list' }, log.map(function (e) {
        var tk = e.tokens && (e.tokens.input || e.tokens.output) ? ' ' + (e.tokens.input + e.tokens.output) + ' tokens.' : '';
        return h('li', null, h('div', { class: 'when' }, h('strong', { class: 'step' }, STEP[e.type] || e.type), clock(e.ts)), h('div', { class: 'note' }, describe(e)), tk ? h('div', { class: 'when' }, tk.trim()) : null, h('div', { class: 'hash' }, 'entry ' + e.seq + ', fingerprint ' + e.hash.slice(0, 16)));
      }))));
    detailBox.replaceChildren.apply(detailBox, kids);
  }

  function renderShowcase() {
    var sc = state.showcase;
    if (!sc || !sc.promises || !sc.promises.length) { showcaseBox.hidden = true; return; }
    showcaseBox.hidden = false;
    var kids = [
      h('h2', { id: 'showcase-h' }, 'Promises the builder is keeping'),
      h('p', { class: 'hint spine-key' }, 'Anyone can watch these. They were set up in advance and run on the same heartbeat as yours. ' + (sc.chain && sc.chain.ok ? 'Their ledger is intact (' + sc.chain.length + ' entries).' : 'Their ledger could not be verified.'))
    ];
    sc.promises.forEach(function (p) {
      kids.push(h('div', { class: 'row-btn static st-' + cls(p.status) },
        h('div', { class: 'row-top' }, h('span', { class: 'row-title' }, p.title), h('span', { class: 'chip ' + cls(p.status) }, LABEL[p.status] || p.status)),
        h('div', { class: 'row-meta' }, rowMeta(p), wakeTicks(p))
      ));
    });
    showcaseBox.replaceChildren.apply(showcaseBox, kids);
  }

  function render() {
    topError.hidden = !state.error;
    topError.textContent = state.error || '';
    renderTrace();
    renderSpine();
    renderDetail();
    renderShowcase();
  }

  fetch('/api/mode').then(function (r) { return r.ok ? r.json() : null; }).then(function (m) { if (m && m.preview) { state.preview = true; banner.hidden = false; } }).catch(function () { /* no mode route in production */ });

  api('/api/tools').then(function (t) { state.tools = t.tools; state.serverHeldKeys = t.serverHeldKeys; state.build = t.build || null; render(); }).catch(function () { /* the interface still works without it */ });
  render();
  refresh();
  setInterval(refresh, 4000);
  setInterval(function () { renderSpine(); renderShowcase(); }, 1000);
})();
