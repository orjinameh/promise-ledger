// HTTP handlers as plain functions of Request -> Response, so they run under Next.js
// route files and under node:test without Next installed.
// getCtx() returns { store, agent, mail, config, now }.
//
// Privacy model: there are no accounts. Each browser creates a random secret and sends it
// as `x-owner`. The server keeps only its SHA-256 hash, and every read and write is scoped
// to that hash, so visitors cannot see each other's promises, replies or ledger. Someone
// who loses the secret loses access (the interface offers a recovery key to copy).
// Promises seeded by the builder live under the reserved owner 'showcase', which is
// readable by everyone and writable by no one over HTTP.
//
// Keys: promises are kept while no tab is open, so the server must hold a tool's key for the
// one promise that uses it (setup, mode 'escrow'). That copy is sealed, never returned by any
// route, never written to the ledger, and deleted when the promise ends.

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createCommitment, startClock, tick } from './engine.js';
import { appendLedger, verifyChain, totalTokens } from './ledger.js';
import { CATALOG, needsSecret, publicCatalog, validateSecret } from './catalog.js';
import { sealSecret } from './grants.js';
import { sealWish, openWish } from './wishes.js';

const MAX_TEXT = 500;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const SHOWCASE = 'showcase';
const OWNER_KEY = /^[A-Za-z0-9_-]{32,128}$/;
const SETUPABLE = ['needs_setup', 'scheduled', 'at_risk'];

const digest = (s) => createHash('sha256').update(String(s)).digest();
const sameSecret = (a, b) => timingSafeEqual(digest(a), digest(b));
const hashOwner = (token) => digest(token).toString('hex'); // 64 hex chars, never equals 'showcase'
const short = (v, n = 120) => (typeof v === 'string' ? v.trim().slice(0, n) : '');

