// The promise engine.
//
// createCommitment: the agent turns a plain-English promise into a commitment plus
//   its own wake-up plan (a "planner" role, injected as deps.plan).
// tick: whatever supplies the clock (cron, pinger, test) calls this. The engine
//   claims due wake-ups, asks the agent what to do (deps.evaluate), acts at the
//   deadline (deps.execute), and writes every decision and receipt to the ledger.
//
// Time is passed in as `now` (milliseconds), never read from the system clock,
// so tests can jump a month forward and the same code runs in production.
//
// Guarantees, stated carefully:
//  - A wake-up is claimed under a lease. Two workers cannot hold it at once.
//  - If a worker dies, the lease expires and another worker takes over.
//  - Execution is at-least-once. The action receives an idempotency key, and the
//    ledger accepts only one receipt per commitment, so a duplicate is detected
//    and logged instead of recorded as a second success.

import { randomUUID } from 'node:crypto';
import { appendLedger, DuplicateReceiptError, DEFAULT_CHAIN } from './ledger.js';

export const DEFAULTS = Object.freeze({
  leaseMs: 60_000,
  maxClaims: 25,
  maxAttempts: 3,
  graceMs: 60_000,
  actionTimeoutMs: 20_000,
  retryBackoffMs: 30_000,
});

const newWakeup = (commitmentId, wakeAt, kind, owner) => ({
  id: randomUUID(),
  commitmentId,
  owner,
  wakeAt,
  kind,
  status: 'pending',
  attempts: 0,
});

function withTimeout(value, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([Promise.resolve(value), timeout]).finally(() => clearTimeout(timer));
}

export function validatePlan(plan, now) {
  const errors = [];
  if (!plan || typeof plan !== 'object') return ['plan is missing'];
  if (Array.isArray(plan.errors)) errors.push(...plan.errors);
  if (!Number.isFinite(plan.dueAt)) errors.push('dueAt must be a timestamp in milliseconds');
  else if (plan.dueAt <= now) errors.push('dueAt must be in the future');
  if (!plan.action || typeof plan.action.kind !== 'string') errors.push('action.kind is required');
  if (plan.wakePlan !== undefined && !(Array.isArray(plan.wakePlan) && plan.wakePlan.every(Number.isFinite))) {
    errors.push('wakePlan must be an array of timestamps');
  }
  return errors;
}

export async function createCommitment(store, deps, { text, now, owner = DEFAULT_CHAIN }) {
  const plan = await deps.plan({ text, now });
  if (plan && plan.cannot) return { ok: false, cannot: true, errors: [String(plan.cannot)] };
  const errors = validatePlan(plan, now);
  if (errors.length) return { ok: false, errors };

  const deferred = Boolean(plan.needs && plan.offsets);
  const id = randomUUID();
  const commitment = {
    id,
    owner,
    text,
    title: plan.title ?? String(text).slice(0, 80),
    dueAt: plan.dueAt,
    condition: plan.condition ?? null,
    action: plan.action,
    needs: plan.needs ?? null,
    connection: plan.connection ?? null,
    status: plan.needs ? 'needs_setup' : 'scheduled',
    // A relative deadline ("in 2 minutes") that still needs a key: the clock starts when the key arrives.
    offsets: deferred ? plan.offsets : null,
    createdAt: now,
    result: null,
  };
  await store.insertCommitment(commitment);

  const checks = [...new Set((plan.wakePlan ?? []).filter((t) => t > now && t < plan.dueAt))].sort(
    (a, b) => a - b,
  );
  if (!deferred) {
    for (const t of checks) await store.insertWakeup(newWakeup(id, t, 'check', owner));
    await store.insertWakeup(newWakeup(id, plan.dueAt, 'deadline', owner));
  }

  await appendLedger(store, {
    chain: owner,
    ts: now,
    type: 'promised',
    commitmentId: id,
    data: {
      text,
      dueAt: plan.dueAt,
      wakePlan: deferred ? [] : checks,
      clockStartsWhenKeyArrives: deferred,
      condition: plan.condition ?? null,
      actionKind: plan.action.kind,
      needs: plan.needs ? plan.needs.tool : null,
      note: plan.note ?? '',
    },
    tokens: plan.usage,
  });
  return { ok: true, commitment };
}

