import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandlers } from '../lib/api.js';
import { createLlm } from '../lib/llm.js';
import { createAgent } from '../lib/agent.js';
import { MemoryStore } from '../lib/store-memory.js';
import { SandboxMail } from '../lib/tools.js';
import { verifyChain } from '../lib/ledger.js';

const T0 = Date.UTC(2026, 11, 10, 9, 0, 0);
const MIN = 60_000;
const ESCROW = 'e'.repeat(40);
const TOKEN = '123456789:ABCdefGhIJKlmNoPQRsTUVwxyZ_-01234';
const KEY = 'abcd efgh ijkl mnop';
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

const planReply = (kind = 'telegram_message', extra = {}) => ({
  title: 'Notify me', dueInSeconds: 600, wakeAfterSeconds: [300], condition: null,
  action: { kind, to: kind === 'smtp_email' ? 'prof@uni.edu' : 'me', subject: 'Heads up', body: 'Submit the draft.' }, note: 'ok', ...extra,
});


// A stand-in for nodemailer: records what would be sent, and can refuse the login.
export function fakeSmtp() {
  const smtp = { sent: [], opened: [], verifyError: null };
  smtp.createTransport = (opts) => {
    smtp.opened.push(opts);
    return {
      verify: async () => { if (smtp.verifyError) throw smtp.verifyError; return true; },
      sendMail: async (m) => { smtp.sent.push(m); return { messageId: '<test@gmail.com>', rejected: [] }; },
      close() {},
    };
  };
  return smtp;
}

function build({ replies, escrow = ESCROW, toolHandler = () => ({ body: { ok: true, result: { message_id: 7 } } }) } = {}) {
  const modelLog = [];
  const toolCalls = [];
  const model = async (url, init) => {
    modelLog.push(JSON.parse(init.body));
    const r = replies.shift();
    if (!r) throw new Error('model called more often than the test scripted');
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify(r) } }], usage: { prompt_tokens: 50, completion_tokens: 10 } }) };
  };
  const net = async (url, init) => {
    toolCalls.push({ url, init });
    const r = toolHandler(url, init);
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, text: async () => JSON.stringify(r.body ?? {}) };
  };
  const store = new MemoryStore();
  const mail = new SandboxMail();
  const llm = createLlm({ baseUrl: 'https://gw.example/v1', apiKey: 'k', model: 'm', fetchImpl: model });
  const smtp = fakeSmtp();
  const agent = createAgent({ llm, mail, store, escrowSecret: escrow, fetchImpl: net, createTransport: smtp.createTransport });
  const clock = { t: T0 };
  const ctx = { store, mail, agent, now: () => clock.t, config: { tickSecret: 's', maxPromisesPerHour: 50, escrowSecret: escrow ?? undefined } };
  return { h: makeHandlers(async () => ctx), ctx, clock, modelLog, toolCalls, smtp };
}

