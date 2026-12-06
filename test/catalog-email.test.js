import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateSecret } from '../lib/catalog.js';
import { smtpProvider, unsupportedReason } from '../lib/smtp-providers.js';

const PASS = 'abcd efgh ijkl mnop';

test('supported providers are recognised from the address, with the right server', () => {
  assert.deepEqual(smtpProvider('a@Gmail.com'), { label: 'Gmail', host: 'smtp.gmail.com', port: 465, secure: true });
  assert.equal(smtpProvider('a@yahoo.com').host, 'smtp.mail.yahoo.com');
  assert.deepEqual([smtpProvider('a@icloud.com').port, smtpProvider('a@icloud.com').secure], [587, false]);
  assert.equal(smtpProvider('a@zoho.com').host, 'smtp.zoho.com');
  assert.equal(smtpProvider('a@mydomain.com'), null);
});

test('the email tool accepts a supported address with an app password and explains anything else', () => {
  assert.equal(validateSecret('smtp_email', { email: 'me@gmail.com', password: PASS }).ok, true);
  const outlook = validateSecret('smtp_email', { email: 'me@outlook.com', password: PASS });
  assert.equal(outlook.ok, false);
  assert.match(outlook.errors.join(' '), /Outlook and Hotmail/);
  assert.match(unsupportedReason('me@mydomain.com'), /not a supported provider/);
  assert.equal(validateSecret('smtp_email', { email: 'me@mydomain.com', password: PASS }).ok, false);
  assert.match(validateSecret('smtp_email', { email: 'nope', password: 'short' }).errors.join(' '), /does not look right/);
});