// Starts the clock for a promise that was waiting for its key: the deadline and the agent's
// checks are laid out again, counted from now.
export async function startClock(store, c, now) {
  if (!c.offsets) return c;
  const dueAt = now + c.offsets.dueMs;
  const checks = c.offsets.checksMs.map((ms) => now + ms);
  await store.deletePendingWakeups(c.id);
  for (const t of checks) await store.insertWakeup(newWakeup(c.id, t, 'check', c.owner));
  await store.insertWakeup(newWakeup(c.id, dueAt, 'deadline', c.owner));
  await store.updateCommitment(c.id, { dueAt, offsets: null });
  await appendLedger(store, {
    chain: c.owner, ts: now, type: 'clock_started', commitmentId: c.id,
    data: { dueAt, wakePlan: checks, note: 'The key arrived, so the countdown started now. The agent laid out its checks again from this moment.' },
  });
  return { ...c, dueAt, offsets: null };
}

export async function tick(store, deps, opts) {
  const o = { ...DEFAULTS, ...opts };
  const { now, workerId = 'worker' } = o;
  if (!Number.isFinite(now)) throw new Error('tick requires `now` in milliseconds');

  const summary = { claimed: 0, executed: 0, waited: 0, dropped: 0, atRisk: 0, retried: 0, failed: 0, skipped: 0 };

  for (let i = 0; i < o.maxClaims; i++) {
    const wk = await store.claimDueWakeup(now, o.leaseMs, workerId);
    if (!wk) break;
    summary.claimed++;
    try {
      await handleWakeup(store, deps, wk, o, now, workerId, summary);
    } catch (err) {
      // Unexpected engine error: leave the claim in place. The lease will expire and
      // the wake-up will be picked up again. Record that it happened.
      await appendLedger(store, {
        chain: wk.owner ?? DEFAULT_CHAIN,
        ts: now,
        type: 'engine_error',
        commitmentId: wk.commitmentId,
        data: { wakeupId: wk.id, message: String(err && err.message ? err.message : err) },
      }).catch(() => {});
    }
  }
  return summary;
}

async function handleWakeup(store, deps, wk, o, now, workerId, summary) {
  const c = await store.getCommitment(wk.commitmentId);
  if (!c || (c.status !== 'scheduled' && c.status !== 'at_risk' && c.status !== 'needs_setup')) {
    await store.completeWakeup(wk.id, workerId);
    summary.skipped++;
    return;
  }
  const chain = c.owner ?? DEFAULT_CHAIN;

  const isDeadline = wk.kind === 'deadline';

  if (c.status === 'needs_setup') {
    // What this promise needs was never connected. No model call: nothing to judge.
    const label = c.needs?.label ?? c.action?.kind ?? 'a tool';
    if (!isDeadline) {
      await appendLedger(store, {
        chain, ts: now, type: 'decision', commitmentId: c.id,
        data: { kind: wk.kind, action: 'wait', note: `Still waiting for ${label} to be connected.`, dueAt: c.dueAt, msUntilDue: c.dueAt - now },
      });
      await store.completeWakeup(wk.id, workerId);
      summary.waited++;
      return;
    }
    await failMissingTool(store, deps, c, wk, now, workerId, `${label} was never connected, so this promise could not be kept.`, summary);
    return;
  }

  let decision;
  try {
    decision = await withTimeout(
      deps.evaluate({ commitment: c, wakeup: wk, now, isDeadline }),
      o.actionTimeoutMs,
      'evaluate',
    );
  } catch (err) {
    if (isDeadline) {
      await retryOrFail(store, o, c, wk, now, workerId, err, summary, deps);
      return;
    }
    await appendLedger(store, {
    chain,
      ts: now,
      type: 'decision',
      commitmentId: c.id,
      data: {
        kind: wk.kind,
        action: 'wait',
        note: `evaluation failed (${err.message}); relying on the deadline wake-up`,
        dueAt: c.dueAt,
      },
    });
    await store.completeWakeup(wk.id, workerId);
    summary.waited++;
    return;
  }

  let action = decision?.action;
  let note = decision?.note ?? '';
  let nextWakeAt = decision?.nextWakeAt;

  if (isDeadline && action !== 'execute' && action !== 'drop') {
    note = `${note ? note + ' ' : ''}[invalid decision "${action}" at the deadline; dropped to stay safe]`;
    action = 'drop';
  }
  if (!isDeadline && action === 'execute') {
    note = `${note ? note + ' ' : ''}[too early to act; the deadline wake-up is already scheduled]`;
    action = 'wait';
  }
  if (!['wait', 'at_risk', 'drop', 'execute'].includes(action)) {
    note = `${note ? note + ' ' : ''}[unknown decision "${action}"; treated as wait]`;
    action = 'wait';
  }

  await appendLedger(store, {
    chain,
    ts: now,
    type: 'decision',
    commitmentId: c.id,
    data: {
      kind: wk.kind,
      action,
      note,
      nextWakeAt: nextWakeAt ?? null,
      dueAt: c.dueAt,
      msUntilDue: c.dueAt - now,
    },
    tokens: decision?.usage,
  });

  if (action === 'wait') {
    if (!isDeadline && Number.isFinite(nextWakeAt) && nextWakeAt > now && nextWakeAt < c.dueAt) {
      await store.insertWakeup(newWakeup(c.id, nextWakeAt, 'check', c.owner));
    }
    await store.completeWakeup(wk.id, workerId);
    summary.waited++;
    return;
  }

  if (action === 'at_risk') {
    await store.updateCommitment(c.id, { status: 'at_risk' });
    await appendLedger(store, {
    chain, ts: now, type: 'at_risk', commitmentId: c.id, data: { note } });
    if (deps.notify) await Promise.resolve(deps.notify({ commitment: c, note, now })).catch(() => {});
    await store.completeWakeup(wk.id, workerId);
    summary.atRisk++;
    return;
  }

  if (action === 'drop') {
    await store.updateCommitment(c.id, { status: 'dropped', result: { reason: note, at: now } });
    await appendLedger(store, {
    chain, ts: now, type: 'dropped', commitmentId: c.id, data: { reason: note } });
    await store.completeWakeup(wk.id, workerId);
    await release(deps, c);
    summary.dropped++;
    return;
  }

  // action === 'execute' (only reachable at the deadline)
  let receipt;
  try {
    receipt = await withTimeout(
      deps.execute({ commitment: c, now, idempotencyKey: `promise:${c.id}` }),
      o.actionTimeoutMs,
      'execute',
    );
  } catch (err) {
    if (err?.name === 'MissingToolError') {
      await failMissingTool(store, deps, c, wk, now, workerId, err.message, summary);
      return;
    }
    await retryOrFail(store, o, c, wk, now, workerId, err, summary, deps);
    return;
  }

  const latenessMs = Math.max(0, now - c.dueAt);
  const status = latenessMs > o.graceMs ? 'late' : 'kept';
  try {
    await appendLedger(store, {
    chain,
      ts: now,
      type: 'receipt',
      commitmentId: c.id,
      data: { receipt, dueAt: c.dueAt, firedAt: now, latenessMs, status },
    });
  } catch (err) {
    if (err instanceof DuplicateReceiptError) {
      await appendLedger(store, {
    chain,
        ts: now,
        type: 'duplicate_suppressed',
        commitmentId: c.id,
        data: { note: 'a receipt already exists; second execution not recorded as success' },
      });
      await store.updateCommitment(c.id, { status: 'kept', result: { recoveredAfterCrash: true } });
      await release(deps, c);
      await store.completeWakeup(wk.id, workerId);
      summary.skipped++;
      return;
    }
    throw err;
  }

  await store.updateCommitment(c.id, { status, result: { firedAt: now, latenessMs, receipt } });
  await store.completeWakeup(wk.id, workerId);
  await release(deps, c);
  summary.executed++;
}

