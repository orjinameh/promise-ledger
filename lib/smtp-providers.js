// Mail servers the email tool can use. The server picks one from the person's address.
// Each of these accepts an APP PASSWORD (not the normal password) over SMTP.
// Personal Outlook and Hotmail accounts no longer allow password sign-in for SMTP, so they cannot be used.

const GMAIL = { label: 'Gmail', host: 'smtp.gmail.com', port: 465, secure: true };
const YAHOO = { label: 'Yahoo', host: 'smtp.mail.yahoo.com', port: 465, secure: true };
const ICLOUD = { label: 'iCloud', host: 'smtp.mail.me.com', port: 587, secure: false }; // STARTTLS
const ZOHO = { label: 'Zoho', host: 'smtp.zoho.com', port: 465, secure: true };

const BY_DOMAIN = {
  'gmail.com': GMAIL, 'googlemail.com': GMAIL,
  'yahoo.com': YAHOO, 'ymail.com': YAHOO,
  'icloud.com': ICLOUD, 'me.com': ICLOUD, 'mac.com': ICLOUD,
  'zoho.com': ZOHO, 'zohomail.com': ZOHO,
};
const NO_PASSWORD_SMTP = new Set(['outlook.com', 'hotmail.com', 'live.com', 'msn.com']);

const domainOf = (email) => String(email).split('@')[1]?.toLowerCase() ?? '';

export const smtpProvider = (email) => BY_DOMAIN[domainOf(email)] ?? null;

export function unsupportedReason(email) {
  const d = domainOf(email);
  if (NO_PASSWORD_SMTP.has(d)) return 'Personal Outlook and Hotmail accounts do not allow password sign-in for sending, so they cannot be used. Use Gmail, Yahoo, iCloud or Zoho.';
  return `${d || 'That address'} is not a supported provider. Use Gmail, Yahoo, iCloud or Zoho.`;
}
