# Shopify cart hold — production implementation plan

## Outcome

Shoppers can add an eligible rare item to the existing cart, receive a real 60-minute Shopify inventory reservation, and then continue shopping for ordinary items without feeling rushed. The existing cart drawer shows the live reservation timer beside the rare item. When the shopper checks out, the reservation and ordinary cart items are combined into one Shopify Draft Order checkout.

The visual **Add to cart** button remains the store's existing button. Its behaviour changes only for eligible products: it creates the reservation before the rare item is permitted into the cart.

## Confirmed discovery findings

Recorded 2026-09-20:

- The shop owner confirmed that the store uses the theme's built-in/default cart drawer; no prior custom cart-drawer functionality is known to need preserving.
- Shopify Admin identifies the active theme as **Generated Data Theme 1.0.0** and states that updates are not supported for uploaded themes. This means it is a custom/uploaded theme, not a Shopify-maintained default theme such as Dawn. Its cart drawer must be treated as theme-specific until its code is inspected.
- This still makes a direct, theme-specific cart-drawer integration the preferred implementation for this one store. The reservation timer/message should be rendered as part of the drawer's normal cart-line output, rather than injected as a generic floating widget.
- The storefront should retain the existing visual Add to cart control. Only products with the configured eligibility tag require the reservation-first request path.
- Shopify's Ajax Cart API supports the native cart add/update actions, and Shopify's Section Rendering API is the supported mechanism themes use to refresh drawer HTML after those actions. The reservation UI must therefore be re-rendered whenever the theme refreshes its drawer, rather than treated as permanent browser-only markup.
- A final theme audit is still required to record the actual `cart-drawer` section/snippet and JavaScript entry point. “Default cart drawer” establishes the implementation approach, but Shopify themes do not share one universal drawer selector or JavaScript API; the uploaded-theme notice confirms we must not assume Dawn-compatible selectors, filenames, or methods.

### Cart drawer script inspection — 2026-09-20

The supplied `cart-drawer.js` is a Dawn-style custom-element implementation and gives us a concrete integration point:

- It registers a `cart-drawer` custom element and opens the existing right-side drawer with `CartDrawer.open()`.
- `CartDrawer.renderContents(parsedState)` refreshes the drawer after cart actions by replacing `#CartDrawer` with the returned `cart-drawer` section HTML and refreshing `cart-icon-bubble`.
- `CartDrawerItems` uses the inner `.drawer__inner` portion of the same `cart-drawer` section for line/quantity cart changes.
- Therefore the hold-timer UI must be restored after every `renderContents()`/cart section replacement; static DOM insertion alone will be discarded on the next add/remove/quantity update.
- Preferred implementation: add a small post-render lifecycle event or callback immediately after `renderContents()` replaces section HTML, then have the hold storefront module render/update its panels. A `MutationObserver` is an acceptable fallback if theme files cannot be changed, but an explicit event is clearer and less fragile for this one-store integration.
- The remaining required file is the associated `cart-drawer` Liquid section/snippet, which identifies each cart-line element and the checkout control. That determines the exact location for the timer and the checkout handoff handler.

### Cart drawer Liquid inspection — 2026-09-21

The supplied theme snippet (`cart-drawer (1).liquid`) provides the missing concrete markup. It is a Dawn-compatible cart drawer implementation, even though the active theme is uploaded/custom.

| Integration need | Confirmed theme anchor | Implementation use |
| --- | --- | --- |
| Drawer root | `<cart-drawer>` and `#CartDrawer` | Target for post-refresh lifecycle events. |
| Cart item | `#CartDrawer-Item-{{ item.index | plus: 1 }}` with class `.cart-item` | Render the hold panel directly beneath the item details within this row. |
| Variant identification | `data-quantity-variant-id="{{ item.variant.id }}"` on quantity input | Maps the rendered row to a reserved Shopify variant. Add a durable hold/line attribute for direct lookup rather than relying only on row index. |
| Remove action | `cart-remove-button` with `data-index` | Intercept/release the reservation before or alongside normal line removal. |
| Quantity control | `quantity-input` around input with `data-index` | Enforce one-unit rule for tagged rare products and surface an explanation. |
| Native drawer form | `#CartDrawer-Form`, posting to `routes.cart_url` | Preserve normal behavior for carts without an active reservation. |
| Checkout action | `#CartDrawer-Checkout`, named `checkout`, bound to `CartDrawer-Form` | Intercept only while an active hold exists; call hold checkout endpoint and redirect to returned Draft Order checkout URL. |
| Footer placement | `.drawer__footer` after `<cart-drawer-items>` | Optional cart-level message such as “A reserved item is in your cart,” but the primary timer belongs under the held item. |