async function retryOrFail(store, o, c, wk, now, workerId, err, summary, deps) {
  const attempts = (wk.attempts ?? 0) + 1;
  const message = String(err && err.message ? err.message : err);
  if (attempts < o.maxAttempts) {
    const wakeAt = now + o.retryBackoffMs;
    await store.rescheduleWakeup(wk.id, workerId, { wakeAt, attempts });
    await appendLedger(store, {
    chain: c.owner ?? DEFAULT_CHAIN,
      ts: now,
      type: 'retry',
      commitmentId: c.id,
      data: { attempt: attempts, maxAttempts: o.maxAttempts, nextTryAt: wakeAt, error: message },
    });
    summary.retried++;
    return;
  }
  await store.updateCommitment(c.id, { status: 'failed', result: { error: message, at: now } });
  await appendLedger(store, {
    chain: c.owner ?? DEFAULT_CHAIN,
    ts: now,
    type: 'failed',
    commitmentId: c.id,
    data: { attempts, error: message },
  });
  await store.completeWakeup(wk.id, workerId);
  await release(deps, c);
  summary.failed++;
}

// Best effort: sealed keys also expire on their own, so a failure here is not fatal.
async function release(deps, c) {
  if (typeof deps?.release === 'function') await Promise.resolve(deps.release(c)).catch(() => {});
}

async function failMissingTool(store, deps, c, wk, now, workerId, message, summary) {
  await store.updateCommitment(c.id, { status: 'failed', result: { error: message, reason: 'missing_tool', at: now } });
  await appendLedger(store, {
    chain: c.owner ?? DEFAULT_CHAIN, ts: now, type: 'failed', commitmentId: c.id,
    data: { reason: 'missing_tool', tool: c.action?.kind ?? null, error: message },
  });
  await store.completeWakeup(wk.id, workerId);
  await release(deps, c);
  summary.failed++;
}
