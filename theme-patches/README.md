# Required theme patch

The hold app is delivered through its app embed, but this uploaded theme needs two small, explicit cart-drawer changes so the app can reliably render under a cart line after every redraw.

Apply `cart-drawer-hold.patch` only to an unpublished duplicate of the active theme. It modifies:

- `snippets/cart-drawer.liquid` — adds the cart line key, variant ID, and empty reservation-panel host.
- `assets/cart-drawer.js` — announces `on-hold:cart-drawer-rendered` after Shopify redraws cart drawer HTML.

The patch is based on the copies supplied in `C:\Users\Home\Downloads\cart-drawer (1).liquid` and `C:\Users\Home\Downloads\cart-drawer.js` on 2026-09-21. Review the context against the theme copy before applying; do not apply it directly to the published theme.
