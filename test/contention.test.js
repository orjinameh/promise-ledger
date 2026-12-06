// Reproduces what broke on Atlas: many writers racing to extend one chain over a slow network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../lib/store-memory.js';
import { appendLedger, verifyChain, DuplicateSeqError } from '../lib/ledger.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A view of a shared store with network delay. Each view is a separate "server instance"
// (its own in-process queue), so instances genuinely race each other.
class SlowView {
  constructor(inner, delay) {
    this.inner = inner;
    this.delay = delay;
    this.conflicts = 0;
  }
  async lastLedger(chain) {
    await sleep(this.delay);
    return this.inner.lastLedger(chain);
  }
  async insertLedger(e) {
    await sleep(this.delay);
    try {
      return await this.inner.insertLedger(e);
    } catch (err) {
      if (err instanceof DuplicateSeqError) this.conflicts++;
      throw err;
    }
  }
}

test('six instances x six appends to one chain over a slow network all land, in one valid chain', async () => {
  const inner = new MemoryStore();
  const views = Array.from({ length: 6 }, () => new SlowView(inner, 4));
  const jobs = [];
  for (const v of views) for (let i = 0; i < 6; i++) jobs.push(appendLedger(v, { chain: 'c', ts: 1, type: 'note', data: { i } }));
  await Promise.all(jobs);
  const entries = await inner.listLedger({ chain: 'c' });
  assert.equal(entries.length, 36);
  assert.equal(verifyChain(entries).ok, true);
  assert.ok(views.reduce((n, v) => n + v.conflicts, 0) > 0, 'the test must actually produce conflicts to mean anything');
});

test('twenty writers in ONE instance never conflict, because appends to a chain are queued', async () => {
  const inner = new MemoryStore();
  const v = new SlowView(inner, 4);
  await Promise.all(Array.from({ length: 20 }, (_, i) => appendLedger(v, { chain: 'c', ts: 1, type: 'note', data: { i } })));
  assert.equal(v.conflicts, 0);
  assert.equal(verifyChain(await inner.listLedger({ chain: 'c' })).ok, true);
});

test('different chains do not wait on each other and each starts at seq 1', async () => {
  const inner = new MemoryStore();
  const v = new SlowView(inner, 4);
  await Promise.all(['a', 'b', 'c'].map((chain) => appendLedger(v, { chain, ts: 1, type: 'note' })));
  for (const chain of ['a', 'b', 'c']) assert.deepEqual((await inner.listLedger({ chain })).map((e) => e.seq), [1]);
  assert.equal(v.conflicts, 0);
});

test('chain id is part of the hash: moving an entry to another chain is detected', async () => {
  const inner = new MemoryStore();
  await appendLedger(inner, { chain: 'a', ts: 1, type: 'note' });
  const [e] = await inner.listLedger({ chain: 'a' });
  const moved = { ...e, chain: 'b' };
  assert.equal(verifyChain([moved]).ok, false);
});
