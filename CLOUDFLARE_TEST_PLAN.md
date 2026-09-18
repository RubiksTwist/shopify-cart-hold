# Fusetron one-hour holds — Cloudflare free-plan test

## Goal

Prove the customer-facing hold flow without operating a server:

1. a shopper chooses one record;
2. Shopify reserves it for one hour through a Draft Order;
3. the shopper receives Shopify's secure invoice-checkout link; and
4. Fusetron can see and safely reconcile the resulting hold.

This is a **development-store test**, not a production launch. It uses Cloudflare's free Workers and D1 allowances. Before customers rely on it, move the Worker account to the paid plan and complete the production acceptance tests listed below.

## Plain-language architecture

```text
Fusetron product page
        |
        v
Cloudflare Worker  ----->  Shopify Admin API
        |
        v
Cloudflare D1 database
```

- **Worker:** the small on-demand service that receives a hold request. There is no server to leave running.
- **D1:** the managed SQLite-compatible record of each hold. It is the source of truth for our customer-facing state, but Shopify remains the source of truth for inventory and payment.
- **Shopify Draft Order:** performs the actual inventory reservation and hosts the buyer's invoice checkout.

## Scope for the test

### Include

- One shop and tracked, single-quantity record variants.
- A 60-minute Draft Order reservation.
- Creating, reading, and releasing a hold.
- A scheduled reconciliation pass to identify expired, cancelled, or completed holds.
- A minimal staff-only view or endpoint to inspect recent holds.

### Exclude until the test passes

- The store's regular cart checkout.
- Multi-record holds and quantity greater than one.
- Customer accounts and email notifications.
- A promise of a hold surviving every possible Shopify, browser, or network failure.

## Data to store in D1

Create one `holds` table, with indexed fields for the shopper token and expiry time.

| Field | Purpose |
| --- | --- |
| `id` | Our opaque hold ID, returned to the storefront. |
| `shop_domain` | The Shopify store that owns the hold. |
| `variant_id` | The Shopify variant being reserved. |
| `draft_order_id` | The Draft Order created in Shopify. |
| `invoice_url` | Shopify's secure invoice checkout link. |
| `customer_token_hash` | Hash of a short-lived browser token; never store the raw token. |
| `status` | `active`, `released`, `expired`, `completed`, or `failed`. |
| `created_at`, `expires_at`, `released_at`, `completed_at` | Audit and lifecycle timestamps. |
| `last_reconciled_at`, `last_error` | Recovery and support information. |

Do not store card data or Shopify Admin access tokens in D1. Keep API credentials in Cloudflare secrets.

## Worker endpoints

All endpoints must validate the storefront request and enforce a per-browser limit on active holds.

| Endpoint | What it does |
| --- | --- |
| `POST /holds` | Validates the requested variant, creates the Shopify Draft Order with a 60-minute expiry, saves the hold, and returns its ID, expiry time, and invoice URL. |
| `GET /holds/:id` | Returns the current status and expiry for the original shopper only. |
| `POST /holds/:id/release` | Cancels/releases the Draft Order when possible, marks the hold released, and returns the final status. |
| `POST /internal/reconcile` | Staff/scheduled endpoint that compares active holds with Shopify and updates stale records. |

The Worker must never accept an arbitrary Draft Order ID from the browser as authority to modify it. The ID and shopper token must match the D1 record.

## Hold lifecycle

```text
requested → active → completed
                 ├→ released
                 ├→ expired
                 └→ failed
```

1. The Worker first checks that the variant is eligible and the browser does not already have an active hold.
2. It requests a Draft Order with `reserveInventoryUntil` set to one hour from the server's current time.
3. If Shopify succeeds, the Worker writes the `active` D1 record before returning a result to the browser.
4. The product page displays the expiry returned by the Worker—not a browser-only timer—and sends the shopper to Shopify's invoice checkout.
5. A shopper can release early. The Worker updates Shopify first, then D1.
6. Shopify's own reservation expiry remains the inventory safeguard if the Worker is unavailable.
7. Reconciliation and Shopify order events mark the database record completed, expired, released, or failed.

## Build phases

### Phase 0 — prepare the test environment

- Keep the current Shopify app and development store as the Admin API integration used for the test.
- Confirm the shop's app permissions include products, inventory, and Draft Orders access.
- Create a separate Cloudflare test account/project and a D1 database named for the test environment.
- Add only development-store credentials as Cloudflare secrets.
- Choose a test product with tracked inventory and a known quantity.

