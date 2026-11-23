# Fusetron 10-minute record hold

A shopper on www.fusetronsound.com can reserve a record tagged `on-hold` for 10 minutes. The reserved copy is held by a Shopify Draft Order, shown in the cart drawer with a countdown, and checked out together with the shopper's ordinary cart lines.

This is a custom app for one store. It is not built to be installed on other stores.

## How it fits together

| Part | Where | What it does |
| --- | --- | --- |
| Theme app extension | `extensions/fusetron-hold/` | The `Cart hold service` app embed. Intercepts Add to cart for `on-hold` products, draws the reserved line and timer in the cart drawer, and hands off to checkout. |
| App Proxy | `/apps/hold-reservation/*` on the storefront | Shopify signs each storefront request and forwards it to the Worker. |
| Hold Worker | `hold-worker/` | Cloudflare Worker `fusetron-hold-test`. Verifies the proxy signature, records holds in D1 `fusetronsound`, and creates, updates and deletes the Draft Orders. A cron runs every 5 minutes to expire holds. |
| Theme patch | `theme-patches/` | The two cart-drawer changes made to the store's theme. See its README. |
| Admin app | `app/` | The Shopify template's React Router admin app. It is not deployed. The app's URL in Shopify points at the Worker, which shows a status page. |

The Shopify app is **Fusetron Draft Holds - Test**, configured by `shopify.app.test.toml`. Pass `--config shopify.app.test.toml` to every Shopify CLI command.

## Tests

```sh
cd hold-worker && npm ci && npm test && npm run typecheck
npm run test:cart-hold   # at the repo root, needs no install
```

CI runs both on every pull request.

## Releasing and verifying

- [RELEASING.md](RELEASING.md) covers versions, deploys and rollbacks. Never deploy from uncommitted or untagged code.
- [CHANGELOG.md](CHANGELOG.md) records what each version changed and what is deployed.
- `verification/cart-test-matrix.md` lists every cart and checkout case and its latest live result.
- The `verify-fusetron-hold` skill in `.claude/skills/` drives the live store to prove a deploy works.

## Known limits

- A shopper can reserve up to 10 distinct records, one copy each.
- The cart drawer total can differ from the checkout total when a discount applies. The drawer's total comes from the native cart, which discounts only the ordinary lines. Checkout discounts the whole order (matrix case O13).
- Shipping amounts, Make Offer, subscriptions and accelerated checkout are untested with a reserved record. See the matrix.
- The storefront script finds cart lines by Dawn and Horizon class names. Other themes need their own integration.

## Background notes

`docs/` holds the September 2026 research and implementation plans. They describe the design as it was planned, not as it runs now. Where they disagree with the code or this README, the code is right.
