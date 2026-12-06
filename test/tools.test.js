import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CATALOG, validateSecret, publicCatalog, promptCatalog, needsSecret } from '../lib/catalog.js';
import { sealSecret, openSecret } from '../lib/grants.js';
import { runTool, ToolError } from '../lib/runners.js';
import { SandboxMail } from '../lib/tools.js';

const ESCROW = 'x'.repeat(40);
const TOKEN = '123456789:ABCdefGhIJKlmNoPQRsTUVwxyZ_-01234';
const KEY = 're_abcdef123456';
const TOPIC = 'my-very-secret-topic-77';
const ids = { commitmentId: 'c1', owner: 'o1' };

function fakeFetch(reply, log = []) {
  return async (url, init) => {
    log.push({ url, init, body: init.body });
    const r = typeof reply === 'function' ? reply(url, init) : reply;
    return { ok: r.status === undefined || r.status < 400, status: r.status ?? 200, text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {})) };
  };
}

test('catalog: only the sandbox outbox is honest about delivering to no one', () => {
  assert.equal(CATALOG.sandbox_outbox.delivers, false);
  for (const k of ['ntfy_push', 'telegram_message', 'resend_email']) assert.equal(CATALOG[k].delivers, true);
  assert.equal(needsSecret('sandbox_outbox'), false);
  assert.equal(needsSecret('telegram_message'), true);
});

test('catalog: what the client and the model can see contains no patterns and no secrets', () => {
  const pub = JSON.stringify(publicCatalog());
  const prompt = JSON.stringify(promptCatalog());
  assert.ok(!pub.includes('botToken":"'), 'the client gets field names and shapes, never values');
  for (const t of promptCatalog()) {
    assert.deepEqual(Object.keys(t).sort(), ['delivers', 'name', 'needsConnection', 'summary']);
  }
  assert.ok(!prompt.includes('botToken') && !prompt.includes('apiKey'), 'no field definitions reach the model');
});

test('validateSecret accepts exact fields, rejects missing, malformed and extra ones', () => {
  assert.equal(validateSecret('telegram_message', { botToken: TOKEN, chatId: '-1001234' }).ok, true);
  const bad = validateSecret('telegram_message', { botToken: 'nope', chatId: '', extra: 'x' });
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join(' '), /Bot token does not look right/);
  assert.match(bad.errors.join(' '), /Chat ID is required/);
  assert.match(bad.errors.join(' '), /unexpected field "extra"/);
  assert.equal(validateSecret('nonexistent', {}).ok, false);
  assert.equal(validateSecret('ntfy_push', { topic: 'short' }).ok, false);
});

test('grants: seal then open round-trips, and tampering, a wrong key or a moved promise all fail', () => {
  const sealed = sealSecret({ apiKey: KEY, from: 'a@b.co' }, ESCROW, ids);
  assert.deepEqual(openSecret(sealed, ESCROW, ids), { apiKey: KEY, from: 'a@b.co' });
  assert.ok(!JSON.stringify(sealed).includes(KEY), 'ciphertext must not contain the key');
  assert.throws(() => openSecret(sealed, 'y'.repeat(40), ids));
  assert.throws(() => openSecret(sealed, ESCROW, { ...ids, commitmentId: 'c2' }));
  assert.throws(() => openSecret(sealed, ESCROW, { ...ids, owner: 'o2' }));
  assert.throws(() => openSecret({ ...sealed, data: Buffer.from('tampered').toString('base64') }, ESCROW, ids));
  assert.throws(() => sealSecret({ a: 1 }, 'too short', ids), /at least 32/);
});

test('ntfy: posts the message to the topic and returns a masked receipt', async () => {
  const log = [];
  const r = await runTool('ntfy_push', { action: { subject: 'Draft due', body: 'Send it' }, secret: { topic: TOPIC }, fetchImpl: fakeFetch({ body: { id: 'n1' } }, log), now: 5, idempotencyKey: 'k' });
  assert.equal(log[0].url, `https://ntfy.sh/${TOPIC}`);
  assert.equal(log[0].body, 'Send it');
  assert.equal(log[0].init.headers.Title, 'Draft due');
  assert.equal(r.id, 'n1');
  assert.ok(!r.to.includes(TOPIC), 'receipt must not reveal the full topic');
  assert.equal(r.delivered, true);
});

