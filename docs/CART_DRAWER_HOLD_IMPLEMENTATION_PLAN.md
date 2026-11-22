# Cart drawer hold integration — implementation plan

## Goal

Add a real 60-minute reservation experience to the store’s existing Shopify cart drawer without replacing the drawer or changing the visual Add to cart button.

Only products tagged `on-hold` participate. A shopper adds one of those items normally, Shopify reserves its inventory through a Draft Order, and the existing drawer shows a timer below that item while the shopper continues browsing. Ordinary cart lines retain their ordinary Shopify behavior.

## Confirmed theme integration points

| Need | Existing target | Use |
| --- | --- | --- |
| Cart-line container | `#CartDrawer-Item-<number>` / `.cart-item` | Find the correct line and mount the reservation panel. |
| Variant ID | `[data-quantity-variant-id]` | Map a drawer line to a Shopify variant. |
| Cart line removal | `<cart-remove-button data-index>` | Release a hold before/with removal of the held line. |
| Quantity widget | `<quantity-input>` | Enforce one unit on reserved rare items. |
| Checkout | `#CartDrawer-Checkout` | Use protected Draft Order checkout only for an active hold. |
| Drawer redraw | `CartDrawer.renderContents(parsedState)` | Restore the panel and checkout guard after each cart refresh. |

Relevant source files supplied by the owner:

- `C:\Users\Home\Downloads\cart-drawer (1).liquid`
- `C:\Users\Home\Downloads\cart-drawer.js`

## Customer experience

```text
Customer clicks existing Add to cart on an on-hold item
  → button briefly says “Reserving this item…”
  → reservation service creates a 60-minute Shopify Draft Order hold
  → item is added to the normal Shopify cart
  → existing cart drawer opens
  → item shows “Reserved for you · 59:42 remaining”
  → customer adds/removes ordinary products normally
  → customer clicks Checkout
  → service adds the ordinary cart lines to the Draft Order
  → browser opens Shopify’s secure Draft Order checkout
```

The drawer panel, inserted below a held item’s product/variant details, is:

```text
Reserved for you
59:42 remaining
This item is protected while you keep shopping.
Release reservation
```

## Phase 0 — protect the live theme

1. In Shopify Admin, duplicate the active `Generated Data Theme 1.0.0` theme.
2. Name the copy `On Hold — staging` and leave it unpublished.
3. Download/pull the copy into version control before editing.
4. Record its theme ID, date, and rollback theme ID.
5. Apply all changes to the staging theme first; never test the first reservation implementation on the live theme.

Success condition: the active storefront remains unchanged and the staging theme has its own preview URL.

## Phase 1 — introduce stable cart-line identity

### File

`snippets/cart-drawer.liquid` (the supplied `cart-drawer (1).liquid`)

### Change

On the `<tr>` inside `{% for item in cart.items %}`, retain the existing ID/class and add durable identifiers:

```liquid
<tr
  id="CartDrawer-Item-{{ item.index | plus: 1 }}"
  class="cart-item"
  data-cart-line-key="{{ item.key }}"
  data-variant-id="{{ item.variant.id }}"
  role="row"
>
```

### Why

`item.index` changes when cart items are added, removed, or re-ordered. `item.key` identifies the cart line, while `item.variant.id` identifies the Shopify product variant. The reservation script needs those values every time Shopify redraws the drawer.

### Test

1. Add several ordinary products.
2. Remove the middle line.
3. Change a quantity.
4. Confirm all remaining lines still have the correct key and variant attributes after each drawer refresh.

## Phase 2 — add a reservation-panel mount point

### File

`snippets/cart-drawer.liquid`

### Change

Inside `.cart-item__details`, place this empty host after the discount list and before the closing `</td>`:

```liquid
<div
  class="on-hold-panel-host"
  data-cart-line-key="{{ item.key }}"
  data-variant-id="{{ item.variant.id }}"
></div>
```

The host remains empty for ordinary lines. The storefront hold script supplies content only for a currently reserved item.

### Why this location

- It is visually connected to the product title, variant, and price.
- It does not interfere with existing price/quantity/remove semantics.
- It exists again automatically whenever Shopify re-renders the drawer section.

### CSS requirements

Add app-owned CSS through the theme app embed—not inline theme CSS—for a compact, responsive panel:

- subtle border/background with store-compatible colors;
- `font-variant-numeric: tabular-nums` for stable timer width;
- visible keyboard focus for Release;
- `aria-live="polite"` for lifecycle messages only, not each timer tick;
- mobile-safe wrapping and spacing.

