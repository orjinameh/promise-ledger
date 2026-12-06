import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLlm, extractJson, LlmError } from '../lib/llm.js';
import { createAgent } from '../lib/agent.js';
import { SandboxMail } from '../lib/tools.js';
import { MemoryStore } from '../lib/store-memory.js';
import { createCommitment, tick } from '../lib/engine.js';
import { verifyChain, totalTokens } from '../lib/ledger.js';

const T0 = Date.UTC(2026, 11, 10, 9, 0, 0);
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();

// Scripted fake of an OpenAI-compatible endpoint. Replies are consumed in order.
function fakeFetch(replies, log = []) {
  return async (url, init) => {
    log.push({ url, init, body: JSON.parse(init.body) });
    const r = replies.shift();
    if (!r) throw new Error('fake endpoint ran out of replies');
    if (r.status && r.status !== 200) return { ok: false, status: r.status, text: async () => r.raw ?? 'error' };
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [{ message: { content: r.content } }],
          ...(r.usage === undefined ? { usage: { prompt_tokens: 100, completion_tokens: 20 } } : r.usage ? { usage: r.usage } : {}),
        }),
    };
  };
}
const llmWith = (replies, log) =>
  createLlm({ baseUrl: 'https://gw.example/api/v1/', apiKey: 'sk-secret', model: 'test-model', fetchImpl: fakeFetch(replies, log) });

test('extractJson handles fences, surrounding prose and braces inside strings', () => {
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('Sure! {"note":"use {braces} here","n":2} done'), { note: 'use {braces} here', n: 2 });
  assert.equal(extractJson('no json here'), null);
});

test('createLlm posts to /chat/completions with the key and reports measured usage', async () => {
  const log = [];
  const llm = llmWith([{ content: '{"ok":true}', usage: { prompt_tokens: 321, completion_tokens: 45 } }], log);
  const r = await llm.chat([{ role: 'user', content: 'hi' }]);
  assert.equal(log[0].url, 'https://gw.example/api/v1/chat/completions');
  assert.equal(log[0].init.headers.authorization, 'Bearer sk-secret');
  assert.equal(log[0].body.model, 'test-model');
  assert.deepEqual(r.usage, { input: 321, output: 45, reported: true });
});

test('missing usage is flagged as unreported, not invented', async () => {
  const llm = llmWith([{ content: '{}', usage: null }]);
  const r = await llm.chat([{ role: 'user', content: 'hi' }]);
  assert.equal(r.usage.reported, false);
  assert.equal(r.usage.input, 0);
});

test('an HTTP error becomes an LlmError that does not leak the key', async () => {
  const llm = llmWith([{ status: 429, raw: 'rate limited' }]);
  await assert.rejects(
    () => llm.chat([{ role: 'user', content: 'hi' }]),
    (e) => e instanceof LlmError && e.status === 429 && !String(e.message + e.body).includes('sk-secret'),
  );
});

test('createLlm refuses to start without its settings', () => {
  assert.throws(() => createLlm({ baseUrl: '', apiKey: '', model: '' }), /OTARI_MODEL/);
});

const PLAN_REPLY = (now) =>
  JSON.stringify({
    title: 'Email lecturer the draft',
    dueAt: iso(now + 10 * MIN),
    wakePlan: [iso(now + 5 * MIN)],
    condition: { kind: 'no_reply', from: 'lecturer@example.edu' },
    action: { kind: 'sandbox_outbox', to: 'lecturer@example.edu', subject: 'Draft', body: 'Please find the draft attached.' },
    note: 'one check halfway, then act at the deadline',
  });

