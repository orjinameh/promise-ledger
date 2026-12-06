import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CATALOG, validateSecret, publicCatalog, promptCatalog, needsSecret } from '../lib/catalog.js';
import { sealSecret, openSecret } from '../lib/grants.js';
import { runTool, verifyTool, ToolError } from '../lib/runners.js';
import { SandboxMail } from '../lib/tools.js';

const ESCROW = 'x'.repeat(40);
const TOKEN = '123456789:ABCdefGhIJKlmNoPQRsTUVwxyZ_-01234';
const KEY = 'abcd efgh ijkl mnop';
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
  for (const k of ['ntfy_push', 'telegram_message', 'smtp_email']) assert.equal(CATALOG[k].delivers, true);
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
  assert.ok(!prompt.includes('botToken') && !prompt.includes('password'), 'no field definitions reach the model');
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
  const sealed = sealSecret({ email: 'a@gmail.com', password: KEY }, ESCROW, ids);
  assert.deepEqual(openSecret(sealed, ESCROW, ids), { email: 'a@gmail.com', password: KEY });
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

function fakeTransport(over = {}) {
  const made = [];
  const createTransport = (opts) => {
    const t = {
      opts, sent: [], closed: false,
      verify: async () => { if (over.verifyError) throw over.verifyError; return true; },
      sendMail: async (m) => { if (over.sendError) throw over.sendError; t.sent.push(m); return { messageId: '<abc@gmail.com>', rejected: over.rejected ?? [] }; },
      close: () => { t.closed = true; },
    };
    made.push(t);
    return t;
  };
  return { createTransport, made };
}

test('smtp: picks the mail server from the address, sends from the person\'s own mailbox, and closes', async () => {
  const f = fakeTransport();
  const r = await runTool('smtp_email', { action: { to: 'prof@uni.edu', subject: 'Draft', body: 'Attached' }, secret: { email: 'me@gmail.com', password: KEY }, createTransport: f.createTransport, now: 7, idempotencyKey: 'promise:c1' });
  const t = f.made[0];
  assert.equal(t.opts.host, 'smtp.gmail.com');
  assert.equal(t.opts.port, 465);
  assert.equal(t.opts.secure, true);
  assert.deepEqual(t.opts.auth, { user: 'me@gmail.com', pass: KEY });
  assert.deepEqual(t.sent[0], { from: 'me@gmail.com', to: 'prof@uni.edu', subject: 'Draft', text: 'Attached' });
  assert.equal(t.closed, true);
  assert.equal(r.to, 'prof@uni.edu');
  assert.equal(r.delivered, true);
  assert.match(r.note, /accepted by the mail server/);
  const icloud = fakeTransport();
  await runTool('smtp_email', { action: { to: 'a@b.co', body: 'x' }, secret: { email: 'me@icloud.com', password: KEY }, createTransport: icloud.createTransport, now: 1, idempotencyKey: 'k' });
  assert.deepEqual([icloud.made[0].opts.host, icloud.made[0].opts.port, icloud.made[0].opts.secure], ['smtp.mail.me.com', 587, false]);
});

test('smtp: refuses a bad recipient, an unsupported provider and a rejected recipient', async () => {
  const ok = fakeTransport();
  await assert.rejects(() => runTool('smtp_email', { action: { to: 'not-an-email', body: 'x' }, secret: { email: 'me@gmail.com', password: KEY }, createTransport: ok.createTransport, now: 1, idempotencyKey: 'k' }), /valid recipient/);
  await assert.rejects(() => runTool('smtp_email', { action: { to: 'a@b.co', body: 'x' }, secret: { email: 'me@outlook.com', password: KEY }, createTransport: ok.createTransport, now: 1, idempotencyKey: 'k' }), /Outlook and Hotmail/);
  const rej = fakeTransport({ rejected: ['a@b.co'] });
  await assert.rejects(() => runTool('smtp_email', { action: { to: 'a@b.co', body: 'x' }, secret: { email: 'me@gmail.com', password: KEY }, createTransport: rej.createTransport, now: 1, idempotencyKey: 'k' }), /refused the recipient/);
});

test('smtp: failures become plain messages that never contain the password, and the connection is closed', async () => {
  const cases = [
    [Object.assign(new Error(`Invalid login: 535 ${KEY}`), { code: 'EAUTH', response: `535 bad ${KEY}` }), /rejected the login.*app password/],
    [Object.assign(new Error(`connect ETIMEDOUT ${KEY}`), { code: 'ETIMEDOUT' }), /could not be reached/],
    [Object.assign(new Error(`weird ${KEY}`), { response: `550 nope ${KEY}` }), /returned an error/],
  ];
  for (const [error, pattern] of cases) {
    const f = fakeTransport({ sendError: error });
    const err = await runTool('smtp_email', { action: { to: 'a@b.co', body: 'x' }, secret: { email: 'me@gmail.com', password: KEY }, createTransport: f.createTransport, now: 1, idempotencyKey: 'k' }).catch((e) => e);
    assert.ok(err instanceof ToolError);
    assert.match(err.message, pattern);
    assert.ok(!err.message.includes(KEY), 'password leaked');
    assert.equal(f.made[0].closed, true);
  }
});

test('smtp: verifyTool checks the login without sending anything, and reports a bad password plainly', async () => {
  const good = fakeTransport();
  await verifyTool('smtp_email', { secret: { email: 'me@gmail.com', password: KEY }, createTransport: good.createTransport });
  assert.equal(good.made[0].sent.length, 0);
  const bad = fakeTransport({ verifyError: Object.assign(new Error(`535 ${KEY}`), { code: 'EAUTH' }) });
  const err = await verifyTool('smtp_email', { secret: { email: 'me@gmail.com', password: KEY }, createTransport: bad.createTransport }).catch((e) => e);
  assert.match(err.message, /rejected the login/);
  assert.ok(!err.message.includes(KEY));
  await verifyTool('ntfy_push', { secret: {} }); // other tools have nothing to verify
});

test('no error path ever contains a secret value', async () => {
  const cases = [
    ['telegram_message', { botToken: TOKEN, chatId: '-1001234' }, { status: 401, body: { description: `Unauthorized ${TOKEN}` } }],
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
