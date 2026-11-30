# Run the cart hold on your own store

These steps deploy the hold for one Shopify store. You create your own custom app, your own Worker, and your own D1 database. Nothing here connects to Fusetron's deployment.

You need:

- a Shopify store where you can create apps in the Dev Dashboard;
- a Cloudflare account, and Wrangler signed in with `npx wrangler login`;
- Node 20 or later.

The values in the repository belong to Fusetron's store. Replace every one of them as you go.

## 1. Create the Shopify app

1. In the Shopify Dev Dashboard, create a custom app in the same organization as the store. The Worker signs in with the client credentials grant, and that grant works only for apps in the store's own organization.
2. Write down the client ID and the client secret.

## 2. Deploy the Worker

1. Install the Worker's dependencies:

	```sh
	cd hold-worker
	npm install
	```

2. Create the database. Put the `database_id` that Wrangler prints into `wrangler.jsonc`.

	```sh
	npx wrangler d1 create <your-database-name>
	```

3. In `wrangler.jsonc`, set these values:

	| Key | Value |
	| --- | --- |
	| `name` | A Worker name of your choice. |
	| `account_id` | Your Cloudflare account ID, or delete the line. |
	| `d1_databases[0].database_name` | The name from step 2. |
	| `vars.SHOPIFY_STORE_DOMAIN` | Your store's `*.myshopify.com` domain. |
	| `vars.SHOPIFY_CLIENT_ID` | The client ID from section 1. |
	| `vars.ALLOWED_ORIGIN` | Your storefront origins, separated by commas, such as `https://www.example.com,https://example.com`. |
	| `vars.ELIGIBLE_PRODUCT_TAG` | The product tag that turns the hold on. The default is `on-hold`. |

4. Apply the migrations, store the secret, and deploy:

	```sh
	npx wrangler d1 migrations apply <your-database-name> --remote
	npx wrangler secret put SHOPIFY_CLIENT_SECRET
	npx wrangler deploy
	```

5. Open `https://<your-worker-url>/health`. You should see `{"ok":true}`.

## 3. Deploy the app configuration and the theme extension

1. In `shopify.app.toml`, set `client_id` and `name`. Replace the Worker URL in `application_url`, `app_proxy.url`, every `webhooks.subscriptions.uri`, and `auth.redirect_urls`. Keep `prefix = "apps"` and `subpath = "hold-reservation"`. The storefront script calls that path.
2. From the repository root, install the Shopify CLI and deploy:

	```sh
	npm ci
	npx shopify app deploy
	```

3. Install the app on your store from the Dev Dashboard.

## 4. Turn it on in the theme

Make these changes on a duplicate of your live theme first.

1. In the theme editor, open **App embeds** and turn on **Cart hold service**.
2. If your product tag is not `on-hold`, set **Reservation product tag** to the same tag as `ELIGIBLE_PRODUCT_TAG`.
3. On a Dawn-based theme, add an item to the cart and close and reopen the drawer. If the timer disappears after the drawer redraws, make the two edits in [theme-patches/README.md](../theme-patches/README.md) to your own `cart-drawer.liquid` and `cart-drawer.js`. The patch file itself fits only Fusetron's theme.

## 5. Tag your products

1. Add the tag to each product that should be held.
2. Turn on **Track quantity** for those products. The Worker refuses to hold a product that doesn't track inventory.

A shopper can hold one unit of each tagged variant.

## 6. Check that it works

1. In a private browser window, open a tagged product and select **Add to cart**. The cart drawer should show the item with a 10-minute timer.
2. In the Shopify admin, open the product's inventory. One unit should show as reserved, not available.
3. Open the app in the Shopify admin. The item should be listed as held.
4. Remove the item from the cart. The unit should return to available.

## 7. Change the wording

The storefront text is written for a record store. Edit it in these places:

- the messages in `extensions/fusetron-hold/assets/cart-hold.js`;
- the messages in `hold-worker/src/holds.ts` and `hold-worker/src/admin.ts`;
- the extension name in `extensions/fusetron-hold/shopify.extension.toml`.

Run the tests in [the README](../README.md#tests) after you edit, and deploy the Worker and the extension again.

The Playwright journeys in `.claude/skills/verify-fusetron-hold/` use Fusetron's products and URLs. Before you run them against your store, edit `STOREFRONT`, `D1_NAME`, and `FIXTURES` in `scripts/lib.mjs`.
