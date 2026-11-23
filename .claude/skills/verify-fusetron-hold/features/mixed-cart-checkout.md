# Mixed cart checkout handoff

A shopper with a reserved record and an ordinary record in the cart sees both lines in the drawer, counted once, and clicks **Check out**. The hold service puts both items into the reserving Draft Order and sends the shopper to Shopify checkout on the first click.

## Sub-features

- `mixed-drawer` shows the native line for N and the virtual line for R, with a total of $48.00.
- `mixed-prepare` makes `POST /holds/<id>/checkout` return `checkoutUrl` for the current cart contents.
- `mixed-first-nav` makes the first navigation reach checkout, not "This invoice is not available yet" (O09).
- `mixed-cart-page` shows the reservation on `/cart` with a working **Release reservation**.

## How to get to it (user POV)

- Add an ordinary record, then reserve a tagged one. The order can also be reversed (C04).
- **Check out** in the cart drawer (`#CartDrawer-Checkout`).
- **Check out** on the `/cart` page (`#checkout`), or **Continue to secure checkout** when the theme shows its fallback. These paths are not scripted yet.

## Driving it with drive.mjs (Playwright)

Preconditions:

- The user approved live holds for this task. Payment is never made.
- `doctor.mjs` passes. R is reservable and N is in stock.

- **Run.** Run `node $S/drive.mjs mixed-checkout --live-hold`. It exits 0.
- **Ordinary add.** On N's page it clicks the add button. `POST /cart/add` returns 200.
- **Reserve.** On R's page it clicks the add button. `POST /holds` returns 201 (new) or 200 (already held) with `active`, and the drawer shows a reserved line.
- **Drawer.** The `cart-drawer` text contains `JLIAT` and `INSTANT`. `.totals__total-value` contains `48.00`.
- **Checkout.** It clicks `#CartDrawer-Checkout`. `POST /holds/<id>/checkout` returns 200 with `checkoutUrl`. The page leaves `/products/`, has no "not available yet" text, and lists both titles.
- **Release.** It opens `/cart`, then `[data-on-hold-release="<id>"]` is visible. Clicking it makes `POST /holds/<id>/release` return 200, and the D1 row leaves `active`.
- **Proof.** Read `summary.json`, `drawer-mixed.png`, `checkout.png`, `cart-page-reserved.png`, and `network.jsonl`.

## Gotchas

- Automatic discounts (`FUSETRON25ish`) make the drawer total differ from the checkout subtotal (O13 in the matrix). Compare against the matrix's documented values, not a guess.
- The Draft Order also reserves N until release, so release before the run ends.
- Never complete payment. A completed order is irreversible and fires the `draft_orders/update` webhook (O17).
- The closed drawer keeps a hidden copy of each reserved line. On `/cart`, select the release button with `>> visible=true`.
- The checkout response body is lost when the page navigates. Assert its status and where the browser lands.
- The checkout page is Shopify-hosted and its markup changes. Assert on titles and URL only.
