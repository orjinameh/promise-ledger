// Hash-chained, append-only ledger.
// Every entry commits to the previous entry's hash, so editing any past entry
// breaks verification from that point on. Tokens are recorded per entry so
// "tokens spent while waiting" is measured from real usage, not estimated.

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

// Appends one entry. If two workers race for the same seq, the store rejects
// the loser (unique index on seq) and we rebuild on top of the new head.
export async function appendLedger(store, { ts, type, commitmentId, data, tokens }) {
  const tk = { input: tokens?.input ?? 0, output: tokens?.output ?? 0 };
  for (let attempt = 0; attempt < 8; attempt++) {
    const last = await store.lastLedger();
    const entry = {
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
      if (e instanceof DuplicateSeqError) continue;
      throw e;
    }
  }
  throw new Error('could not append to the ledger after 40 attempts');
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