## Phase 3 — announce every drawer redraw

### File

`assets/cart-drawer.js` (the supplied `cart-drawer.js`)

### Change

In `CartDrawer.renderContents(parsedState)`, dispatch a browser event immediately after all section HTML has been replaced:

```js
document.dispatchEvent(new CustomEvent('on-hold:cart-drawer-rendered', {
  detail: { productId: parsedState.id }
}));
```

Place it after the `getSectionsToRender().forEach(...)` block and before the existing timeout that rebinds the overlay/opening behavior.

### Contract

The theme says only: “The drawer markup was replaced.” It does not contain hold business logic.

The app-embed hold module listens for `on-hold:cart-drawer-rendered`, fetches/reads active hold state, and mounts its UI into the fresh hosts.

### Why use an explicit event

The theme already knows exactly when it has replaced DOM. This is clearer and more robust than watching the entire drawer with a `MutationObserver`.

### Test

Trigger each existing drawer refresh path:

- product add;
- cart item removal;
- quantity increase/decrease;
- drawer open after page refresh.

Confirm one event per complete drawer redraw and no duplicate panel after repeated events.

## Phase 4 — build the storefront hold module

### Delivery form

Add an app embed block to the existing Shopify app extension. It loads one JavaScript module and stylesheet through Shopify’s CDN. The merchant activates it for the staging theme from Theme Settings → App embeds.

### Responsibilities

The module must:

1. Detect whether the current product/selected variant is eligible.
2. Intercept only the existing Add to cart submission for eligible variants.
3. Call the hold service through the configured Shopify app proxy.
4. After success, use Shopify’s native locale-aware cart add action and allow the existing drawer flow to render/open.
5. Persist only opaque session/hold identifiers needed to restore state; no Admin credentials or invoice URL should be stored in browser storage.
6. On `on-hold:cart-drawer-rendered`, locate every `.on-hold-panel-host` and render panel(s) only for active held lines.
7. Update the countdown locally from the server-provided expiry timestamp.
8. Re-check the authoritative hold state on page load, drawer open, bfcache restore, connectivity return, and before checkout.

### Eligible add sequence

```text
submit on-hold product form
  → prevent normal form submit for this item only
  → read selected variant + quantity
  → disable existing button / show progress
  → POST /apps/hold-reservation/holds
  → if active hold returned: POST Shopify cart/add.js
  → allow normal drawer rendering
  → render hold panel after drawer redraw event
```

If reservation fails, do not add the item to cart. Restore the original button and display a clear unavailable/retry error.

Ordinary products never take this route and do not wait for the hold service.

## Phase 5 — Worker API and reservation contract

### Create hold

`POST /apps/hold-reservation/holds`

Input: selected variant ID, requested quantity (initially must equal 1), idempotency key, opaque session value.

Worker requirements:

- verify Shopify app-proxy authenticity;
- verify the product has the configured `on-hold` tag server-side;
- verify availability and tracked inventory;
- create Draft Order with `reserveInventoryUntil = server now + 60 minutes`;
- persist hold, item, expiry, Draft Order ID, and hashed browser session;
- return opaque hold ID, expiry, held variant ID, and state;
- never return Admin credentials.

### Read current hold

`GET /apps/hold-reservation/holds/current`

Returns only the requesting browser’s active hold(s) and their expiry/state. Used to restore panels after page or drawer refresh.

### Release hold

`POST /apps/hold-reservation/holds/:id/release`

Verifies ownership, releases/updates the matching Draft Order using the tested release mechanism, records result, and returns final status.

### Checkout handoff

`POST /apps/hold-reservation/holds/:id/checkout`

Input: current Ajax-cart line list. The Worker validates the held variant remains present, constructs the complete intended Draft Order lines (held rare line plus ordinary lines), preserves the original hold expiry, updates the Draft Order, and returns a current secure checkout URL.

## Phase 6 — render the timer panel

### Data mapping

On every drawer render:

1. Read active holds from in-memory state or `GET /holds/current`.
2. Match `hold_item.variantId` and, where available, line key to `[data-variant-id]` / `[data-cart-line-key]`.
3. Find that line’s `.on-hold-panel-host`.
4. Render one panel; clear hosts that no longer match an active hold.

### Countdown behaviour

- Calculate remaining time from `expiresAt` returned by Worker, never a fresh arbitrary 60 minutes.
- Update visible digits once per second locally.
- Do not make network calls every second.
- At zero, disable the panel’s protected-state messaging, call authoritative refresh, and remove/mark the expired cart line according to the resolved server state.
- If the app cannot verify status at expiry, say that reservation status is being confirmed; do not falsely assure the shopper it remains protected.

