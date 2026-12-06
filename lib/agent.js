// The agent's two model-backed roles, plus the executor.
//
//  plan      reads a promise, picks a TOOL from the catalog, and writes the commitment AND its
//            own wake-up plan. If no tool can do what was promised, it says so instead.
//  evaluate  at each wake-up, decides: wait / at_risk / drop / execute.
//
// Division of labour: code establishes facts (did a reply arrive? which tools are connected?)
// and does ALL clock arithmetic; the model makes judgement calls and speaks in relative
// seconds. The model sees tool NAMES and summaries and whether a tool is connected. It never
// sees a key: secrets are opened by execute() for one tool call and handed straight to the
// runner. If the facts already settle a question, the model is not called at all.

import { askJson } from './llm.js';
import { CATALOG, needsSecret, promptCatalog } from './catalog.js';
import { runTool, verifyTool } from './runners.js';
import { openSecret } from './grants.js';
import { MissingToolError } from './errors.js';

const ISO = (ms) => new Date(ms).toISOString();
const NO_USAGE = { input: 0, output: 0, reported: true };
const MAX_HORIZON_MS = 400 * 86_400_000;

// Accepts 120 or "120"; anything else is NaN.
const num = (x) => (typeof x === 'number' ? x : typeof x === 'string' && x.trim() !== '' ? Number(x) : NaN);

const PLAN_SYSTEM = `You turn a person's promise into a schedule an autonomous agent will keep, using ONLY the tools you are given.
Reply with ONE JSON object and nothing else.

If no tool can do what was promised, reply {"cannot": "one plain sentence saying what you can't do and why"}.
Do not pretend. For example, you cannot book travel, make phone calls, or pay for anything.
You also cannot read anyone's inbox or watch for events, so you cannot check whether someone replied, and you cannot make
a promise depend on that. If the promise depends on something you cannot observe, reply with "cannot" and say what you cannot see.

Otherwise reply:
{
  "title": short label,
  "dueInSeconds": number of seconds from now until the action must happen (use this for "in 10 minutes", "in 3 days", "tomorrow morning" etc.),
  "dueAt": ONLY if the person gave an exact calendar date or clock time: an ISO 8601 timestamp with offset. Otherwise null,
  "wakeAfterSeconds": up to 5 numbers, each the seconds from now when the agent should look again, all smaller than dueInSeconds,
  "action": {"kind": exactly one tool name from "tools", "to": "address or label", "subject": "...", "body": "the full message text"},
  "note": one sentence explaining why you chose this tool and these wake-up times
}
Tool choice: use a tool that really delivers (delivers: true) when the person wants something actually sent.
ntfy_push and telegram_message reach the person themselves, not a third party. smtp_email sends a real email from the person's own mailbox to the address in "to".
Use sandbox_outbox only when the person is testing or asks for a demo, because it delivers to no one.
Tools with needsConnection:true need the person to hand over a key for this one promise; the person will be asked for it.
You may pick such a tool. A promise must be keepable while the person's browser is closed, so never pick anything that depends
on the person being present. If none of the tools can do it, say so with "cannot".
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

export function createAgent({ llm, mail, store, escrowSecret, fetchImpl = globalThis.fetch, createTransport, timezone = 'UTC' }) {
  return {
    async plan({ text, now }) {
      // Without a server secret the server cannot hold keys, so only keyless tools can keep a promise.
      const tools = escrowSecret ? promptCatalog() : promptCatalog().filter((t) => !t.needsConnection);
      const { json, usage } = await askJson(llm, [
        { role: 'system', content: PLAN_SYSTEM },
        { role: 'user', content: JSON.stringify({ promise: text, now: ISO(now), timezone, tools }) },
      ]);

      if (typeof json.cannot === 'string' && json.cannot.trim()) return { cannot: json.cannot.trim().slice(0, 300), usage };

      const errors = [];
      const a = json.action;
      const spec = a && CATALOG[a.kind];
      if (!a || !spec || !tools.some((t) => t.name === a.kind)) errors.push(`the plan chose a tool that is not available: "${a?.kind}"`);
      else if (!String(a.body ?? '').trim()) errors.push('the plan has no message body');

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

      // The agent cannot observe replies, so it never makes a promise conditional on one.
      const condition = null;

      // A tool that needs a key always asks for one, because the server must be able to act alone.
      let needs = null;
      let connection = null;
      if (spec) {
        if (!needsSecret(a.kind)) connection = { tool: a.kind, mode: 'server' };
        else needs = { tool: a.kind, label: spec.label, fields: spec.fields.map((f) => f.name) };
      }

      // When the person said "in 2 minutes", the timer should run from the moment the promise can
      // actually be kept. If a key is still needed, the engine restarts the clock from these offsets.
      const offsets = Number.isFinite(rel) && rel > 0
        ? { dueMs: rel * 1000, checksMs: wakes.map((t) => t - now).filter((ms) => ms > 0 && ms < rel * 1000).slice(0, 5) }
        : null;

      return {
        title: json.title,
        dueAt,
        offsets,
        wakePlan: wakes.slice(0, 5),
        condition,
        action: spec && { kind: a.kind, to: a.to ?? '', subject: a.subject ?? '', body: a.body ?? '' },
        needs,
        connection,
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
          note: facts.simulated
            ? `A reply from ${facts.from} was SIMULATED with the test button (no real email arrived), so the agent treated the condition as met and dropped the promise.`
            : `${facts.from} has already replied (${facts.replyCount}), so the promise is no longer needed.`,
          usage: NO_USAGE,
        };
      }

      const { json, usage } = await askJson(llm, [
        { role: 'system', content: EVAL_SYSTEM },
        {
          role: 'user',
          content: JSON.stringify({
            promise: commitment.text,
            tool: commitment.action?.kind,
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
      const kind = commitment.action?.kind;
      const spec = CATALOG[kind];
      if (!spec) throw new MissingToolError(`There is no tool called "${kind}".`);

      let secret;
      if (spec.fields.length) {
        const grant = store && escrowSecret ? await store.getGrant(commitment.id, now) : null;
        if (grant) {
          secret = openSecret(grant.sealed, escrowSecret, { commitmentId: commitment.id, owner: commitment.owner });
        } else {
          throw new MissingToolError(`${spec.label} was never connected for this promise.`);
        }
      }
      return runTool(kind, { action: commitment.action, secret, fetchImpl, now, idempotencyKey, mail, owner: commitment.owner, createTransport });
    },

    // Called when a key is handed over: confirms it works without using it for anything else.
    async verify({ tool, secret }) {
      await verifyTool(tool, { secret, createTransport });
    },

    // Called by the engine when a promise reaches a final state: delete any key handed over for it.
    async release(commitment) {
      if (store) await store.deleteGrant(commitment.id);
    },
  };
}
