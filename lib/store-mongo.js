// MongoDB store. Same interface as store-memory.js.
//
// STATUS: written but NOT yet run against a real MongoDB. The sandbox this was
// authored in has no MongoDB and no network for installs. Run the same engine
// tests against it locally (see test/mongo.test.js) before trusting it.
//
// Atomicity relies on two MongoDB guarantees:
//  - findOneAndUpdate on one document is atomic (wakeup claiming).
//  - a unique index rejects duplicate inserts (ledger seq, one receipt per commitment).

import { DuplicateSeqError, DuplicateReceiptError } from './ledger.js';

// Driver v5 returns { value }, v6 returns the document directly.
const unwrap = (r) => (r && Object.prototype.hasOwnProperty.call(r, 'value') ? r.value : r);

const strip = (doc) => {
  if (!doc) return null;
  const { _id, ...rest } = doc;
  return { id: _id, ...rest };
};

export class MongoStore {
  constructor(db) {
    this.commitments = db.collection('commitments');
    this.wakeups = db.collection('wakeups');
    this.ledger = db.collection('ledger');
    this.grants = db.collection('grants');
    this.wishes = db.collection('wishes');
  }

  async ensureIndexes() {
    await this.wakeups.createIndex({ status: 1, wakeAt: 1 });
    await this.wakeups.createIndex({ status: 1, leaseUntil: 1 });
    // Older versions had one global chain with a unique index on seq alone. Drop it if present.
    await this.ledger.dropIndex('seq_1').catch(() => {});
    await this.ledger.createIndex({ chain: 1, seq: 1 }, { unique: true });
    await this.commitments.createIndex({ owner: 1, createdAt: 1 });
    await this.wakeups.createIndex({ owner: 1 });
    // Sealed keys delete themselves shortly after they expire, even if nothing else cleans up.
    await this.grants.createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 });
    await this.ledger.createIndex(
      { commitmentId: 1, type: 1 },
      { unique: true, partialFilterExpression: { type: 'receipt' } },
    );
  }

  async insertCommitment(c) {
    const { id, ...rest } = c;
    await this.commitments.insertOne({ _id: id, ...rest });
  }

  async getCommitment(id) {
    return strip(await this.commitments.findOne({ _id: id }));
  }

  async updateCommitment(id, patch) {
    const r = await this.commitments.updateOne({ _id: id }, { $set: patch });
    return r.matchedCount === 1;
  }

  async listCommitments({ owner } = {}) {
    const docs = await this.commitments.find(owner ? { owner } : {}).sort({ createdAt: 1 }).toArray();
    return docs.map(strip);
  }

  async insertWakeup(w) {
    const { id, ...rest } = w;
    await this.wakeups.insertOne({ _id: id, ...rest });
  }

  // Accepts a commitment id (string) or { commitmentId, owner }.
  async listWakeups(arg) {
    const { commitmentId, owner } = typeof arg === 'string' ? { commitmentId: arg } : arg ?? {};
    const q = {};
    if (commitmentId) q.commitmentId = commitmentId;
    if (owner) q.owner = owner;
    const docs = await this.wakeups.find(q).sort({ wakeAt: 1 }).toArray();
    return docs.map(strip);
  }

  async insertWish(w) {
    const { id, ...rest } = w;
    await this.wishes.insertOne({ _id: id, ...rest });
  }
  async listWishes() {
    const docs = await this.wishes.find({}).sort({ ts: -1 }).limit(500).toArray();
    return docs.map(({ _id, ...rest }) => ({ id: _id, ...rest }));
  }
  async deleteWish(id) {
    const r = await this.wishes.deleteOne({ _id: id });
    return r.deletedCount > 0;
  }

  async deletePendingWakeups(commitmentId) {
    await this.wakeups.deleteMany({ commitmentId, status: 'pending' });
  }

  async claimDueWakeup(now, leaseMs, workerId) {
    const r = await this.wakeups.findOneAndUpdate(
      {
        $or: [
          { status: 'pending', wakeAt: { $lte: now } },
          { status: 'claimed', leaseUntil: { $lte: now } },
        ],
      },
      {
        $set: { status: 'claimed', leaseUntil: now + leaseMs, claimedBy: workerId },
        $inc: { claims: 1 },
      },
      { sort: { wakeAt: 1 }, returnDocument: 'after' },
    );
    return strip(unwrap(r));
  }

  async completeWakeup(id, workerId) {
    const r = await this.wakeups.updateOne(
      { _id: id, status: 'claimed', claimedBy: workerId },
      { $set: { status: 'done' } },
    );
    return r.modifiedCount === 1;
  }

  async rescheduleWakeup(id, workerId, { wakeAt, attempts }) {
    const r = await this.wakeups.updateOne(
      { _id: id, status: 'claimed', claimedBy: workerId },
      { $set: { status: 'pending', wakeAt, attempts }, $unset: { leaseUntil: '', claimedBy: '' } },
    );
    return r.modifiedCount === 1;
  }

  async putGrant(g) {
    const { commitmentId, ...rest } = g;
    await this.grants.replaceOne({ _id: commitmentId }, { ...rest, expireAt: new Date(g.expiresAt) }, { upsert: true });
  }
  async getGrant(commitmentId, now = Date.now()) {
    const d = await this.grants.findOne({ _id: commitmentId });
    if (!d) return null;
    if (d.expiresAt <= now) {
      await this.grants.deleteOne({ _id: commitmentId });
      return null;
    }
    const { _id, expireAt, ...rest } = d;
    return { commitmentId: _id, ...rest };
  }
  async deleteGrant(commitmentId) {
    await this.grants.deleteOne({ _id: commitmentId });
  }

  async lastLedger(chain) {
    const docs = await this.ledger.find({ chain }).sort({ seq: -1 }).limit(1).toArray();
    return docs.length ? strip(docs[0]) : null;
  }

  async insertLedger(e) {
    try {
      await this.ledger.insertOne({ _id: `${e.chain}:${e.seq}`, ...e });
    } catch (err) {
      if (err && err.code === 11000) {
        // _id and the seq index both encode seq; the receipt index is the other unique key.
        const pattern = err.keyPattern || {};
        if (pattern.seq || pattern._id) throw new DuplicateSeqError();
        if (pattern.commitmentId) throw new DuplicateReceiptError();
      }
      throw err;
    }
  }

  async listLedger({ commitmentId, chain } = {}) {
    const q = {};
    if (commitmentId) q.commitmentId = commitmentId;
    if (chain) q.chain = chain;
    const docs = await this.ledger.find(q).sort({ seq: 1 }).toArray();
    return docs.map((d) => {
      const { _id, ...rest } = d;
      return rest;
    });
  }
}
