// MongoDB-backed sandbox mail, so the outbox and inbox survive between serverless calls.
// Same interface as SandboxMail. NOT yet run against a real MongoDB (see store-mongo.js note).

import { randomUUID } from 'node:crypto';

export class MongoMail {
  constructor(db) {
    this.outbox = db.collection('outbox');
    this.inbox = db.collection('inbox');
  }

  async ensureIndexes() {
    await this.inbox.createIndex({ owner: 1, from: 1 });
  }

  // Idempotent: _id is the idempotency key, so a second send with the same key is rejected
  // by MongoDB and we return the receipt that already exists.
  async send({ to, subject, body, idempotencyKey, now, owner = 'public' }) {
    const receipt = { id: `msg_${randomUUID().slice(0, 8)}`, to, subject, sentAt: now, mode: 'sandbox-outbox' };
    try {
      await this.outbox.insertOne({ _id: idempotencyKey, owner, to, subject, body, receipt });
      return receipt;
    } catch (err) {
      if (err && err.code === 11000) {
        const existing = await this.outbox.findOne({ _id: idempotencyKey });
        return existing.receipt;
      }
      throw err;
    }
  }

  async receiveReply({ from, text, now, owner = 'public', source = 'simulated' }) {
    await this.inbox.insertOne({ owner, from: String(from).toLowerCase(), text, receivedAt: now, source });
  }

  async facts(commitment) {
    const from = commitment.condition?.from ?? commitment.action?.to;
    const replyCount = await this.inbox.countDocuments({ owner: commitment.owner ?? 'public', from: String(from).toLowerCase() });
    const real = await this.inbox.countDocuments({ owner: commitment.owner ?? 'public', from: String(from).toLowerCase(), source: { $ne: 'simulated' } });
    return { replyReceived: replyCount > 0, replyCount, from, simulated: replyCount > 0 && real === 0 };
  }

  async listOutbox() {
    const docs = await this.outbox.find({}).sort({ 'receipt.sentAt': -1 }).limit(50).toArray();
    return docs.map((d) => ({ to: d.to, subject: d.subject, body: d.body, receipt: d.receipt }));
  }
}
