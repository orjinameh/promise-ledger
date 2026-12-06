// Sandbox tools the agent acts through. Nothing here sends real email: messages go
// to an outbox and replies come from an inbox you control, so the demo is
// repeatable and safe. A real provider would implement the same two methods.

import { randomUUID } from 'node:crypto';

export class SandboxMail {
  constructor() {
    this.outbox = [];
    this.inbox = [];
  }

  // Idempotent: the same key returns the same receipt and never sends twice.
  async send({ to, subject, body, idempotencyKey, now, owner = 'public' }) {
    const existing = this.outbox.find((m) => m.idempotencyKey === idempotencyKey);
    if (existing) return existing.receipt;
    const receipt = { id: `msg_${randomUUID().slice(0, 8)}`, to, subject, sentAt: now, mode: 'sandbox-outbox' };
    this.outbox.push({ owner, idempotencyKey, to, subject, body, receipt });
    return receipt;
  }

  // `source` says where a reply really came from. The HTTP route can only ever record
  // 'simulated' (there is no real inbox behind this app), and the ledger repeats that.
  receiveReply({ from, text, now, owner = 'public', source = 'simulated' }) {
    this.inbox.push({ owner, from: String(from).toLowerCase(), text, receivedAt: now, source });
  }

  // Plain facts for the agent. Code reads them, so the model never has to guess.
  facts(commitment) {
    const from = commitment.condition?.from ?? commitment.action?.to;
    const owner = commitment.owner ?? 'public';
    const replies = this.inbox.filter((m) => m.owner === owner && String(m.from).toLowerCase() === String(from).toLowerCase());
    return { replyReceived: replies.length > 0, replyCount: replies.length, from, simulated: replies.length > 0 && replies.every((m) => m.source === 'simulated') };
  }
}
