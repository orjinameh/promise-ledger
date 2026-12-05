# First run

This is a working note, not the final README. The README gets written after all of this has run for real.

## 1. Install and configure
```
npm install
cp .env.example .env     # then fill in OTARI_API_KEY, MONGODB_URI, TICK_SECRET
```
In Atlas, allow your IP under Network Access (or 0.0.0.0/0 for the demo).

## 2. Check each piece, in this order
```
npm test                 # 37 pass, 3 skipped (the skipped ones need MongoDB)
npm run live-check       # one real model call; prints the plan and token usage
npm i mongodb && MONGODB_URI="..." npm test    # runs the 3 Atlas tests
npm run preview          # full UI with a scripted agent, no model, no database
npm run dev              # the real app on http://localhost:3000
```

## 3. Put a long promise on the ledger (it will fire during judging)
```
node --env-file=.env scripts/seed.js "Email lecturer@example.edu the project draft in 5 days unless he has replied."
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

## Known unverified
- Next.js itself (I could not install it where this was written).
- MongoDB store and mail (written, never run against a real server).
- Real model behaviour on the planning and wake-up prompts.
