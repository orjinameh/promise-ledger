import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandlers } from '../lib/api.js';
import { MemoryStore } from '../lib/store-memory.js';
import { SandboxMail } from '../lib/tools.js';
import { createLlm } from '../lib/llm.js';
import { createAgent } from '../lib/agent.js';
import { sealWish, openWish } from '../lib/wishes.js';

const ADMIN = 'a'.repeat(40);
const A = 'a'.repeat(40);
const T0 = Date.UTC(2026, 11, 10, 9, 0, 0);

function build({ admin = ADMIN, reply } = {}) {
  const model = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) });
  const store = new MemoryStore();
  const mail = new SandboxMail();
  const llm = createLlm({ baseUrl: 'https://gw.example/v1', apiKey: 'k', model: 'm', fetchImpl: model });
  const agent = createAgent({ llm, mail, store, escrowSecret: 'e'.repeat(40) });
  const clock = { t: T0 };
  const ctx = { store, mail, agent, now: () => clock.t, config: { tickSecret: 's', escrowSecret: 'e'.repeat(40), adminSecret: admin ?? undefined, maxPromisesPerHour: 50 } };
  return { h: makeHandlers(async () => ctx), ctx, clock };
}
const req = (url, body, headers = { 'x-owner': A }, method = 'POST') => new Request('http://x' + url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const admin = (url = '/a', method = 'GET', token = ADMIN) => new Request('http://x' + url, { method, headers: { authorization: `Bearer ${token}` } });

test('sealing: round trip works, a wrong secret or tampering fails, short secrets are refused', () => {
  const sealed = sealWish({ text: 'book me a flight', reason: 'no tool' }, ADMIN);
  assert.ok(!JSON.stringify(sealed).includes('flight'));
  assert.deepEqual(openWish(sealed, ADMIN), { text: 'book me a flight', reason: 'no tool' });
  assert.throws(() => openWish(sealed, 'b'.repeat(40)));
  assert.throws(() => openWish({ ...sealed, data: Buffer.from('x').toString('base64') }, ADMIN));
  assert.throws(() => sealWish({}, 'short'), /at least 32/);
});

test('a refusal says so and offers logging only when the wishlist is on', async () => {
  const on = build({ reply: { cannot: 'I cannot book flights.' } });
  const res = await on.h.createPromise(req('/p', { text: 'book me a flight' }));
  assert.equal(res.status, 422);
  const body = await res.json();
  assert.equal(body.cannot, true);
  assert.equal(body.wishlist, true);
  assert.equal(body.reason, 'I cannot book flights.');
  assert.equal((await on.ctx.store.listWishes()).length, 0, 'nothing is stored before the person agrees');
  const off = build({ admin: null, reply: { cannot: 'I cannot book flights.' } });
  assert.equal((await (await off.h.createPromise(req('/p', { text: 'book me a flight' }))).json()).wishlist, false);
});

test('promises that depend on a reply are refused, since the agent cannot see an inbox', async () => {
  const b = build({ reply: { cannot: 'I cannot see whether anyone has replied.' } });
  const res = await b.h.createPromise(req('/p', { text: 'email him unless he replies' }));
  assert.equal(res.status, 422);
});

test('logging needs a visitor key and a configured server, and stores the text sealed with no owner id', async () => {
  const b = build({ reply: { cannot: 'x' } });
  assert.equal((await b.h.logWish(new Request('http://x/w', { method: 'POST', body: '{}' }))).status, 401);
  assert.equal((await b.h.logWish(req('/w', { text: '' }))).status, 400);
  const ok = await b.h.logWish(req('/w', { text: 'book me a flight to Lagos', reason: 'no travel tool' }));
  assert.equal(ok.status, 201);
  const rows = await b.ctx.store.listWishes();
  assert.equal(rows.length, 1);
  const raw = JSON.stringify(rows);
  assert.ok(!raw.includes('Lagos') && !raw.includes(A), 'neither the text nor the visitor appears in storage');
  assert.deepEqual(Object.keys(rows[0]).sort(), ['id', 'sealed', 'ts']);
  const off = build({ admin: null, reply: { cannot: 'x' } });
  assert.equal((await off.h.logWish(req('/w', { text: 'y' }))).status, 503);
});

test('only the builder can read the wishlist, and can delete entries', async () => {
  const b = build({ reply: { cannot: 'x' } });
  await b.h.logWish(req('/w', { text: 'book me a flight', reason: 'no tool' }));
  assert.equal((await b.h.adminWishes(admin('/a', 'GET', 'wrong'))).status, 401);
  assert.equal((await b.h.adminWishes(new Request('http://x/a'))).status, 401);
  assert.equal((await b.h.adminWishes(req('/a', undefined, { 'x-owner': A }, 'GET'))).status, 401, 'a visitor key is not enough');
  const list = await (await b.h.adminWishes(admin())).json();
  assert.equal(list.wishes.length, 1);
  assert.equal(list.wishes[0].text, 'book me a flight');
  assert.equal(list.wishes[0].reason, 'no tool');
  const del = await (await b.h.adminWishes(admin('/a?id=' + list.wishes[0].id, 'DELETE'))).json();
  assert.equal(del.ok, true);
  assert.equal((await (await b.h.adminWishes(admin())).json()).wishes.length, 0);
  assert.equal((await build({ admin: null, reply: {} }).h.adminWishes(admin())).status, 503);
});

test('the tools route reports whether the wishlist is on', async () => {
  assert.equal((await (await build({ reply: {} }).h.tools()).json()).wishlist, true);
  assert.equal((await (await build({ admin: null, reply: {} }).h.tools()).json()).wishlist, false);
});
