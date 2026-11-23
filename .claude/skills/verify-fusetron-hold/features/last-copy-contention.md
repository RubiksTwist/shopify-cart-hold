# Last-copy contention and recovery

When several shoppers want the only copy of a rare record, exactly one gets it. Everyone else sees a clear, accurate state: someone else is reserving it, or it is sold out. The page recovers by itself when the copy frees up, including after a shopper's Add request is cut off halfway.

## Sub-features

- `race-one-winner` makes two simultaneous Adds produce one reservation. The other shopper reads "Someone else is reserving this record right now. Please try again in a moment." (423).
- `label-recovers` makes a page that loaded while the copy was held show "Sold out", then switch to an enabled "Add to cart" within one 15 s poll after release.
- `cutoff-recovers` handles an Add cut off after Shopify made its Draft Order. The Draft Order is deleted by its `on-hold-<hold id>` tag about 1 minute later, and the same shopper can reserve again.

## How to get to it (user POV)

- Two people press **Add to cart** on `/products/jliat-the-nature-of-nature` at the same moment.
- A shopper keeps the product page open while someone else holds the copy and then releases it.
- A shopper presses **Add to cart** and closes the tab or loses the connection within about a second.

## Driving it with drive.mjs (Playwright)

Preconditions:

- The user approved live holds for this task. Each journey holds the only JLIAT copy for seconds to minutes.
- `doctor.mjs` passes, JLIAT is available, and no live hold exists on it.

- **Race.** Run `node $S/race.mjs --live-hold`. Its summary shows one shopper with 201, `hold: active` and the drawer line, and the other with 423 and the "Someone else is reserving…" message under an enabled button. The winner is released.
- **Label.** Run `node $S/label-after-release.mjs --live-hold`. `yWhileHeld` is a disabled `Sold out`. `yAfterRelease` is an enabled `Add to cart` within about 15 s. `yAdd` is 201, and `yRelease` is 200.
- **Cut-off.** Run `node $S/cutoff-recovery.mjs --live-hold` (about 2 minutes). The stale row is `creating`, and the button is `Sold out` during the orphan window, then `Add to cart` after about 1 to 1.5 minutes. Add again returns 201 and release returns 200. The stale hold's events are exactly `failed` and `orphan_draft_deleted`.
- **Proof.** Read `summary.json` and the screenshots in `verification/runs/<stamp>-race|label-after-release|cutoff-recovery/`, then run `doctor.mjs` to confirm no live holds remain.

## Gotchas

- Shopify's App Proxy replaces any 5xx from the Worker with its own HTML 500 page. A shopper-facing error must use a 4xx status, or the storefront shows the generic "The reservation service is unavailable."
- Shopify reserves the same copy on two Draft Orders and lets `available` go negative. Only the Worker's per-record claim in D1 prevents a double reservation. Don't remove the claim in favour of Shopify's stock check.
- A cut-off at 700 ms sometimes lands before the Worker writes its row. `cutoff-recovery.mjs` retries at later points and releases any attempt that completed.
- Releasing through the proxy with `curl` needs a body (`-d '{}'`). Shopify rejects a bodyless POST with "Length Required".
