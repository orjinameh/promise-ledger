// Runs one tool call. Secrets come in as an argument and are never logged or returned.
// Any error text is scrubbed of the secret values before it leaves this file.

import { CATALOG } from './catalog.js';

export class ToolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ToolError';
  }
}

const mask = (s) => (s.length <= 4 ? '****' : `${'*'.repeat(Math.min(8, s.length - 4))}${s.slice(-4)}`);

function scrub(text, secret) {
  let out = String(text);
  for (const v of Object.values(secret ?? {})) if (typeof v === 'string' && v.length >= 4) out = out.split(v).join('[hidden]');
  return out;
}

async function send(fetchImpl, url, init, secret, who) {
  let res;
  try {
    res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(15_000) });
  } catch (err) {
    throw new ToolError(scrub(`${who} could not be reached: ${err.message}`, secret));
  }
  const raw = await res.text();
  let json = null;
  try { json = JSON.parse(raw); } catch { /* not JSON */ }
  if (!res.ok) {
    const detail = json?.description || json?.message || json?.error || raw.slice(0, 120);
    throw new ToolError(scrub(`${who} refused the request (HTTP ${res.status}): ${detail}`, secret));
  }
  return json ?? {};
}

export async function runTool(kind, { action, secret, fetchImpl = globalThis.fetch, now, idempotencyKey, mail, owner }) {
  const body = String(action?.body ?? '');
  const subject = String(action?.subject ?? '');
  switch (kind) {
    case 'sandbox_outbox': {
      const r = await mail.send({ to: action.to, subject, body, idempotencyKey, now, owner });
      return { ...r, mode: 'sandbox-outbox', delivered: false };
    }
    case 'ntfy_push': {
      const headers = { 'content-type': 'text/plain; charset=utf-8', 'Idempotency-Key': idempotencyKey };
      if (/^[\x20-\x7e]{1,100}$/.test(subject)) headers.Title = subject;
      const j = await send(fetchImpl, `https://ntfy.sh/${encodeURIComponent(secret.topic)}`, { method: 'POST', headers, body }, secret, 'ntfy');
      return { id: String(j.id ?? 'ntfy'), to: `topic ${mask(secret.topic)}`, sentAt: now, mode: 'ntfy', delivered: true };
    }
    case 'telegram_message': {
      const j = await send(
        fetchImpl,
        `https://api.telegram.org/bot${secret.botToken}/sendMessage`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: secret.chatId, text: subject ? `${subject}\n\n${body}` : body }) },
        secret,
        'Telegram',
      );
      if (j.ok !== true) throw new ToolError(scrub(`Telegram did not accept the message: ${j.description ?? 'unknown reason'}`, secret));
      return { id: String(j.result?.message_id ?? 'telegram'), to: `chat ${secret.chatId}`, sentAt: now, mode: 'telegram', delivered: true };
    }
    case 'resend_email': {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(action?.to ?? ''))) throw new ToolError('The promise has no valid recipient address for the email.');
      const j = await send(
        fetchImpl,
        'https://api.resend.com/emails',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${secret.apiKey}`, 'Idempotency-Key': idempotencyKey },
          body: JSON.stringify({ from: secret.from, to: [action.to], subject: subject || 'As promised', text: body }),
        },
        secret,
        'Resend',
      );
      return { id: String(j.id ?? 'resend'), to: action.to, sentAt: now, mode: 'resend', delivered: true };
    }
    default:
      throw new ToolError(`There is no tool called "${kind}". Available: ${Object.keys(CATALOG).join(', ')}.`);
  }
}
