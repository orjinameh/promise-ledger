# First run

This is a working note, not the final README. The README gets written after all of this has run for real.

## 1. Install and configure
```
npm install
cp .env.example .env     # then fill in OTARI_API_KEY, MONGODB_URI, TICK_SECRET, ESCROW_SECRET, ADMIN_SECRET
```
`ADMIN_SECRET` (32+ characters, same way) turns on the wishlist: when the agent turns a promise down, the person can agree to log it, sealed, so only you can read it at `/admin.html` or with `curl https://YOUR-APP/api/admin/wishes -H "Authorization: Bearer $ADMIN_SECRET"`.
`ESCROW_SECRET` is what lets the server hold a key for one promise (generate with `openssl rand -base64 48`).
Leave it empty and only the demo outbox works, because real tools need a key held by the server to act while the tab is closed.
In Atlas, allow your IP under Network Access (or 0.0.0.0/0 for the demo).

## 2. If you ran an earlier version against Atlas
Drop the collections `ledger`, `commitments`, `wakeups`, `inbox`, `outbox`, `grants` and `wishes` (or point `MONGODB_DB` at a new name).
Ledgers are now one private chain per visitor, so old entries will not verify and the old unique index is replaced.

## 2b. Check each piece, in this order
```
npm test                 # 75 pass, 4 skipped (the skipped ones need MongoDB)
npm run live-check       # one real model call; prints the plan and token usage
npm i mongodb && MONGODB_URI="..." npm test    # runs the 4 Atlas tests
npm run preview          # full UI with the real agent but a scripted model and fake tool servers
npm run dev              # the real app on http://localhost:3000
```

## 3. Put a long promise on the ledger (it will fire during judging)
```
node --env-file=.env scripts/seed.js "Demo: send lecturer@example.edu the project draft in 5 days."
```

## 4. Trigger the heartbeat yourself while testing
```
curl -X POST http://localhost:3000/api/tick -H "x-tick-secret: YOUR_TICK_SECRET"
```
In production, an external scheduler calls the same URL every minute.

## What to send back if something breaks
- The exact command you ran and the full error text.
- For model problems: the output of `npm run live-check`.
- For UI problems: a screenshot plus any red text in the browser console.

## Real tools
Phone push, Telegram and email (Gmail, Yahoo, iCloud or Zoho with an app password) only send after you hand the server a key for that one promise (a dialog opens when the agent picks one).
To test without spending anything, use a throwaway Telegram bot or an ntfy topic you make up.

## Known unverified
- Next.js itself (I could not install it where this was written).
- MongoDB store and mail (written, never run against a real server).
- Real model behaviour on the planning and wake-up prompts.
- Whether Telegram, ntfy and your mail provider accept the server's calls as written. Email is sent over SMTP with an app password, which has no idempotency key, so a crash between sending and recording could in theory send twice.
- Email needs `npm install` (it uses nodemailer). Vercel allows outbound SMTP on ports 465 and 587; some hosts block them.
