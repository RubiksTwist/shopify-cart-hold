# Product page gating

On a product tagged `on-hold`, the storefront asks the hold service whether the record can be reserved and shows **Sold out** when it can't. On an ordinary product it stays out of the way. The native **Add to cart** behaves exactly as Shopify ships it.

## Sub-features

- `gate-eligible` marks a tagged product page and checks availability through the App Proxy.
- `gate-soldout` disables the add button with the label `Sold out` when availability is false.
- `gate-ordinary` makes no availability call and no change on an untagged product.

## How to get to it (user POV)

- Open a tagged product page directly, such as `/products/jliat-the-nature-of-nature`.
- Reach the same page from a collection, search, or artist menu. The script runs on any `/products/` URL.

## Driving it with drive.mjs (Playwright)

Preconditions:

- `doctor.mjs` passes.

- **Run.** Run `node $S/drive.mjs product-page`. It exits 0.
- **Eligible page.** It opens R. `#on-hold-storefront` is attached, `body` has `on-hold-eligible-product`, and `GET /apps/hold-reservation/availability?variantId=45762820669659` returns 200 with a boolean.
- **Button state.** If `available` is true, `form[data-type="add-to-cart-form"] button[name="add"]` is enabled and not labelled `Sold out`. If false, it is disabled and labelled `Sold out`.
- **Ordinary page.** It opens N. There is no eligibility class, no availability request within 2.5 s, and the button is untouched.
- **No side effects.** There is no non-GET request to the hold service or `/cart/`, and `/cart.js` has `item_count` 0.
- **Proof.** Read `summary.json`, `01-R-product-page.png`, `02-N-product-page.png`, and `network.jsonl`.

## Gotchas

- Availability means "reservable now". It is false when another shopper holds the last unit, and that is correct behavior, not a failure. The journey asserts that the button matches the answer.
- The script polls availability every 15 s and once at 500 ms. Assert after the first response, not on page load.
- To see sold-out on demand you need a live hold on R from a second context, which mutates the store. Run that inside `reserve-release`, never with a bare `POST /holds`.
