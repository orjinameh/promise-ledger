// Runs ONLY when MONGODB_URI is set and the `mongodb` package is installed:
//   npm i mongodb && MONGODB_URI="mongodb+srv://..." npm test
// Uses a throwaway database and drops it afterwards. Checks the guarantees the
// engine depends on, against a real server.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createCommitment, tick } from '../lib/engine.js';
import { verifyChain, appendLedger } from '../lib/ledger.js';

const uri = process.env.MONGODB_URI;
let driver = null;
if (uri) driver = await import('mongodb').catch(() => null);
const skip = !uri || !driver ? 'set MONGODB_URI and `npm i mongodb` to run' : false;

const T0 = Date.UTC(2026, 11, 10, 9, 0, 0);
const MIN = 60_000;
let client, db, store;

before(async () => {
  if (skip) return;
  const { MongoStore } = await import('../lib/store-mongo.js');
  client = new driver.MongoClient(uri, { ignoreUndefined: true });
  await client.connect();
  db = client.db(`promise_ledger_test_${Date.now()}`);
  store = new MongoStore(db);
  await store.ensureIndexes();
});
after(async () => {
  if (skip) return;
  await db.dropDatabase();
  await client.close();
});

const deps = (calls) => ({
  async plan({ now }) {
    return { dueAt: now + MIN, wakePlan: [], action: { kind: 'message' } };
  },
  async evaluate() {
    return { action: 'execute', note: 'go' };
  },
  async execute({ idempotencyKey }) {
    calls.push(idempotencyKey);
    return { id: idempotencyKey };
  },
});

test('mongo: 30 promises, 6 concurrent workers, zero double-fires', { skip }, async () => {
  const calls = [];
  const d = deps(calls);
  for (let i = 0; i < 30; i++) assert.ok((await createCommitment(store, d, { text: `p${i}`, now: T0 })).ok);
  await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map((workerId) => tick(store, d, { now: T0 + MIN, workerId })));
  assert.equal(calls.length, 30);
  assert.equal(new Set(calls).size, 30);
  assert.equal(verifyChain(await store.listLedger({ chain: 'public' })).ok, true);
});

test('mongo: concurrent ledger appends keep one unbroken chain', { skip }, async () => {
  await Promise.all(Array.from({ length: 20 }, (_, i) => appendLedger(store, { ts: T0, type: 'note', data: { i } })));
  assert.equal(verifyChain(await store.listLedger({ chain: 'public' })).ok, true);
});

test('mongo: two server instances appending to one chain at once keep it unbroken', { skip }, async () => {
  const { MongoStore } = await import('../lib/store-mongo.js');
  const a = new MongoStore(db);
  const b = new MongoStore(db); // separate instance = separate in-process queue, like two serverless instances
  const jobs = [];
  for (let i = 0; i < 10; i++) {
    jobs.push(appendLedger(a, { chain: 'x', ts: T0, type: 'note', data: { i, from: 'a' } }));
    jobs.push(appendLedger(b, { chain: 'x', ts: T0, type: 'note', data: { i, from: 'b' } }));
  }
  await Promise.all(jobs);
  const entries = await store.listLedger({ chain: 'x' });
  assert.equal(entries.length, 20);
  assert.equal(verifyChain(entries).ok, true);
});

test('mongo: a dead worker\'s claim is recovered after the lease expires', { skip }, async () => {
  const calls = [];
  const d = deps(calls);
  const made = await createCommitment(store, d, { text: 'recover', now: T0 + 100 * MIN });
  const due = T0 + 101 * MIN;
  // Earlier tests may leave expired claims behind. Drain them first (before this promise is due),
  // so the 'dead' worker below claims THIS promise's wake-up and not someone else's.
  await tick(store, d, { now: T0 + 100 * MIN + 30_000, workerId: 'drain' });
  await store.claimDueWakeup(due, 60_000, 'dead');
  await tick(store, d, { now: due + 1_000, workerId: 'live' });
  assert.equal(calls.filter((k) => k === `promise:${made.commitment.id}`).length, 0);
  await tick(store, d, { now: due + 61_000, workerId: 'live' });
  assert.equal(calls.filter((k) => k === `promise:${made.commitment.id}`).length, 1);
});
