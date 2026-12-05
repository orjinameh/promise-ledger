// The agent's two model-backed roles, plus the plain executor.
//
//  plan      reads a promise and writes the commitment AND its own wake-up plan.
//  evaluate  at each wake-up, decides: wait / at_risk / drop / execute.
//
// Division of labour: code establishes facts (did a reply arrive?) and does ALL clock
// arithmetic; the model makes judgement calls and speaks in relative seconds ("3 days"
// is 259200), which it handles far more reliably than computing calendar dates. A policy
// guard stops the model from acting against the facts. If the facts already settle the
// question, the model is not called at all, which also means no tokens are spent.

import { askJson } from './llm.js';

const ISO = (ms) => new Date(ms).toISOString();
const NO_USAGE = { input: 0, output: 0, reported: true };
const MAX_HORIZON_MS = 400 * 86_400_000;

// Accepts 120 or "120"; anything else is NaN.
const num = (x) => (typeof x === 'number' ? x : typeof x === 'string' && x.trim() !== '' ? Number(x) : NaN);

const PLAN_SYSTEM = `You turn a person's promise into a schedule an autonomous agent will keep.
Reply with ONE JSON object and nothing else:
{
  "title": short label,
  "dueInSeconds": number of seconds from now until the action must happen (use this for "in 10 minutes", "in 3 days", "tomorrow morning" etc.),
  "dueAt": ONLY if the person gave an exact calendar date or clock time: an ISO 8601 timestamp with offset. Otherwise null,
  "wakeAfterSeconds": up to 5 numbers, each the seconds from now when the agent should look again, all smaller than dueInSeconds,
  "condition": null, or {"kind":"no_reply","from":"address"} when the action should only happen if that person has not replied,
  "action": {"kind":"message","to":"address","subject":"...","body":"the full message text"},
  "note": one sentence explaining why you chose these wake-up times
}
Choose wake times that suit the situation (a short wait needs one check or none; a multi-day wait needs checks spread
across it, with one close to the deadline). Never invent an email address; if none is given, use "recipient@example.com"
and say so in "note".`;

const EVAL_SYSTEM = `You are the agent waking up to check a promise you made. Decide what to do now.
Reply with ONE JSON object and nothing else:
{"action":"wait"|"at_risk"|"drop"|"execute","note":"one or two sentences of reasoning","nextWakeInSeconds":number or null}
- wait: nothing to do yet. You may set nextWakeInSeconds (seconds from now, and before the deadline).
- at_risk: something is wrong that the person should know about before the deadline.
- drop: the promise is no longer wanted or no longer makes sense.
- execute: do it now. Only allowed when isDeadline is true.
Use the facts you are given. Do not assume facts you were not given.`;

export function createAgent({ llm, mail, timezone = 'UTC' }) {
  return {
    async plan({ text, now }) {
      const { json, usage } = await askJson(llm, [
        { role: 'system', content: PLAN_SYSTEM },
        { role: 'user', content: JSON.stringify({ promise: text, now: ISO(now), timezone }) },
      ]);

      const errors = [];
      const a = json.action;
      if (!a || a.kind !== 'message' || !a.to || !String(a.body ?? '').trim()) {
        errors.push('plan needs a message action with a recipient and a body');
      }

      const rel = num(json.dueInSeconds);
      const dueAt = Number.isFinite(rel) && rel > 0 ? now + rel * 1000 : Date.parse(json.dueAt);
      if (Number.isNaN(dueAt)) errors.push('the plan had no usable deadline');
      else if (dueAt - now > MAX_HORIZON_MS) errors.push('the deadline is more than 400 days away');

      const wakes = [];
      for (const s of Array.isArray(json.wakeAfterSeconds) ? json.wakeAfterSeconds : []) {
        const n = num(s);
        if (Number.isFinite(n) && n > 0) wakes.push(now + n * 1000);
      }
      for (const t of Array.isArray(json.wakePlan) ? json.wakePlan : []) {
        const ms = Date.parse(t);
        if (Number.isFinite(ms)) wakes.push(ms);
      }

      let condition = null;
      if (json.condition && json.condition.kind === 'no_reply') {
        condition = { kind: 'no_reply', from: json.condition.from || a?.to };
      }

      return {
        title: json.title,
        dueAt,
        wakePlan: wakes.slice(0, 5),
        condition,
        action: a && { kind: 'message', to: a.to, subject: a.subject ?? '', body: a.body ?? '' },
        note: json.note ?? '',
        usage,
        errors,
      };
    },

    async evaluate({ commitment, wakeup, now, isDeadline }) {
      const facts = await mail.facts(commitment);

      // Facts settle it: no model call, no tokens.
      if (commitment.condition?.kind === 'no_reply' && facts.replyReceived) {
        return {
          action: 'drop',
          note: `${facts.from} has already replied (${facts.replyCount}), so the promise is no longer needed.`,
          usage: NO_USAGE,
        };
      }

      const { json, usage } = await askJson(llm, [
        { role: 'system', content: EVAL_SYSTEM },
        {
          role: 'user',
          content: JSON.stringify({
            promise: commitment.text,
            now: ISO(now),
            dueAt: ISO(commitment.dueAt),
            secondsUntilDeadline: Math.round((commitment.dueAt - now) / 1000),
            isDeadline,
            wakeupKind: wakeup.kind,
            condition: commitment.condition,
            facts,
          }),
        },
      ]);

      const rel = num(json.nextWakeInSeconds);
      const nextWakeAt = Number.isFinite(rel) && rel > 0 ? now + rel * 1000 : json.nextWakeAt ? Date.parse(json.nextWakeAt) : undefined;
      return {
        action: json.action,
        note: String(json.note ?? ''),
        nextWakeAt: Number.isFinite(nextWakeAt) ? nextWakeAt : undefined,
        usage,
      };
    },

    async execute({ commitment, now, idempotencyKey }) {
      const { to, subject, body } = commitment.action;
      return mail.send({ to, subject, body, idempotencyKey, now });
    },
  };
}
