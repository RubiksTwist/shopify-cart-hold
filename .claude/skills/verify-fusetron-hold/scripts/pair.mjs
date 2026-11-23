#!/usr/bin/env node
// One shopper adds two different records at the same instant (matrix F17). Both must
// end up on one Draft Order and both must be reserved in Shopify. Releases both.
// Usage: node pair.mjs --live-hold
import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs";
import { FIXTURES, PROXY, d1Query, newRunDir, parseArgs } from "./lib.mjs";

const { flags } = parseArgs(process.argv.slice(2));
// --proxy and --skip-d1 point the script at a local mock to dry-run it.
const BASE = flags.proxy || PROXY;
if (!flags["live-hold"]) {
  console.error("Reserves JLIAT and GATE on www.fusetronsound.com for a few seconds. Re-run with --live-hold only with the user's approval.");
  process.exit(2);
}
const OUT = newRunDir("pair");
const session = randomUUID();
const hash = createHash("sha256").update(session).digest("hex");
const variants = [FIXTURES.R.variant, FIXTURES.R2.variant];
const log = [];
const note = (k, v) => { log.push({ at: new Date().toISOString(), k, v }); console.log(k, JSON.stringify(v)); };
const available = async (variant) => (await fetch(`${BASE}/availability?variantId=${variant}`).then((r) => r.json())).available;
const d1 = (sql) => {
  if (flags["skip-d1"]) return sql.includes("COUNT(*)") ? [{ n: 0 }] : [];
  const r = d1Query(sql);
  if (!r.ok) throw new Error(r.error);
  return r.rows;
};

const before = await Promise.all(variants.map(available));
note("available before", before);
if (before.some((a) => a !== true)) {
  console.log("Both records must be reservable to run this check; not reserving.");
  process.exit(1);
}

const holds = [];
const result = { pass: false };
try {
  const responses = await Promise.all(variants.map((variantId) =>
    fetch(`${BASE}/holds`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
      body: JSON.stringify({ variantId, quantity: 1, sessionToken: session }),
    }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }))));
  for (const r of responses) if (r.body?.hold?.id) holds.push(r.body.hold);
  note("adds", responses.map((r) => ({ status: r.status, hold: r.body?.hold?.status, draft: r.body?.hold?.draftOrderName, error: r.body?.error })));
  const rows = d1(`SELECT variant_id, status, draft_order_id FROM holds WHERE session_hash = '${hash}' ORDER BY variant_id`);
  note("d1 rows", rows);
  const reservedInShopify = await Promise.all(variants.map(available));
  note("available after both Adds (false = Shopify reserves it)", reservedInShopify);
  const locks = d1(`SELECT COUNT(*) AS n FROM session_locks WHERE session_hash = '${hash}'`);
  note("session locks left", locks);
  result.bothCreated = responses.every((r) => r.status === 201);
  result.oneDraft = new Set(rows.filter((r) => r.status === "active").map((r) => r.draft_order_id)).size === 1 && rows.filter((r) => r.status === "active").length === 2;
  result.bothReservedInShopify = reservedInShopify.every((a) => a === false);
  result.noLockLeft = locks[0]?.n === 0;
} catch (error) {
  note("error", String(error));
} finally {
  for (const hold of holds) {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const rel = await fetch(`${BASE}/holds/${hold.id}/release`, { method: "POST", headers: { "content-type": "application/json", "x-hold-session": session } });
        note("release", { variant: hold.variantId, attempt, status: rel.status });
        if (rel.ok) break;
      } catch (error) {
        note("release failed", { variant: hold.variantId, attempt, error: String(error) });
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  const afterRelease = await Promise.all(variants.map(available));
  note("available after release", afterRelease);
  const left = d1(`SELECT COUNT(*) AS n FROM holds WHERE session_hash = '${hash}' AND status IN ('creating','active')`);
  note("live holds left for this session", left);
  result.releasedCleanly = afterRelease.every((a) => a === true) && left[0]?.n === 0;
}
result.pass = Boolean(result.bothCreated && result.oneDraft && result.bothReservedInShopify && result.noLockLeft && result.releasedCleanly);
fs.writeFileSync(`${OUT}/summary.json`, JSON.stringify({ result, log }, null, 2));
console.log(result.pass ? "PASS" : "FAIL", JSON.stringify(result));
console.log(`evidence: ${OUT}`);
process.exit(result.pass ? 0 : 1);
