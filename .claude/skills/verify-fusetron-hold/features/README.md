# Fusetron hold verification map

This directory is the maintained source for verifying what a Fusetron shopper sees of the 10-minute record hold. Read this index before driving anything, then use the matching feature file as the recipe. Commands assume the repo root and `S=.claude/skills/verify-fusetron-hold/scripts`.

## Baseline preconditions

- Run `node $S/drive.mjs setup` once per machine. It installs Playwright outside the repo.
- `node $S/doctor.mjs` exits 0. It must show the app embed live, fixture R tagged `on-hold`, a 200 from proxy availability, and no live D1 hold on the fixture you plan to use.
- Hold journeys need `--live-hold` and the user's approval for this task. They touch real inventory on www.fusetronsound.com.
- Local-only checks need `node $S/local-worker.mjs start` to print `READY`.

## Driving conventions

- Each journey opens a fresh Playwright context. Never reuse the user's browser, cart, or `on-hold:session` token.
- Use the selectors in SKILL.md, not coordinates.
- Wait on the network response from `/apps/hold-reservation/...` before asserting UI. The script renders after the response arrives.
- Release every hold you create in the same run. The scripts do this in `finally`.

## Proof and skip reporting

- Evidence lands in `verification/runs/<stamp>-<journey>/`: `summary.json`, screenshots, `network.jsonl`, the trace, and the console log.
- A hold claim needs four views that agree: the API response, the drawer line, the D1 row, and availability.
- Put the run directory next to each matrix case ID you update in `verification/cart-test-matrix.md`.
- Report a journey you did not run as not run, with the reason (no live-hold approval, no wrangler login). Do not count a nearby journey in its place.

## Feature entry contract

Each feature file starts with an H1 and one paragraph, then four H2s in order: `Sub-features`, `How to get to it (user POV)`, `Driving it with drive.mjs (Playwright)`, and `Gotchas`.

## Features

| Feature | Journey | Mutates live store | Last proven |
| --- | --- | --- | --- |
| [Product page gating](./product-page-gating.md) | `product-page` | no | 2026-11-22, `verification/runs/2026-11-22T22-26-16Z-product-page` |
| [Reserve and release](./reserve-and-release.md) | `reserve-release` | yes | 2026-11-22, `verification/runs/2026-11-22T22-26-24Z-reserve-release` |
| [Mixed cart checkout handoff](./mixed-cart-checkout.md) | `mixed-checkout` | yes | 2026-11-22, `verification/runs/2026-11-22T22-26-35Z-mixed-checkout` |
| [Last-copy contention and recovery](./last-copy-contention.md) | `race.mjs`, `label-after-release.mjs`, `cutoff-recovery.mjs` | yes | 2026-11-22, `verification/runs/2026-11-22T22-27-27Z-race`, `…22-27-37Z-label-after-release`, `…22-28-00Z-cutoff-recovery` |
| [Shared Draft Order and checkout grace](./shared-draft-and-checkout-grace.md) | `pair.mjs`, `checkout-grace.mjs` | yes | 2026-11-23, `verification/runs/2026-11-23T05-29-38Z-pair`, `…05-29-51Z-checkout-grace` |
| [Hold service guards](./service-guards.md) | `service-guards` | no | 2026-11-22, local and deployed |

Not yet mapped, with case IDs from `cart-test-matrix.md`:

- expiry while the drawer is open (T04 to T08), which needs a 10-minute wait;
- cross-tab sync (T10);
- collection quick-add bypass (C25);
- payment completion and its webhook (O17), which needs explicit purchase approval.
