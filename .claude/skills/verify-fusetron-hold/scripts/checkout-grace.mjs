#!/usr/bin/env node
// A shopper starts checkout, then their 10-minute deadline passes (matrix F18). The
// Draft Order must survive the deadline and be deleted once the checkout grace ends.
// To avoid holding the record for 20 minutes, the script moves only its own hold's
// deadline back in D1, then makes a request so the Worker runs its expiry pass.
// Usage: node checkout-grace.mjs --live-hold
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { FIXTURES, PROXY, d1Query, newRunDir, parseArgs } from "./lib.mjs";

const { flags } = parseArgs(process.argv.slice(2));
if (!flags["live-hold"]) {
  console.error("Reserves JLIAT on www.fusetronsound.com for about a minute. Re-run with --live-hold only with the user's approval.");
  process.exit(2);
}
const OUT = newRunDir("checkout-grace");
const session = randomUUID();
const variant = FIXTURES.R.variant;
const log = [];
const note = (k, v) => { log.push({ at: new Date().toISOString(), k, v }); console.log(k, JSON.stringify(v)); };
const d1 = (sql) => { const r = d1Query(sql); if (!r.ok) throw new Error(r.error); return r.rows; };
const available = async () => (await fetch(`${PROXY}/availability?variantId=${variant}`).then((r) => r.json())).available;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const holdRow = (id) => d1(`SELECT status, expires_at, released_at, checkout_started_at FROM holds WHERE id = '${id}'`)[0];
// Moves this run's own hold's deadline; refuses unless exactly one row changed.
const setDeadline = (id, minutesAgo) => {
  const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const r = d1Query(`UPDATE holds SET expires_at = '${at}' WHERE id = '${id}' AND status = 'active' RETURNING id`);
  if (!r.ok) throw new Error(r.error);
  note(`deadline moved to ${minutesAgo} min ago`, r.rows);
  if (r.rows.length !== 1 || r.rows[0].id !== id) throw new Error(`expected to move exactly this hold, moved ${JSON.stringify(r.rows)}`);
};
// Any Worker request starts the expiry pass in the background; give it time to finish.
const runExpiryPass = async () => { await available(); await sleep(8000); };

if ((await available()) !== true) {
  console.log("JLIAT is not reservable now; not reserving.");
  process.exit(1);
}
const result = { pass: false };
let hold;
try {
  const added = await fetch(`${PROXY}/holds`, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ variantId: variant, quantity: 1, sessionToken: session }),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
  hold = added.body?.hold;
  note("add", { status: added.status, hold: hold?.status, draft: hold?.draftOrderName });
  if (added.status !== 201 || !hold?.id) throw new Error("Add did not create a hold");

  const checkout = await fetch(`${PROXY}/holds/${hold.id}/checkout`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hold-session": session },
    body: JSON.stringify({ cartItems: [] }),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
  note("checkout prepared (invoice not opened, nothing paid)", { status: checkout.status, hasCheckoutUrl: Boolean(checkout.body?.checkoutUrl), error: checkout.body?.error });
  result.checkoutStarted = checkout.status === 200 && Boolean(holdRow(hold.id)?.checkout_started_at);

  setDeadline(hold.id, 1);
  await runExpiryPass();
  const inGrace = holdRow(hold.id);
  const reservedInGrace = (await available()) === false;
  note("1 min past deadline", { row: inGrace, reservedInShopify: reservedInGrace });
  result.keptPastDeadline = inGrace?.status === "active" && !inGrace.released_at && reservedInGrace;

  setDeadline(hold.id, 11);
  await runExpiryPass();
  const afterGrace = holdRow(hold.id);
  // Shopify's available count can lag the deletion by a few seconds.
  let freed = false;
  for (let i = 0; i < 10 && !freed; i += 1) {
    freed = (await available()) === true;
    if (!freed) await sleep(3000);
  }
  note("11 min past deadline", { row: afterGrace, availableAgain: freed });
  result.deletedAfterGrace = afterGrace?.status === "expired" && Boolean(afterGrace.released_at) && freed;
} catch (error) {
  note("error", String(error));
} finally {
  if (hold?.id && holdRow(hold.id)?.status === "active") {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const rel = await fetch(`${PROXY}/holds/${hold.id}/release`, { method: "POST", headers: { "content-type": "application/json", "x-hold-session": session } });
        note("release", { attempt, status: rel.status });
        if (rel.ok) break;
      } catch (error) {
        note("release failed", { attempt, error: String(error) });
      }
      await sleep(2000);
    }
  }
  const final = hold?.id ? holdRow(hold.id) : null;
  note("final", { row: final, available: await available() });
  result.noLiveHoldLeft = !final || final.status !== "active";
}
result.pass = Boolean(result.checkoutStarted && result.keptPastDeadline && result.deletedAfterGrace && result.noLiveHoldLeft);
fs.writeFileSync(`${OUT}/summary.json`, JSON.stringify({ result, log }, null, 2));
console.log(result.pass ? "PASS" : "FAIL", JSON.stringify(result));
console.log(`evidence: ${OUT}`);
process.exit(result.pass ? 0 : 1);
