---
name: verify-fusetron-hold
description: Drive and prove the Fusetron 10-minute record hold (Shopify theme app extension on www.fusetronsound.com, App Proxy, Cloudflare hold Worker, D1, Shopify Draft Orders). Use when you change hold-worker/, extensions/fusetron-hold/, or theme-patches/, or when someone asks whether reservations, the cart drawer line, release, or checkout handoff actually work.
---

# Verify the Fusetron hold

## What you are driving

A shopper on `https://www.fusetronsound.com` opens a product tagged `on-hold` and clicks **Add to cart**. The app embed script (`extensions/fusetron-hold/assets/cart-hold.js`) intercepts the click. It calls `/apps/hold-reservation/*`, which Shopify's App Proxy signs and forwards to the Worker `fusetron-hold-test` (`hold-worker/`). The Worker records the hold in D1 `fusetronsound` and creates a Shopify Draft Order that reserves the unit for 10 minutes. The reserved item never enters Shopify's native cart. The script draws it into the cart drawer as a virtual line.

Surfaces, in order of importance:

1. **Live storefront** (primary). It is the only place the whole chain runs. There is one store, one deployed Worker, and one D1 database. Nothing is isolated except the browser.
2. **Local Worker** (`wrangler dev`). Use it for routing and guard checks on code that is not deployed yet. It has no Shopify secret, so it cannot create holds.
3. **App page in Shopify admin.** Since v1.4.0 the app opens the Worker's reservation activity page (`hold-worker/src/admin.ts`). It shows activity only for a launch that Shopify admin signed, so it can't be driven from here. `service-guards` checks that an unsigned visit gets the status card.
4. **Embedded admin app** (repo root, `npm run dev` = `shopify app dev`). This is the template's admin page. It is not deployed, needs an interactive Shopify CLI login, and is not covered here.

Everything you run here verifies **what is deployed**. Verifying an undeployed change on the live surface means deploying first (`npx wrangler deploy` in `hold-worker/`, `npm run deploy` for the extension). Deploying is a production change. Get the user's approval first.

## Safety rules

- Read-only journeys (`product-page`, `service-guards`, `doctor`) need no approval.
- `reserve-release` and `mixed-checkout` reserve real inventory and create, update, and delete a real Draft Order. They refuse to run without `--live-hold`. Pass it only when the user approved live holds for this task. A hold blocks real shoppers from that record until it is released.
- Never pay at checkout. `mixed-checkout` stops on the checkout page.
- Never drive the user's own browser or cart. Every journey uses a fresh Playwright context with its own cart cookie and `on-hold:session` token.
- Two hold journeys at once must use different fixtures (`--fixture R` and `--fixture R2`). The Worker allows each session one hold per variant, and stock is shared.

## Helpers

All scripts live in `.claude/skills/verify-fusetron-hold/scripts/`. Run them from the repo root with Node 20+. Abbreviate the directory as `S`:

```sh
S=.claude/skills/verify-fusetron-hold/scripts
```

| Command | What it does | Side effects |
| --- | --- | --- |
| `node $S/drive.mjs setup` | Installs Playwright 1.65.1 into `%TEMP%/verify-fusetron-hold-tools`, outside the repo. Run it once per machine. Uses installed Chrome, else bundled Chromium. | none in repo |
| `node $S/doctor.mjs [--local <url>] [--no-wrangler]` | Health checks. Exit 0 means the instance is worth driving. | read-only |
| `node $S/local-worker.mjs start\|status\|stop [--port 8791]` | Local Worker with its own migrated D1 | temp dir only |
| `node $S/drive.mjs <journey> [--headed]` | Runs a journey and writes evidence | see feature map |
| `node $S/race.mjs --live-hold`, `node $S/label-after-release.mjs --live-hold`, `node $S/cutoff-recovery.mjs --live-hold` | Last-copy contention and recovery (see `features/last-copy-contention.md`) | each holds the last JLIAT copy briefly and releases it |
| `node $S/pair.mjs --live-hold`, `node $S/checkout-grace.mjs --live-hold` | Shared Draft Order and checkout grace (see `features/shared-draft-and-checkout-grace.md`) | each holds JLIAT (and GATE) for seconds to a minute and releases them |
| `node $S/drive.mjs release --run <run dir>` | Releases a hold that a crashed run left active, using that run's `hold.json` | releases one hold |

`doctor` and the hold journeys shell out to the repo's pinned Wrangler (`hold-worker/node_modules`) to read remote D1. That needs `npx wrangler login` in `hold-worker/` (account `84eda9ec…`). Pass `--no-wrangler` to skip the D1 checks. You then lose side-effect evidence, so say so in your report.

## Launch

**Live.** Nothing to start. The app is already deployed. Run `drive.mjs setup` once, then the doctor.

**Local Worker.**

```sh
(cd hold-worker && npm install)          # first time only
node $S/local-worker.mjs start           # applies migrations 0001-0004 to a fresh D1, then starts wrangler dev
```

Ready means it prints `READY http://127.0.0.1:8791 ...`. That happens only after `/health` returns `{"ok":true}` **and** the local D1 has the `holds` and `hold_events` tables. Each port gets its own state dir, `%TEMP%/verify-fusetron-hold/local-<port>/` (D1 files, pid, log). Run a second instance with `--port 8792`. `start` refuses if its port's instance is already running.

## Doctor

