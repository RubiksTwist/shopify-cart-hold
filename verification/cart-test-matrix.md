# Cart reservation verification

Goal: keep reserved and regular items visible, correctly priced, and included exactly once at checkout. A reservation lasts 10 minutes.

This matrix covers the known cart, reservation, and checkout boundaries. It is not a claim that every possible browser, app, or payment combination has been tested. `Pending` means no passing evidence yet. Local tests mock Shopify responses and do not prove Shopify's production behavior.

Fixtures: R is GATE - The Numbers, variant 45065195421915, $23. N is INSTANT - Instant, variant 51235592077531, $34. Live tests use a separate incognito cart. No order is placed.

## Latest deployed results

Worker `3c12c5bb-0fee-49ae-9acb-5180fc67329d` (v1.5.1) is deployed with extension `fusetron-draft-holds-test-29` (unchanged), on 2026-12-24 at 9:44 AM ET. No D1 migration. Checkouts take turns from the stock read to the Draft Order write, so two shoppers can't both check out the last copy.

- **Service guards** (`2026-12-24T14-45-06Z-service-guards`): all 8 checks passed on the new Worker.
- **Stock drops at once** (`2026-12-24T14-45-11Z-stock-drop`, one live reservation): with JLIAT reserved, checkout with GATE's only copy answered 200, and 836 ms later a checkout for 2 copies was refused by name. That refusal needs Shopify's count to show the first reservation already (0 left plus the shopper's 1 is less than 2). JLIAT was released, and JLIAT and GATE both read available again. Nothing was paid.
- **Not seen live:** two shoppers clicking Checkout at the same moment. It passes in the Worker tests, which mock Shopify.

Tests: 98 Worker and 14 storefront.

### Previous: Worker `4efddffa` (v1.5.0) + extension `test-29`

Worker `4efddffa-468b-4d6d-831a-4ab0368bd1ef` and extension `fusetron-draft-holds-test-29` (both v1.5.0) are deployed, on 2026-12-22. No D1 migration.

- **Served code:** the uploaded Worker bundle is byte-identical to a build of tag `v1.5.0`. `cart-hold.js` and `cart-hold-core.js` on the CDN are byte-identical to the tag.
- **Read-only journeys** (`2026-12-22T23-00-10Z-service-guards` on the new Worker, `2026-12-22T23-07-06Z-product-page` on both): all checks passed.
- **One live reservation** (`2026-12-22T23-00-15Z-mixed-checkout`, new Worker with extension `test-28`): JLIAT was reserved with N in the cart. Shopify's checkout page opened with both items, $48.00. The release answered 200 and the record was available again. Nothing was paid.
- **One check in that run failed, and the check was wrong.** It expected a refusal for 25 copies of N. Shopify does not track stock for N, so checkout was right to allow them.
- **After an order** (`2026-12-22T23-07-43Z-after-deploy`): for a released order, the live page forgot the checkout and left the cart alone. With a simulated `paid` answer for 1 copy, it took 1 of 2 copies out of the cart. No real paid order was tested.
- **Out-of-stock refusal** (`2026-12-23T00-54-55Z-mixed-checkout`, 7:55 PM ET on 2026-12-22): with JLIAT reserved, checkout refused 2 copies of GATE, which has 1, and named it. JLIAT was released and is available again. Nothing was paid.
- **Not seen live:** ordinary items kept on the order when a second record is reserved or released. It passes in the Worker tests, which mock Shopify.

Tests: 97 Worker and 14 storefront.

### Previous: Worker `6372f531` (v1.4.0) + extension `test-28`

Worker `6372f531-a5ad-4909-a596-c035ba08cfb5` (v1.4.0) is deployed with extension `fusetron-draft-holds-test-28` (unchanged), on 2026-11-25. No D1 migration. It adds the reservation activity page that the app shows in Shopify admin. No cart, reservation, or checkout case in this matrix changes.

- **Served code:** before the deploy, the live Worker was byte-identical to a build of tag `v1.3.0`. After it, the live Worker is byte-identical to a build of tag `v1.4.0`.
- **Storefront path** (`2026-11-25T22-24-01Z-service-guards`, `2026-11-25T22-24-05Z-product-page`): both read-only journeys passed on `6372f531`. Proxy availability answered 200, and unsigned or forged requests got 401. Storefront requests pass through the refactored `validAppProxyRequest`.
- **Admin page gate:** an unsigned `GET /`, and a launch with a forged `hmac`, got the status card with no activity. `GET /admin/activity` with no token or a forged token got 401.
- **Real admin launch** (2026-11-25T22:26:55Z, from `wrangler tail`): the store owner opened the app in Shopify admin. Shopify sent `admin_theme`, `embedded`, `hmac`, `host`, `id_token`, `locale`, `session`, `shop` and `timestamp`. The launch answered 200, and the page's next two refreshes answered 204, which only a verified launch produces. No warning or exception was logged. The launch used 10 ms of CPU and the refreshes 3 ms and 2 ms, one sample each.
- **Before deploy**, headless Chrome ran the page against the Worker's code with a copy of the live event log and a mocked Shopify: 20/20 checks passed. The refactored `validAppProxyRequest` agreed with the one on `main` on 15/15 cases, and `validAdminLaunchRequest` agreed with `@shopify/shopify-api` 13.1.0 on 8/8 launch cases.
- **Not run:** the hold journeys, which need `--live-hold` approval. The release changes no reservation logic.

Tests: 83 Worker and 8 storefront.

### Previous: extension `test-28` (v1.3.0) + Worker `91d88377`

Extension `fusetron-draft-holds-test-28` (v1.3.0) is deployed with Worker `91d88377-a8b7-44a7-9e7a-6633967e37f7` (unchanged), on 2026-11-24. It fixes C25: an `on-hold` record added from the Quick View popup now gets a reservation.

- **Served code:** `cart-hold.js` and `cart-hold-core.js` on the CDN are byte-identical to tag `v1.3.0`. The product page renders `data-product-tags` as `["on-hold"]`.
- **C25 live** (2026-11-24T19:46Z): Quick View on R added through the hold service (201, `#D106`). The drawer showed "Reserved for 09:56 minutes" and no `/cart/add` request was made. The hold was released at once. Afterwards: no live holds.
- **Before deploy**, the undeployed scripts ran on the live pages in Chromium, Firefox and WebKit, with the hold service mocked: Quick View reserve, Quick View on a held copy ("Sold out", no cart add), Quick View on an untagged record (Quick View's own add runs), and product-page reserve. 54/54 checks passed.

Tests: 73 Worker and 8 storefront.

### Previous: Worker `91d88377` (v1.2.0) + extension `test-26`

Worker `91d88377-a8b7-44a7-9e7a-6633967e37f7` (v1.2.0) is deployed with extension `fusetron-draft-holds-test-26` (unchanged), on 2026-11-23, after D1 migration `0005_session_locks`. It fixes F17 and F18, which both failed live on `fe7fcbd3` first. Three independent reviews shaped the fix; see CHANGELOG v1.2.0.

- **F17** (`2026-11-23T05-29-38Z-pair`): two records added at once by one shopper landed on one Draft Order (`#D90`), Shopify reported both reserved, no session lock was left, and both were released. On `fe7fcbd3` the same run made `#D87` and `#D88`.
- **F18** (`2026-11-23T05-29-51Z-checkout-grace`): with checkout started, the hold stayed active and reserved 1 minute past its deadline, then expired and freed the copy once 11 minutes past it. The script moved only its own hold's deadline in D1. On `fe7fcbd3` the draft (`#D89`) was deleted 2 s after the deadline.
- **Regression** (`2026-11-23T05-30-*`, `05-31-*`): `service-guards`, `product-page`, `reserve-release`, `mixed-checkout`, `race` (201 and 423), `label-after-release` (Add to cart back after 11 s) and `cutoff-recovery` (orphan deleted, Add to cart back after 86 s) all passed. Afterwards: no live holds, no session locks, and no cleanup failures. No payment was made.

Tests: 73 Worker and 7 storefront.

### Previous: Worker `fe7fcbd3` + extension `test-26`

Worker `fe7fcbd3-31f5-4bbe-983c-d247cd37ce62` and extension `fusetron-draft-holds-test-26` are deployed (2026-11-22). Before release, both were byte-compared with the local source. Two independent reviews found the defects fixed here. Worker `96f00e10` fixed the first review's findings. A second review of that delta found more, which `d9ba02f8` and `fe7fcbd3` fix:

- **Shared-draft rollback.** A slow Add's rollback wrote back a list of items taken 60 s or more earlier, which could re-reserve a released sibling's copy or drop a new one. It now rebuilds the draft from the holds active at rollback time. This is covered by a unit test only, because live testing would need Shopify to stall for 60 s.
- **Failure handling by Draft Order id.** When the Draft Order id is known, a failure deletes it by id. When `createDraftOrder` itself fails, the row stays `creating`, and abandoned-hold cleanup searches by tag after 1 minute, when Shopify's search has caught up.
- **Stalled Adds.** A new Add fails another shopper's stalled Add (`creating` and older than 1 minute) before claiming the record. The stalled Add's late activation is then refused, so the two cannot both go active on one copy.

The first review's findings, fixed in `96f00e10`:

- **Failed Add with a Draft Order already made.** If any step failed after Shopify made the Draft Order, the hold was marked `failed` but the Draft Order kept the copy for up to 30 minutes. It is now deleted by its hold tag.
- **Abandon window.** A cut-off Add now blocks that record for 1 minute instead of 2. `activateHold` only activates a row that is still `creating`. An Add slower than the window gets 423 "Reserving took too long. Please try again." and deletes its own Draft Order, so it cannot revive a hold that cleanup failed.
- **Two tabs of one shopper.** The second tab now hears "Your reservation is still being set up", not "Someone else is reserving".
- **Variant switch.** The storefront ignores an availability answer for a variant the shopper has since switched away from (`test-26`). This has no unit test, because the repo cannot run the storefront DOM code. It was checked by reading the code and by the live journeys.

Each Worker fix has a test that fails on the version before it and passes now (59 Worker and 7 storefront tests).

Passed live on `96f00e10` + `test-26`, then again on `fe7fcbd3` + `test-26` (`verification/runs/2026-11-22T22-56-*` and `22-57-16Z-cutoff-recovery`; no payment made): `service-guards`, `product-page`, `reserve-release`, `mixed-checkout`, `race`, `label-after-release`, and `cutoff-recovery`. In `cutoff-recovery`, `Add to cart` returned at 72 to 87 s. Three holds created back to back each showed `available: false` about 260 ms after the Add returned, so Shopify counts a new reservation immediately in practice.

### Previous: Worker `fe86655a` + extension `test-25`

Worker `fe86655a-b00a-497b-b54f-0f4afe175667` and extension `fusetron-draft-holds-test-25` were deployed earlier on 2026-11-22. The versions before them were Worker `54ff7b15` and extension `test-24`.

Changes in this round:

- **F08, two shoppers racing for the last copy.** It failed live on `8685e4d6`. Two simultaneous Adds each got a reservation (`#D40`, `#D41`), and Shopify's `available` went negative. Shopify does not refuse a reserving Draft Order for a copy that is no longer free. The Worker now claims the record in D1 with one atomic insert before it reads Shopify stock. A concurrent Add gets 423 "Someone else is reserving this record right now."
- **Cut-off Add.** A hold whose Add request was cut off becomes `failed` after 2 minutes, and its orphaned Draft Order is deleted by its `on-hold-<hold id>` tag. Before, the hold stayed `creating` forever: every later Add said "Your existing reservation is active", checkout returned 409, and release did nothing. The cut-off reproduced on the first try by aborting the request at 700 ms.
- **O19, payment after expiry.** Shopify now reserves the copy 20 minutes past the shopper's 10-minute deadline. The Worker deletes the Draft Order before the copy is freed.
- **Error messages behind the App Proxy.** The App Proxy turns any Worker 5xx into an HTML 500, so "still being set up" and "checkout not ready" now use 423.
- **Stale "Sold out" label.** If a page loaded while the copy was held, the button stayed "Sold out" after release, or became clickable while still reading "Sold out". It now restores "Add to cart" (extension `test-25`).

Passed live on `fe86655a` + `test-25` (no payment made):

- `service-guards`, `product-page`, `reserve-release` and `mixed-checkout` (`verification/runs/2026-11-22T22-26-*`).
- **F08** (`2026-11-22T22-27-27Z-race`): two browsers clicked at once. One got the hold. The other read the 423 message under an enabled button.
- **Label** (`2026-11-22T22-27-37Z-label-after-release`): a disabled `Sold out` while held, then an enabled `Add to cart` 11 s after release. Add and release both worked.
- **Cut-off** (`2026-11-22T22-28-00Z-cutoff-recovery`): `Sold out` during the orphan window, `Add to cart` at 132 s, then re-reserve and release. One `failed` and one `orphan_draft_deleted` event.

Known limits:

- If the orphan tag lookup fails after a cut-off, the copy stays off sale until Shopify's own reservation ends, up to 30 minutes. It is never sold twice.
- Concurrent Adds of the same record are serialized even when more than one copy is in stock. The second shopper retries.

### Previous deployed results (version 20)

Superseded. Extension versions 21 to 24 shipped after this section was written. Version 24 was live until `test-25` replaced it on 2026-11-22.

Extension `fusetron-draft-holds-test-20` and Worker `54ff7b15-a76a-4819-abd2-59690779d0cf` are deployed (building on version 19's live checks). The Worker and D1 database are the existing resources.

Added in version 20 (50 automated tests passing: 44 worker + 6 storefront):
- **O08 (multiple distinct reserved items in one checkout):** Active holds in the same shopper session now share one Shopify Draft Order (up to 10 distinct rare items per session, quantity 1 each). Combined checkout includes all reserved items plus all regular cart items; releasing one reserved item removes only that item from the shared Draft Order; completing or deleting the Draft Order reconciles all holds on it via webhook.

Passed live (version 19):
- **O09 (first-click invoice readiness):** Clicking Checkout from the mixed cart (1× reserved JLIAT + 2× INSTANT, and again for 1× JLIAT + 1× INSTANT) navigated directly to `https://www.fusetronsound.com/checkouts/do/...` on the first click without "This invoice is not available yet".
- **O13 (automatic discounts & discount code entry):** Draft checkout applied `FUSETRON25ISH` (−$8.20, 10% off the full $82.00 subtotal → $73.80 total) and rendered the "Discount code or gift card" input box. Note: the cart drawer shows $75.20 because native `/cart.js` only discounts the $68.00 of INSTANT before checkout combines the full order.
- **T10 (cross-tab continuity):** A second tab in the same incognito browser immediately saw the `localStorage` session token, rendered the active JLIAT virtual reservation line, and showed cart count `3`.
- **O17 (end-to-end payment completion, webhook, and post-payment cart cleanup):** Completed a mixed-cart Check/Cash test order (Confirmation `#VL080CHQI`, Shopify Order ID `7582317936859`, Draft `#D21`, hold `a762eb2a-c8ad-4490-9321-6b12fc9a45d0`). Shopify's signed `draft_orders/update` webhook marked the hold `completed` in D1 within 2 seconds; returning to `https://www.fusetronsound.com/` automatically cleared the leftover `1× INSTANT` from `/cart.js` (`cartItemCount: 0`, `pendingCheckout: null`, notice: `"Your order is complete and your cart has been updated."`).
- **T08 / O18 (expiry inventory recovery):** Confirmed in D1 that expired hold `#D17` (`18322a26-2017-468f-bf19-2934fa26980f`, GATE variant `45065195421915`) was reconciled to `status: expired` and `/apps/hold-reservation/availability?variantId=45065195421915` returned `{"available":true}`.
- **F08 / T11 (second-shopper contention):** While JLIAT was held by Session A, a separate session attempting `POST /apps/hold-reservation/holds` for JLIAT received `409` (`"This item is no longer available to reserve."`).

Passed locally: 44 worker tests and 6 storefront calculation/observer-contract tests. Worker typecheck, extension syntax, Shopify config validation, and theme checks passed.

Remaining scope limits / edge cases:
- **O08 live confirmation:** Shared multi-hold Draft Order is deployed and covered by unit tests; live 2-reserved-item checkout not yet run in browser.
- **C25:** Collection quick-add / quick-view buttons are not intercepted (product-page scoped).
- **O19:** Checkout left open past the 10-minute expiry window.

### Previous baseline (version 18)

Extension `fusetron-draft-holds-test-18` and Worker `3d4f99ab-1c9f-435e-9ae2-c1f0190ecba2` are deployed. The Worker and D1 database are the existing resources.

The live retest used JLIAT - The Nature Of Nature, variant 45762820669659, $14, as R because GATE showed unavailable after the first checkout/expiry test. GATE inventory recovery remains unverified. The table below records original case definitions and baseline status; these latest results supersede its pending entries for the specified IDs.

Passed live: C02, C03, C04, C05, C09, C10, C11, C13, C15, C17, C18, C19, C20, C22, C23, T01, T02. JLIAT remained visible with the same expiry after ordinary adds, quantity increases, removing the ordinary item, navigation and refresh. The hold-only drawer had enabled checkout. The full cart page displayed its reservation. Releasing JLIAT removed the hold; clearing the test INSTANT line left zero native items and zero active holds for this test session.

Version 16 failed regular quantity redraws. Version 17 subscribed to the theme's `cartUpdate` event, then passed quantity increase and removal. Version 18 hid misleading empty-cart copy while reservations exist and retained reserved lines in both the drawer and full cart page. Live version 18 assets and cart page were inspected.

Passed locally: 41 worker tests and 6 storefront calculation/observer-contract tests. Worker typecheck, extension syntax, Shopify config validation, theme checks and Worker dry run passed. The storefront tests do not execute the complete DOM and theme lifecycle. Live redraw checks are necessary evidence, not replaced by helper tests.

Failed live: O09. Immediate invoice navigation failed twice with `This invoice is not available yet, please try again later`. Retrying reached checkout. No readiness fix shipped.

Failed live: O13 and checkout parity for C24. Two INSTANT records receive the `FUSETRON25ish` automatic 10% discount in the native cart. Native total is $61.20. With reserved JLIAT, drawer total is $75.20. Draft checkout contains the correct quantities but its subtotal is $82.00, so it loses the automatic discount. No discount fix shipped.

Known limitation: T10, O08. The hold token is tab-local and combined checkout supports one reserved item. Payment completion, simultaneous inventory races, accelerated checkout, quick-add and app interactions remain pending. This report does not certify the full purchasing flow.

## Live reproduction

Before the fix, add R, then visit N and add it. R initially appears with a countdown. After adding N, `/cart.js` and the drawer contain only N. `/holds/current` still returns R as active. The drawer total is $34. Checkout eventually contains both products at $57.

The first checkout navigation returned `This invoice is not available yet, please try again later`. Reopening the same invoice reached checkout. This is a separate observed failure, not a passing checkout test.

## Add, render, and remove

| ID | Case | Expected result | Evidence/status |
| --- | --- | --- | --- |
| C01 | Add N to an empty cart | One ordinary line, no timer, native checkout | Live baseline passed |
| C02 | Add R to an empty cart | One reserved line, quantity one, 10-minute timer | Live baseline passed; new implementation pending |
| C03 | Add R then N | Both visible, R timer continues, total $57 | Live baseline failed |
| C04 | Add N then R | Both visible, same total and checkout contents | Pending live |
| C05 | Add N twice with R present | N quantity two, R quantity one, total $91 | Pending live |
| C06 | Add R twice | One hold and one visible R, original expiry retained | Worker reuse covered; UI pending |
| C07 | Double-click R rapidly | No duplicate hold or cart quantity | Pending |
| C08 | Add two distinct reserved products | Both visible; current single-reservation checkout limit explained visibly | Pending |
| C09 | Remove N from mixed cart | R remains visible with working checkout and timer | Pending live |
| C10 | Remove R from mixed cart | R inventory released, N unchanged, normal checkout restored | Pending live |
| C11 | Remove only R | Empty cart and no active hold for this session | Pending live |
| C12 | Repeated remove click | One release; no removal of another line | Pending |
| C13 | Change N quantity up and down | R unchanged; totals and count correct | Pending live |
| C14 | Change R quantity by mouse or keyboard | Quantity remains one | Pending UI; worker rejects quantity two |
| C15 | Shopify drops the reserved native line | Active reservation remains visible independently | Baseline failed; regression test required |
| C16 | Both native line and reservation exist | Display and price include R once | Worker normalization passed; UI pending |
| C17 | Theme replaces drawer HTML | Reservation returns without duplicates | Pending |
| C18 | Theme has empty-cart markup | Hold-only cart still shows checkout, total and count | Pending |
| C19 | Navigate to a regular product | R persists; ordinary add is not intercepted | Baseline failed after adding; fix pending |
| C20 | Refresh page | Same hold and expiry, no duplicate line | Pending live |
| C21 | Back/forward navigation | Current holds restored; no stale timer | Pending |
| C22 | Full /cart page | R visible or explicit route to reserved checkout; no silent omission | Pending |
| C23 | Header cart count | Native quantities plus missing reserved lines, counted once | Pending |
| C24 | Cart subtotal | Sum of ordinary lines and missing reserved prices, counted once | Pending |
| C25 | Collection quick-add / quick-view | Eligible item cannot bypass reservation flow | Live passed v1.3.0 (Quick View reserves R; `#D106`, released). Quick View is hidden at phone width |
| C26 | Product variant switch | Selected variant held; sibling variant not substituted | Pending |

## Time and session behavior

| ID | Case | Expected result | Evidence/status |
| --- | --- | --- | --- |
| T01 | Start reservation | Product copy and countdown agree on 10 minutes | Live copy says 60; local copy says 10 |
| T02 | Add regular product during countdown | Original expiry retained | Pending live |
| T03 | Re-add same reserved product | Original expiry retained | Worker reuse covered |
| T04 | Expire while drawer open | No active countdown; visible expiration notice; no reserved checkout | Pending |
| T05 | Expire while drawer closed | Correct state on next open | Pending |
| T06 | Expire while tab is suspended | Time derives from deadline, not number of ticks | Pending |
| T07 | Expire immediately before checkout | Server rejects stale reservation, no navigation to payment | Worker passed |
| T08 | Cron expires hold | Draft deleted and database marks expired | Worker passed with mocked Shopify |
| T09 | Cron release fails | Hold not falsely marked released; retry remains possible | Worker failure test passed |
| T10 | Two tabs in same browser | No silent loss or double checkout due to tab-local session storage | Live separate tab had no hold session and showed GATE sold out; shared cart contained only N. Cross-tab continuity is unsupported |
| T11 | New unrelated browser session | Cannot see or release another shopper's hold | Worker ownership checks passed; live session without token showed GATE sold out; simultaneous contention pending |
| T12 | Storage unavailable / cleared | Visible recoverable failure; no false success | Pending |
| T13 | Session restore is slow | Checkout waits for authoritative reservation status | Pending |
| T14 | Stale response arrives after release | Removed hold does not reappear | Pending |

## Checkout, pricing, and orders

| ID | Case | Expected result | Evidence/status |
| --- | --- | --- | --- |
| O01 | R-only checkout | Exactly one R at $23 | Worker lines passed; live pending |
| O02 | Mixed checkout | Exactly one R and one N, subtotal $57 | Live contents passed after invoice retry; first navigation failed |
| O03 | N-only checkout | Native Shopify checkout | Pending live |
| O04 | Duplicate R lines in input | Reject, never send quantity two to Shopify | New test failed before, passes after local fix |
| O05 | Duplicate N lines | Preserve aggregate quantity | Local passed |
| O06 | Aggregate N quantity exceeds 25 | Reject before calling Shopify | New test failed before, passes after local fix |
| O07 | Invalid IDs and quantities | Reject zero, negative, fractional, infinite, invalid variant | Local passed |
| O08 | Multiple active reservations | Visible single-reservation limit; no omitted reservation | Pending UI; not supported as combined checkout |
| O09 | Invoice immediately after update | Checkout opens on first navigation | Live failed once; retry succeeded |
| O10 | Repeat checkout / browser back | No duplicate order; old checkout not silently orphaned | Pending |
| O11 | Shopify update fails | Stay on cart with visible error; preserve hold for retry | Worker passed; UI pending |
| O12 | Cart fetch fails | Never check out a partial or empty substitute cart | Pending |
| O13 | Discount code / automatic discount | Correct amounts carry through draft checkout | Pending |
| O14 | Cart note / line properties | Customer instructions and item customization preserved | Pending; current checkout sends only variant and quantity |
| O15 | Shipping / pickup / taxes | Expected choices and final amounts | Checkout options visible; amounts untested |
| O16 | Currency / market change | Prices and currency consistent across drawer and checkout | Pending |
| O17 | Payment success | Hold completed; no stale reservation or reusable invoice | Pending; no live purchase authorized or made |
| O18 | Payment failure or abandoned checkout | Reservation expires and inventory recovers correctly | Pending |
| O19 | Checkout open past expiry | No oversell or contradictory payment state | Pending |
| O20 | Make Offer / subscription / accelerated checkout | No bypass, omission, or duplicate reserved inventory | Pending |

## Failure, inventory, and security boundaries

| ID | Case | Expected result | Evidence/status |
| --- | --- | --- | --- |
| F01 | Reservation service unavailable on add | Visible error; no ordinary cart fallback for R | Pending UI |
| F02 | Create succeeds but response is lost | Retry reuses reservation, no inventory leak | Pending |
| F03 | Hold restore fails | Known hold not erased; visible status error | Pending UI |
| F04 | Product metadata fails | Hold remains visible with usable removal and clear fallback | Pending |
| F05 | Release request fails | Keep reserved line and show error | Worker passed; UI pending |
| F06 | Ordinary cart change fails | Error visible; hold unchanged | Pending |
| F07 | Invalid JSON / unexpected API response | No false success, no silent checkout bypass | Pending |
| F08 | Two shoppers race for last unit | Only one reservation succeeds | Pending live/staging concurrency test |
| F09 | Out of stock / untracked / archived / missing product | Reject reservation | Eligibility tests passed |
| F10 | Wrong shopper attempts read/release/checkout | Denied without mutation | Worker passed |
| F11 | Missing, wrong-shop or expired proxy signature | Denied | Missing/valid covered; other variants pending |
| F12 | Direct Worker demo/complete endpoints | Disabled in production | Worker passed |
| F13 | Invalid webhook signature | Denied | Worker passed |
| F14 | Repeated idempotency key | Same operation once; key cannot disclose another session's hold | Same-session covered; cross-session collision pending |
| F15 | Background rendering | No self-triggered request loop or duplicated timers | Pending |
| F16 | Mobile / desktop / keyboard / screen reader | Drawer, remove, timer and errors usable | Pending |
| F17 | One shopper adds two different records at the same instant | Both held on one Draft Order and both reserved in Shopify | Failed live on `fe7fcbd3` (`#D87`, `#D88`); passed live on `91d88377` (`#D90`) |
| F18 | Shopper starts checkout, then the 10-minute deadline passes | Draft Order kept for the 10-minute checkout grace, then deleted | Failed live on `fe7fcbd3` (`#D89` deleted 2 s after the deadline); passed live on `91d88377` |

## Repeatable checks

Run `npm test` and `npm run typecheck` in `hold-worker`. `worker-tests.txt` records the local run. `cart-domain-before.txt` records the two aggregate-quantity failures before the fix. Frontend and live evidence are added separately.

Do not mark pending cases passed because nearby code looks correct. Recheck the deployed assets and original mixed-cart flow after deployment.
