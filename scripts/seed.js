// Creates one promise through the REAL path (your model, your MongoDB), under the public
// 'showcase' owner: everyone can watch it, nobody can change it.
//   node --env-file=.env scripts/seed.js "Email lecturer@example.edu the project draft in 5 days unless he has replied."
// Use it to put a long-horizon promise on the ledger that will fire while judges are reviewing.

import { getCtx } from '../lib/server.js';
import { createCommitment } from '../lib/engine.js';

const text = process.argv.slice(2).join(' ').trim();
if (!text) {
  console.error('Usage: node --env-file=.env scripts/seed.js "your promise in plain English"');
  process.exit(1);
}

const ctx = await getCtx();
const result = await createCommitment(ctx.store, ctx.agent, { text, now: ctx.now(), owner: 'showcase' });
if (!result.ok) {
  console.error('The plan was not usable:', result.errors.join(' '));
  process.exit(1);
}
const c = result.commitment;
console.log('Promised:', c.title);
console.log('Deadline:', new Date(c.dueAt).toISOString());
const wakeups = await ctx.store.listWakeups(c.id);
for (const w of wakeups) console.log(` ${w.kind.padEnd(8)}`, new Date(w.wakeAt).toISOString());
process.exit(0);