### Panel actions

- **Release reservation:** ask for confirmation only if product/owner preference requires it; call release endpoint, then remove the cart line with normal Shopify cart-change behavior after release succeeds.
- **Rare-item quantity:** prevent plus/increment actions and enforce a quantity of one. Explain `Rare items can be reserved one at a time.`
- **Normal quantity/remove:** unchanged.

## Phase 7 — connect removal to release

### Rare line removal

When a `cart-remove-button` is activated for an active held line:

1. Temporarily disable that control.
2. Call release endpoint.
3. If release succeeds, invoke/allow the theme’s normal remove workflow.
4. Let the normal drawer redraw event clear the panel.
5. If release fails, keep the cart line and show a retry message; do not silently detach the Shopify cart item from its active reservation.

### Cart synchronization safeguard

After any cart refresh, compare active hold items to actual cart lines:

- held line still exists: keep the hold;
- held line absent after a browser/theme/cart change: request release;
- held line quantity differs: block checkout until reconciled and show an actionable message;
- cart is empty: release any hold owned by this browser.

## Phase 8 — guard checkout

### Normal cart

If no active hold applies to the current cart, leave `#CartDrawer-Checkout` entirely untouched.

### Cart with active hold

Add a click/submit listener that runs before the form’s ordinary submit:

1. Prevent default checkout submission.
2. Disable `#CartDrawer-Checkout`; show `Preparing secure checkout…`.
3. Fetch current cart JSON using Shopify’s locale-aware cart endpoint.
4. Call Worker checkout endpoint with the current lines and hold ID.
5. If Worker returns valid Draft Order checkout URL, navigate the browser there.
6. On failure, re-enable the button, retain the cart/drawer state, and show a retryable message.

Do not modify the button’s normal behavior at any other time.

## Phase 9 — reconciliation and failure recovery

### Required backend behaviour

- Shopify reservation expiry is the inventory protection; Worker cron reconciles records after expiry rather than assuming an outcome.
- Reconcile holds left in `creating`, `release_requested`, and `checkout_started` states.
- Add signed Shopify webhook handling for relevant order and Draft Order lifecycle events.
- Treat all retries/webhook deliveries as idempotent.
- Never release inventory after an order is confirmed/committed.

### Essential injected-failure test

Force/imitate a Worker failure after Shopify creates the Draft Order but before browser response. Reconciliation must find the Draft Order using the internal hold identifier and prevent a duplicate reservation.

## Phase 10 — testing checklist

### Theme/drawer tests

- Ordinary Add to cart is unchanged.
- Tagged Add to cart creates exactly one reservation and opens the existing drawer.
- Timer appears once under the right rare line.
- Timer persists through ordinary-item add/remove and quantity changes.
- Timer restores after page refresh, reopening drawer, and back/forward navigation.
- Remove rare line releases reservation then removes line.
- Attempted rare quantity increase is blocked/explained.
- Mobile layout, keyboard navigation, and screen-reader messages work.

### Inventory/checkout tests

- Second browser cannot reserve the final available rare item.
- A shopper can hold rare item, add ordinary items, then see one correct Draft Order checkout.
- Draft Order contains every intended line exactly once, at correct prices.
- Normal-only cart reaches normal Shopify checkout.
- Expiry with browser closed makes inventory available again.
- Expiry in an open drawer cleans up only the rare item.
- Double-click/network retry does not duplicate Draft Orders.
- Worker failure, webhook retry, and manual staff intervention reconcile correctly.

## Release procedure

1. Run Theme Check/build checks and code review.
2. Deploy Worker/app version to staging configuration with staging secrets/database.
3. Install app on the staging store or production store’s unpublished staging theme as appropriate.
4. Activate the app embed only for the staging theme.
5. Complete every acceptance test, including last-copy and expiry tests.
6. Create a production Worker deployment with separate production secrets, database, monitoring, and app proxy configuration.
7. Publish the already-tested staging theme during a quiet period.
8. Keep the old published theme available as immediate rollback.
9. Monitor first production holds, failures, releases, and checkout conversions.

## Definition of done

The feature is complete only when a shopper can reserve a tagged rare item for 60 minutes, keep browsing ordinary products, see accurate hold status in the existing drawer after every cart redraw, and complete one secure Shopify checkout containing the rare and ordinary items—without changing normal-cart behavior or leaking inventory/credentials.
