// Local stand-in for the production scheduler: calls /api/tick every few seconds.
// In production, GitHub Actions and cron-job.org do this. Run it beside `npm run dev`:
//   node --env-file=.env scripts/dev-ticker.js
const url = process.env.TICK_URL || 'http://localhost:3000/api/tick';
const secret = process.env.TICK_SECRET;
const every = Number(process.env.TICK_EVERY_SECONDS) || 5;
if (!secret) { console.error('Set TICK_SECRET in .env first.'); process.exit(1); }
console.log(`Ticking ${url} every ${every}s. This is a development stand-in for the real scheduler.`);
async function once() {
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'x-tick-secret': secret } });
    const b = await r.json().catch(() => ({}));
    const s = b.summary;
    const busy = s && Object.entries(s).some(([k, v]) => k !== 'skipped' && v);
    if (!r.ok) console.log(new Date().toLocaleTimeString(), 'tick failed:', r.status, b.error || '');
    else if (busy) console.log(new Date().toLocaleTimeString(), JSON.stringify(s));
  } catch (e) { console.log(new Date().toLocaleTimeString(), 'cannot reach', url, '-', e.message); }
}
setInterval(once, every * 1000);
once();
