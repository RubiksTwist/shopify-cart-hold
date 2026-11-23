# Required theme patch

The hold app is delivered through its app embed, but this theme needs two small, explicit cart-drawer changes so the app can render under a cart line after every redraw.

`cart-drawer-hold.patch` holds the exact changes made to the store's theme, and nothing else from the theme. It modifies two files:

- `snippets/cart-drawer.liquid` adds the cart line key, the variant ID and an empty reservation-panel host to each drawer line.
- `assets/cart-drawer.js` announces `on-hold:cart-drawer-rendered` after Shopify redraws the cart drawer HTML.

## Where it comes from

The patch is the diff between two theme copies:

- the store's own export `theme_export__www-fusetronsound-com-cart-working-with-make-offer__22NOV2026-0128am.zip` (original);
- the patched `theme_fusetron_on_hold_patched.zip` made from it on 2026-11-22.

Those two files are the only differences among the theme's 315 files. Running `git -c core.autocrlf=false apply` with this patch on the original reproduces both patched files byte for byte. With `core.autocrlf=true`, as on this Windows machine, `git apply` writes CRLF line endings. The theme works the same, but the bytes differ.

The published theme (theme 16 on www.fusetronsound.com) serves the patched code. Shopify minifies the JavaScript it serves, so it was checked by its `on-hold:cart-drawer-rendered` dispatch, not byte for byte.

## Applying it to a theme

Apply it only to an unpublished duplicate of the active theme, from that theme's root folder:

```sh
git -c core.autocrlf=false apply --check /path/to/theme-patches/cart-drawer-hold.patch
git -c core.autocrlf=false apply /path/to/theme-patches/cart-drawer-hold.patch
```

If `--check` fails, the theme's cart drawer has changed since this export. Compare the two hunks by hand, and don't apply it to the published theme directly.
