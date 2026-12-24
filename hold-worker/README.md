# Fusetron hold Worker

The Cloudflare Worker `fusetron-hold-test` behind the 10-minute record hold. It answers the storefront through Shopify's App Proxy, keeps hold records in the D1 database `fusetronsound`, and reserves stock with Shopify Draft Orders.

## Configuration

`wrangler.jsonc` sets these as plain variables:

- `SHOPIFY_STORE_DOMAIN` is the one store the Worker serves. Proxy requests from any other shop are rejected.
- `SHOPIFY_CLIENT_ID` is the client ID of the Shopify app in `../shopify.app.test.toml`.
- `ALLOWED_ORIGIN` lists the storefront origins whose browser requests the Worker accepts. A request with any other `Origin` header gets 403.
- `ELIGIBLE_PRODUCT_TAG` is the product tag that makes a record reservable. It defaults to `on-hold`.
- `SHOPIFY_API_VERSION` is the Admin API version.

One Cloudflare secret is required:

- `SHOPIFY_CLIENT_SECRET` is the app's client secret. It verifies App Proxy and webhook signatures and gets Admin API tokens.

`ALLOW_DEMO_ROUTES=true` turns on the `/test` and `/demo/*` pages. Leave it unset in production.

Never put a Shopify credential in this repository or in a browser.

## Admin API token

The Worker gets an Admin API token from Shopify with the client credentials grant (`client_id` and `client_secret`). It keeps the token in memory, gets a new one a minute before it expires, and retries a call once after a 401 with a fresh token. A request waits up to 2 seconds for a token another request is fetching, then fetches its own. Nothing about the token is stored in D1. See [the authentication runbook](PRODUCTION_AUTH_RUNBOOK.md) for what to do when Shopify rejects it.

## Holds

- A hold lasts 10 minutes. A shopper can hold up to 10 distinct records, one copy each.
- All of one shopper's holds share one Draft Order. Requests that change it take turns through a per-shopper lock in D1.
- Checkout sends every active hold plus the shopper's ordinary cart lines to that Draft Order and returns its invoice URL. It answers 409 and names any ordinary item Shopify has too few copies of. Copies the shopper's own unpaid Draft Orders reserve count as theirs. Checkouts across all shoppers take turns from that stock read to the Draft Order write, so two can't both get the last copy.
- Reserving or releasing a record rewrites the Draft Order from its held records plus the ordinary items an earlier Checkout put there.
- `GET /holds/:id` also returns `checkout`: `open`, `closed`, or `paid` with the order's items. The storefront uses it to take only bought items out of the cart.
- Releasing a hold removes its line from the Draft Order, or deletes the Draft Order when it was the last line.
- Shopify reserves the copy until 30 minutes past the shopper's deadline. The cron runs every 5 minutes and deletes an expired Draft Order before Shopify would free the copy. A Draft Order whose checkout has started gets 10 extra minutes.

`CHANGELOG.md` at the repo root explains why each of these rules exists.

## Admin activity page

Opened from the Shopify admin, the app shows the Worker's reservation activity page (`src/admin.ts`). It lists the records held now and the newest 200 events, and only for a launch whose `hmac` Shopify signed. `GET /admin/activity` refreshes it with a token that lasts 8 hours.

## Record retention

Hold and event records are kept indefinitely. Thirty days after a hold ends (`released`, `expired`, `completed` or `failed`), the cron marks it with `archived_at`. Archiving deletes nothing. Active and in-progress holds are never archived.

## Local checks

```sh
npm ci
npm test
npm run typecheck
npm run dev   # GET /health returns { "ok": true }
```

The local Worker has no Shopify secret, so it can check routing and guards but cannot create holds.

## Migrations and deploys

Apply D1 migrations before the Worker that needs them:

```sh
npx wrangler d1 migrations apply fusetronsound --remote
```

Deploy only by following [RELEASING.md](../RELEASING.md).
