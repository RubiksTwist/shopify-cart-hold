# Shopify Admin authentication runbook

The Worker calls the Shopify Admin API for eligibility checks and every Draft Order change. This runbook covers what to do when Shopify rejects its token.

## How the Worker gets a token

The Worker uses the client credentials grant. It posts `SHOPIFY_CLIENT_ID` and the `SHOPIFY_CLIENT_SECRET` secret to `https://<SHOPIFY_STORE_DOMAIN>/admin/oauth/access_token` and gets a short-lived token back. It keeps the token in memory, gets a new one a minute before it expires, and retries a call once with a fresh token after a 401. No token or refresh credential is stored anywhere.

So a token that simply expires fixes itself. A lasting 401 means the client credentials themselves no longer work.

## Symptoms

- Adds fail and the storefront shows an error instead of a reservation.
- Worker logs show `Shopify organization token request failed` or `Shopify returned HTTP 401`.
- `GET /health` still returns `{ "ok": true }`, because it does not call Shopify.

Existing Draft Orders keep their stock reserved until Shopify's own deadline. Do not change inventory by hand because the Worker reports an authentication error.

## Triage

1. Run `doctor.mjs` from the `verify-fusetron-hold` skill. It shows whether live holds or session locks are stuck.
2. Read the Worker logs (`npx wrangler tail` in `hold-worker/`) and note the exact error.
3. Check whether the app was uninstalled from the store, its scopes changed, or its client secret was rotated in the Shopify Dev Dashboard. Each of these breaks the grant until fixed.

## Recovery

- **Client secret rotated:** set the new one with `npx wrangler secret put SHOPIFY_CLIENT_SECRET` in `hold-worker/`. The next request gets a new token. No redeploy is needed.
- **App uninstalled or scopes changed:** reinstall the app on the store, or approve the new scopes.

Never print the secret or a token in logs, tickets, browser tools or Git.

After recovery, add one `on-hold` record to an incognito cart on the storefront, confirm the reservation appears, then release it. Run `doctor.mjs` again to confirm no live holds are left.

## History

On 2026-09-18 the development demo returned `Shopify returned HTTP 401` from `GET /demo/inventory`. The Worker then held one static `SHOPIFY_ADMIN_ACCESS_TOKEN` secret with no way to renew it, and the token had expired. The Worker has since moved to the client credentials grant above, which renews tokens itself.

The live Worker still has a `SHOPIFY_REFRESH_TOKEN` secret from an intermediate design. The current code does not read it.