Recommended Liquid change within the `{% for item in cart.items %}` loop: include a stable attribute such as `data-cart-line-key="{{ item.key }}"` and `data-variant-id="{{ item.variant.id }}"` on each `.cart-item`. The hold module can then target the held line after every section refresh without relying on a cart index that may change.

Recommended reservation-panel placement: inside `.cart-item__details`, after the discounts list and before the closing `</td>`. This displays the timer immediately beneath product/variant information and does not interfere with price, quantity, or remove controls.

No new cart drawer is needed. The existing `cart-drawer.js` and this snippet are sufficient integration surfaces: retain native Ajax-cart mechanics, add a post-render event after `renderContents()`, and let the hold module re-attach/refresh its panel and checkout guard after each drawer re-render.

## Product decisions to lock before implementation

These are the recommended policies. They should be confirmed by the owner before development starts because they affect customer messaging and data rules.

| Decision | Recommended policy | Why |
| --- | --- | --- |
| Eligibility | Product tag `on-hold`; make the tag configurable in app settings later. | One explicit tag is easy for staff to use and audit. |
| Quantity | One unit of an on-hold variant per shopper. | The intended use case is a rare, individual item. |
| Start time | Reserve immediately when an eligible item is added to cart. | The 60-minute promise begins at the customer action. |
| Ordinary items | Keep ordinary items in the normal Ajax cart while browsing. | The shopper can continue browsing normally. |
| Checkout | Update the held item's Draft Order with the current ordinary cart items, then send the shopper to that Draft Order checkout. | Gives the shopper one payment flow while preserving the rare item. |
| Multiple rare items | Allow them only if each can be reserved; keep every rare item on one hold session with the earliest expiry shown as the checkout deadline. | Avoids competing/incompatible reservations. Start with one rare item if a simpler first launch is preferred. |
| Cart change | Adding/removing ordinary lines does not alter the reservation. Removing a rare line releases its reservation. | Matches customer expectations and avoids inventory being trapped. |
| Expiry | Mark the rare line unavailable/expired and remove it from the Ajax cart; leave ordinary lines untouched. | Prevents checkout from implying an expired item is still protected. |

## Target customer flow

```text
Customer clicks the normal Add to cart button for an on-hold item
  → storefront disables the button and asks the hold service to reserve it
  → service validates eligibility and availability, then creates a Draft Order
  → Shopify reserves the item until the server-supplied expiry timestamp
  → storefront adds the item to Shopify's normal Ajax cart and opens the drawer
  → drawer shows “Reserved for you · 59:42 remaining” below that line
  → customer browses and adds ordinary products normally
  → customer clicks Checkout
  → service reads the final cart, adds ordinary lines to the existing Draft Order,
    and returns the secure Shopify checkout URL
  → browser opens the secure Draft Order checkout
```

### Failure paths

```text
Reservation unavailable        → do not add the rare item; tell the shopper it sold.
Reservation succeeded, cart add fails
                               → release the Draft Order and show a retry message.
Customer removes rare line     → release the reservation, then update the cart UI.
Reservation expires             → remove/disable rare line; ordinary cart remains intact.
Ordinary stock changes          → Shopify handles that during ordinary checkout; do not
                                  promise ordinary lines are reserved.
Worker temporarily unavailable  → do not add the rare item; tell the shopper to retry.
```

## Phase 1 — establish the production contract

### 1.1 Write customer-facing rules

Add the final storefront copy before building UI so every error state is clear and consistent.

- Initial success: `Reserved for you for 60 minutes.`
- Drawer detail: `This rare item is reserved until 3:42 PM. You can keep shopping; ordinary items are not reserved.`
- Expiry: `Your reservation ended. This item has been removed from your cart.`
- Removed manually: `Reservation released.`
- Unavailable: `Sorry, this item is no longer available.`
- Service outage: `We couldn't reserve this item right now. Please try again.`
- Checkout: `Your reserved item will stay protected while you complete checkout.`

Avoid wording such as “your whole cart is reserved.” Only the tagged item has that guarantee.

### 1.2 Confirm store and theme constraints

Before editing code, inspect the live theme and identify:

