# Shopify Admin authentication runbook

This runbook covers the Worker credential used for server-to-server calls to the Shopify Admin API. It applies to inventory reads and every Draft Order operation.

## What happened in the development demo

On 2026-09-18, the demo returned this response from `GET /demo/inventory`:

```json
{
  "error": "Unable to load demo inventory: Shopify returned HTTP 401"
}
```

The Worker was healthy. Shopify rejected its Admin API access token because that token had expired at `2026-09-18T03:18:51Z`. The associated refresh token was still valid until `2026-12-17T03:18:51Z`.

The immediate cause was architectural: the Worker held one static `SHOPIFY_ADMIN_ACCESS_TOKEN` secret and had no token-refresh routine. A valid Worker deployment can therefore stop serving Shopify data when that token expires.

## Customer impact

- Inventory cannot be loaded, so the demo cannot safely offer a new hold.
- Create, release, expiry, and checkout-completion operations that call Shopify can fail.
- Existing Shopify Draft Order reservations continue to follow Shopify's own reservation rules; do not manually change inventory just because the Worker reports an authentication error.

## Detection and triage

Alert on a non-zero count of Worker responses containing `Shopify returned HTTP 401`, and separately alert on elevated `5xx` responses from the Worker.

When the alert fires:

1. Call the Worker health endpoint. A healthy response means this is likely an upstream credential problem rather than a Worker outage.
2. Call the inventory endpoint and record the status and request ID. A `502` whose body contains `Shopify returned HTTP 401` identifies the Admin token failure.
3. Check the stored token expiry metadata in the credential service. Never print tokens in logs, browser tools, tickets, or source control.
4. Check whether the app was uninstalled, its scopes changed, or its credentials were rotated. Any of these can invalidate a token and require reauthorization rather than a refresh.

## Immediate recovery

Use a secure operator environment to confirm the app's refresh credential is still valid. The current Worker keeps the client ID, client secret, and refresh credential as Cloudflare secrets and obtains an Admin API token at runtime; deploy the current Worker version after restoring those secrets. The legacy `SHOPIFY_ADMIN_ACCESS_TOKEN` secret can restore an older Worker during an incident, but is not the production credential strategy.

If the refresh credential is expired, revoked, or the app was uninstalled, reinstall or reauthorize the app with the required scopes instead. Replace the affected production secrets only; never copy credentials from development.

After recovery:

1. Confirm `GET /demo/inventory` returns `200` and the expected product counts.
2. Create and release one test hold in the production-safe test product or staging store.
3. Confirm no 401s appear in Worker logs for at least one scheduled monitoring interval.
4. Record the incident time, cause, whether a refresh or reauthorization was needed, and the new expiry metadata—never credential values.

## Production design requirement

Do not operate production with a static access token alone. Add a server-side token manager before launch:

- Keep the refresh credential and Shopify client secret in Cloudflare secrets or an equivalent secret manager, never in D1, browser storage, logs, or Git.
- Keep only encrypted token metadata and the access-token expiry in a server-side store with restricted access.
- Refresh shortly before expiry and, once only, retry an Admin API call that receives 401 after refreshing.
- Use a per-shop lock so concurrent Worker requests do not refresh the same credential multiple times.
- If refresh fails, stop creating new holds and return a clear, non-sensitive temporary-unavailable response. Preserve existing Shopify reservations for reconciliation.
- Send an alert that includes the shop, operation category, HTTP status, and request ID, but excludes credentials and invoice URLs.
- Test normal refresh, expired refresh credential, revoked app access, changed scopes, and two concurrent requests near expiry in a staging store.

The current demo uses one shop. A multi-merchant production service must isolate credentials, token metadata, locks, and alerts by shop domain.

## Ownership and review

Assign an on-call owner for Shopify app authorization. Review token expiry and refresh failures weekly during launch, and rehearse this runbook before accepting customer reservations.
