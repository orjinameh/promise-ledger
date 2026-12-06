// Local preview: the REAL API handlers, ledger and engine, but a SCRIPTED stand-in agent
// (no model is called) and an in-memory store. For looking at the interface and
// testing it in a browser. Do not record the demo video with this.
//   node scripts/preview-server.js          then open http://localhost:3100
// Skip the clock forward:  curl -X POST localhost:3100/api/_advance -d '{"ms":120000}'

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { makeHandlers } from '../lib/api.js';
import { MemoryStore } from '../lib/store-memory.js';
import { SandboxMail } from '../lib/tools.js';
import { createCommitment } from '../lib/engine.js';
import { createLlm } from '../lib/llm.js';
import { createAgent } from '../lib/agent.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 3100;
const SECRET = 'preview-secret';

const store = new MemoryStore();
const mail = new SandboxMail();
let skew = 0;
const now = () => Date.now() + skew;

const UNIT = { second: 1000, minute: 60_000, hour: 3_600_000, day: 86_400_000 };

// The REAL agent (tool catalog, key sealing, runners) behind a scripted MODEL and a fake
// TOOL network. The scripted model picks a tool from keywords; nothing leaves this machine.
export const toolCalls = [];
const fakeModel = async (_url, init) => {
  const msgs = JSON.parse(init.body).messages;
  const user = JSON.parse(msgs[1].content);
  let out;
  if (msgs[0].content.startsWith('You turn')) {
    const text = user.promise;
    const m = /in\s+(\d+)\s*(second|minute|hour|day)s?/i.exec(text);
    const span = m ? Number(m[1]) * UNIT[m[2].toLowerCase()] : 2 * UNIT.minute;
    const to = (/[\w.+-]+@[\w-]+\.[\w.]+/.exec(text) || ['recipient@example.com'])[0];
    if (/flight|book|pay/i.test(text)) out = { cannot: 'None of my tools can book or pay for anything.' };
    else if (/unless|replie/i.test(text)) out = { cannot: 'I cannot see anyone\'s inbox, so I cannot make a promise depend on a reply.' };
    else {
      const kind = /telegram/i.test(text) ? 'telegram_message' : /push|ntfy|phone/i.test(text) ? 'ntfy_push' : /demo|outbox|sandbox/i.test(text) ? 'sandbox_outbox' : /email|mail/i.test(text) ? 'smtp_email' : 'sandbox_outbox';
      out = {
        title: text.length > 60 ? text.slice(0, 57) + '...' : text,
        dueInSeconds: span / 1000,
        wakeAfterSeconds: span > 30_000 ? [Math.floor(span / 2000)] : [],
        condition: null,
        action: { kind, to, subject: 'As promised', body: 'Following up as promised.' },
        note: 'Scripted preview plan: one check at the halfway point, then act at the deadline.',
      };
    }
  } else {
    out = user.isDeadline ? { action: 'execute', note: 'Deadline reached.' } : { action: 'wait', note: 'Nothing to do yet.' };
  }
  return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify(out) } }], usage: { prompt_tokens: 0, completion_tokens: 0 } }) };
};
const fakeNet = async (url, init) => {
  toolCalls.push({ url: String(url).replace(/bot[^/]+/, 'bot<hidden>'), at: now() });
  const body = /telegram/.test(url) ? { ok: true, result: { message_id: 1 } } : { id: 'preview-' + toolCalls.length };
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};
const llm = createLlm({ baseUrl: 'https://preview.invalid/v1', apiKey: 'preview', model: 'scripted', fetchImpl: fakeModel });
const ESCROW = process.env.ESCROW_SECRET || 'preview-escrow-secret-preview-escrow-secret';
// A stand-in for the mail server: logins fail for addresses containing "badauth", sending fails for "sendfail", nothing is ever sent.
const fakeTransport = (opts) => ({
  verify: async () => { if (String(opts.auth.user).includes('badauth')) throw Object.assign(new Error('535 bad login'), { code: 'EAUTH' }); return true; },
  sendMail: async () => { if (String(opts.auth.user).includes('sendfail')) throw Object.assign(new Error('535 login revoked'), { code: 'EAUTH' }); toolCalls.push({ url: `smtp://${opts.host}:${opts.port}`, at: now() }); return { messageId: `<preview-${toolCalls.length}@preview>`, rejected: [] }; },
  close() {},
});
const agent = createAgent({ llm, mail, store, escrowSecret: ESCROW, fetchImpl: fakeNet, createTransport: fakeTransport, timezone: 'UTC' });