1. Theme name and version.
2. Whether it is a current Online Store 2.0 theme.
3. The cart presentation: drawer only, cart page only, or both.
4. The exact drawer element, checkout control, and cart refresh mechanism.
5. Whether product forms submit through standard form navigation or theme JavaScript.
6. Any cart, subscription, bundle, upsell, or analytics apps that alter add-to-cart or checkout.
7. Whether the theme is customized enough that a theme-specific adapter is safer than a generic DOM observer.

Deliverable: a short theme adapter note listing selectors/events and any compatibility risks. Do not assume Dawn selectors unless the live theme actually is Dawn.

### 1.3 Define operational ownership

Name a staff owner for support and decide:

- Which staff can add/remove the `on-hold` tag.
- Who releases a stuck reservation.
- How long hold records/events are retained.
- What happens during a Worker outage.
- How support identifies a shopper's hold without exposing the draft-order invoice URL.

Deliverable: a staff runbook with lookup, release, outage, and escalation instructions.

## Phase 2 — make eligibility authoritative

### 2.1 Add the tag policy

Implement a small configuration object in the app/Worker such as:

```text
eligible_tags = ["on-hold"]
```

The tag should be case-normalized before comparison. The tag can be expanded later to `["on-hold", "rare", "limited"]`, but use one production tag at first.

### 2.2 Render eligibility on storefront product forms

Update the theme extension so it exposes the current product/variant and a boolean calculated from Liquid product tags. The browser uses this only to decide whether to run the special add-to-cart path.

Requirements:

- Current selected variant, not `selected_or_first_available_variant` only.
- Refresh its state whenever the shopper changes options.
- Never expose Admin API credentials or trust this boolean as authorization.
- Do not show the previous standalone “Hold for 60 minutes” product block in the production flow unless the owner explicitly wants a separate reserve action.

### 2.3 Enforce eligibility in the Worker

The Worker must query the requested `ProductVariant` and its parent product through the Admin API before creating a hold. It verifies:

- The variant belongs to this shop.
- The product has the configured eligible tag.
- The product and variant are active/published as appropriate for the sales channel.
- Inventory is tracked and available at the relevant sellable location.
- Requested quantity meets the hold policy.

The browser must never be able to reserve another product merely by changing a variant ID in a request.

Deliverable: a worker test proving an ineligible variant is rejected even when called directly.

## Phase 3 — replace the single-item demo data model

The present Worker has one `variant_id` per hold and only supports a single quantity. Keep the existing migration history intact and add a new migration.

### 3.1 Proposed tables

`holds`

- `id`, `shop_domain`, `session_hash`, `status`
- `draft_order_id`, `draft_order_name`, `invoice_url`
- `created_at`, `expires_at`, `released_at`, `completed_at`
- `checkout_started_at`, `last_reconciled_at`, `last_error`
- `idempotency_key`

`hold_items`

- `id`, `hold_id`
- `variant_id`, `cart_line_key` (when available)
- `quantity`
- `product_title`, `variant_title` snapshot for support UI
- `is_reserved` boolean
- `created_at`, `released_at`

`hold_events`

- Retain the existing immutable event log.
- Record no secrets, raw shopper tokens, customer addresses, or invoice URLs.

### 3.2 Constraints and indexes

- One active hold per browser session initially.
- Unique active `hold_items` constraint by hold/variant.
- Index active holds by `expires_at`.
- Index each hold by `draft_order_id` for webhook reconciliation.
- Keep every browser token hashed, exactly as the prototype does.

### 3.3 State model

Use explicit states:

```text
creating → active → checkout_started → completed
                  ├→ release_requested → released
                  ├→ expired
                  └→ failed
```

Do not mark a hold completed merely because the browser followed an invoice URL. Completion must come from Shopify order/draft-order evidence.

## Phase 4 — build secure storefront endpoints

### 4.1 Use the Shopify app proxy, not the public Worker URL

The code currently embeds the test Worker domain directly in browser JavaScript. Replace that with the store-local configured app-proxy path, for example:

```text
/apps/hold-reservation/holds
```

The backend verifies the signed app-proxy request before using it. The currently configured app proxy is a useful start but is not used by the client code yet.

### 4.2 Endpoints

| Endpoint | Purpose |
| --- | --- |
| `POST /holds` | Create a reservation for one eligible cart item. |
| `GET /holds/current` | Restore active hold state after drawer/page refresh. |
| `POST /holds/:id/release` | Release a rare line removed by the shopper. |
| `POST /holds/:id/sync-cart` | Read/validate current cart and prepare the held checkout. |
| `POST /holds/:id/checkout` | Add current ordinary cart lines to the Draft Order and return checkout URL. |
| `POST /internal/reconcile` | Authenticated scheduled/staff reconciliation only; never browser callable. |
| `GET /internal/holds` | Staff-only recent-holds view/API, protected with app-admin authentication. |

