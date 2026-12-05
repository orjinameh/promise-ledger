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

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 3100;
const SECRET = 'preview-secret';

const store = new MemoryStore();
const mail = new SandboxMail();
let skew = 0;
const now = () => Date.now() + skew;

const UNIT = { second: 1000, minute: 60_000, hour: 3_600_000, day: 86_400_000 };

const agent = {
  async plan({ text, now: t }) {
    const m = /in\s+(\d+)\s*(second|minute|hour|day)s?/i.exec(text);
    const span = m ? Number(m[1]) * UNIT[m[2].toLowerCase()] : 2 * UNIT.minute;
    const to = (/[\w.+-]+@[\w-]+\.[\w.]+/.exec(text) || ['lecturer@example.edu'])[0];
    const unless = /unless|if .* hasn'?t|not replied/i.test(text);
    const checks = span > 30_000 ? [t + Math.floor(span / 2)] : [];
    if (span > 6 * UNIT.hour) checks.push(t + Math.floor(span * 0.9));
    return {
      title: text.length > 60 ? text.slice(0, 57) + '...' : text,
      dueAt: t + span,
      wakePlan: checks,
      condition: unless ? { kind: 'no_reply', from: to } : null,
      action: { kind: 'message', to, subject: 'As promised', body: 'Following up as promised.' },
      note: 'Scripted preview plan: one check at the halfway point, then act at the deadline.',
      usage: { input: 0, output: 0 },
    };
  },
  async evaluate({ commitment, isDeadline }) {
    const from = commitment.condition && commitment.condition.from;
    const replies = from ? mail.inbox.filter((x) => x.from === from).length : 0;
    if (commitment.condition && replies) return { action: 'drop', note: `${from} already replied, so there is nothing to send.`, usage: { input: 0, output: 0 } };
    return isDeadline
      ? { action: 'execute', note: 'Deadline reached and the condition still holds.', usage: { input: 0, output: 0 } }
      : { action: 'wait', note: 'No reply yet. Checking again at the deadline.', usage: { input: 0, output: 0 } };
  },
  async execute({ commitment, now: t, idempotencyKey }) {
    return mail.send({ ...commitment.action, idempotencyKey, now: t });
  },
};

const ctx = { store, mail, agent, now, config: { tickSecret: SECRET, maxPromisesPerHour: 1000 } };
const h = makeHandlers(async () => ctx);

const staticFiles = {
  '/ledger.js': ['public/ledger.js', 'text/javascript; charset=utf-8'],
  '/globals.css': ['app/globals.css', 'text/css; charset=utf-8'],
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
    if (url.pathname === '/api/promises') return send(res, await (req.method === 'POST' ? h.createPromise(await toRequest(req)) : h.listPromises()));
    if (url.pathname === '/api/ledger') return send(res, await h.ledger());
    if (url.pathname === '/api/inbox' && req.method === 'POST') return send(res, await h.receiveReply(await toRequest(req)));
    res.writeHead(404).end('not found');
  } catch (err) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: String(err && err.message ? err.message : err) }));
  }
});

// The heartbeat: in production an external scheduler POSTs /api/tick. Here we do it ourselves.
setInterval(() => {
  h.tick(new Request(`http://localhost:${PORT}/api/tick`, { method: 'POST', headers: { 'x-tick-secret': SECRET } })).catch((e) => console.error('tick failed', e));
}, 1000);

server.listen(PORT, () => console.log(`Preview (scripted agent, no model) on http://localhost:${PORT}`));
