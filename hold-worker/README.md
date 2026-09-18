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

The Worker exchanges the refresh credential for a short-lived Admin API token and refreshes it automatically before expiry. Never put any Shopify credential in this repository or in a browser.

For the production response and prevention plan for an expired Shopify token, see [the authentication runbook](PRODUCTION_AUTH_RUNBOOK.md).

## Local check

Run `npm run typecheck`, then `npm run dev`. `GET /health` should return `{ "ok": true }`.

## Important test limitation

The release endpoint requests that Shopify move the Draft Order's reservation deadline to the present time and records `release_requested`. The scheduled reconciliation marks the record final once the deadline has passed. The first test must confirm Shopify releases the actual inventory as expected before this is shown to customers.
