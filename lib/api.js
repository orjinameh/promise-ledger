// HTTP handlers as plain functions of Request -> Response, so they run under Next.js
// route files and under node:test without Next installed.
// getCtx() returns { store, agent, mail, config, now }.

import { createHash, timingSafeEqual } from 'node:crypto';
import { createCommitment, tick } from './engine.js';
import { verifyChain, totalTokens } from './ledger.js';

const MAX_TEXT = 500;
const HOUR = 3_600_000;

const digest = (s) => createHash('sha256').update(String(s)).digest();
const sameSecret = (a, b) => timingSafeEqual(digest(a), digest(b));

export function makeHandlers(getCtx) {
  const json = (data, status = 200) =>
    Response.json(data, { status, headers: { 'cache-control': 'no-store' } });

  const readBody = async (req) => {
    try {
      const b = await req.json();
      return b && typeof b === 'object' ? b : null;
    } catch {
      return null;
    }
  };

  return {
    async createPromise(req) {
      const ctx = await getCtx();
      const body = await readBody(req);
      const text = typeof body?.text === 'string' ? body.text.trim() : '';
      if (!text) return json({ error: 'Write the promise in the text field.' }, 400);
      if (text.length > MAX_TEXT) return json({ error: `Keep the promise under ${MAX_TEXT} characters.` }, 400);

      const now = ctx.now();
      const recent = (await ctx.store.listCommitments()).filter((c) => c.createdAt > now - HOUR).length;
      if (recent >= ctx.config.maxPromisesPerHour) {
        return json({ error: 'The demo has reached its hourly limit for new promises. Try again later.' }, 429);
      }

      let result;
      try {
        result = await createCommitment(ctx.store, ctx.agent, { text, now });
      } catch (err) {
        return json({ error: 'The model could not plan this promise.', detail: String(err.message ?? err) }, 502);
      }
      if (!result.ok) return json({ error: 'The plan was not usable.', errors: result.errors }, 422);
      return json({ commitment: result.commitment }, 201);
    },

    async listPromises() {
      const ctx = await getCtx();
      const [commitments, wakeups] = await Promise.all([ctx.store.listCommitments(), ctx.store.listWakeups()]);
      const byId = new Map();
      for (const w of wakeups) {
        if (!byId.has(w.commitmentId)) byId.set(w.commitmentId, []);
        byId.get(w.commitmentId).push({ id: w.id, kind: w.kind, wakeAt: w.wakeAt, status: w.status });
      }
      return json({
        now: ctx.now(),
        promises: commitments
          .map((c) => ({ ...c, wakeups: byId.get(c.id) ?? [] }))
          .sort((a, b) => b.createdAt - a.createdAt),
      });
    },

    async ledger() {
      const ctx = await getCtx();
      const entries = await ctx.store.listLedger();
      return json({ entries, chain: verifyChain(entries), tokens: totalTokens(entries) });
    },

    async tick(req) {
      const ctx = await getCtx();
      const secret = ctx.config.tickSecret;
      if (!secret) return json({ error: 'TICK_SECRET is not configured, so ticking is disabled.' }, 503);
      const given =
        req.headers.get('x-tick-secret') ?? (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
      if (!given || !sameSecret(given, secret)) return json({ error: 'Unauthorized.' }, 401);
      const summary = await tick(ctx.store, ctx.agent, { now: ctx.now(), workerId: `w-${Math.random().toString(36).slice(2, 8)}` });
      return json({ ok: true, summary });
    },

    async receiveReply(req) {
      const ctx = await getCtx();
      const body = await readBody(req);
      const from = typeof body?.from === 'string' ? body.from.trim() : '';
      const text = typeof body?.text === 'string' ? body.text.trim().slice(0, 1000) : '';
      if (!from) return json({ error: 'Say who the reply is from.' }, 400);
      await ctx.mail.receiveReply({ from, text, now: ctx.now() });
      return json({ ok: true }, 201);
    },
  };
}