### 4.3 Abuse protection

Implement before customer testing:

- Verify app proxy authenticity/server shop identity.
- Rate-limit reservation attempts per browser/session, IP signal where appropriate, and variant.
- Cap active holds per browser.
- Use idempotency keys for all create/update/release operations.
- Reject cross-shop IDs and requests with malformed or oversized bodies.
- Log request IDs and outcome categories, but never tokens, raw cart data beyond operational need, or invoice URLs.

### 4.4 Transaction and recovery rules

Create hold first, then call Shopify, then write the final local state. Because a network failure can occur between these operations:

1. Persist `creating` before calling Shopify.
2. Attach a unique internal hold identifier to the Draft Order note or custom attribute.
3. On retry/reconciliation, find the Draft Order by that identifier before creating another one.
4. If Shopify succeeds but the cart update fails, enqueue/retry release and report a recoverable error.
5. Never create another Draft Order for the same active browser/item merely because the first response was lost.

## Phase 5 — implement normal-button interception

### 5.1 Do not replace the storefront visual design

Keep the theme's existing button, form, loading style, analytics hooks, and drawer-opening behavior. Add an app-embed script that registers only for eligible products.

### 5.2 Eligible-item submit sequence

On the product form submit for an eligible item:

1. Prevent the theme's cart request just for this submission.
2. Read the currently selected variant and requested quantity.
3. Disable the existing Add to cart control and announce `Reserving this item…` in an accessible live region.
4. Call `POST /holds` through the app proxy.
5. If it returns active, call the native locale-aware Shopify Ajax `cart/add.js` endpoint for that variant.
6. Ask the theme to refresh/open its normal drawer using its own supported mechanism.
7. Store only the opaque hold ID/session token required for restoration.
8. Render the reservation panel once the drawer contains the line.

On failure, restore the original button state without touching the cart and display the appropriate message.

### 5.3 Why reservation happens before cart add

Adding to a normal Shopify cart does not reserve stock. Reserving first prevents the drawer from briefly showing a rare item as though it belongs to the shopper when it cannot be secured. If the cart add then fails, the Worker releases the Draft Order.

### 5.4 Non-eligible items

Do not intercept their forms. The theme continues its native Add to cart path with no Worker latency or hold-service dependency.

### 5.5 Variant and quantity changes

- Bind to the theme's variant change event when available; otherwise read the form value at submit time.
- Do not assume an item is eligible based only on the initial product page render.
- Start with a max quantity of one for rare items. If the customer requests more, disable/limit quantity and explain why.

## Phase 6 — cart drawer timer and controls

### 6.1 Use a theme app embed

Create a new app embed block (`target: body`) rather than relying only on the existing product app block. Its assets load once and can watch product pages, cart pages, and the cart drawer.

The embed should be configurable with:

- Eligibility tag name.
- Hold duration display text.
- Customer-facing messages.
- Enable/disable switch.
- Optional selector overrides for the store's theme, if needed.

### 6.2 Drawer panel design

Place the panel directly beneath each reserved rare cart line:

```text
Reserved for you
59:42 remaining
This item is protected while you keep shopping.
Remove reservation
```

Requirements:

- The timestamp comes from the server/Shopify response, never only from a browser timer.
- Use a live region for success/failure but do not announce every second of the countdown.
- Use tabular digits and a stable layout to prevent visual jumping.
- Make the remove control keyboard accessible.
- Ensure the panel works on mobile drawer layouts.
- Re-fetch the authoritative state when the drawer opens, the page returns from bfcache, or the browser regains connectivity.

### 6.3 Cart changes

Observe the theme's cart update events or cart AJAX requests. On a change:

- Ordinary item added/removed: leave rare hold active and refresh display.
- Rare item removed: call release, then remove its timer panel.
- Rare line quantity changed: reject the change or convert it back to the permitted quantity, with a clear message.
- Cart emptied: release all active holds for this browser.

Avoid polling Shopify every second. The browser can update the countdown locally; use a light authoritative refresh only at meaningful lifecycle events.

### 6.4 Cart page fallback

Implement the same panel on `/cart` as a fallback for users whose theme does not use a drawer or who navigate directly to the cart page.

## Phase 7 — checkout handoff and ordinary-cart merge

