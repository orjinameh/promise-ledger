import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandlers } from '../lib/api.js';
import { MemoryStore } from '../lib/store-memory.js';
import { SandboxMail } from '../lib/tools.js';
import { LlmError } from '../lib/llm.js';
import { createCommitment } from '../lib/engine.js';

const T0 = Date.UTC(2026, 11, 10, 9, 0, 0);
const MIN = 60_000;

function setup({ tickSecret = 's3cret', maxPromisesPerHour = 60, planError } = {}) {
  const store = new MemoryStore();
  const mail = new SandboxMail();
  const clock = { t: T0 };
  const agent = {
    async plan({ now }) {
      if (planError) throw planError;
      return {
        title: 'Send the draft',
        dueAt: now + 10 * MIN,
        wakePlan: [now + 5 * MIN],
        condition: { kind: 'no_reply', from: 'lecturer@example.edu' },
        action: { kind: 'message', to: 'lecturer@example.edu', subject: 'Draft', body: 'Attached.' },
        usage: { input: 10, output: 5 },
      };
    },
    async evaluate({ isDeadline }) {
      return isDeadline ? { action: 'execute', note: 'go', usage: { input: 7, output: 3 } } : { action: 'wait', note: 'later' };
    },
    async execute({ commitment, now, idempotencyKey }) {
      return mail.send({ ...commitment.action, idempotencyKey, now });
    },
  };
  const ctx = { store, mail, agent, now: () => clock.t, config: { tickSecret, maxPromisesPerHour } };
  return { h: makeHandlers(async () => ctx), ctx, clock };
}

const OWNER_A = 'a'.repeat(40);
const OWNER_B = 'b'.repeat(40);
const post = (url, body, headers = {}) =>
  new Request('http://x' + url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-owner': OWNER_A, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const get = (url, headers = {}) => new Request('http://x' + url, { headers: { 'x-owner': OWNER_A, ...headers } });

test('POST /promises creates a commitment and returns 201', async () => {
  const { h } = setup();
  const res = await h.createPromise(post('/api/promises', { text: 'email my lecturer the draft' }));
  assert.equal(res.status, 201);
  const { commitment } = await res.json();
  assert.equal(commitment.status, 'scheduled');
});

test('POST /promises rejects empty, oversized and malformed bodies with a clear message', async () => {
  const { h } = setup();
  assert.equal((await h.createPromise(post('/api/promises', { text: '   ' }))).status, 400);
  assert.equal((await h.createPromise(post('/api/promises', { text: 'x'.repeat(501) }))).status, 400);
  const bad = await h.createPromise(post('/api/promises', 'not json'));
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /text field/);
});

test('the hourly limit returns 429, and frees up an hour later', async () => {
  const { h, clock } = setup({ maxPromisesPerHour: 2 });
  assert.equal((await h.createPromise(post('/p', { text: 'a' }))).status, 201);
  assert.equal((await h.createPromise(post('/p', { text: 'b' }))).status, 201);
  assert.equal((await h.createPromise(post('/p', { text: 'c' }))).status, 429);
  clock.t += 61 * MIN;
  assert.equal((await h.createPromise(post('/p', { text: 'd' }))).status, 201);
});

test('a model failure while planning is a 502 with an explanation, not a crash', async () => {
  const { h } = setup({ planError: new LlmError('model call failed with HTTP 503') });
  const res = await h.createPromise(post('/p', { text: 'x' }));
  assert.equal(res.status, 502);
  assert.match((await res.json()).detail, /503/);
});

test('/tick refuses to run when no secret is configured, and rejects wrong or missing secrets', async () => {
  assert.equal((await setup({ tickSecret: '' }).h.tick(post('/api/tick', {}))).status, 503);
  const { h } = setup();
  assert.equal((await h.tick(post('/api/tick', {}))).status, 401);
  assert.equal((await h.tick(post('/api/tick', {}, { 'x-tick-secret': 'wrong' }))).status, 401);
});

test('/tick with the right secret fires a due promise, and Bearer auth works too', async () => {
  const { h, ctx, clock } = setup();
  await h.createPromise(post('/p', { text: 'x' }));
  clock.t = T0 + 5 * MIN;
  const early = await (await h.tick(post('/t', {}, { 'x-tick-secret': 's3cret' }))).json();
  assert.equal(early.summary.waited, 1);
  clock.t = T0 + 10 * MIN;
  const res = await h.tick(post('/t', {}, { authorization: 'Bearer s3cret' }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).summary.executed, 1);
  assert.equal(ctx.mail.outbox.length, 1);
});

