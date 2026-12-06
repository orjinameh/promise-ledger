import { smtpProvider, unsupportedReason } from './smtp-providers.js';

// The tools the agent can use. Each one says plainly what it does, whether it really
// delivers anything, what it needs, and where it is allowed to run.
//
// Every real tool runs on the SERVER, because a promise has to be kept when no browser tab is
// open. A tool that needs a key therefore gets that key from the person for one promise only:
// it is sealed, used at the deadline, and deleted when the promise ends.
//
// The model sees this catalog (names and summaries) but never any secret value.

export const CATALOG = {
  sandbox_outbox: {
    label: 'Demo outbox',
    delivers: false,
    runsIn: 'server',
    summary: "Writes the message to this demo's outbox. It is delivered to no one.",
    fields: [],
  },
  ntfy_push: {
    label: 'Phone push (ntfy)',
    delivers: true,
    runsIn: 'server',
    summary: 'Sends a push notification to the ntfy topic the person connected. It reaches the person themselves.',
    fields: [
      {
        name: 'topic',
        label: 'ntfy topic',
        secret: true,
        help: 'Pick a long, unguessable name and subscribe to it in the ntfy app. Anyone who knows the topic can read it.',
        pattern: /^[A-Za-z0-9_-]{6,64}$/,
      },
    ],
  },
  telegram_message: {
    label: 'Telegram message',
    delivers: true,
    runsIn: 'server',
    summary: 'Sends a Telegram message from the bot the person connected, to the chat they chose.',
    fields: [
      { name: 'botToken', label: 'Bot token', secret: true, help: 'From @BotFather. It lets the holder send as your bot.', pattern: /^\d{5,}:[A-Za-z0-9_-]{20,}$/ },
      { name: 'chatId', label: 'Chat ID', secret: false, help: 'The number of the chat the bot should message, or @channelname.', pattern: /^(-?\d{3,}|@[A-Za-z0-9_]{3,})$/ },
    ],
  },
  smtp_email: {
    label: 'Email (Gmail, Yahoo, iCloud, Zoho)',
    delivers: true,
    runsIn: 'server',
    summary: 'Sends a real email from the mailbox the person connected, to the address written in the promise.',
    fields: [
      { name: 'email', label: 'Your email address', secret: false, help: 'Gmail, Yahoo, iCloud or Zoho. Personal Outlook and Hotmail accounts cannot be used.', pattern: /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/ },
      {
        name: 'password',
        label: 'App password',
        secret: true,
        help: 'Not your normal password. Create one in your account security settings (Gmail needs 2-Step Verification turned on). An app password lets whoever holds it read and send that mailbox, so use a throwaway or test account and delete the app password afterwards.',
        pattern: /^[A-Za-z0-9 -]{12,64}$/,
      },
    ],
    // Extra check once both values look right: the address must be on a provider we can send through.
    validate: (v) => (smtpProvider(v.email) ? null : unsupportedReason(v.email)),
  },
};

export const toolNames = () => Object.keys(CATALOG);
export const needsSecret = (kind) => (CATALOG[kind]?.fields.length ?? 0) > 0;

// What a client may see: names, labels, help and the shape each value must have.
export function publicCatalog() {
  return Object.fromEntries(
    Object.entries(CATALOG).map(([k, t]) => [
      k,
      {
        label: t.label,
        delivers: t.delivers,
        runsIn: t.runsIn,
        summary: t.summary,
        fields: t.fields.map(({ name, label, secret, help, pattern }) => ({ name, label, secret, help, pattern: pattern.source, })),
      },
    ]),
  );
}

// What the model sees: no field details, no patterns.
export function promptCatalog() {
  return Object.entries(CATALOG).map(([name, t]) => ({
    name,
    delivers: t.delivers,
    summary: t.summary,
    needsConnection: t.fields.length > 0,
  }));
}

// Exactly the declared fields, all present, all matching their pattern.
export function validateSecret(kind, secret) {
  const spec = CATALOG[kind];
  if (!spec) return { ok: false, errors: [`unknown tool "${kind}"`] };
  if (!secret || typeof secret !== 'object') return { ok: false, errors: ['no values were provided'] };
  const errors = [];
  const clean = {};
  for (const f of spec.fields) {
    const v = typeof secret[f.name] === 'string' ? secret[f.name].trim() : '';
    if (!v) errors.push(`${f.label} is required`);
    else if (!f.pattern.test(v)) errors.push(`${f.label} does not look right`);
    else clean[f.name] = v;
  }
  for (const k of Object.keys(secret)) if (!spec.fields.some((f) => f.name === k)) errors.push(`unexpected field "${k}"`);
  if (!errors.length && spec.validate) {
    const problem = spec.validate(clean);
    if (problem) errors.push(problem);
  }
  return errors.length ? { ok: false, errors } : { ok: true, clean };
}