### 7.1 Replace checkout only while a hold is active

When no reservation is active, the cart drawer’s normal checkout button must behave exactly as it did before.

When a reservation is active:

1. Replace/guard the checkout action.
2. Disable it and show `Preparing secure checkout…`.
3. Call `POST /holds/:id/checkout`.
4. The Worker obtains the current cart from the request payload, validates it server-side where possible, and compares it to the active held item(s).
5. Update the existing Draft Order with its rare held line(s) plus current ordinary cart lines.
6. Preserve the original reservation expiry; do not accidentally extend it every time ordinary items change.
7. Return the Draft Order’s current invoice/checkout URL.
8. Navigate the browser to that URL.

### 7.2 Cart consistency validation

Before updating the Draft Order:

- Confirm held variants are still present in the cart at their allowed quantities.
- Confirm ordinary line variants and quantities are valid/currently sellable.
- Exclude any duplicate held variant from the ordinary lines.
- Reject unsupported cart constructs at launch (for example, subscriptions, bundles, selling plans, gift cards, or line-item customization) until specifically tested.
- Preserve cart attributes, note, discount-code behavior, market/currency requirements, and shipping requirements only after targeted testing.

### 7.3 Draft Order update behaviour

Use a staging test to prove exactly how the chosen Admin API version treats `lineItems` on an existing Draft Order—especially whether the update replaces or merges existing lines. The Worker must construct the full intended line set deterministically and verify the response before redirecting.

### 7.4 After redirect

Do not assume a redirect equals payment. Keep the local hold active until Shopify confirms the order/draft-order state through webhook/reconciliation.

## Phase 8 — release, expiry, webhooks, and reconciliation

### 8.1 Explicit release

The release sequence is:

1. Mark local status `release_requested`.
2. Update/delete the matching Draft Order using the safe, documented reservation-release action selected during staging tests.
3. Verify Shopify inventory is released where API evidence is available.
4. Mark local status `released` and record the event.

The current code deletes the Draft Order but its README describes a deadline update. Choose one tested approach and make implementation/docs agree.

### 8.2 Expiry

Shopify’s reservation deadline is the primary inventory safeguard. The scheduled Worker task then reconciles, rather than simply assuming success.

For every expired local hold:

1. Query the Draft Order and/or inventory evidence.
2. Confirm the item is no longer reserved/committed by that hold.
3. Mark `expired` only after observed final state, or record a retryable reconciliation error.
4. Alert if an item remains unexpectedly reserved past a bounded grace period.

### 8.3 Webhooks

Add app-specific webhook subscriptions for the events needed to recognize paid/created/cancelled orders and relevant Draft Order lifecycle signals supported by the store/API version. Implement webhook handling at the real deployed URL and verify HMAC/signature validation.

The current `shopify.app.toml` declares only app-uninstalled delivery and points it at the Worker, while the Worker currently has no matching webhook route. Repair this before production.

Each webhook handler must:

- Be idempotent.
- Locate holds by Draft Order/order metadata.
- Update final status only after validating the event.
- Avoid releasing a paid/committed order.
- Record an audit event.

### 8.4 Scheduled reconciliation

Run reconciliation frequently enough to recover failures, but Shopify’s own deadline must remain the real protection. The scheduler must cover:

- Holds past expiry.
- `creating` records stranded after a timeout.
- Release requests not finalized.
- Checkout-started holds with no completion event.
- Draft Orders deleted/changed manually by staff.
- Worker errors after Shopify success.

## Phase 9 — production infrastructure and observability

### 9.1 Separate environments

Create distinct development, staging, and production:

- Shopify app configuration/client IDs.
- Worker deployments/domains.
- D1 databases.
- Shopify credentials/refresh tokens.
- App-proxy URLs and allowed storefront origins.
- Monitoring alerts.

Never reuse development store credentials or the `*-test` Worker/database in production.

### 9.2 Secrets and authorization

- Keep the client secret and refresh token in Worker secrets only.
- Continue rotating short-lived Admin tokens server-side.
- Monitor/retry one 401 refresh safely; alert on refresh failure.
- Use a per-shop lock if this later supports multiple shops.
- Do not send Admin credentials, raw access tokens, or reusable Draft Order authority to the browser.

### 9.3 Monitoring

Create alerts and a dashboard for:

- Worker 5xx and Shopify Admin API failures.
- Token refresh failures/401s.
- Hold creation/release/checkout conversion counts.
- Holds stuck in `creating` or `release_requested`.
- Holds not reconciled after expiry.
- Rate-limit blocks and suspected abuse.
- Cart-add-after-reserve failures.

