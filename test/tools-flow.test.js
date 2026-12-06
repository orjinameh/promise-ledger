import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLlm } from '../lib/llm.js';
import { createAgent } from '../lib/agent.js';
import { SandboxMail } from '../lib/tools.js';
import { MemoryStore } from '../lib/store-memory.js';
import { createCommitment, startClock, tick } from '../lib/engine.js';
import { sealSecret } from '../lib/grants.js';
import { verifyChain } from '../lib/ledger.js';

const T0 = Date.UTC(2026, 11, 10, 9, 0, 0);
const MIN = 60_000;
const ESCROW = 'e'.repeat(40);
const TOKEN = '123456789:ABCdefGhIJKlmNoPQRsTUVwxyZ_-01234';
const KEY = 're_abcdef123456';
const OWNER = 'owner-1';

// Scripted endpoint for the MODEL. Also records every request so tests can inspect prompts.
function scriptedModel(replies, log = []) {
  return async (url, init) => {
    log.push(JSON.parse(init.body));
    const r = replies.shift();
    if (!r) throw new Error('the model was called more times than the test expected');
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify(r) } }], usage: { prompt_tokens: 50, completion_tokens: 10 } }) };
  };
}
// Scripted endpoint for a TOOL (telegram, resend, ntfy).
function toolNet(handler, calls = []) {
  return async (url, init) => {
    calls.push({ url, init });
    const r = handler(url, init);
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, text: async () => JSON.stringify(r.body ?? {}) };
  };
}

const planReply = (over = {}) => ({
  title: 'Notify me', dueInSeconds: 600, wakeAfterSeconds: [300], condition: null,
  action: { kind: 'telegram_message', to: 'me', subject: 'Heads up', body: 'Submit the draft.' }, note: 'ok', ...over,
});

function build({ replies, toolHandler = () => ({ body: { ok: true, result: { message_id: 7 } } }), escrow = ESCROW } = {}) {
  const modelLog = [];
  const toolCalls = [];
  const llm = createLlm({ baseUrl: 'https://gw.example/v1', apiKey: 'k', model: 'm', fetchImpl: scriptedModel(replies, modelLog) });
  const store = new MemoryStore();
  const mail = new SandboxMail();
  const agent = createAgent({ llm, mail, store, escrowSecret: escrow, fetchImpl: toolNet(toolHandler, toolCalls) });
  return { agent, store, mail, modelLog, toolCalls };
}
const make = (b, text, _unused, now = T0) => createCommitment(b.store, b.agent, { text, now, owner: OWNER });
// What the API's setup route does once a key is in: flip to scheduled, then start the clock.
async function connect(b, id, now = T0) {
  const c = await b.store.getCommitment(id);
  await b.store.updateCommitment(id, { status: 'scheduled', needs: null, connection: { tool: c.action.kind, mode: 'escrow' } });
  await startClock(b.store, await b.store.getCommitment(id), now);
}
const everything = async (b) => JSON.stringify({ ledger: await b.store.listLedger(), c: await b.store.listCommitments(), w: await b.store.listWakeups() });

test('the model is shown the tool catalog, and nothing secret', async () => {
  const b = build({ replies: [planReply()] });
  await make(b, 'ping me on telegram in 10 minutes');
  const sent = JSON.stringify(b.modelLog[0]);
  const user = JSON.parse(b.modelLog[0].messages[1].content);
  assert.deepEqual(user.tools.map((t) => t.name), ['sandbox_outbox', 'ntfy_push', 'telegram_message', 'resend_email']);
  assert.ok(!sent.includes('botToken') && !sent.includes('apiKey'));
});

test('when the server cannot hold keys, real tools are not offered and choosing one is refused', async () => {
  const b = build({ replies: [planReply()], escrow: null });
  const r = await make(b, 'ping me on telegram');
  assert.deepEqual(JSON.parse(b.modelLog[0].messages[1].content).tools.map((t) => t.name), ['sandbox_outbox']);
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /not available/);
});

test('when no tool can do the job, the agent says it cannot, and no promise is created', async () => {
  const b = build({ replies: [{ cannot: 'I cannot book flights. None of my tools can do that.' }] });
  const r = await make(b, 'book me a flight to Lagos');
  assert.equal(r.ok, false);
  assert.equal(r.cannot, true);
  assert.match(r.errors[0], /cannot book flights/);
  assert.equal((await b.store.listCommitments()).length, 0);
});

test('a tool that is not connected makes the promise "needs setup", and says what it needs', async () => {
  const b = build({ replies: [planReply()] });
  const r = await make(b, 'ping me on telegram in 10 minutes', []);
  assert.equal(r.commitment.status, 'needs_setup');
  assert.deepEqual(r.commitment.needs.fields, ['botToken', 'chatId']);
  const [promised] = await b.store.listLedger();
  assert.equal(promised.data.needs, 'telegram_message');
});

