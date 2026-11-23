# Hold service guards

The hold service answers storefront calls only when Shopify's App Proxy signed them. It refuses forged webhooks and foreign origins, and it keeps its demo and test endpoints off in production. A shopper never sees this directly, but it is what stops another site or person from reserving or releasing their records.

## Sub-features

- `guard-health` makes `GET /health` return `{"ok":true}` and makes `/` show the status page, not the demo page.
- `guard-proxy` refuses unproxied and forged-signature calls to `/availability` and `/holds` with 401.
- `guard-demo` makes `/demo/*` return 404 while `ALLOW_DEMO_ROUTES` is unset.
- `guard-webhook` refuses a bad `x-shopify-hmac-sha256` with 401.
- `guard-origin` refuses an `Origin` outside `ALLOWED_ORIGIN` with 403.

## How to get to it (user POV)

- Requests to the deployed Worker `https://fusetron-hold-test.orders-84e.workers.dev`.
- Requests to a local Worker from `local-worker.mjs start`.

## Driving it with drive.mjs (Playwright)

Preconditions:

- For local runs, `node $S/local-worker.mjs start` printed `READY`.

- **Deployed.** Run `node $S/drive.mjs service-guards`. All eight checks pass.
- **Local.** Run `node $S/drive.mjs service-guards --base http://127.0.0.1:8791`. All eight checks pass.
- **Proof.** Read `summary.json` with each status code and error body.

## Gotchas

- The local Worker has no `SHOPIFY_CLIENT_SECRET`, so every signature check fails closed. A local pass proves routing and refusal, not that a valid signature is accepted. The doctor's 200 from live proxy availability proves acceptance.
- Wrangler `vars` set `ALLOWED_ORIGIN` for both targets. A changed origin list needs a deploy before the deployed run reflects it.
- Never set `ALLOW_DEMO_ROUTES=true` on the deployed Worker to test something. It opens unauthenticated hold endpoints.
