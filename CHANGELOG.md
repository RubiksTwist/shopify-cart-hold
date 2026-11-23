# Changelog

Each version is a Git tag on `main` and matches exactly one deployment of the hold Worker and the theme extension. See [RELEASING.md](RELEASING.md) for how a version is cut and deployed. This file replaces the Shopify app template's changelog. For the template's history, see the upstream template repository.

## Unreleased

- `theme-patches/cart-drawer-hold.patch` is now the exact, `git apply`-able diff that was made to the store's theme (two files), replacing a hand-written description. Nothing is deployed by this change.
- CI now runs the checks this file and `RELEASING.md` rely on: the hold Worker's tests and typecheck, and the storefront cart-hold tests. The Shopify template's workflows (template CI, CLA, JavaScript-branch conversion, issue triage) are removed, and Dependabot now watches `hold-worker/` and GitHub Actions instead of the template app. Nothing is deployed by this change.
- A fresh `npm ci` at the repo root works again. `prisma` and `@prisma/client` go from 6.16.3 to 6.19.3, which `@shopify/shopify-app-session-storage-prisma` 9 requires. This install provides the Shopify CLI used to deploy the theme extension, and CI now checks it. The Shopify template's community files (CODEOWNERS, contributing guide with its CLA, code of conduct, issue template) are removed, and the pull request template matches this repo.

## v1.1.0 — 2026-11-22

Deployed: Worker `fe7fcbd3-31f5-4bbe-983c-d247cd37ce62` (`fusetron-hold-test`), theme extension `fusetron-draft-holds-test-26`.

Fixed:

- **Last copy reserved twice.** Two shoppers pressing Add on the last copy at the same moment could both get a reservation. Shopify reserves one copy on two Draft Orders without complaint. Only one now succeeds. The other sees "Someone else is reserving this record right now. Please try again in a moment."
- **Stuck holds.** A cut-off Add left a hold that never finished. Every later Add claimed the reservation was active, but checkout and release both failed. Such holds are now given up after 1 minute, and the shopper can reserve again.
- **Orphaned Draft Orders.** When an Add failed after Shopify created its Draft Order, the copy stayed reserved until Shopify freed it. The Draft Order is now deleted, by id or by its `on-hold-<hold id>` tag.
- **Paying an expired invoice.** Shopify now reserves the copy 20 minutes past the shopper's 10-minute deadline, so the Worker deletes an expired Draft Order before the copy can go to someone else.
- **Shared Draft Orders.** If an Add on a shopper's shared Draft Order fails or times out, the draft is rebuilt from the holds active at that moment.
- **Hidden error messages.** Shopify's App Proxy replaces any Worker 5xx with its own error page. Errors the shopper must read now use 423.
- **Stale "Sold out" button.** A product page opened while the copy was held stayed "Sold out", or became clickable while still reading "Sold out", after the hold ended. It now restores "Add to cart". An availability answer for a variant the shopper has since switched away from is ignored.

Added: the `verify-fusetron-hold` verification skill (`.claude/skills/`) and the `verification/` test matrix and decision log.

## v1.0.0 — 2026-11-22 (recorded retroactively)

Deployed: Worker `54ff7b15-a76a-4819-abd2-59690779d0cf`, theme extension `fusetron-draft-holds-test-24`.

This is the baseline: the cart-drawer hold as it ran in production before versioning started. Its Worker bundle is byte-identical to what Cloudflare ran. Its storefront scripts are identical to what Shopify served. The CSS differs by one carriage return.