test('a real tool always asks for a key to be handed over, because the server must be able to act alone', async () => {
  const reply = planReply({ action: { kind: 'resend_email', to: 'prof@uni.edu', subject: 'Draft', body: 'Attached.' } });
  const b = build({ replies: [reply] });
  const r = await make(b, 'email prof@uni.edu the draft');
  assert.equal(r.commitment.status, 'needs_setup');
  assert.equal(r.commitment.needs.tool, 'resend_email');
});

test('the demo outbox needs nothing and says so in its receipt', async () => {
  const reply = planReply({ action: { kind: 'sandbox_outbox', to: 'a@b.co', subject: 's', body: 'b' } });
  const b = build({ replies: [reply, { action: 'wait', note: 'later' }, { action: 'execute', note: 'go' }] });
  const r = await make(b, 'demo: send a@b.co a note');
  assert.equal(r.commitment.status, 'scheduled');
  await tick(b.store, b.agent, { now: T0 + 5 * MIN });
  await tick(b.store, b.agent, { now: T0 + 10 * MIN });
  assert.equal(b.mail.outbox.length, 1);
  const receipt = (await b.store.listLedger()).find((e) => e.type === 'receipt').data.receipt;
  assert.equal(receipt.delivered, false, 'the receipt admits nothing was delivered');
  assert.equal(receipt.mode, 'sandbox-outbox');
});

test('a promise that was never set up waits quietly, then fails honestly at the deadline, with no model calls', async () => {
  // An exact calendar time has no countdown to restart, so the deadline stands.
  const b = build({ replies: [planReply({ dueInSeconds: null, dueAt: new Date(T0 + 10 * MIN).toISOString() })] }); // only the planning call is scripted
  const r = await make(b, 'ping me on telegram at the exact time', []);
  await tick(b.store, b.agent, { now: T0 + 5 * MIN });
  const s = await tick(b.store, b.agent, { now: T0 + 10 * MIN });
  assert.equal(s.failed, 1);
  const c = await b.store.getCommitment(r.commitment.id);
  assert.equal(c.status, 'failed');
  assert.match(c.result.error, /Telegram message was never connected/);
  assert.equal(c.result.reason, 'missing_tool');
  assert.equal(b.modelLog.length, 1, 'no model call after planning');
  assert.equal(b.toolCalls.length, 0, 'nothing was sent');
  const types = (await b.store.listLedger()).map((e) => e.type);
  assert.deepEqual(types, ['promised', 'decision', 'failed']);
});

test('a key handed over for one promise is used once, never appears in storage, and is deleted afterwards', async () => {
  const b = build({ replies: [planReply(), { action: 'wait', note: 'later' }, { action: 'execute', note: 'now' }] });
  const r = await make(b, 'ping me on telegram');
  await connect(b, r.commitment.id);
  const secret = { botToken: TOKEN, chatId: '-1001234' };
  await b.store.putGrant({ commitmentId: r.commitment.id, owner: OWNER, tool: 'telegram_message', sealed: sealSecret(secret, ESCROW, { commitmentId: r.commitment.id, owner: OWNER }), expiresAt: T0 + 86_400_000 });
  assert.ok(!(await everything(b)).includes(TOKEN), 'the key is sealed in storage');

  await tick(b.store, b.agent, { now: T0 + 5 * MIN });
  const s = await tick(b.store, b.agent, { now: T0 + 10 * MIN });
  assert.equal(s.executed, 1);
  assert.equal(b.toolCalls.length, 1);
  assert.match(b.toolCalls[0].url, new RegExp(`bot${TOKEN}/sendMessage`));
  assert.equal(await b.store.getGrant(r.commitment.id, T0 + 10 * MIN), null, 'the grant is deleted after use');

  const after = await everything(b);
  assert.ok(!after.includes(TOKEN), 'the key is not in any stored record');
  assert.ok(!JSON.stringify(b.modelLog).includes(TOKEN), 'the model never saw the key');
  assert.equal((await b.store.getCommitment(r.commitment.id)).status, 'kept');
  assert.equal(verifyChain(await b.store.listLedger({ chain: OWNER })).ok, true);
});