test('POST /inbox stores a reply and validates the sender', async () => {
  const { h, ctx, clock } = setup();
  await h.createPromise(post('/p', { text: 'x' }));
  assert.equal((await h.receiveReply(post('/api/inbox', { from: 'lecturer@example.edu', text: 'got it' }))).status, 201);
  clock.t = T0 + 5 * MIN;
  await h.tick(post('/t', {}, { 'x-tick-secret': 's3cret' }));
  clock.t = T0 + 10 * MIN;
  await h.tick(post('/t', {}, { 'x-tick-secret': 's3cret' }));
  // The stub agent here always says execute at the deadline, so this test only proves the
  // inbox route stores replies; the drop-on-reply rule is tested against the real agent.
  assert.equal(ctx.mail.inbox.length, 1);
  assert.equal((await h.receiveReply(post('/i', { text: 'no sender' }))).status, 400);
});

test('GET /promises lists newest first with wake-ups; GET /ledger verifies the chain and totals tokens', async () => {
  const { h, clock } = setup();
  await h.createPromise(post('/p', { text: 'first' }));
  clock.t += MIN;
  await h.createPromise(post('/p', { text: 'second' }));
  const list = await (await h.listPromises(get('/api/promises'))).json();
  assert.deepEqual(list.promises.map((p) => p.text), ['second', 'first']);
  assert.equal(list.promises[0].wakeups.length, 2);
  const led = await (await h.ledger(get('/api/ledger'))).json();
  assert.equal(led.chain.ok, true);
  assert.deepEqual(led.tokens, { input: 20, output: 10 });
});

test('owner routes need a valid visitor key', async () => {
  const { h } = setup();
  const bare = (url) => new Request('http://x' + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"text":"x"}' });
  assert.equal((await h.createPromise(bare('/p'))).status, 401);
  assert.equal((await h.createPromise(post('/p', { text: 'x' }, { 'x-owner': 'too-short' }))).status, 401);
  assert.equal((await h.listPromises(new Request('http://x/p'))).status, 401);
  assert.equal((await h.ledger(new Request('http://x/l'))).status, 401);
  assert.equal((await h.receiveReply(bare('/i'))).status, 401);
});

test('visitors cannot see each other\'s promises, ledger, or replies', async () => {
  const { h, ctx } = setup();
  const asB = { 'x-owner': OWNER_B };
  await h.createPromise(post('/p', { text: 'private to A' }));
  const bList = await (await h.listPromises(get('/p', asB))).json();
  assert.deepEqual(bList.promises, []);
  const bLedger = await (await h.ledger(get('/l', asB))).json();
  assert.deepEqual(bLedger.entries, []);
  // B posting a reply from the lecturer must not count as a reply to A's promise.
  await h.receiveReply(post('/i', { from: 'lecturer@example.edu', text: 'hi' }, asB));
  const aPromise = (await ctx.store.listCommitments())[0];
  assert.equal((await ctx.mail.facts(aPromise)).replyReceived, false);
  await h.receiveReply(post('/i', { from: 'lecturer@example.edu', text: 'hi' }));
  assert.equal((await ctx.mail.facts(aPromise)).replyReceived, true);
  // The owner hash never appears in responses.
  const aList = await (await h.listPromises(get('/p'))).text();
  assert.ok(!aList.includes('"owner"'));
});

test('each visitor has an independent ledger chain that starts at 1 and verifies', async () => {
  const { h } = setup();
  await h.createPromise(post('/p', { text: 'a1' }));
  await h.createPromise(post('/p', { text: 'b1' }, { 'x-owner': OWNER_B }));
  await h.createPromise(post('/p', { text: 'a2' }));
  const a = await (await h.ledger(get('/l'))).json();
  const b = await (await h.ledger(get('/l', { 'x-owner': OWNER_B }))).json();
  assert.deepEqual(a.entries.map((e) => e.seq), [1, 2]);
  assert.deepEqual(b.entries.map((e) => e.seq), [1]);
  assert.equal(a.chain.ok && b.chain.ok, true);
});

test('the showcase is public and read-only; visitors cannot write into it', async () => {
  const { h, ctx } = setup();
  await createCommitment(ctx.store, ctx.agent, { text: 'builder promise', now: T0, owner: 'showcase' });
  await h.createPromise(post('/p', { text: 'visitor promise' }));
  const res = await h.showcase();
  const body = await res.json();
  assert.deepEqual(body.promises.map((p) => p.text), ['builder promise']);
  assert.equal(body.chain.ok, true);
  assert.ok(!JSON.stringify(body).includes('visitor promise'));
  // A visitor key can never hash to the reserved owner id.
  const mine = await (await h.listPromises(get('/p', { 'x-owner': 'showcase'.padEnd(40, 'x') }))).json();
  assert.deepEqual(mine.promises, []);
});
