// Run on your machine:  OTARI_API_KEY=... OTARI_MODEL=... node scripts/live-check.js
// Makes ONE real planning call through your gateway and prints what came back, so you
// can see the actual model behaviour and measured token usage before trusting anything.

import { createLlm } from '../lib/llm.js';
import { createAgent } from '../lib/agent.js';
import { SandboxMail } from '../lib/tools.js';

const { OTARI_BASE_URL = 'https://eu.api.otari.ai/api/v1', OTARI_API_KEY, OTARI_MODEL } = process.env;
if (!OTARI_API_KEY || !OTARI_MODEL) {
  console.error('Set OTARI_API_KEY and OTARI_MODEL (the exact model ID from your otari dashboard).');
  process.exit(1);
}

const llm = createLlm({ baseUrl: OTARI_BASE_URL, apiKey: OTARI_API_KEY, model: OTARI_MODEL });
const agent = createAgent({ llm, mail: new SandboxMail(), timezone: 'Africa/Lagos' });
const now = Date.now();

const plan = await agent.plan({
  text: 'In 3 days, email lecturer@example.edu the project draft, unless he has already replied.',
  now,
});

console.log('title      :', plan.title);
console.log('due        :', new Date(plan.dueAt).toISOString(), `(in ${((plan.dueAt - now) / 3600000).toFixed(1)} h)`);
console.log('wake plan  :', plan.wakePlan.map((t) => new Date(t).toISOString()));
console.log('condition  :', plan.condition);
console.log('action     :', plan.action);
console.log('note       :', plan.note);
console.log('errors     :', plan.errors);
console.log('tokens     :', plan.usage, plan.usage.reported ? '(reported by the gateway)' : '(gateway reported NO usage)');