test('when the tool refuses, the promise retries then fails, the error hides the key, and the grant is deleted', async () => {
  const b = build({
    replies: [planReply(), { action: 'wait' }, { action: 'execute' }, { action: 'execute' }, { action: 'execute' }],
    toolHandler: () => ({ status: 401, body: { description: `Unauthorized: ${TOKEN}` } }),
  });
  const r = await make(b, 'ping me');
  await connect(b, r.commitment.id);
  await b.store.putGrant({ commitmentId: r.commitment.id, owner: OWNER, tool: 'telegram_message', sealed: sealSecret({ botToken: TOKEN, chatId: '-1001234' }, ESCROW, { commitmentId: r.commitment.id, owner: OWNER }), expiresAt: T0 + 86_400_000 });
  const due = T0 + 10 * MIN;
  await tick(b.store, b.agent, { now: T0 + 5 * MIN });
  await tick(b.store, b.agent, { now: due });
  await tick(b.store, b.agent, { now: due + 30_000 });
  await tick(b.store, b.agent, { now: due + 60_000 });
  const c = await b.store.getCommitment(r.commitment.id);
  assert.equal(c.status, 'failed');
  assert.ok(!(await everything(b)).includes(TOKEN));
  assert.equal(await b.store.getGrant(r.commitment.id, due), null);
});

test('an expired or missing grant fails the promise honestly instead of retrying forever', async () => {
  const b = build({ replies: [planReply({ action: { kind: 'resend_email', to: 'prof@uni.edu', subject: 's', body: 'b' } }), { action: 'wait' }, { action: 'execute' }] });
  const r = await make(b, 'email prof@uni.edu', []);
  // pretend the owner connected it (the API's job); no grant exists
  await connect(b, r.commitment.id);
  await tick(b.store, b.agent, { now: T0 + 5 * MIN });
  const s = await tick(b.store, b.agent, { now: T0 + 10 * MIN });
  assert.equal(s.failed, 1);
  assert.match((await b.store.getCommitment(r.commitment.id)).result.error, /never connected/);
});

test('a stored action naming a tool that does not exist fails, it is not retried', async () => {
  const b = build({ replies: [planReply(), { action: 'wait' }, { action: 'execute' }] });
  const r = await make(b, 'ping');
  await connect(b, r.commitment.id);
  await b.store.updateCommitment(r.commitment.id, { action: { kind: 'teleport', body: 'x' } });
  await tick(b.store, b.agent, { now: T0 + 5 * MIN });
  const s = await tick(b.store, b.agent, { now: T0 + 10 * MIN });
  assert.equal(s.failed, 1);
  assert.equal(s.retried, 0);
});

test('grants expire on their own', async () => {
  const store = new MemoryStore();
  await store.putGrant({ commitmentId: 'c1', owner: 'o', tool: 't', sealed: {}, expiresAt: 1000 });
  assert.ok(await store.getGrant('c1', 999));
  assert.equal(await store.getGrant('c1', 1001), null);
});

test('a relative deadline waits for the key and its clock starts when the key arrives', async () => {
  const b = build({ replies: [planReply()] });
  const r = await make(b, 'ping me on telegram in 10 minutes');
  assert.equal(r.commitment.status, 'needs_setup');
  assert.equal((await b.store.listWakeups(r.commitment.id)).length, 0, 'nothing is scheduled yet, so it cannot expire unseen');
  const keyAt = T0 + 3 * MIN;
  await connect(b, r.commitment.id, keyAt);
  const c = await b.store.getCommitment(r.commitment.id);
  assert.equal(c.dueAt, keyAt + 10 * MIN, 'ten minutes counted from the key');
  const wk = await b.store.listWakeups(r.commitment.id);
  assert.deepEqual(wk.map((w) => [w.kind, w.wakeAt]), [['check', keyAt + 5 * MIN], ['deadline', keyAt + 10 * MIN]]);
  assert.ok((await b.store.listLedger()).some((e) => e.type === 'clock_started'));
  assert.equal(verifyChain(await b.store.listLedger({ chain: OWNER })).ok, true);
});

test('a reply is recognised whatever the capitalisation of the address', async () => {
  const mail = new SandboxMail();
  mail.receiveReply({ owner: 'o', from: 'Prof@Uni.EDU', text: 'ok', now: 1 });
  const f = mail.facts({ owner: 'o', condition: { kind: 'no_reply', from: 'prof@uni.edu' } });
  assert.equal(f.replyReceived, true);
});

test('a reply from the test button is recorded as simulated, and the agent says so when it drops the promise', async () => {
  const b = build({ replies: [planReply({ action: { kind: 'sandbox_outbox', to: 'prof@uni.edu', subject: 's', body: 'b' }, condition: { kind: 'no_reply', from: 'prof@uni.edu' } })] });
  const r = await make(b, 'Demo: send prof@uni.edu a note unless he replies');
  b.mail.receiveReply({ owner: OWNER, from: 'prof@uni.edu', text: 'x', now: T0 + 1 });
  await tick(b.store, b.agent, { now: T0 + 5 * MIN });
  const drop = (await b.store.listLedger()).find((e) => e.type === 'dropped');
  assert.match(drop.data.reason, /SIMULATED with the test button/);
  assert.equal(b.modelLog.length, 1, 'still no model call');
});
