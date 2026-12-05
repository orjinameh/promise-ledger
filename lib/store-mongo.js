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
  }

  async ensureIndexes() {
    await this.wakeups.createIndex({ status: 1, wakeAt: 1 });
    await this.wakeups.createIndex({ status: 1, leaseUntil: 1 });
    await this.ledger.createIndex({ seq: 1 }, { unique: true });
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

  async listCommitments() {
    const docs = await this.commitments.find({}).sort({ createdAt: 1 }).toArray();
    return docs.map(strip);
  }

  async insertWakeup(w) {
    const { id, ...rest } = w;
    await this.wakeups.insertOne({ _id: id, ...rest });
  }

  async listWakeups(commitmentId) {
    const q = commitmentId ? { commitmentId } : {};
    const docs = await this.wakeups.find(q).sort({ wakeAt: 1 }).toArray();
    return docs.map(strip);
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

  async lastLedger() {
    const docs = await this.ledger.find({}).sort({ seq: -1 }).limit(1).toArray();
    return docs.length ? strip(docs[0]) : null;
  }

  async insertLedger(e) {
    try {
      await this.ledger.insertOne({ _id: `seq-${e.seq}`, ...e });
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

  async listLedger({ commitmentId } = {}) {
    const q = commitmentId ? { commitmentId } : {};
    const docs = await this.ledger.find(q).sort({ seq: 1 }).toArray();
    return docs.map((d) => {
      const { _id, ...rest } = d;
      return rest;
    });
  }
}
