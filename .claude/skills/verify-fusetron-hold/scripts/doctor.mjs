#!/usr/bin/env node
// Read-only: is the hold service worth driving right now?
// Usage: node doctor.mjs [--local http://127.0.0.1:8791] [--no-wrangler]
import { DEPLOYED_WORKER, FIXTURES, PROXY, STOREFRONT, d1Query, getJson, makeReport, parseArgs, wrangler } from "./lib.mjs";

const { flags } = parseArgs(process.argv.slice(2));
const report = makeReport();
const R = FIXTURES.R;

const health = await getJson(`${DEPLOYED_WORKER}/health`).catch((e) => ({ status: 0, body: String(e) }));
report.check("deployed Worker /health", health.status === 200 && health.body?.ok === true, health);

const page = await fetch(`${STOREFRONT}/products/${R.handle}`, { signal: AbortSignal.timeout(30_000) }).then((r) => r.text()).catch(() => "");
report.check("live theme renders the Cart hold service app embed", page.includes('id="on-hold-storefront"') && page.includes('data-proxy-path="/apps/hold-reservation"'));
report.check("live theme loads cart-hold.js and cart-hold-core.js", page.includes("cart-hold.js") && page.includes("cart-hold-core.js"));
report.check("live theme has the cart drawer handles the script drives", page.includes("<cart-drawer") && page.includes('id="CartDrawer-Checkout"'));

const product = await getJson(`${STOREFRONT}/products/${R.handle}.js`).catch(() => ({ body: {} }));
report.check(`fixture R (${R.handle}) is tagged on-hold`, product.body?.tags?.includes("on-hold"), product.body?.tags);

// 200 here proves the whole chain: Shopify app proxy signature -> Worker -> Shopify token -> Admin API.
const availability = await getJson(`${PROXY}/availability?variantId=${R.variant}`).catch((e) => ({ status: 0, body: String(e) }));
report.check("app proxy availability for R answers (proxy, secret, Admin token all valid)", availability.status === 200 && typeof availability.body?.available === "boolean", availability);
if (availability.body?.available === false) console.log("WARN  R is not reservable now. Use --fixture R2 for hold journeys, or find who holds it below.");

if (!flags["no-wrangler"]) {
  const deployments = wrangler(["deployments", "list", "--json"]);
  if (deployments.ok) {
    const list = JSON.parse(deployments.stdout);
    const latest = list[list.length - 1];
    report.check("deployed Worker version (informational)", true, { created: latest.created_on, versions: latest.versions.map((v) => v.version_id) });
  } else {
    report.check("wrangler can read deployments (run `npx wrangler login` in hold-worker)", false, deployments.stderr.trim().split("\n").pop());
  }
  const live = d1Query("SELECT id, status, variant_id, draft_order_name, expires_at FROM holds WHERE status IN ('creating','active','release_requested') ORDER BY created_at");
  report.check("remote D1 readable; live holds listed", live.ok, live.ok ? live.rows : live.error);
}

if (flags.local) {
  const local = await getJson(`${flags.local}/health`).catch((e) => ({ status: 0, body: String(e) }));
  report.check(`local Worker ${flags.local}/health`, local.status === 200 && local.body?.ok === true, local);
}

const summary = report.write();
process.exit(summary.failed ? 1 : 0);