test('plan converts ISO times to milliseconds and carries token usage', async () => {
  const agent = createAgent({ llm: llmWith([{ content: PLAN_REPLY(T0) }]), mail: new SandboxMail() });
  const p = await agent.plan({ text: 'email my lecturer the draft in 10 minutes unless he replied', now: T0 });
  assert.equal(p.dueAt, T0 + 10 * MIN);
  assert.deepEqual(p.wakePlan, [T0 + 5 * MIN]);
  assert.equal(p.condition, null, 'the agent never makes a promise conditional on a reply it cannot see');
  assert.equal(p.usage.input, 100);
  assert.deepEqual(p.errors, []);
});

test('relative seconds are turned into clock times by code, including numbers sent as strings', async () => {
  const reply = JSON.stringify({
    title: 'Send the report',
    dueInSeconds: 259200,
    wakeAfterSeconds: [86400, '172800', 400000, -5, 'soon'],
    condition: null,
    action: { kind: 'sandbox_outbox', to: 'boss@example.com', subject: 'Report', body: 'Attached.' },
  });
  const agent = createAgent({ llm: llmWith([{ content: reply }]), mail: new SandboxMail() });
  const p = await agent.plan({ text: 'send the report in 3 days', now: T0 });
  assert.equal(p.dueAt, T0 + 259200 * 1000);
  // 400000 s is past the deadline but is kept here; the engine filters it out. -5 and "soon" are dropped.
  assert.deepEqual(p.wakePlan, [T0 + 86400 * 1000, T0 + 172800 * 1000, T0 + 400000 * 1000]);
  assert.deepEqual(p.errors, []);
});

test('the engine ignores a wake-up the model placed after the deadline', async () => {
  const reply = JSON.stringify({
    title: 't', dueInSeconds: 600, wakeAfterSeconds: [300, 9999],
    action: { kind: 'sandbox_outbox', to: 'a@b.c', subject: 's', body: 'b' },
  });
  const agent = createAgent({ llm: llmWith([{ content: reply }]), mail: new SandboxMail() });
  const store = new MemoryStore();
  const r = await createCommitment(store, agent, { text: 'x', now: T0 });
  const kinds = (await store.listWakeups(r.commitment.id)).map((w) => w.kind);
  assert.deepEqual(kinds, ['check', 'deadline']);
});

test('a plan with no usable deadline, or one more than 400 days out, is rejected with a reason', async () => {
  const base = { action: { kind: 'sandbox_outbox', to: 'a@b.c', body: 'b' } };
  const none = createAgent({ llm: llmWith([{ content: JSON.stringify({ ...base, dueInSeconds: null, dueAt: null }) }]), mail: new SandboxMail() });
  assert.match((await none.plan({ text: 'x', now: T0 })).errors.join(' '), /no usable deadline/);
  const far = createAgent({ llm: llmWith([{ content: JSON.stringify({ ...base, dueInSeconds: 500 * 86400 }) }]), mail: new SandboxMail() });
  assert.match((await far.plan({ text: 'x', now: T0 })).errors.join(' '), /400 days/);
});

test('a plan with no message body is rejected by the engine, with a reason', async () => {
  const bad = JSON.stringify({ dueAt: iso(T0 + MIN), action: { kind: 'sandbox_outbox', to: 'a@b.c', body: '' } });
  const agent = createAgent({ llm: llmWith([{ content: bad }]), mail: new SandboxMail() });
  const r = await createCommitment(new MemoryStore(), agent, { text: 'x', now: T0 });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /no message body/);
});

test('bad JSON is retried once and both calls are counted', async () => {
  const llm = llmWith([{ content: 'sorry, here you go' }, { content: PLAN_REPLY(T0) }]);
  const agent = createAgent({ llm, mail: new SandboxMail() });
  const p = await agent.plan({ text: 'x', now: T0 });
  assert.equal(p.usage.input, 200);
  assert.equal(p.errors.length, 0);
});

