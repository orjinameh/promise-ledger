// Hash-chained, append-only ledger. One chain per owner (a visitor, or 'public' in tests).
// Every entry commits to the previous entry's hash and to its chain id, so editing any
// past entry breaks verification from that point on. Tokens are recorded per entry so
// token use is measured from real usage, not estimated.
//
// Concurrency: inside one process, appends to a chain are queued (no wasted retries).
// Across processes (serverless instances), the store's unique (chain, seq) index rejects
// the loser, who rebuilds on the new head after a randomized backoff.

import { createHash } from 'node:crypto';

export class DuplicateSeqError extends Error {
  constructor() {
    super('duplicate ledger seq');
    this.name = 'DuplicateSeqError';
  }
}

export class DuplicateReceiptError extends Error {
  constructor() {
    super('receipt already recorded for this commitment');
    this.name = 'DuplicateReceiptError';
  }
}

export const GENESIS_HASH = '0'.repeat(64);
export const DEFAULT_CHAIN = 'public';
const MAX_ATTEMPTS = 20;

// Stable JSON: sorted keys, undefined values dropped.
export function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  const keys = Object.keys(v)
    .filter((k) => v[k] !== undefined)
    .sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}

export function hashEntry(e) {
  return createHash('sha256')
    .update(
      canonical({
        chain: e.chain,
        seq: e.seq,
        ts: e.ts,
        type: e.type,
        commitmentId: e.commitmentId ?? null,
        data: e.data ?? null,
        tokens: e.tokens,
        prevHash: e.prevHash,
      }),
    )
    .digest('hex');
}

const tails = new WeakMap(); // store -> Map(chain -> promise tail)
function inQueue(store, chain, fn) {
  let byChain = tails.get(store);
  if (!byChain) tails.set(store, (byChain = new Map()));
  const prev = byChain.get(chain) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  byChain.set(chain, tail);
  tail.then(() => {
    if (byChain.get(chain) === tail) byChain.delete(chain);
  });
  return run;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function appendLedger(store, { chain = DEFAULT_CHAIN, ts, type, commitmentId, data, tokens }) {
  const tk = { input: tokens?.input ?? 0, output: tokens?.output ?? 0 };
  return inQueue(store, chain, async () => {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const last = await store.lastLedger(chain);
      const entry = {
        chain,
        seq: last ? last.seq + 1 : 1,
        ts,
        type,
        commitmentId: commitmentId ?? null,
        data: data ?? null,
        tokens: tk,
        prevHash: last ? last.hash : GENESIS_HASH,
      };
      entry.hash = hashEntry(entry);
      try {
        await store.insertLedger(entry);
        return entry;
      } catch (e) {
        if (!(e instanceof DuplicateSeqError)) throw e;
        await sleep(Math.random() * Math.min(20 * 2 ** attempt, 400));
      }
    }
    throw new Error(`could not append to the ledger after ${MAX_ATTEMPTS} attempts`);
  });
}

export function verifyChain(entries) {
  const sorted = [...entries].sort((a, b) => a.seq - b.seq);
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i];
    const prev = i === 0 ? GENESIS_HASH : sorted[i - 1].hash;
    if (e.seq !== i + 1) return { ok: false, brokenAt: e.seq, reason: 'sequence gap' };
    if (e.prevHash !== prev) return { ok: false, brokenAt: e.seq, reason: 'previous hash mismatch' };
    if (hashEntry(e) !== e.hash) return { ok: false, brokenAt: e.seq, reason: 'entry was modified' };
  }
  return { ok: true, length: sorted.length };
}

export function totalTokens(entries) {
  return entries.reduce(
    (acc, e) => ({
      input: acc.input + (e.tokens?.input ?? 0),
      output: acc.output + (e.tokens?.output ?? 0),
    }),
    { input: 0, output: 0 },
  );
}
