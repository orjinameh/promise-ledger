import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../lib/store-memory.js';
import { createCommitment, tick } from '../lib/engine.js';
import { verifyChain, totalTokens } from '../lib/ledger.js';

const T0 = Date.UTC(2026, 11, 10, 9, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ZERO = { input: 0, output: 0 };

function makeDeps(over = {}) {
  const calls = [];
  const deps = {
    calls,
    async plan({ text, now }) {
      return {
        title: text,
        dueAt: now + 10 * MIN,
        wakePlan: [now + 5 * MIN],
        condition: { kind: 'no_reply' },
        action: { kind: 'email', to: 'lecturer@example.edu' },
        note: 'check halfway, act at the deadline',
        usage: ZERO,
      };
    },
    async evaluate({ isDeadline }) {
      return isDeadline
        ? { action: 'execute', note: 'condition holds', usage: ZERO }
        : { action: 'wait', note: 'not yet', usage: ZERO };
    },
    async execute({ commitment, idempotencyKey }) {
      calls.push(idempotencyKey);
      return { id: `receipt-${commitment.id}`, key: idempotencyKey };
    },
    ...over,
  };
  return deps;
}

async function promise(store, deps, now = T0, text = 'send the draft') {
  const r = await createCommitment(store, deps, { text, now });
  assert.ok(r.ok, JSON.stringify(r.errors));
  return r.commitment;
}

test('creating a promise stores the commitment, the agent-written wake-ups, and a ledger entry', async () => {
  const store = new MemoryStore();
  const c = await promise(store, makeDeps());
  const wakeups = await store.listWakeups(c.id);
  assert.deepEqual(wakeups.map((w) => w.kind), ['check', 'deadline']);
  const ledger = await store.listLedger();
  assert.equal(ledger[0].type, 'promised');
  assert.deepEqual(verifyChain(ledger), { ok: true, length: 1 });
});

test('rejects a promise whose deadline is not in the future', async () => {
  const store = new MemoryStore();
  const deps = makeDeps({ async plan({ now }) { return { dueAt: now - 1, action: { kind: 'email' } }; } });
  const r = await createCommitment(store, deps, { text: 'x', now: T0 });
  assert.equal(r.ok, false);
  assert.match(r.errors[0], /future/);
});

test('does nothing before the deadline except the agent\'s own check', async () => {
  const store = new MemoryStore();
  const deps = makeDeps();
  const c = await promise(store, deps);
  let s = await tick(store, deps, { now: T0 + 1 * MIN });
  assert.equal(s.claimed, 0);
  s = await tick(store, deps, { now: T0 + 5 * MIN });
  assert.equal(s.waited, 1);
  assert.equal(deps.calls.length, 0);
  assert.equal((await store.getCommitment(c.id)).status, 'scheduled');
});

test('an early "execute" at a check is held until the deadline', async () => {
  const store = new MemoryStore();
  const deps = makeDeps({ async evaluate() { return { action: 'execute', note: 'now!' }; } });
  await promise(store, deps);
  await tick(store, deps, { now: T0 + 5 * MIN });
  assert.equal(deps.calls.length, 0);
  const note = (await store.listLedger()).find((e) => e.type === 'decision').data.note;
  assert.match(note, /too early/);
});

test('fires at the deadline exactly once and records a receipt', async () => {
  const store = new MemoryStore();
  const deps = makeDeps();
  const c = await promise(store, deps);
  await tick(store, deps, { now: T0 + 5 * MIN });
  const s = await tick(store, deps, { now: T0 + 10 * MIN });
  assert.equal(s.executed, 1);
  const again = await tick(store, deps, { now: T0 + 11 * MIN });
  assert.equal(again.claimed, 0);
  assert.equal(deps.calls.length, 1);
  const done = await store.getCommitment(c.id);
  assert.equal(done.status, 'kept');
  assert.equal(done.result.latenessMs, 0);
});

test('records lateness and marks the promise late when it fires past the grace window', async () => {
  const store = new MemoryStore();
  const deps = makeDeps();
  const c = await promise(store, deps);
  await tick(store, deps, { now: T0 + 10 * MIN + 5 * MIN });
  const done = await store.getCommitment(c.id);
  assert.equal(done.status, 'late');
  assert.equal(done.result.latenessMs, 5 * MIN);
});

test('many concurrent workers never execute a promise twice', async () => {
  const store = new MemoryStore();
  const deps = makeDeps({
    async execute({ commitment, idempotencyKey }) {
      await new Promise((r) => setTimeout(r, 3));
      deps.calls.push(idempotencyKey);
      return { id: `receipt-${commitment.id}` };
    },
  });
  for (let i = 0; i < 40; i++) {
    await promise(store, makeDeps({ async plan({ now }) { return { dueAt: now + MIN, wakePlan: [], action: { kind: 'email' } }; } }), T0, `p${i}`);
  }
  const now = T0 + MIN;
  const results = await Promise.all(
    ['w1', 'w2', 'w3', 'w4', 'w5', 'w6'].map((workerId) => tick(store, deps, { now, workerId })),
  );
  assert.equal(deps.calls.length, 40);
  assert.equal(new Set(deps.calls).size, 40);
  assert.equal(results.reduce((n, r) => n + r.executed, 0), 40);
  const commitments = await store.listCommitments();
  assert.ok(commitments.every((c) => c.status === 'kept'));
  assert.equal(verifyChain(await store.listLedger()).ok, true);
});

test('a promise survives a worker that dies mid-claim and fires after the lease expires', async () => {
  const store = new MemoryStore();
  const deps = makeDeps();
  const c = await promise(store, deps);
  const due = T0 + 10 * MIN;
  await tick(store, deps, { now: T0 + 5 * MIN }); // the agent's own check runs normally
  const claimed = await store.claimDueWakeup(due, 60_000, 'dead-worker'); // claims, then "crashes"
  assert.equal(claimed.kind, 'deadline');
  await tick(store, deps, { now: due + 30_000 });
  assert.equal(deps.calls.length, 0, 'lease still held: nobody else may act');
  const s = await tick(store, deps, { now: due + 61_000 });
  assert.equal(s.executed, 1);
  assert.equal(deps.calls.length, 1);
  const done = await store.getCommitment(c.id);
  assert.equal(done.status, 'late');
  assert.equal(done.result.latenessMs, 61_000);
});

test('retries a failing action with backoff, then gives up and says so', async () => {
  const store = new MemoryStore();
  const deps = makeDeps({ async execute() { throw new Error('mail provider down'); } });
  const c = await promise(store, deps);
  const due = T0 + 10 * MIN;
  await tick(store, deps, { now: due });
  await tick(store, deps, { now: due + 30_000 });
  const last = await tick(store, deps, { now: due + 60_000 });
  assert.equal(last.failed, 1);
  const done = await store.getCommitment(c.id);
  assert.equal(done.status, 'failed');
  const types = (await store.listLedger()).map((e) => e.type);
  assert.equal(types.filter((t) => t === 'retry').length, 2);
  assert.equal(types.filter((t) => t === 'failed').length, 1);
});

test('the agent can drop a promise when it is no longer needed, and the deadline is then skipped', async () => {
  const store = new MemoryStore();
  const deps = makeDeps({
    async evaluate({ isDeadline }) {
      return isDeadline
        ? { action: 'execute' }
        : { action: 'drop', note: 'the lecturer already replied', usage: ZERO };
    },
  });
  const c = await promise(store, deps);
  await tick(store, deps, { now: T0 + 5 * MIN });
  assert.equal((await store.getCommitment(c.id)).status, 'dropped');
  const s = await tick(store, deps, { now: T0 + 10 * MIN });
  assert.equal(s.skipped, 1);
  assert.equal(deps.calls.length, 0);
});

test('an invalid decision at the deadline is dropped, never executed', async () => {
  const store = new MemoryStore();
  const deps = makeDeps({ async evaluate() { return { action: 'wait', note: 'maybe later' }; } });
  const c = await promise(store, deps);
  await tick(store, deps, { now: T0 + 10 * MIN });
  assert.equal(deps.calls.length, 0);
  const done = await store.getCommitment(c.id);
  assert.equal(done.status, 'dropped');
  assert.match(done.result.reason, /invalid decision/);
});

test('long horizon on a simulated clock: a 30-day promise fires once, with every check logged', async () => {
  const store = new MemoryStore();
  const days = Array.from({ length: 29 }, (_, i) => T0 + (i + 1) * DAY);
  const deps = makeDeps({
    async plan({ now }) {
      return { dueAt: now + 30 * DAY, wakePlan: days, action: { kind: 'email' }, usage: ZERO };
    },
  });
  const c = await promise(store, deps);
  for (let t = T0; t <= T0 + 31 * DAY; t += 6 * HOUR) {
    await tick(store, deps, { now: t });
  }
  assert.equal(deps.calls.length, 1);
  const done = await store.getCommitment(c.id);
  assert.equal(done.status, 'kept');
  const ledger = await store.listLedger();
  assert.equal(ledger.filter((e) => e.type === 'decision').length, 30);
  assert.equal(ledger.filter((e) => e.type === 'receipt').length, 1);
  assert.deepEqual(totalTokens(ledger), ZERO);
  assert.equal(verifyChain(ledger).ok, true);
});

test('editing any past ledger entry is detected, and the break is located', async () => {
  const store = new MemoryStore();
  const deps = makeDeps();
  await promise(store, deps);
  await tick(store, deps, { now: T0 + 5 * MIN });
  await tick(store, deps, { now: T0 + 10 * MIN });
  assert.equal(verifyChain(await store.listLedger()).ok, true);
  store.ledger[1].data.note = 'edited after the fact';
  const result = verifyChain(await store.listLedger());
  assert.equal(result.ok, false);
  assert.equal(result.brokenAt, 2);
  assert.equal(result.reason, 'entry was modified');
});
