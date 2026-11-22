# Fusetron hold Worker

This is the Cloudflare Worker and D1-backed development-store hold service. It is separate from the existing Shopify admin prototype.

## Before deployment

1. Install dependencies with `npm install`.
2. Create the D1 database with `npx wrangler d1 create fusetron-hold-test`.
3. Copy the returned database ID into `wrangler.jsonc`.
4. Apply the schema with `npx wrangler d1 migrations apply fusetron-hold-test --remote`.
5. Add these Cloudflare Worker secrets:
   - `SHOPIFY_STORE_DOMAIN` — the development store domain, such as `example.myshopify.com`.
   - `SHOPIFY_CLIENT_ID` — the Shopify app client ID.
   - `SHOPIFY_CLIENT_SECRET` — the Shopify app client secret.
   - `SHOPIFY_REFRESH_TOKEN` — the shop's long-lived refresh credential.
6. Set `ALLOWED_ORIGIN` in `wrangler.jsonc` to the actual test storefront origin before deploying.
7. Optionally set `ELIGIBLE_PRODUCT_TAG` in `wrangler.jsonc`. It defaults to `on-hold` and is verified server-side before a reservation is created.

The Worker exchanges the refresh credential for a short-lived Admin API token and refreshes it automatically before expiry. Never put any Shopify credential in this repository or in a browser.

For the production response and prevention plan for an expired Shopify token, see [the authentication runbook](PRODUCTION_AUTH_RUNBOOK.md).

## Local check

Run `npm run typecheck`, then `npm run dev`. `GET /health` should return `{ "ok": true }`.

## Important test limitation

The release endpoint requests that Shopify move the Draft Order's reservation deadline to the present time and records `release_requested`. The scheduled reconciliation marks the record final once the deadline has passed. The first test must confirm Shopify releases the actual inventory as expected before this is shown to customers.

## Reservation retention

Reservation and event records are retained indefinitely for future reporting and audit work. Thirty days after a hold reaches a terminal state (`released`, `expired`, `completed`, or `failed`), the scheduled Worker marks it with `archived_at`. Archiving is only an operational label: it does not delete the hold, its Shopify references, or its `hold_events` history. Active and in-progress holds are never archived.

## Cart-drawer integration

The production storefront routes through Shopify's app proxy, rather than calling the Worker URL directly. The Worker verifies the proxy's Shopify signature with the existing `SHOPIFY_CLIENT_SECRET`, checks that the requested product has the configured `on-hold` tag, and creates the Draft Order reservation.

The theme app extension contains the storefront timer and checkout handoff. For the supplied uploaded theme, apply `../theme-patches/cart-drawer-hold.patch` to an unpublished theme duplicate before activating the **Cart hold service** app embed. The patch supplies stable cart-line attributes and sends an `on-hold:cart-drawer-rendered` event after the theme replaces the drawer HTML.

Run the D1 migration before enabling checkout handoff:

```text
npx wrangler d1 migrations apply <production-database-name> --remote
```

Each shopper session can hold one unit of each distinct eligible variant. The current cart checkout endpoint supports one active rare-item reservation at a time plus the shopper's ordinary cart lines; multiple held items must use their individual invoice checkouts until combined checkout support is added. This must be validated against the store's real discount, shipping, bundle, and subscription configuration before production launch.