**Success check:** the Worker health endpoint responds over HTTPS and can read the selected test product through Shopify.

### Phase 1 — build the worker and D1 ledger

- Create the D1 schema and indexes.
- Build the `POST /holds`, `GET /holds/:id`, and release endpoints.
- Use the existing successful Draft Order mutation as the reference behavior.
- Record an immutable event/log entry for every state change.
- Add a development-only CORS allowlist for the test storefront domain.

**Success check:** one request creates Draft Order inventory evidence equivalent to the existing prototype and saves one matching D1 row.

### Phase 2 — connect the storefront demo

- Replace the mock `startHold` behavior with a call to `POST /holds`.
- Render the returned expiry time and show Shopify's real invoice URL as the checkout action.
- On page reload, use the held ID and shopper token to restore the real status.
- Make release call the Worker endpoint, not just reset the page timer.
- Display clear messages for unavailable inventory, expiry, and temporary service errors.

**Success check:** the visible demo behaves correctly after a page reload and does not create duplicate holds after a double-click or network retry.

### Phase 3 — recovery and reconciliation

- Add a Cloudflare Cron Trigger that runs the reconciliation endpoint on a modest schedule during the test (for example, every 15 minutes).
- Query active holds that have passed their expiry and confirm Shopify's Draft Order state/inventory result.
- Add signed Shopify webhooks for order completion and app uninstallation if supported by the test app configuration.
- Make all webhook and reconciliation work idempotent: receiving the same event twice must be harmless.

**Success check:** an expired, released, and paid hold each reach the right final D1 state without manual database edits.

### Phase 4 — acceptance test and decision

Run the cases below with the last available copy of a test record:

1. One shopper creates a hold; Shopify available inventory decreases and the invoice link opens.
2. A second shopper cannot obtain that last copy.
3. The first shopper releases; inventory becomes available and the second shopper can hold it.
4. The first shopper allows the hold to expire; inventory becomes available again.
5. The first shopper completes payment; the hold is marked completed and does not get released.
6. Refresh, duplicate click, and a repeated request do not create duplicate Draft Orders.
7. Turn off the browser and wait for expiry; Shopify still releases inventory.
8. Force a Worker error after Shopify creates a Draft Order; reconciliation finds and reports the discrepancy.

**Decision gate:** only proceed to real customer testing once the expiry-release behavior and the last-copy race have both been demonstrated in the target Shopify configuration.

## Free-plan guardrails

- The free plan is ample for a small test, but daily Worker and D1 limits can temporarily block the service if exceeded.
- Limit each browser to one active hold and rate-limit hold creation to prevent accidental or abusive requests.
- Keep the Cron Trigger infrequent enough for the test; Shopify's own Draft Order expiry is the actual inventory timer.
- Set Cloudflare dashboard alerts for Worker errors and D1 usage.
- Export the D1 test data before major schema changes.

## Before a customer launch

1. Upgrade Workers to the paid plan (currently a $5 monthly minimum) for production headroom.
2. Use separate Cloudflare and Shopify production configurations/secrets; never reuse development credentials.
3. Add monitoring, an alert route, and an explicit staff recovery procedure.
4. Retain hold audit records for an agreed period, then purge them on a schedule.
5. Update the storefront wording so it accurately states that checkout is a Shopify invoice flow.
6. Document the support playbook: find a hold, resend/open invoice, release a hold, and diagnose a Shopify error.

## Why this is a good test path

The Worker and D1 design removes the need for an always-on server while retaining a durable record of the customer-facing hold. It also keeps the test close to the intended production architecture: upgrading from Cloudflare's free plan to paid does not require moving the code or database.

## Recorded production UX decision — cart drawer holds

The storefront hold belongs in the Shopify cart drawer, not on individual product pages. The cart already supplies the exact variant IDs, quantities, and titles, so the hold service must not infer a product from the page URL.

The intended flow is: a shopper adds one or more items normally; the cart drawer reads Shopify's current cart; the shopper starts one cart-level hold; the Worker creates one Draft Order containing all current cart line items; and the drawer shows the resulting countdown, held items, checkout link, and release action. A cart change invalidates or releases the prior hold before a replacement hold is made.

This changes the later production data model from one `variant_id` per hold to a `holds` record plus related `hold_items` rows. The current single-variant Worker remains appropriate for the development demo only.
