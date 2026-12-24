# Shopify 10-minute cart hold

A Shopify app that reserves a rare item for 10 minutes once a shopper adds it to the cart. While the hold lasts, nobody else can buy that copy, and the cart drawer shows the shopper a countdown.

I built it at the request of Fusetron Sound, a record store that sells one-off copies. It runs on their storefront today.

![The cart drawer on Fusetron's live store. A CD held for the shopper shows "Reserved for 10:00 minutes" and a "Release reservation" link, below an ordinary LP line.](docs/images/live-cart-drawer.png)

*The live store's cart drawer on 2026-11-22. The held CD has its own line and timer. The LP is an ordinary cart line.*

## Why a normal Shopify cart is not enough

A Shopify cart does not reserve stock. Two shoppers can have the last copy in their carts at once, and whoever pays first gets it. The other shopper finds out at checkout.

Shopify Draft Orders can reserve stock until a set time. This app uses that feature. A held unit moves from **available** to **reserved** in Shopify's inventory, so the store's stock counts stay true and the normal checkout can't sell that copy to anyone else. [docs/SHOPIFY_HOLD_FINDINGS.md](docs/SHOPIFY_HOLD_FINDINGS.md) records the test that led to this choice.

## How it works

1. The theme app extension loads a storefront script on every page. On a product tagged `on-hold`, the script asks the hold service whether the copy is free. If it isn't, the **Add to cart** button reads **Sold out**.
2. When the shopper adds a tagged product, the script sends the request to `/apps/hold-reservation` on the store's own domain. Shopify's App Proxy signs the request and forwards it to a Cloudflare Worker.
3. The Worker checks the signature, records the hold in Cloudflare D1, and adds the item to that shopper's Draft Order, with a reservation deadline. Each shopper has one Draft Order for all of their holds.
4. The cart drawer shows the held item as its own line, with a timer. Ordinary products stay in Shopify's normal cart.
5. At checkout, the Worker puts the held items and the ordinary cart lines on the Draft Order and sends the shopper to its checkout.
6. A cron job runs every 5 minutes and releases expired holds. A shopper who started paying before the deadline gets 10 more minutes.

The Shopify admin page for the app shows the items held right now and the latest 200 reservation events.

## Problems the app handles

[CHANGELOG.md](CHANGELOG.md) describes each fix in full. The main ones:

- Two shoppers press **Add to cart** on the last copy at the same moment. Exactly one gets the hold.
- Two requests from the same shopper arrive at once and would overwrite the shared Draft Order. A per-shopper lock in D1 makes them take turns.
- A request is cut off after Shopify creates the Draft Order. The Worker finds the orphaned Draft Order by its tag and deletes it.
- A Shopify call times out during a release. The hold stops counting as reserved, and the next cron pass finishes the release from D1.
- The deadline passes while the shopper is paying. The Draft Order is kept for a grace period, so the payment goes through.

## Security

- Storefront requests, admin launches, and webhooks are each checked against Shopify's HMAC signature. The check uses the app secret, a 5-minute timestamp window, and a constant-time compare.
- A request that reaches the Worker without passing through the App Proxy gets `401`.
- A shopper can read and change only their own holds.
- No Shopify credential lives in the repository or the browser. The Worker gets a short-lived Admin API token with the client credentials grant.

## Tests

```sh
cd hold-worker
npm install
npm test
npm run typecheck
cd ..
npm run test:cart-hold
```

The Worker suite has 97 tests and the storefront suite has 14 (counted at v1.5.0 with the commands above). `.claude/skills/verify-fusetron-hold/` holds Playwright journeys that drive a live store through reserve, release, checkout, and last-copy races.

## Use it on your own store

The app is not an App Store listing. It is code that you deploy for one store, as a custom app in your own Shopify organization. You need a Cloudflare account and the Shopify CLI. [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md) lists the steps and what you must change.

Know these limits before you start:

- The cart drawer code targets the Dawn theme and themes built on it. On other themes, the held items appear in a plain **Reserved items** panel at the top of the main content, not inside the drawer.
- Fusetron's theme needed two small edits to its cart drawer. [theme-patches/](theme-patches/) has them. Your theme may need the same edits.
- The storefront text talks about records. Change it in `extensions/fusetron-hold/` for other products.

## Repository layout

| Path | What it holds |
| --- | --- |
| `hold-worker/` | The Cloudflare Worker: routes, hold logic, D1 store, Shopify calls, admin page, and migrations. |
| `extensions/fusetron-hold/` | The theme app extension: the storefront script, styles, and the app embed. |
| `theme-patches/` | The cart drawer edits made to Fusetron's theme. |
| `verification/` | The test matrix and the decision log. |
| `docs/` | The research and design notes written before the build. |
| `app/`, `prisma/` | Leftovers from the Shopify app template. Nothing here is deployed. |

## License

MIT. See [LICENSE.md](LICENSE.md).
