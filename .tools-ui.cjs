const { chromium } = require('playwright');
const SP = process.argv[2];
const TOKEN = '123456789:ABCdefGhIJKlmNoPQRsTUVwxyZ_-01234';
const adv = (ms) => fetch('http://localhost:3100/api/_advance', { method: 'POST', body: JSON.stringify({ ms }) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && !/422/.test(m.text()) && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(String(e)));
  const results = [];
  const check = (name, ok, extra = '') => { results.push(ok); console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? ' :: ' + extra : '')); };
  await page.goto('http://localhost:3100/');
  await page.waitForSelector('#promise-text');
  const make = async (t) => { await page.fill('#promise-text', t); await page.click('button[type=submit]'); };

  // 1. cannot
  await make('Book me a flight to Lagos tomorrow');
  await page.waitForSelector('.make .alert:not([hidden])');
  const cannot = await page.textContent('.make .alert');
  check('agent says it cannot', /I can't keep this promise/.test(cannot), cannot);

  // 2. demo outbox, honest receipt
  await make('Demo: send a@b.co a note in 1 minute');
  await page.waitForSelector('.row-btn');
  await adv(70_000); await sleep(2500); await adv(1000); await sleep(2500);
  await page.waitForFunction(() => /delivered to no one/.test(document.body.innerText), null, { timeout: 15000 }).catch(() => {});
  check('outbox receipt admits delivery to no one', /delivered to no one/.test(await page.innerText('body')));

  // 3. telegram: dialog opens, bad then good key
  await make('Ping me on telegram in 1 minute to submit the draft');
  await page.waitForSelector('dialog.connect[open]');
  check('connect dialog opened with safety text', /How safe is that/.test(await page.innerText('dialog')) && /code is public/.test(await page.innerText('dialog')));
  await page.screenshot({ path: SP + '/connect-dialog.png' });
  await page.fill('#f-botToken', 'nope'); await page.fill('#f-chatId', '-1001234');
  await page.click('dialog button:has-text("Hand over")');
  check('bad token rejected in the browser', /does not look right/.test(await page.innerText('dialog .alert')));
  await page.fill('#f-botToken', TOKEN);
  await page.check('#remember'); await page.fill('#pass', 'correct horse battery');
  await page.click('dialog button:has-text("Hand over")');
  await page.waitForSelector('dialog.connect:not([open])', { state: 'attached' });
  await sleep(800);
  check('promise is Waiting after handing over', /Waiting/.test(await page.innerText('.spine')));
  const vault = await page.evaluate(() => [localStorage.getItem('pl_vault'), localStorage.getItem('pl_tools')]);
  check('vault is encrypted at rest', vault[0] && !vault[0].includes(TOKEN) && !vault[0].includes('1001234'));
  check('only the tool name is stored in the clear', vault[1] === '["telegram_message"]');
  await adv(70_000); await sleep(2500); await adv(1000); await sleep(2500);
  await page.waitForFunction(() => /Kept/.test(document.querySelector('.spine').innerText), null, { timeout: 15000 }).catch(() => {});
  const calls = await (await fetch('http://localhost:3100/api/_toolcalls')).json();
  check('server sent exactly one telegram message with the tab open', calls.length === 1 && /api.telegram.org/.test(calls[0].url), JSON.stringify(calls));
  const html = await page.content();
  check('the key never appears in the page or ledger', !html.includes(TOKEN));
  const ledger = await page.evaluate(() => fetch('/api/ledger', { headers: { 'x-owner': localStorage.getItem('pl_owner') } }).then((r) => r.text()));
  check('the key never appears in the API', !ledger.includes(TOKEN), (ledger.match(/.{40}1001234.{20}/)||[''])[0]);

  // 4. second telegram promise uses the saved key
  await make('Ping me on telegram in 1 minute about the quiz');
  await page.waitForSelector('dialog.connect[open]');
  check('saved key is offered', /You saved a Telegram message key/.test(await page.innerText('dialog')));
  await page.fill('#unlock', 'wrong pass');
  await page.click('dialog button:has-text("Use the saved key")');
  await sleep(1500); const wp = await page.evaluate(() => [...document.querySelectorAll('dialog .alert')].map((a) => a.hidden + ':' + a.textContent).join(' | ')); check('wrong passphrase refused', /does not open/.test(wp), wp);
  await page.fill('#unlock', 'correct horse battery');
  await page.click('dialog button:has-text("Use the saved key")');
  await page.waitForSelector('dialog.connect:not([open])', { state: 'attached' });
  await sleep(800);
  // revoke button present
  check('revoke button shown', await page.locator('button:has-text("Take the key back")').count() === 1);
  await page.click('button:has-text("Take the key back")'); await sleep(800);
  check('revoke returns it to needing a key', /Needs a key/.test(await page.innerText('.spine')));
  await page.screenshot({ path: SP + '/tools-main.png', fullPage: true });

  // 5. mobile
  await page.setViewportSize({ width: 390, height: 800 }); await sleep(500);
  check('no horizontal overflow on mobile', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.click('button:has-text("Hand over the")'); await sleep(300);
  check('dialog fits on mobile', await page.evaluate(() => { const d = document.querySelector('dialog.connect'); const r = d.getBoundingClientRect(); return r.left >= 0 && r.right <= window.innerWidth; }));
  await page.screenshot({ path: SP + '/connect-mobile.png' });

  check('no console errors', errors.length === 0, errors.join(' | '));
  await browser.close();
  console.log(results.every(Boolean) ? 'ALL PASS' : 'SOME FAILED');
})();
