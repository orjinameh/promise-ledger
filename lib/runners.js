// Runs one tool call. Secrets come in as an argument and are never logged or returned.
// Any error text is scrubbed of the secret values before it leaves this file.

import { CATALOG } from './catalog.js';
import { smtpProvider, unsupportedReason } from './smtp-providers.js';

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

function smtpMessage(err) {
  const code = err?.code;
  if (code === 'EAUTH') return 'The mail server rejected the login. Use an app password, not your normal password.';
  if (code === 'EENVELOPE') return 'The mail server refused the recipient address.';
  if (['ETIMEDOUT', 'ECONNECTION', 'ESOCKET', 'ECONNREFUSED', 'ENOTFOUND', 'EDNS'].includes(code)) return `The mail server could not be reached (${code}).`;
  return `The mail server returned an error: ${String(err?.response || err?.message || 'unknown').slice(0, 150)}`;
}

async function transportFor(secret, createTransport) {
  const prov = smtpProvider(secret.email);
  if (!prov) throw new ToolError(unsupportedReason(secret.email));
  let make = createTransport;
  if (!make) {
    try { make = (await import('nodemailer')).default.createTransport; }
    catch { throw new ToolError('Email needs the nodemailer package on the server. Run npm install.'); }
  }
  return make({ host: prov.host, port: prov.port, secure: prov.secure, auth: { user: secret.email, pass: secret.password }, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000 });
}

// Checks the login without sending anything, so a typo is caught when the key is handed over
// and not at the deadline.
export async function verifyTool(kind, { secret, createTransport }) {
  if (kind !== 'smtp_email') return;
  const t = await transportFor(secret, createTransport);
  try {
    await t.verify();
  } catch (err) {
    throw new ToolError(scrub(smtpMessage(err), secret));
  } finally {
    if (typeof t.close === 'function') t.close();
  }
}

export async function runTool(kind, { action, secret, fetchImpl = globalThis.fetch, now, idempotencyKey, mail, owner, createTransport }) {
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
    case 'smtp_email': {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(action?.to ?? ''))) throw new ToolError('The promise has no valid recipient address for the email.');
      const t = await transportFor(secret, createTransport);
      try {
        const info = await t.sendMail({ from: secret.email, to: action.to, subject: subject || 'As promised', text: body });
        if (info?.rejected?.length) throw new ToolError('The mail server refused the recipient address.');
        return { id: String(info?.messageId ?? 'smtp'), to: action.to, sentAt: now, mode: 'smtp', delivered: true, note: 'accepted by the mail server' };
      } catch (err) {
        if (err instanceof ToolError) throw err;
        throw new ToolError(scrub(smtpMessage(err), secret));
      } finally {
        if (typeof t.close === 'function') t.close();
      }
    }
    default:
      throw new ToolError(`There is no tool called "${kind}". Available: ${Object.keys(CATALOG).join(', ')}.`);
  }
}