const MAX_WISHES_PER_HOUR = 100;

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

  // Returns the owner hash, or null if the request has no valid visitor key.
  const ownerOf = (req) => {
    const token = req.headers.get('x-owner');
    return token && OWNER_KEY.test(token) ? hashOwner(token) : null;
  };
  const noOwner = () => json({ error: 'This browser has no visitor key. Reload the page to get one.' }, 401);

  // A promise as the owner may see it: never the owner hash.
  const publicCommitment = ({ owner: _o, ...c }) => c;

  async function view(ctx, owner) {
    const [commitments, wakeups, entries] = await Promise.all([
      ctx.store.listCommitments({ owner }),
      ctx.store.listWakeups({ owner }),
      ctx.store.listLedger({ chain: owner }),
    ]);
    const byId = new Map();
    for (const w of wakeups) {
      if (!byId.has(w.commitmentId)) byId.set(w.commitmentId, []);
      byId.get(w.commitmentId).push({ id: w.id, kind: w.kind, wakeAt: w.wakeAt, status: w.status });
    }
    return {
      promises: commitments
        .map((c) => ({ ...publicCommitment(c), wakeups: byId.get(c.id) ?? [] }))
        .sort((a, b) => b.createdAt - a.createdAt),
      entries: entries.map(({ ...e }) => e),
    };
  }

  // Loads a promise the caller owns, or returns an error Response.
  async function owned(req, id) {
    const owner = ownerOf(req);
    if (!owner) return { error: noOwner() };
    const ctx = await getCtx();
    const c = await ctx.store.getCommitment(id);
    if (!c || c.owner !== owner) return { error: json({ error: 'No such promise.' }, 404) };
    return { ctx, owner, c };
  }

  return {
    async tools() {
      const ctx = await getCtx();
      return json({ tools: publicCatalog(), serverHeldKeys: Boolean(ctx.config.escrowSecret), wishlist: Boolean(ctx.config.adminSecret), build: (process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0, 7) || null });
    },

    async createPromise(req) {
      const owner = ownerOf(req);
      if (!owner) return noOwner();
      const ctx = await getCtx();
      const body = await readBody(req);
      const text = typeof body?.text === 'string' ? body.text.trim() : '';
      if (!text) return json({ error: 'Write the promise in the text field.' }, 400);
      if (text.length > MAX_TEXT) return json({ error: `Keep the promise under ${MAX_TEXT} characters.` }, 400);
      const now = ctx.now();
      const all = (await ctx.store.listCommitments()).filter((c) => c.createdAt > now - HOUR);
      const mine = all.filter((c) => c.owner === owner).length;
      if (mine >= ctx.config.maxPromisesPerHour || all.length >= (ctx.config.maxGlobalPerHour ?? 300)) {
        return json({ error: 'The demo has reached its hourly limit for new promises. Try again later.' }, 429);
      }

      let result;
      try {
        result = await createCommitment(ctx.store, ctx.agent, { text, now, owner });
      } catch (err) {
        return json({ error: 'The model could not plan this promise.', detail: String(err.message ?? err) }, 502);
      }
      if (result.cannot) {
        const hint = ctx.config.escrowSecret ? '' : ' (This server has no ESCROW_SECRET, so real tools like email are switched off and only the demo outbox is available.)';
        return json({ error: `I can't keep this promise. ${result.errors[0]}${hint}`, cannot: true, reason: result.errors[0], wishlist: Boolean(ctx.config.adminSecret) }, 422);
      }
      if (!result.ok) return json({ error: 'The plan was not usable.', errors: result.errors }, 422);
      return json({ commitment: publicCommitment(result.commitment) }, 201);
    },


    // The person said yes to logging a promise the agent turned down. Stored sealed, with no owner id.
    async logWish(req) {
      if (!ownerOf(req)) return noOwner();
      const ctx = await getCtx();
      if (!ctx.config.adminSecret) return json({ error: 'This server is not collecting turned-down promises.' }, 503);
      const body = (await readBody(req)) ?? {};
      const text = short(body.text, MAX_TEXT);
      const reason = short(body.reason, 300);
      if (!text) return json({ error: 'There is no promise text to log.' }, 400);
      const now = ctx.now();
      const recent = (await ctx.store.listWishes()).filter((w) => w.ts > now - HOUR).length;
      if (recent >= MAX_WISHES_PER_HOUR) return json({ error: 'Too many requests are being logged right now. Try again later.' }, 429);
      await ctx.store.insertWish({ id: randomUUID(), ts: now, sealed: sealWish({ text, reason }, ctx.config.adminSecret) });
      return json({ ok: true }, 201);
    },

    // Builder only: Authorization: Bearer ADMIN_SECRET. GET lists them decrypted; DELETE ?id= removes one.
    async adminWishes(req) {
      const ctx = await getCtx();
      const secret = ctx.config.adminSecret;
      if (!secret) return json({ error: 'ADMIN_SECRET is not configured.' }, 503);
      const given = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
      if (!given || !sameSecret(given, secret)) return json({ error: 'Unauthorized.' }, 401);
      if (req.method === 'DELETE') {
        const id = new URL(req.url).searchParams.get('id') ?? '';
        return json({ ok: await ctx.store.deleteWish(id) });
      }
      const rows = await ctx.store.listWishes();
      const wishes = rows.map((w) => {
        try { return { id: w.id, ts: w.ts, ...openWish(w.sealed, secret) }; } catch { return { id: w.id, ts: w.ts, error: 'could not be decrypted with this ADMIN_SECRET' }; }
      });
      return json({ wishes });
    },

    async listPromises(req) {
      const owner = ownerOf(req);
      if (!owner) return noOwner();
      const ctx = await getCtx();
      const v = await view(ctx, owner);
      return json({ now: ctx.now(), promises: v.promises });
    },

    async ledger(req) {
      const owner = ownerOf(req);
      if (!owner) return noOwner();
      const ctx = await getCtx();
      const v = await view(ctx, owner);
      return json({ entries: v.entries, chain: verifyChain(v.entries), tokens: totalTokens(v.entries) });
    },

    // Read-only, public: promises the builder seeded, so a judge can watch one run.
    async showcase() {
      const ctx = await getCtx();
      const v = await view(ctx, SHOWCASE);
      return json({ now: ctx.now(), promises: v.promises, entries: v.entries, chain: verifyChain(v.entries) });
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

    // Connect (or disconnect) the tool a promise uses. Modes:
    //   escrow   a sealed copy is kept for this one promise and deleted when it ends
    //   revoke   delete the sealed copy now
    async setup(req, id) {
      const got = await owned(req, id);
      if (got.error) return got.error;
      const { ctx, owner, c } = got;
      const body = (await readBody(req)) ?? {};
      const tool = short(body.tool, 40);
      const mode = short(body.mode, 10);
      const spec = CATALOG[tool];

      if (!SETUPABLE.includes(c.status)) return json({ error: "This promise has already finished or is being delivered, so its tool can't be changed." }, 409);
      if (tool !== c.action?.kind) return json({ error: `This promise uses ${c.action?.kind}, so only that tool can be connected.` }, 400);
      if (!needsSecret(tool)) return json({ error: `${spec.label} needs nothing to be connected.` }, 400);
      const now = ctx.now();
      const note = (text) => ({ chain: owner, ts: now, type: 'connected', commitmentId: c.id, data: { tool, note: text } });

      if (mode === 'escrow') {
        if (!ctx.config.escrowSecret) return json({ error: 'This server is not set up to hold keys, so it cannot use real tools while you are away.' }, 503);
        const v = validateSecret(tool, body.secret);
        if (!v.ok) return json({ error: 'Those values were not accepted.', errors: v.errors }, 422);
        if (typeof ctx.agent.verify === 'function') {
          try { await ctx.agent.verify({ tool, secret: v.clean }); }
          catch (err) { return json({ error: `${spec.label} did not accept these details. ${String(err.message ?? err).slice(0, 200)}` }, 422); }
        }
        await ctx.store.putGrant({
          commitmentId: c.id,
          owner,
          tool,
          sealed: sealSecret(v.clean, ctx.config.escrowSecret, { commitmentId: c.id, owner }),
          expiresAt: Math.max(c.dueAt, now) + DAY,
        });
        await ctx.store.updateCommitment(c.id, { connection: { tool, mode: 'escrow' }, needs: null, ...(c.status === 'needs_setup' ? { status: 'scheduled' } : {}) });
        await appendLedger(ctx.store, note('The owner handed a key to the server for this promise only. It is sealed, used once at the deadline, and deleted when the promise ends.'));
        if (c.status === 'needs_setup') await startClock(ctx.store, c, now);
        return json({ ok: true, status: c.status === 'needs_setup' ? 'scheduled' : c.status, mode });
      }

      if (mode === 'revoke') {
        await ctx.store.deleteGrant(c.id);
        const back = { status: 'needs_setup', connection: null, needs: { tool, label: spec.label, fields: spec.fields.map((f) => f.name) } };
        await ctx.store.updateCommitment(c.id, back);
        await appendLedger(ctx.store, note('The owner took the key back. The server no longer holds a copy.'));
        return json({ ok: true, status: back.status ?? c.status, mode });
      }

      return json({ error: 'mode must be "escrow" or "revoke".' }, 400);
    },

  };
}
