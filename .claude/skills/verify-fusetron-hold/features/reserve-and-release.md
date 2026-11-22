# Reserve and release

A shopper clicks **Add to cart** on a tagged record and gets it reserved for 10 minutes. The cart drawer opens with a reserved line, a live countdown, and **Release reservation**. Releasing gives the unit back to other shoppers.

## Sub-features

- `hold-create` turns the add click into `POST /holds` and creates a Draft Order that reserves the unit.
- `hold-drawer` shows the reserved line in the drawer with `Reserved for MM:SS minutes`, without adding the item to Shopify's native cart.
- `hold-restore` returns the active hold from `GET /holds/current` for this browser's `on-hold:session`.
- `hold-release` uses the drawer button to release the hold, remove the line, and make availability true again.

## How to get to it (user POV)

- Product page **Add to cart** on a tagged record (R or R2).
- **Release reservation** in the cart drawer or on `/cart`.
- **Remove** (trash icon) on a reserved native cart line. This path reloads the page and is not scripted yet.

## Driving it with drive.mjs (Playwright)

Preconditions:

- The user approved live holds for this task.
- `doctor.mjs` passes and lists no live hold on the fixture variant.
- Wrangler is logged in, or you pass `--no-wrangler` and report the missing D1 evidence.

- **Run.** Run `node $S/drive.mjs reserve-release --live-hold` (or `--fixture R2`). It exits 0.
- **Precondition.** Proxy availability for the fixture is true. Otherwise the run stops before touching anything.
- **Reserve.** It clicks `form[data-type="add-to-cart-form"] button[name="add"]`. `POST /apps/hold-reservation/holds` returns 201 (200 when the session already held it) with `hold.status: "active"` and `expiresAt` 8 to 10.5 minutes ahead.
- **Drawer.** `cart-drawer .on-hold-virtual-line` is visible and contains `Reserved for MM:SS minutes` and `Release reservation`. `localStorage["on-hold:session"]` is set. `/cart.js` does not contain the fixture variant.
- **Server state.** `GET /holds/current` lists the hold. The D1 row is `active` with a `draft_order_name`. Second-shopper availability is recorded.
- **Release.** It clicks `[data-on-hold-release="<id>"]`. `POST /holds/<id>/release` returns 200, and the line detaches.
- **After.** `/holds/current` no longer lists it. The D1 row is `released` or `release_requested`, and availability is true again.
- **Proof.** Read `summary.json`, `01-before-add.png`, `02-drawer-reserved.png`, `03-drawer-released.png`, `network.jsonl`, and `hold.json`.

## Gotchas

- The reserved item is deliberately absent from `/cart.js`. Do not "fix" a test by expecting it there.
- One hold per session per variant. A second click returns the same hold with `alreadyHeld`, which is not a new reservation.
- Second-shopper availability is false only when stock is 1. Treat it as a recorded value, not an assertion.
- If the run dies mid-way, run `node $S/drive.mjs release --run <run dir>`. The hold otherwise lingers up to 10 minutes and blocks real shoppers.
- Each run creates and deletes a real Draft Order (`#D…`) that is visible in Shopify admin.