const req = (url, body, owner = A) => new Request('http://x' + url, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', 'x-owner': owner }, body: body === undefined ? undefined : JSON.stringify(body) });
const everything = async (b) => JSON.stringify({ l: await b.ctx.store.listLedger(), c: await b.ctx.store.listCommitments(), g: [...b.ctx.store.grants.values()].map((g) => ({ ...g, sealed: undefined })) });

async function promise(b, { owner = A, text = 'ping me on telegram' } = {}) {
  const res = await b.h.createPromise(req('/api/promises', { text }, owner));
  assert.equal(res.status, 201, await res.clone().text());
  return (await res.json()).commitment;
}
const tickAll = (b, now) => { b.clock.t = now; return b.h.tick(new Request('http://x/t', { method: 'POST', headers: { 'x-tick-secret': 's' } })); };

test('GET /tools returns the catalog and whether the server can hold keys, never any values', async () => {
  const b = build({ replies: [] });
  const body = await (await b.h.tools()).json();
  assert.equal(body.serverHeldKeys, true);
  assert.ok(Object.values(body.tools).every((t) => t.runsIn === 'server'), 'every tool runs on the server');
  assert.deepEqual(Object.keys(body.tools), ['sandbox_outbox', 'ntfy_push', 'telegram_message', 'smtp_email']);
  assert.equal(body.tools.sandbox_outbox.delivers, false);
  assert.equal((await build({ replies: [], escrow: null }).h.tools().then((r) => r.json())).serverHeldKeys, false);
});

test('when the agent cannot keep a promise, the API says so plainly with a 422', async () => {
  const b = build({ replies: [{ cannot: 'None of my tools can book flights.' }] });
  const res = await b.h.createPromise(req('/api/promises', { text: 'book me a flight' }));
  assert.equal(res.status, 422);
  const body = await res.json();
  assert.equal(body.cannot, true);
  assert.match(body.error, /I can't keep this promise\. None of my tools can book flights\./);
});

test('setup routes need the owner: no key is 401, someone else is 404', async () => {
  const b = build({ replies: [planReply()] });
  const c = await promise(b);
  const anon = new Request('http://x/s', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal((await b.h.setup(anon, c.id)).status, 401);
  assert.equal((await b.h.setup(req('/s', { tool: 'telegram_message', mode: 'revoke' }, B), c.id)).status, 404);
  assert.equal((await b.h.setup(req('/s', {}), 'nope')).status, 404);
});

test('the wrong tool, an unknown mode or a finished promise is refused', async () => {
  const b = build({ replies: [planReply('smtp_email')] });
  const c = await promise(b, { text: 'email prof@uni.edu' });
  assert.equal((await b.h.setup(req('/s', { tool: 'telegram_message', mode: 'escrow', secret: {} }), c.id)).status, 400);
  assert.equal((await b.h.setup(req('/s', { tool: 'smtp_email', mode: 'browser' }), c.id)).status, 400, 'browser-only keys no longer exist');
  await b.ctx.store.updateCommitment(c.id, { status: 'kept' });
  assert.equal((await b.h.setup(req('/s', { tool: 'smtp_email', mode: 'escrow', secret: { email: 'me@gmail.com', password: KEY } }), c.id)).status, 409);
});

test('escrow: bad values are rejected without echoing them; good values are sealed and never returned or logged', async () => {
  const b = build({ replies: [planReply('smtp_email')] });
  const c = await promise(b, { text: 'email prof@uni.edu' });
  const bad = await b.h.setup(req('/s', { tool: 'smtp_email', mode: 'escrow', secret: { email: 'nope', password: 'nope-nope' } }), c.id);
  assert.equal(bad.status, 422);
  assert.ok(!(await bad.text()).includes('nope-nope'));

  const ok = await b.h.setup(req('/s', { tool: 'smtp_email', mode: 'escrow', secret: { email: 'me@gmail.com', password: KEY } }), c.id);
  assert.equal(ok.status, 200);
  assert.ok(!(await ok.text()).includes(KEY));
  assert.equal(b.ctx.store.grants.size, 1);
  const sealed = JSON.stringify([...b.ctx.store.grants.values()]);
  assert.ok(!sealed.includes(KEY), 'sealed at rest');
  for (const url of ['/p', '/l']) {
    const body = await (url === '/p' ? b.h.listPromises(req(url)) : b.h.ledger(req(url))).then((r) => r.text());
    assert.ok(!body.includes(KEY) && !body.includes('me@gmail.com'), `${url} must not reveal the key`);
  }
  assert.equal((await b.ctx.store.getCommitment(c.id)).status, 'scheduled');
});

test('without a server secret, real tools are refused at planning time and escrow is refused with a clear message', async () => {
  const none = build({ replies: [planReply('smtp_email')], escrow: null });
  const res = await none.h.createPromise(req('/api/promises', { text: 'email prof@uni.edu' }));
  assert.equal(res.status, 422);
  const b = build({ replies: [planReply('smtp_email')] });
  const c = await promise(b, { text: 'email prof@uni.edu' });
  b.ctx.config.escrowSecret = undefined;
  const r = await b.h.setup(req('/s', { tool: 'smtp_email', mode: 'escrow', secret: { email: 'me@gmail.com', password: KEY } }), c.id);
  assert.equal(r.status, 503);
  assert.match((await r.json()).error, /not set up to hold keys/);
});

test('revoke deletes the sealed copy; email goes back to needing setup', async () => {
  const b = build({ replies: [planReply('smtp_email')] });
  const c = await promise(b, { text: 'email prof@uni.edu' });
  await b.h.setup(req('/s', { tool: 'smtp_email', mode: 'escrow', secret: { email: 'me@gmail.com', password: KEY } }), c.id);
  const res = await b.h.setup(req('/s', { tool: 'smtp_email', mode: 'revoke' }), c.id);
  assert.equal(res.status, 200);
  assert.equal(b.ctx.store.grants.size, 0);
  const after = await b.ctx.store.getCommitment(c.id);
  assert.equal(after.status, 'needs_setup');
  assert.equal(after.needs.tool, 'smtp_email');
});

test('end to end with a server-held key: it sends at the deadline, receipt says delivered, the key is deleted', async () => {
  const b = build({ replies: [planReply('telegram_message'), { action: 'wait' }, { action: 'execute', note: 'go' }] });
  const c = await promise(b);
  await b.h.setup(req('/s', { tool: 'telegram_message', mode: 'escrow', secret: { botToken: TOKEN, chatId: '-1001234' } }), c.id);
  await tickAll(b, T0 + 5 * MIN);
  const res = await tickAll(b, T0 + 10 * MIN);
  assert.equal((await res.json()).summary.executed, 1);
  assert.equal(b.toolCalls.length, 1);
  assert.equal(b.ctx.store.grants.size, 0);
  const ledger = await (await b.h.ledger(req('/l'))).json();
  assert.equal(ledger.chain.ok, true);
  const receipt = ledger.entries.find((e) => e.type === 'receipt').data.receipt;
  assert.equal(receipt.delivered, true);
  assert.ok(!(await everything(b)).includes(TOKEN));
  assert.ok(!JSON.stringify(b.modelLog).includes(TOKEN));
});

test('another visitor cannot see or change a promise, or its key', async () => {
  const b = build({ replies: [planReply('smtp_email')] });
  const c = await promise(b, { text: 'email prof@uni.edu' });
  await b.h.setup(req('/s', { tool: 'smtp_email', mode: 'escrow', secret: { email: 'me@gmail.com', password: KEY } }), c.id);
  assert.deepEqual((await (await b.h.listPromises(req('/p', undefined, B))).json()).promises, []);
  assert.equal((await b.h.setup(req('/s', { tool: 'smtp_email', mode: 'revoke' }, B), c.id)).status, 404);
  assert.equal(b.ctx.store.grants.size, 1, 'the other visitor could not revoke it');
  assert.equal(verifyChain(await b.ctx.store.listLedger({ chain: 'nobody' })).ok, true);
});

test('the login is checked when the key is handed over: a bad password is refused, nothing is stored, nothing is sent', async () => {
  const b = build({ replies: [planReply('smtp_email')] });
  const c = await promise(b, { text: 'email prof@uni.edu' });
  b.smtp.verifyError = Object.assign(new Error(`535 ${KEY}`), { code: 'EAUTH' });
  const res = await b.h.setup(req('/s', { tool: 'smtp_email', mode: 'escrow', secret: { email: 'me@gmail.com', password: KEY } }), c.id);
  assert.equal(res.status, 422);
  const text = await res.text();
  assert.match(text, /rejected the login/);
  assert.ok(!text.includes(KEY));
  assert.equal(b.ctx.store.grants.size, 0);
  assert.equal((await b.ctx.store.getCommitment(c.id)).status, 'needs_setup');
  assert.equal(b.smtp.sent.length, 0);
});

test('end to end by email: the server sends from the person\'s mailbox at the deadline, then deletes the password', async () => {
  const b = build({ replies: [planReply('smtp_email'), { action: 'wait' }, { action: 'execute', note: 'go' }] });
  const c = await promise(b, { text: 'email prof@uni.edu the draft in 10 minutes' });
  assert.equal((await b.h.setup(req('/s', { tool: 'smtp_email', mode: 'escrow', secret: { email: 'me@gmail.com', password: KEY } }), c.id)).status, 200);
  await tickAll(b, T0 + 5 * MIN);
  const res = await tickAll(b, T0 + 10 * MIN);
  assert.equal((await res.json()).summary.executed, 1);
  assert.equal(b.smtp.sent.length, 1);
  assert.equal(b.smtp.sent[0].from, 'me@gmail.com');
  assert.equal(b.smtp.sent[0].to, 'prof@uni.edu');
  assert.equal(b.ctx.store.grants.size, 0);
  assert.ok(!(await everything(b)).includes(KEY));
  assert.ok(!JSON.stringify(b.modelLog).includes(KEY));
});
