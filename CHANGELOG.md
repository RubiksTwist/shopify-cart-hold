# Changelog

Each version is a Git tag on `main` and matches exactly one deployment of the hold Worker and the theme extension. See [RELEASING.md](RELEASING.md) for how a version is cut and deployed. This file replaces the Shopify app template's changelog. For the template's history, see the upstream template repository.

## v1.5.1 — 2026-12-24

Deployed: Worker `3c12c5bb-0fee-49ae-9acb-5180fc67329d` (`fusetron-hold-test`), 2026-12-24, cron `*/5 * * * *`. Theme extension unchanged: `fusetron-draft-holds-test-29`. No D1 migration.

- **Two shoppers can't both check out the last copy.** Two shoppers who clicked Checkout at the same moment on the last copy of an item both read 1 in stock before either order reserved it, so both got it. Checkouts now take turns from the stock read to the order update, and the second shopper sees "Not enough left in stock: …".
- A checkout that waits more than 4 seconds for its turn answers "Checkout is busy. Please click Checkout again in a moment."

Rolling back: Worker only, to v1.5.0's `4efddffa-468b-4d6d-831a-4ab0368bd1ef`.

## v1.5.0 — 2026-12-22

Deployed: Worker `4efddffa-468b-4d6d-831a-4ab0368bd1ef` (`fusetron-hold-test`), 2026-12-22, cron `*/5 * * * *`. Theme extension `fusetron-draft-holds-test-29`, 2026-12-22. No D1 migration.

- **Checkout refuses items that are out of stock.** A Draft Order can reserve more than Shopify has, so checkout could sell an ordinary item with no copy left, including one another shopper had reserved. Checkout now says "Not enough left in stock: …. Please update your cart and try again." Copies the shopper's own unpaid orders reserve still count as theirs. Items Shopify sells without stock are not checked.
- **Ordinary items stay on the order.** Reserving or releasing a record after clicking Checkout used to drop the shopper's ordinary items from the open order. They now stay, with their gift notes.
- **Only bought items leave the cart.** After an order, the storefront used to clear the whole cart, including items added after clicking Checkout. It now asks the Worker what the paid order contained and takes out exactly that.
- **One visitor leaving no longer holds up others.** If a visitor left while the Worker was fetching a Shopify token, everyone waiting on that token timed out. A request now waits up to 2 seconds, then fetches its own.
- `GET /holds/:id` also returns `checkout`, which is `open`, `closed`, or `paid` with the order's items.

Rolling back: roll back the theme extension before the Worker. The v1.5.0 storefront script needs `checkout` from the Worker, and without it bought items stay in the cart.

Known limits:

- Two shoppers who click Checkout within milliseconds on the same last copy can still both get it.
- An ordinary item the shopper once tried to reserve still drops off the order when another record is reserved or released.

## v1.4.0 — 2026-11-25

Deployed: Worker `6372f531-a5ad-4909-a596-c035ba08cfb5` (`fusetron-hold-test`), 2026-11-25, cron `*/5 * * * *`. Theme extension unchanged: `fusetron-draft-holds-test-28`. No D1 migration.

- **Reservation activity in the Shopify admin.** Opening the app in Shopify admin used to show only a static status card. It now lists the records held right now, each with the time it is held until (`Reserved until 3:58 PM`, or `At checkout, held until 4:08 PM`), and the newest 200 reservation events in plain English, such as `Reserved "Record Title".`, `Went to checkout with 3 reserved records.` and `"Record Title" is back on sale. The 10-minute timer ran out.` Events are grouped under their full date in the store's timezone, and each names its shopper (`Shopper 3609`) and Draft Order.
- The page checks for new activity every 15 seconds while the tab is visible, and loads the full list only when something changed. It shows when it last checked.
- The page shows activity only when Shopify admin opened it: the Worker checks the launch request's `hmac`, shop and timestamp. A direct visit to the Worker's URL shows the old status text and "Open this app from your Shopify admin to see reservation activity."
- New Worker route `GET /admin/activity?token=…&after=…` serves the refreshed list, or `204 No Content` when nothing changed since the version in `after`. The token comes with the page and lasts 8 hours. After that the page says "Reopen the app from your Shopify admin to keep this updating."
- If Shopify doesn't answer, the page still loads. It names records by number, shows times in UTC, and asks Shopify again at every check until it answers.

Known limit:

- A record renamed in Shopify, or a changed store timezone, shows on the page at the next reservation event or when the app is reopened.

## v1.3.0 — 2026-11-24

Deployed: theme extension `fusetron-draft-holds-test-28`, 2026-11-24. Worker unchanged: `91d88377-a8b7-44a7-9e7a-6633967e37f7`. An earlier, never-released app version tagged `v1.3.0` was built from the same commit; see `RELEASING.md` for why it could not be released.

- **Quick View skipped the reservation.** Adding an `on-hold` record from the Quick View app's popup put it in Shopify's ordinary cart with no hold and no timer (matrix case C25). The popup's Add to cart now reserves the record like the product page does. The popup closes and the cart drawer shows the reservation and its timer. If another shopper holds the copy, the popup's button reads "Sold out". Quick View adds ordinary records exactly as before.
- A quantity other than 1 on an `on-hold` product page now shows "Rare items can be reserved one at a time." The click used to do nothing.

## v1.2.0 — 2026-11-23

Deployed: Worker `91d88377-a8b7-44a7-9e7a-6633967e37f7` (`fusetron-hold-test`), 2026-11-23, cron `*/5 * * * *`. Theme extension unchanged: `fusetron-draft-holds-test-26`. Needs D1 migration `0005_session_locks.sql`, applied before the Worker.

