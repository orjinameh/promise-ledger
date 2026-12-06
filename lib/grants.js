// Sealing for keys a person chose to hand to the server for ONE promise.
// AES-256-GCM, bound to the promise and its owner so a sealed value cannot be moved to
// another promise. The server's ESCROW_SECRET is the only thing that can open it.
// The plaintext exists only inside openSecret()'s caller for the length of one tool call.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const key = (secret) => {
  if (typeof secret !== 'string' || secret.length < 32) throw new Error('ESCROW_SECRET must be at least 32 characters');
  return createHash('sha256').update(secret).digest();
};
const aad = (commitmentId, owner) => Buffer.from(`promise:${commitmentId}:${owner}`);

export function sealSecret(values, escrowSecret, { commitmentId, owner }) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(escrowSecret), iv);
  c.setAAD(aad(commitmentId, owner));
  const data = Buffer.concat([c.update(JSON.stringify(values), 'utf8'), c.final()]);
  return { v: 1, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
}

export function openSecret(sealed, escrowSecret, { commitmentId, owner }) {
  const d = createDecipheriv('aes-256-gcm', key(escrowSecret), Buffer.from(sealed.iv, 'base64'));
  d.setAAD(aad(commitmentId, owner));
  d.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  const plain = Buffer.concat([d.update(Buffer.from(sealed.data, 'base64')), d.final()]);
  return JSON.parse(plain.toString('utf8'));
}