test('telegram: posts to the bot API with the chat id and fails when ok is not true', async () => {
  const log = [];
  const r = await runTool('telegram_message', { action: { subject: 'S', body: 'B' }, secret: { botToken: TOKEN, chatId: '-1001234' }, fetchImpl: fakeFetch({ body: { ok: true, result: { message_id: 42 } } }, log), now: 1, idempotencyKey: 'k' });
  assert.equal(log[0].url, `https://api.telegram.org/bot${TOKEN}/sendMessage`);
  assert.deepEqual(JSON.parse(log[0].body), { chat_id: '-1001234', text: 'S\n\nB' });
  assert.equal(r.id, '42');
  await assert.rejects(() => runTool('telegram_message', { action: { body: 'B' }, secret: { botToken: TOKEN, chatId: '-1001234' }, fetchImpl: fakeFetch({ body: { ok: false, description: 'chat not found' } }), now: 1, idempotencyKey: 'k' }), /chat not found/);
});

test('resend: sends with the bearer key and an idempotency key, and validates the recipient', async () => {
  const log = [];
  const r = await runTool('resend_email', { action: { to: 'prof@uni.edu', subject: 'Draft', body: 'Attached' }, secret: { apiKey: KEY, from: 'me@mydomain.com' }, fetchImpl: fakeFetch({ body: { id: 'e1' } }, log), now: 1, idempotencyKey: 'promise:c1' });
  assert.equal(log[0].url, 'https://api.resend.com/emails');
  assert.equal(log[0].init.headers.authorization, `Bearer ${KEY}`);
  assert.equal(log[0].init.headers['Idempotency-Key'], 'promise:c1');
  assert.deepEqual(JSON.parse(log[0].body).to, ['prof@uni.edu']);
  assert.equal(r.to, 'prof@uni.edu');
  await assert.rejects(() => runTool('resend_email', { action: { to: 'not-an-email', body: 'x' }, secret: { apiKey: KEY, from: 'me@x.co' }, fetchImpl: fakeFetch({}), now: 1, idempotencyKey: 'k' }), /valid recipient/);
});

test('no error path ever contains a secret value', async () => {
  const cases = [
    ['telegram_message', { botToken: TOKEN, chatId: '-1001234' }, { status: 401, body: { description: `Unauthorized ${TOKEN}` } }],
    ['resend_email', { apiKey: KEY, from: 'me@x.co' }, { status: 403, body: { message: `bad key ${KEY}` } }],
    ['ntfy_push', { topic: TOPIC }, { status: 500, body: `topic ${TOPIC} exploded` }],
  ];
  for (const [kind, secret, reply] of cases) {
    const err = await runTool(kind, { action: { to: 'a@b.co', body: 'x' }, secret, fetchImpl: fakeFetch(reply), now: 1, idempotencyKey: 'k' }).catch((e) => e);
    assert.ok(err instanceof ToolError, kind);
    for (const v of Object.values(secret)) assert.ok(!err.message.includes(v), `${kind} leaked ${v}`);
  }
  // network failures too
  const boom = async () => { throw new Error(`connect failed for https://api.telegram.org/bot${TOKEN}/sendMessage`); };
  const err = await runTool('telegram_message', { action: { body: 'x' }, secret: { botToken: TOKEN, chatId: '-1001234' }, fetchImpl: boom, now: 1, idempotencyKey: 'k' }).catch((e) => e);
  assert.ok(!err.message.includes(TOKEN));
});

test('sandbox outbox is idempotent, labels itself undelivered, and unknown tools are refused', async () => {
  const mail = new SandboxMail();
  const args = { action: { to: 'a@b.co', subject: 's', body: 'b' }, now: 1, idempotencyKey: 'k1', mail, owner: 'o1' };
  const a = await runTool('sandbox_outbox', args);
  const b = await runTool('sandbox_outbox', args);
  assert.equal(a.delivered, false);
  assert.equal(mail.outbox.length, 1);
  assert.equal(a.id, b.id);
  await assert.rejects(() => runTool('teleport', { ...args }), /no tool called "teleport"/);
});