Use request IDs to correlate a shopper-visible error with a Worker/Shopify record.

### 9.4 Staff tooling

Provide an authenticated app-admin screen showing:

- Hold ID, item, current state, creation/expiry times.
- Linked Draft Order identifier.
- Non-sensitive error/reconciliation status.
- A controlled Release action with a confirmation prompt.
- Audit event history.

Do not display raw customer session tokens or invoice URLs more broadly than required.

## Phase 10 — testing and launch gates

### 10.1 Automated tests

Add unit/integration tests for:

- Tag eligibility enforcement.
- Quantity limits.
- Idempotency and duplicate clicks.
- Session ownership.
- Create → release lifecycle.
- Create → expiry → confirmed inventory release lifecycle.
- Worker error after Draft Order creation.
- Current cart merged into checkout draft order.
- Ineligible/forged variant request.
- Webhook duplicate delivery.
- Token refresh and 401 retry.

### 10.2 Storefront end-to-end tests

Run on a staging Shopify store/theme:

1. Add rare product: reservation succeeds and timer appears in the drawer.
2. Add normal products afterward: timer remains accurate.
3. Refresh/reopen drawer: hold restores from server state.
4. Remove rare line: inventory returns and timer disappears.
5. Remove normal line: hold persists.
6. Last-copy scenario: second browser cannot reserve it.
7. Expiry with browser closed: Shopify inventory releases and UI cleans up later.
8. Expiry while drawer open: rare item is removed/marked unavailable without affecting ordinary items.
9. Checkout with rare + normal lines: one correct Draft Order checkout includes intended products/prices/discounts.
10. Normal-only cart: normal checkout remains untouched.
11. Double click, slow network, offline/reconnect, back-forward cache, and two browser tabs.
12. Theme/mobile/screen-reader coverage.

### 10.3 Acceptance criteria

Do not launch until all are true:

- A tagged item is genuinely unavailable to a second shopper during the full timed hold.
- The same shopper can keep browsing and add ordinary items without losing the hold.
- Checkout contains intended rare and ordinary items once, at correct prices.
- Removing/expiry reliably releases inventory.
- A normal cart remains unchanged by the app.
- Direct requests cannot reserve ineligible or arbitrary products.
- Webhook/reconciliation recovery has been demonstrated after injected failure.
- Staff can safely find and resolve a stuck hold.
- Production logs/alerts work without exposing secrets.

## Work sequencing

1. Product decisions and live-theme audit.
2. Eligibility enforcement and schema migration.
3. Secure app-proxy endpoints and Worker lifecycle/reconciliation work.
4. Product-form interception for eligible variants.
5. Cart drawer/cart-page adapter and timer UI.
6. Checkout merge/handoff.
7. Webhooks, staff tooling, monitoring.
8. Staging acceptance tests.
9. Production deployment and a limited monitored release.

## Current-code mapping

| Current asset | Keep | Change before production |
| --- | --- | --- |
| `fusetron-hold-demo-publish/hold-worker/src/index.ts` | Draft Order creation, D1 event concept, token refresh pattern | Replace demo routes/data, add tag validation/cart-line model/app-proxy verification/webhooks/reconciliation. |
| `fusetron-hold-demo-publish/hold-worker/migrations/0001_holds.sql` | Existing audit foundation | Add a new migration for cart-level holds and `hold_items`; do not rewrite production history. |
| `fusetron-hold-demo-publish/extensions/fusetron-hold/blocks/one-hour-hold.liquid` | Styling/message concepts | Replace standalone product reservation block with product-form metadata plus app embed. |
| `fusetron-hold-demo-publish/extensions/fusetron-hold/assets/one-hour-hold.js` | Countdown display concept | Replace hard-coded test Worker URL and single variant logic with secure cart-aware flow. |
| `fusetron-hold-demo-publish/shopify.app.toml` | App proxy/scopes starting point | Add required event subscriptions and production URLs/scopes after validation. |

## Scope deliberately excluded from first launch

- Reserving items for logged-in customer accounts across devices.
- More than one store/merchant.
- Subscription selling plans, complex bundles, and gift-card mixed carts.
- Automatic email/SMS reminders.
- Extending a hold beyond the original 60 minutes.
- Promising that ordinary cart items are held.

Those can be considered only after the single-store, tagged-rare-item flow has passed the launch gates.
