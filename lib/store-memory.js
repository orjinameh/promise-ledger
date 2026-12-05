// In-memory store. Same interface as store-mongo.js; used for tests and local dev.
// Each method runs to completion without awaiting, so claims are atomic here
// the same way a single-document findOneAndUpdate is atomic in MongoDB.

import { DuplicateSeqError, DuplicateReceiptError } from './ledger.js';

export class MemoryStore {
  constructor() {
    this.commitments = new Map();
    this.wakeups = new Map();
    this.ledger = [];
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

  async listCommitments() {
    return [...this.commitments.values()]
      .map((c) => structuredClone(c))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  async insertWakeup(w) {
    this.wakeups.set(w.id, structuredClone(w));
  }

  async listWakeups(commitmentId) {
    return [...this.wakeups.values()]
      .filter((w) => !commitmentId || w.commitmentId === commitmentId)
      .map((w) => structuredClone(w))
      .sort((a, b) => a.wakeAt - b.wakeAt);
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

  async lastLedger() {
    const l = this.ledger;
    return l.length ? structuredClone(l[l.length - 1]) : null;
  }

  async insertLedger(e) {
    if (this.ledger.some((x) => x.seq === e.seq)) throw new DuplicateSeqError();
    if (
      e.type === 'receipt' &&
      this.ledger.some((x) => x.type === 'receipt' && x.commitmentId === e.commitmentId)
    ) {
      throw new DuplicateReceiptError();
    }
    this.ledger.push(structuredClone(e));
  }

  async listLedger({ commitmentId } = {}) {
    return this.ledger
      .filter((e) => !commitmentId || e.commitmentId === commitmentId)
      .map((e) => structuredClone(e));
  }
}
