import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateSecret, publicCatalog } from '../lib/catalog.js';

const KEY = 're_abcdef123456';

test('Resend From addresses on free-mail domains are rejected with a reason, others pass', () => {
  for (const from of ['me@gmail.com', 'Me <me@icloud.com>', 'x@Yahoo.com', 'x@outlook.com']) {
    const r = validateSecret('resend_email', { apiKey: KEY, from });
    assert.equal(r.ok, false, from);
    assert.match(r.errors.join(' '), /free-mail address/);
  }
  for (const from of ['me@mydomain.com', 'Prof Bot <bot@lab.example.edu>', 'onboarding@resend.dev']) {
    assert.equal(validateSecret('resend_email', { apiKey: KEY, from }).ok, true, from);
  }
  assert.equal(validateSecret('resend_email', { apiKey: KEY, from: 'not an address' }).ok, false);
});

test('the browser is told the free-mail rule so it can check before sending', () => {
  const f = publicCatalog().resend_email.fields.find((x) => x.name === 'from');
  assert.ok(f.not && f.notMessage);
  assert.equal(new RegExp(f.not, f.notFlags).test('me@gmail.com'), true);
});
