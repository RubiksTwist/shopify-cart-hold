#!/usr/bin/env node
// Cuts off an Add mid-request, then watches the same shopper recover in a browser (about 3 minutes).
// Usage: node cutoff-recovery.mjs --live-hold
import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { d1Query, newRunDir, parseArgs } from "./lib.mjs";

if (!parseArgs(process.argv.slice(2)).flags["live-hold"]) {
  console.error("Reserves the last JLIAT copy on www.fusetronsound.com. Re-run with --live-hold only with the user's approval.");
  process.exit(2);
}
const d1 = (sql) => { const r = d1Query(sql); if (!r.ok) throw new Error(r.error); return r.rows; };
const { chromium } = createRequire(path.join(os.tmpdir(), "verify-fusetron-hold-tools", "package.json"))("playwright");
const OUT = newRunDir("cutoff-recovery");
// Live: cut off an Add, then watch the same shopper's product page recover in a real browser.

const STORE = "https://www.fusetronsound.com";
const PROXY = `${STORE}/apps/hold-reservation`;
const VARIANT = "45762820669659";
const ADD = 'form[data-type="add-to-cart-form"] button[name="add"]';
const session = randomUUID();
const hash = createHash("sha256").update(session).digest("hex");
const log = [];
const note = (k, v) => { const e = { at: new Date().toISOString(), k, v }; log.push(e); console.log(k, JSON.stringify(v)); };

// 1. Cut off an Add mid-request; retry at later points until a 'creating' row is left behind.
let stale;
for (const ms of [700, 900, 1100, 1300, 1500, 1800]) {
  await fetch(`${PROXY}/holds`, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ variantId: VARIANT, quantity: 1, sessionToken: session }),
    signal: AbortSignal.timeout(ms),
  }).then(() => note("cutoff", `${ms} ms: request completed`), () => note("cutoff", `${ms} ms: aborted`));
  await new Promise((r) => setTimeout(r, 6000));
  const rows = d1(`SELECT id, status, created_at FROM holds WHERE session_hash = '${hash}' AND status IN ('creating','active')`);
  note("rows", rows);
  for (const row of rows.filter((r) => r.status === "active")) {
    const rel = await fetch(`${PROXY}/holds/${row.id}/release`, { method: "POST", headers: { "content-type": "application/json", "x-hold-session": session } });
    note("released completed attempt", rel.status);
  }
  stale = rows.find((r) => r.status === "creating");
  if (stale) break;
}
note("stale row", stale);
if (!stale) { console.log("Could not leave a creating row behind."); process.exit(1); }

const browser = await chromium.launch({ channel: "chrome" });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await context.addInitScript((s) => localStorage.setItem("on-hold:session", s), session);
const page = await context.newPage();
let newHoldId;
try {
  // 2. Same shopper opens the product page while the orphan still holds the copy.
  await page.goto(`${STORE}/products/jliat-the-nature-of-nature`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const button = page.locator(ADD).first();
  note("button during orphan window", { label: (await button.textContent()).trim(), disabled: await button.isDisabled() });
  await page.screenshot({ path: `${OUT}/01-during-orphan-window.png` });

  // 3. Wait for the page's own 15 s availability poll to restore the button.
  const deadline = Date.parse(stale.created_at) + 4 * 60_000;
  let label;
  while (Date.now() < deadline) {
    label = (await button.textContent()).trim();
    if (label !== "Sold out" && !(await button.isDisabled())) break;
    await page.waitForTimeout(5000);
  }
  note("button after recovery", { label, disabled: await button.isDisabled(), secondsAfterCutoff: Math.round((Date.now() - Date.parse(stale.created_at)) / 1000) });
  await page.screenshot({ path: `${OUT}/02-recovered.png` });

  // 4. Press Add: a fresh reservation appears in the drawer.
  const created = page.waitForResponse((r) => r.url().includes("/apps/hold-reservation/holds") && r.request().method() === "POST", { timeout: 30_000 });
  await button.click();
  const res = await created;
  const body = await res.json();
  newHoldId = body.hold?.id;
  note("add again", { status: res.status(), hold: body.hold, error: body.error });
  const line = page.locator("cart-drawer .on-hold-virtual-line").first();
  await line.waitFor({ state: "visible", timeout: 20_000 });
  note("drawer", (await line.innerText()).replace(/\n+/g, " | "));
  await page.screenshot({ path: `${OUT}/03-reserved-again.png` });

  // 5. Release from the drawer.
  const released = page.waitForResponse((r) => r.url().includes(`/holds/${newHoldId}/release`), { timeout: 30_000 });
  await page.locator(`[data-on-hold-release="${newHoldId}"] >> visible=true`).first().click();
  note("release", (await released).status());
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${OUT}/04-released.png` });
} finally {
  if (newHoldId) {
    await fetch(`${PROXY}/holds/${newHoldId}/release`, { method: "POST", headers: { "content-type": "application/json", "x-hold-session": session } }).catch(() => {});
  }
  await browser.close();
}
note("stale hold events", d1(`SELECT event_type, details FROM hold_events WHERE hold_id = '${stale.id}' ORDER BY id`));
note("session rows", d1(`SELECT id, status, draft_order_name FROM holds WHERE session_hash = '${hash}' ORDER BY created_at`));
note("live holds", d1("SELECT id, status FROM holds WHERE status IN ('creating','active')"));
note("availability", await (await fetch(`${PROXY}/availability?variantId=${VARIANT}`)).json());
fs.writeFileSync(`${OUT}/summary.json`, JSON.stringify({ session, log }, null, 2));
console.log(`Evidence: ${OUT}`);
