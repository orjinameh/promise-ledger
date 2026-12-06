// The wishlist: promises the agent had to turn down, logged ONLY if the person said yes.
// Each entry is sealed (AES-256-GCM) with ADMIN_SECRET before it is stored, so the database
// alone shows nothing readable. Entries carry no owner id: the builder sees the request and
// the reason it was refused, never who asked.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const key = (secret) => {
  if (typeof secret !== 'string' || secret.length < 32) throw new Error('ADMIN_SECRET must be at least 32 characters');
  return createHash('sha256').update(`wishlist:${secret}`).digest();
};
const AAD = Buffer.from('wishlist:v1');

export function sealWish(wish, adminSecret) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(adminSecret), iv);
  c.setAAD(AAD);
  const data = Buffer.concat([c.update(JSON.stringify(wish), 'utf8'), c.final()]);
  return { v: 1, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
}

export function openWish(sealed, adminSecret) {
  const d = createDecipheriv('aes-256-gcm', key(adminSecret), Buffer.from(sealed.iv, 'base64'));
  d.setAAD(AAD);
  d.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(sealed.data, 'base64')), d.final()]).toString('utf8'));
}