Fixed in the hold Worker:

- **Records dropped from a shopper's reservation.** A shopper's holds share one Draft Order, and Shopify replaces all of its lines on every update. Two requests from one shopper at the same moment could overwrite each other: two Adds, an Add and a release, or an Add and checkout. A record could then stay "reserved" in the Worker while Shopify no longer reserved it, or stay reserved after its release. Two first Adds at once also made two Draft Orders, so checkout left one record out. These requests now take turns through a per-shopper lock. A request that can't get its turn within 4 seconds gets "Please try again in a moment."
- **Reservation deleted mid-payment.** At the 10-minute deadline the Worker deleted the Draft Order even if the shopper had started paying. A Draft Order whose checkout has started is now kept for 10 more minutes. Shopify now reserves the copy until 30 minutes past the deadline instead of 20. The expiry cron now runs every 5 minutes instead of 15, so the Worker deletes the Draft Order before Shopify frees the copy even if two runs are skipped.
- Adding a record again while its own earlier hold is past the deadline (for example, during the checkout grace) now says "Your earlier reservation of this record is still being closed. Please try again in a few minutes." It no longer reports the old hold as active.
- Every Shopify call now times out after 6 seconds, and checkout stops waiting for Shopify's invoice after 10 seconds. A request holding the lock therefore always finishes inside its 60-second lease.
- A release whose Shopify call times out may still have happened in Shopify. Such a hold is now marked `release_requested` and stops counting as reserved: the storefront hides it and checkout leaves it out. The next expiry pass then finishes the release by rebuilding the Draft Order from D1.
- The expiry pass no longer waits for a shopper whose lock is busy. It skips them and retries on the next pass, so a background pass that gets cut off can't leave that shopper locked out.

Known limits:

- Releasing one hold during the checkout grace through a direct API call deletes the whole Draft Order. The storefront hides holds past their deadline, so shoppers can't do this.
- If an Add on a shared Draft Order times out and its rollback times out too, the draft can keep that record's line until the shopper's next change or the deadline.
- If a timed-out release did reach Shopify and the shopper then pays the Draft Order, D1 records that pending hold as completed, although it wasn't in the order. Stock is unaffected. Only the record is wrong.
- While Shopify is slow, the background pass that finishes a pending release can hold the shopper's lock for up to 6 seconds, so their next click may get "Please try again in a moment."

Repository changes since v1.1.0 (nothing deployed by these):

- `theme-patches/cart-drawer-hold.patch` is now the exact, `git apply`-able diff that was made to the store's theme (two files), replacing a hand-written description. Nothing is deployed by this change.
- CI now runs the checks this file and `RELEASING.md` rely on: the hold Worker's tests and typecheck, and the storefront cart-hold tests. The Shopify template's workflows (template CI, CLA, JavaScript-branch conversion, issue triage) are removed, and Dependabot now watches `hold-worker/` and GitHub Actions instead of the template app. Nothing is deployed by this change.
- A fresh `npm ci` at the repo root works again. `prisma` and `@prisma/client` go from 6.16.3 to 6.19.3, which `@shopify/shopify-app-session-storage-prisma` 9 requires. This install provides the Shopify CLI used to deploy the theme extension, and CI now checks it. The Shopify template's community files (CODEOWNERS, contributing guide with its CLA, code of conduct, issue template) are removed, and the pull request template matches this repo.

## v1.1.0 — 2026-11-22

Deployed: Worker `fe7fcbd3-31f5-4bbe-983c-d247cd37ce62` (`fusetron-hold-test`), theme extension `fusetron-draft-holds-test-26`.

Fixed:

- **Last copy reserved twice.** Two shoppers pressing Add on the last copy at the same moment could both get a reservation. Shopify reserves one copy on two Draft Orders without complaint. Only one now succeeds. The other sees "Someone else is reserving this record right now. Please try again in a moment."
- **Stuck holds.** A cut-off Add left a hold that never finished. Every later Add claimed the reservation was active, but checkout and release both failed. Such holds are now given up after 1 minute, and the shopper can reserve again.
- **Orphaned Draft Orders.** When an Add failed after Shopify created its Draft Order, the copy stayed reserved until Shopify freed it. The Draft Order is now deleted, by id or by its `on-hold-<hold id>` tag.
- **Paying an expired invoice.** Shopify now reserves the copy 20 minutes past the shopper's 10-minute deadline, so the Worker deletes an expired Draft Order before the copy can go to someone else.
- **Shared Draft Orders.** If an Add on a shopper's shared Draft Order fails or times out, the draft is rebuilt from the holds active at that moment.
- **Hidden error messages.** Shopify's App Proxy replaces any Worker 5xx with its own error page. Errors the shopper must read now use 423.
- **Stale "Sold out" button.** A product page opened while the copy was held stayed "Sold out", or became clickable while still reading "Sold out", after the hold ended. It now restores "Add to cart". An availability answer for a variant the shopper has since switched away from is ignored.

Added: the `verify-fusetron-hold` verification skill (`.claude/skills/`) and the `verification/` test matrix and decision log.

## v1.0.0 — 2026-11-22 (recorded retroactively)

Deployed: Worker `54ff7b15-a76a-4819-abd2-59690779d0cf`, theme extension `fusetron-draft-holds-test-24`.

This is the baseline: the cart-drawer hold as it ran in production before versioning started. Its Worker bundle is byte-identical to what Cloudflare ran. Its storefront scripts are identical to what Shopify served. The CSS differs by one carriage return.
