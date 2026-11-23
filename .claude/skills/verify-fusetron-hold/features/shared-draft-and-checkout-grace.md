# Shared Draft Order and checkout grace

All of a shopper's reservations live on one Shopify Draft Order, and checkout pays for that one Draft Order. Requests that change it (Add, release, checkout, expiry) take turns through a per-shopper lock in D1, so none of them can overwrite another's lines. A Draft Order whose checkout has started outlives the shopper's 10-minute deadline by a 10-minute grace, so a shopper paying at the last minute can finish.

## Sub-features

- `pair-one-draft` makes two different records added by one shopper at the same instant land on one Draft Order, and Shopify reserves both (`available: false` for each).
- `lock-busy` answers 423 "Please try again in a moment." when another request for the same shopper holds the lock for more than 4 s. A lock left by a cut-off request frees itself after its 60 s lease. The background expiry pass skips a busy shopper instead of waiting.
- `release-pending` handles a release whose Shopify call timed out. The hold becomes `release_requested`, which the storefront and checkout ignore, and the next expiry pass finishes it from D1.
- `checkout-grace` keeps a Draft Order with a started checkout for 10 minutes past the deadline, then deletes it. Shopify reserves the copy until 30 minutes past the deadline, and the 5-minute cron deletes it well before that.

## How to get to it (user POV)

- Open two product pages for different `on-hold` records (JLIAT and GATE) in two tabs of one browser, and press **Add to cart** in both at once.
- Reserve a record, open **Continue to secure checkout**, and stay on Shopify's checkout past the 10-minute timer.

## Driving it with drive.mjs (Playwright)

Preconditions:

- The user approved live holds for this task.
- `doctor.mjs` passes, and JLIAT and GATE are both available with no live hold on them.

- **Pair.** Run `node $S/pair.mjs --live-hold` (a few seconds). It prints PASS when both Adds return 201, D1 has both holds active on one `draft_order_id`, `/availability` is false for both while held, no `session_locks` row is left, and both are released and available again.
- **Checkout grace.** Run `node $S/checkout-grace.mjs --live-hold` (about 1 minute). It reserves JLIAT, prepares checkout without opening or paying the invoice, then moves only its own hold's deadline back in D1 (refusing unless exactly that row changed). One minute past the deadline the hold must still be `active` and reserved. Eleven minutes past it must be `expired` and available again.
- **Proof.** Read `summary.json` in `verification/runs/<stamp>-pair|checkout-grace/`, then run `doctor.mjs` to confirm no live holds remain.

## Gotchas

- Both scripts release in `finally`, retrying each release up to three times. If a run still crashes, release by hand with `drive.mjs release`, or wait out the 10-minute hold.
- Shopify's `available` count can lag a Draft Order deletion by a few seconds, so `checkout-grace.mjs` polls for "available again" for up to 30 s.
- `pair.mjs --skip-d1 --proxy <url>` dry-runs the script against a local mock. It always reports FAIL there, because the one-draft check needs D1.
- Before this was fixed, on Worker `fe7fcbd3`, `pair.mjs` made two Draft Orders (`#D87`, `#D88`) and `checkout-grace.mjs` saw the Draft Order deleted 2 s after the deadline (`#D89`).
