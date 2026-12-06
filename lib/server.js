// Builds the real context (MongoDB + model gateway) once per server process.
// Imported only by Next.js route files; tests build their own context instead.

import { createLlm } from './llm.js';
import { createAgent } from './agent.js';
import { MongoStore } from './store-mongo.js';
import { MongoMail } from './mail-mongo.js';

export function getCtx() {
  if (!globalThis.__promiseCtx) {
    globalThis.__promiseCtx = build().catch((err) => {
      globalThis.__promiseCtx = undefined; // let the next request try again
      throw err;
    });
  }
  return globalThis.__promiseCtx;
}

async function build() {
  const env = process.env;
  const missing = ['MONGODB_URI', 'OTARI_API_KEY', 'OTARI_MODEL'].filter((k) => !env[k]);
  if (missing.length) throw new Error(`Missing environment variables: ${missing.join(', ')}`);

  const { MongoClient } = await import('mongodb');
  // ignoreUndefined: MongoDB would otherwise store `undefined` as null, which changes the
  // ledger hashes after a round trip and makes verification fail.
  const client = new MongoClient(env.MONGODB_URI, { ignoreUndefined: true });
  await client.connect();
  const db = client.db(env.MONGODB_DB || 'promise_ledger');

  const store = new MongoStore(db);
  const mail = new MongoMail(db);
  await store.ensureIndexes();
  await mail.ensureIndexes();

  const llm = createLlm({
    baseUrl: env.OTARI_BASE_URL || 'https://eu.api.otari.ai/api/v1',
    apiKey: env.OTARI_API_KEY,
    model: env.OTARI_MODEL,
  });
  // Server-held keys are off unless ESCROW_SECRET is a real secret (32+ characters).
  const escrowSecret = env.ESCROW_SECRET && env.ESCROW_SECRET.length >= 32 ? env.ESCROW_SECRET : undefined;
  // Collecting turned-down promises is off unless ADMIN_SECRET is a real secret (32+ characters).
  const adminSecret = env.ADMIN_SECRET && env.ADMIN_SECRET.length >= 32 ? env.ADMIN_SECRET : undefined;
  const nodemailer = await import('nodemailer').catch(() => null);
  const agent = createAgent({ llm, mail, store, escrowSecret, createTransport: nodemailer?.default?.createTransport, timezone: env.APP_TIMEZONE || 'Africa/Lagos' });

  return {
    store,
    mail,
    agent,
    now: () => Date.now(),
    config: {
      tickSecret: env.TICK_SECRET,
      escrowSecret,
      adminSecret,
      maxPromisesPerHour: Number(env.MAX_PROMISES_PER_HOUR) || 10,
      maxGlobalPerHour: Number(env.MAX_GLOBAL_PROMISES_PER_HOUR) || 300,
    },
  };
}