const ctx = { store, mail, agent, now, config: { tickSecret: SECRET, maxPromisesPerHour: 1000, escrowSecret: ESCROW, adminSecret: 'preview-admin-secret-preview-admin-secret' } };
const h = makeHandlers(async () => ctx);

const staticFiles = {
  '/ledger.js': ['public/ledger.js', 'text/javascript; charset=utf-8'],
  '/globals.css': ['app/globals.css', 'text/css; charset=utf-8'],
  '/admin.html': ['public/admin.html', 'text/html; charset=utf-8'],
};

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Promise ledger (preview)</title><link rel="stylesheet" href="/globals.css"></head><body><div id="app"><noscript>This page needs JavaScript to show the ledger.</noscript></div><script src="/ledger.js"></script></body></html>`;

async function toRequest(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const hasBody = body && req.method !== 'GET' && req.method !== 'HEAD';
  return new Request(`http://localhost:${PORT}${req.url}`, { method: req.method, headers: req.headers, body: hasBody ? body : undefined });
}

async function send(res, response) {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(PAGE);
    }
    if (staticFiles[url.pathname]) {
      const [file, type] = staticFiles[url.pathname];
      res.writeHead(200, { 'content-type': type });
      return res.end(await readFile(path.join(root, file)));
    }
    if (url.pathname === '/api/mode') return send(res, Response.json({ preview: true }));
    if (url.pathname === '/api/_advance' && req.method === 'POST') {
      const b = await (await toRequest(req)).json();
      skew += Number(b.ms) || 0;
      return send(res, Response.json({ ok: true, skewMs: skew }));
    }
    if (url.pathname === '/api/promises') return send(res, await (req.method === 'POST' ? h.createPromise(await toRequest(req)) : h.listPromises(await toRequest(req))));
    if (url.pathname === '/api/tools') return send(res, await h.tools());
    if (url.pathname === '/api/_toolcalls') return send(res, Response.json(toolCalls));
    const setup = /^\/api\/promises\/([^/]+)\/setup$/.exec(url.pathname);
    if (setup && req.method === 'POST') return send(res, await h.setup(await toRequest(req), decodeURIComponent(setup[1])));
    if (url.pathname === '/api/ledger') return send(res, await h.ledger(await toRequest(req)));
    if (url.pathname === '/api/showcase') return send(res, await h.showcase());
    if (url.pathname === '/api/wishes' && req.method === 'POST') return send(res, await h.logWish(await toRequest(req)));
    if (url.pathname === '/api/admin/wishes') return send(res, await h.adminWishes(await toRequest(req)));
    res.writeHead(404).end('not found');
  } catch (err) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: String(err && err.message ? err.message : err) }));
  }
});

await createCommitment(store, agent, { text: 'Demo: send prof@example.edu the project draft in 2 days.', now: now(), owner: 'showcase' });

// The heartbeat: in production an external scheduler POSTs /api/tick. Here we do it ourselves.
setInterval(() => {
  h.tick(new Request(`http://localhost:${PORT}/api/tick`, { method: 'POST', headers: { 'x-tick-secret': SECRET } })).catch((e) => console.error('tick failed', e));
}, 1000);

server.listen(PORT, () => console.log(`Preview (real agent, scripted model) on http://localhost:${PORT}`));