```sh
node $S/doctor.mjs                       # add --local http://127.0.0.1:8791 when a local Worker is up
```

It checks, read-only:

- deployed `/health`;
- the live product page renders `#on-hold-storefront`, loads `cart-hold.js` and `cart-hold-core.js`, and has `<cart-drawer>` and `#CartDrawer-Checkout`;
- fixture R is tagged `on-hold`;
- `GET /apps/hold-reservation/availability` returns 200. That one call proves the App Proxy signature, `SHOPIFY_CLIENT_SECRET`, the Shopify token exchange, and Admin API access;
- the deployed Worker version id;
- live D1 holds.

Read failures like this:

- **401 on availability.** The proxy secret is wrong.
- **502.** The Shopify token failed. See `hold-worker/PRODUCTION_AUTH_RUNBOOK.md`.
- **Embed missing.** The app embed is off in the live theme.
- **Live holds listed with your fixture's variant.** Someone holds it, or a run stranded it. Use the other fixture or wait 10 minutes.

## Drive

Fixtures (live store, `scripts/lib.mjs`):

| Key | Product handle | Variant | Price | Tag |
| --- | --- | --- | --- | --- |
| R | `jliat-the-nature-of-nature` | 45762820669659 | $14 | `on-hold` |
| R2 | `gate` | 45065195421915 | $23 | `on-hold` |
| N | `instant-instant` | 51235592077531 | $34 | none |

Stable handles the journeys use:

| Purpose | Selector or path |
| --- | --- |
| Add button | `form[data-type="add-to-cart-form"] button[name="add"]` |
| App embed root | `#on-hold-storefront` |
| Eligibility flag on the page | `body.on-hold-eligible-product` |
| Reserved line in the drawer or cart page | `.on-hold-virtual-line` (or `.on-hold-panel` when a native line exists) |
| Release button | `[data-on-hold-release="<hold id>"]` |
| Checkout button | `#CartDrawer-Checkout` |
| Total | `.totals__total-value` |
| Countdown text | `Reserved for MM:SS minutes` |
| Browser session token | `localStorage["on-hold:session"]` |

Journeys:

- `node $S/drive.mjs product-page` is read-only. It covers eligibility gating and the sold-out state.
- `node $S/drive.mjs service-guards [--base http://127.0.0.1:8791]` is HTTP-only. It runs against the deployed Worker by default.
- `node $S/drive.mjs reserve-release --live-hold [--fixture R2]` covers reserve, the drawer line, and release.
- `node $S/drive.mjs mixed-checkout --live-hold` covers a reserved item plus an ordinary item, then checkout handoff, then release from `/cart`.

For a case the scripts do not cover, write a short Playwright script on the same pattern (fresh context, the selectors above, `waitForResponse` on `/apps/hold-reservation/...`). Do not script around the UI with direct `POST /holds` calls, except to clean up.

## Evidence

Every journey writes `verification/runs/<UTC stamp>-<journey>/`:

- `summary.json` holds each check with pass/fail and the observed value. For hold journeys it also holds the hold id and session token.
- `NN-<step>.png` screenshots are taken before and after each action.
- `network.jsonl` logs every `/apps/hold-reservation/*`, `/cart.js`, and `/cart/add` response with status and body.
- `trace-<context>.zip` is the Playwright trace. Open it with `npx --prefix %TEMP%/verify-fusetron-hold-tools playwright show-trace <zip>`.
- `console.log` is the browser console.
- `hold.json` holds the hold id and session token, so `drive.mjs release --run` can clean up.

Proof standards:

- Drive the shopper's path: the product page button, the drawer, the cart page, the checkout button. `/demo/*` and `/holds/:id/complete` are disabled in production. Don't enable them to make a journey pass.
- Prove the action and the resulting state. A hold is proven only when the `POST /holds` response, the drawer line, the D1 row (`status`, `draft_order_name`), and availability before and after all agree.
- Check the side effects, not only the screen. Check D1 rows. Check that Shopify's native `/cart.js` does not hold the reserved variant. After release, check that availability is back.
- Local Worker results do not prove Shopify behavior. Unit tests (`cd hold-worker && npm test`, `npm run test:cart-hold` at the root) mock Shopify. Record them separately, the way `verification/cart-test-matrix.md` does.
- Update `verification/cart-test-matrix.md` with case IDs and the run directory. Mark a case passed only with a run that shows it.

## Cleanup

- **Local Worker.** Run `node $S/local-worker.mjs stop [--port N]`. It kills the process tree by the pid it recorded (never by name), copies `wrangler-dev.log` to `verification/runs/<stamp>-local-worker-<port>/`, and deletes the temp state dir.
- **Live holds.** Every hold journey releases its own hold in a `finally` block and records `cleanup: emergency release` if it had to. After any failed hold run, run the doctor. If it lists a hold you created, run `node $S/drive.mjs release --run verification/runs/<that run>`. If `hold.json` is gone, the hold expires by itself within 10 minutes. The 15-minute cron and any Worker request reconcile it. Tell the user it was stranded.
- **Browser state.** Contexts are discarded at the end of each run, so carts and tokens vanish with them.
- **Never delete `verification/runs/`.** It is the evidence. Traces run about 6 MB each, so commit summaries and screenshots, and ask before committing traces.

## Feature map

See [features/README.md](features/README.md). A proof that drives only one entry point is incomplete when the map lists others.
