// In-memory store. Same interface as store-mongo.js; used for tests and local dev.
// Each method runs to completion without awaiting, so claims are atomic here
// the same way a single-document findOneAndUpdate is atomic in MongoDB.

import { DuplicateSeqError, DuplicateReceiptError } from './ledger.js';

export class MemoryStore {
  constructor() {
    this.commitments = new Map();
    this.wakeups = new Map();
    this.ledger = [];
    this.grants = new Map();
  }

  async insertCommitment(c) {
    this.commitments.set(c.id, structuredClone(c));
  }

  async getCommitment(id) {
    const c = this.commitments.get(id);
    return c ? structuredClone(c) : null;
  }

  async updateCommitment(id, patch) {
    const c = this.commitments.get(id);
    if (!c) return false;
    Object.assign(c, structuredClone(patch));
    return true;
  }

  async listCommitments({ owner } = {}) {
    return [...this.commitments.values()]
      .filter((c) => !owner || c.owner === owner)
      .map((c) => structuredClone(c))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  async insertWakeup(w) {
    this.wakeups.set(w.id, structuredClone(w));
  }

  // Accepts a commitment id (string) or { commitmentId, owner }.
  async listWakeups(arg) {
    const { commitmentId, owner } = typeof arg === 'string' ? { commitmentId: arg } : arg ?? {};
    return [...this.wakeups.values()]
      .filter((w) => (!commitmentId || w.commitmentId === commitmentId) && (!owner || w.owner === owner))
      .map((w) => structuredClone(w))
      .sort((a, b) => a.wakeAt - b.wakeAt);
  }

  async insertWish(w) {
    this.wishes ??= new Map();
    this.wishes.set(w.id, structuredClone(w));
  }
  async listWishes() {
    return [...(this.wishes ?? new Map()).values()].map((w) => structuredClone(w)).sort((a, b) => b.ts - a.ts);
  }
  async deleteWish(id) {
    return (this.wishes ?? new Map()).delete(id);
  }

  async deletePendingWakeups(commitmentId) {
    for (const [id, w] of this.wakeups) if (w.commitmentId === commitmentId && w.status === 'pending') this.wakeups.delete(id);
  }

  // Claims the earliest due wakeup: pending and due, or claimed with an expired lease
  // (a worker that died). Sets a lease so no other worker takes it meanwhile.
  async claimDueWakeup(now, leaseMs, workerId) {
    let best = null;
    for (const w of this.wakeups.values()) {
      const due =
        (w.status === 'pending' && w.wakeAt <= now) ||
        (w.status === 'claimed' && w.leaseUntil <= now);
      if (due && (!best || w.wakeAt < best.wakeAt)) best = w;
    }
    if (!best) return null;
    best.status = 'claimed';
    best.leaseUntil = now + leaseMs;
    best.claimedBy = workerId;
    best.claims = (best.claims ?? 0) + 1;
    return structuredClone(best);
  }

  // Only the worker that currently holds the claim may complete it (fencing).
  async completeWakeup(id, workerId) {
    const w = this.wakeups.get(id);
    if (!w || w.status !== 'claimed' || w.claimedBy !== workerId) return false;
    w.status = 'done';
    return true;
  }

  async rescheduleWakeup(id, workerId, { wakeAt, attempts }) {
    const w = this.wakeups.get(id);
    if (!w || w.status !== 'claimed' || w.claimedBy !== workerId) return false;
    w.status = 'pending';
    w.wakeAt = wakeAt;
    w.attempts = attempts;
    delete w.leaseUntil;
    delete w.claimedBy;
    return true;
  }

  // Keys the owner chose to hand over for one promise (sealed; see lib/grants.js).
  async putGrant(g) {
    this.grants.set(g.commitmentId, structuredClone(g));
  }
  async getGrant(commitmentId, now = Date.now()) {
    const g = this.grants.get(commitmentId);
    if (!g) return null;
    if (g.expiresAt <= now) {
      this.grants.delete(commitmentId);
      return null;
    }
    return structuredClone(g);
  }
  async deleteGrant(commitmentId) {
    this.grants.delete(commitmentId);
  }

  async lastLedger(chain) {
    const l = this.ledger.filter((x) => x.chain === chain);
    return l.length ? structuredClone(l[l.length - 1]) : null;
  }

  async insertLedger(e) {
    if (this.ledger.some((x) => x.chain === e.chain && x.seq === e.seq)) throw new DuplicateSeqError();
    if (
      e.type === 'receipt' &&
      this.ledger.some((x) => x.type === 'receipt' && x.commitmentId === e.commitmentId)
    ) {
      throw new DuplicateReceiptError();
    }
    this.ledger.push(structuredClone(e));
  }

  async listLedger({ commitmentId, chain } = {}) {
    return this.ledger
      .filter((e) => (!commitmentId || e.commitmentId === commitmentId) && (!chain || e.chain === chain))
      .map((e) => structuredClone(e));
  }
}