test('evaluate turns nextWakeInSeconds into a clock time', async () => {
  const reply = JSON.stringify({ action: 'wait', note: 'later', nextWakeInSeconds: 3600 });
  const agent = createAgent({ llm: llmWith([{ content: reply }]), mail: new SandboxMail() });
  const c = { text: 'x', dueAt: T0 + 10 * 3600_000, condition: null, action: { to: 'a@b.c' } };
  const d = await agent.evaluate({ commitment: c, wakeup: { kind: 'check' }, now: T0, isDeadline: false });
  assert.equal(d.nextWakeAt, T0 + 3600_000);
});

test('if the reply already arrived, the agent drops without calling the model', async () => {
  const log = [];
  const mail = new SandboxMail();
  mail.receiveReply({ from: 'lecturer@example.edu', text: 'got it', now: T0 });
  const agent = createAgent({ llm: llmWith([], log), mail });
  const c = { text: 'x', dueAt: T0 + 10 * MIN, condition: { kind: 'no_reply', from: 'lecturer@example.edu' }, action: { to: 'lecturer@example.edu' } };
  const d = await agent.evaluate({ commitment: c, wakeup: { kind: 'deadline' }, now: T0 + 10 * MIN, isDeadline: true });
  assert.equal(d.action, 'drop');
  assert.equal(log.length, 0, 'no model call was made');
  assert.equal(d.usage.input, 0);
});

test('end to end: promise, one check, send at the deadline, receipt, tokens measured', async () => {
  const store = new MemoryStore();
  const mail = new SandboxMail();
  const replies = [
    { content: PLAN_REPLY(T0) },
    { content: JSON.stringify({ action: 'wait', note: 'no reply yet, ten minutes left', nextWakeAt: null }) },
    { content: JSON.stringify({ action: 'execute', note: 'deadline reached and he has not replied' }) },
  ];
  const agent = createAgent({ llm: llmWith(replies), mail });

  const made = await createCommitment(store, agent, { text: 'email my lecturer the draft unless he replied', now: T0 });
  assert.ok(made.ok, JSON.stringify(made.errors));
  await tick(store, agent, { now: T0 + 5 * MIN });
  await tick(store, agent, { now: T0 + 10 * MIN });
  await tick(store, agent, { now: T0 + 11 * MIN }); // nothing left to do

  assert.equal(mail.outbox.length, 1);
  assert.equal(mail.outbox[0].to, 'lecturer@example.edu');
  const done = await store.getCommitment(made.commitment.id);
  assert.equal(done.status, 'kept');

  const ledger = await store.listLedger();
  assert.equal(verifyChain(ledger).ok, true);
  assert.deepEqual(ledger.map((e) => e.type), ['promised', 'decision', 'decision', 'receipt']);
  // 3 model calls x (100 in, 20 out), all read from the endpoint's usage field.
  assert.deepEqual(totalTokens(ledger), { input: 300, output: 60 });
});

test('a model that says "execute" at an early check does not fire the action', async () => {
  const store = new MemoryStore();
  const mail = new SandboxMail();
  const replies = [{ content: PLAN_REPLY(T0) }, { content: JSON.stringify({ action: 'execute', note: 'just do it' }) }];
  const agent = createAgent({ llm: llmWith(replies), mail });
  await createCommitment(store, agent, { text: 'x', now: T0 });
  await tick(store, agent, { now: T0 + 5 * MIN });
  assert.equal(mail.outbox.length, 0);
});

test('a model outage at the deadline retries, then fails visibly instead of sending', async () => {
  const store = new MemoryStore();
  const mail = new SandboxMail();
  const down = { status: 503, raw: 'unavailable' };
  const agent = createAgent({ llm: llmWith([{ content: PLAN_REPLY(T0) }, down, down, down]), mail });
  const made = await createCommitment(store, agent, { text: 'x', now: T0 });
  const due = T0 + 10 * MIN;
  await tick(store, agent, { now: due });
  await tick(store, agent, { now: due + 30_000 });
  await tick(store, agent, { now: due + 60_000 });
  assert.equal(mail.outbox.length, 0);
  assert.equal((await store.getCommitment(made.commitment.id)).status, 'failed');
});
