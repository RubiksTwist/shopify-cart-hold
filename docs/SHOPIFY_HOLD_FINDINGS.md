# Shopify one-hour cart holds — findings

## What Shopify does today

- A normal Shopify cart is not a reservation. Adding a record to cart does not reduce available inventory.
- At checkout, Shopify validates inventory as the buyer progresses. It holds inventory only when payment information is submitted.
- Shopify inventory is divided into states. The relevant ones are:
  - **available** — sellable now;
  - **reserved** — temporarily set aside and shown as unavailable, while remaining on hand;
  - **committed** — allocated to an order but not yet fulfilled;
  - **on_hand** — physically held total across the above states.

## Meaning for a one-hour record hold

Do **not** subtract from the store's physical/on-hand count and later add it back. A purpose-built implementation can move a unit from `available` to `reserved`, retain its on-hand count, and move it back on expiry. This needs `write_inventory` access and Shopify's `inventoryMoveQuantities` mutation.

The app must persist a hold record: cart/session identifier, inventory item and location, quantity, expiry, and final status. It must also release the hold on expiry, on removal from cart, and after a completed order.

## Important checkout limitation

An app-created `reserved` unit belongs to the general inventory pool; Shopify Checkout does not automatically know that it belongs to the shopper who started the hold. The app must reconcile the reservation at checkout. Releasing it just before ordinary checkout creates a small race window, so it should not be represented as a perfect guarantee without testing.

## Better-native alternative to evaluate

Shopify Draft Orders can reserve stock until an exact expiry time. That solves the inventory guarantee but changes the buyer journey away from the store's usual cart checkout. It may be a good fit only if the merchant accepts a draft-order/invoice-style checkout.

## Observed native Draft Order test — 2026-09-17

On the `onholdtest` Shopify development store, the app created Draft Order `#D12` for one copy of a tracked demo variant with `reserveInventoryUntil` set to `2026-09-17T23:27:56Z`.

- Before: `available 10`, `reserved 0`, `committed 0`, `on_hand 10`.
- Immediately after: `available 9`, `reserved 1`, `committed 0`, `on_hand 10`.
- Shopify supplied a secure Draft Order invoice URL.

This development-store test currently shows the hold moving stock from **available** to **reserved**. Shopify has announced a platform migration of Draft Order holds from `reserved` to `committed`, and current inventory documentation describes draft-order reservations as `committed`. Production code must therefore verify the **available-stock reduction and later release**, while accepting either state during the migration; it must not hard-code one state label. The expiry-release check is still pending; it must confirm that the unit returns to `available` after the reservation deadline without payment.

## Hosting

A production custom app should have a public HTTPS backend and durable storage. The same deployment can host both. The backend receives cart-hold requests, calls Shopify securely, runs expiry handling, and receives order events; the database holds reservation state. A managed Postgres database is the sensible default.

## Sources checked 2026-09-17

- Shopify Checkout: https://help.shopify.com/en/manual/checkout-settings/checkout-upgrade
- Shopify inventory states: https://shopify.dev/docs/apps/build/orders-fulfillment/inventory-management-apps
- Shopify inventory move API: https://shopify.dev/docs/api/admin-graphql/unstable/mutations/inventoryMoveQuantities
- Shopify draft-order reservations: https://help.shopify.com/en/manual/fulfillment/managing-orders/create-orders/create-draft
- Shopify inventory migration: https://shopify.dev/changelog/draft-order-and-transfer-shipment-inventory-is-moving-from-reserved-to-committed
