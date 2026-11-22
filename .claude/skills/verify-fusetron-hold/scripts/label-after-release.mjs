#!/usr/bin/env node
// Shopper Y watches the page while shopper X holds and releases the last copy.
// Usage: node label-after-release.mjs --live-hold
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
const OUT = newRunDir("label-after-release");
// Live: shopper Y watches the page while shopper X holds and then releases the last copy.

const STORE = "https://www.fusetronsound.com";
const PROXY = `${STORE}/apps/hold-reservation`;
const ADD = 'form[data-type="add-to-cart-form"] button[name="add"]';
const log = {};
const json = async (url, init) => { const r = await fetch(url, init); return { status: r.status, body: await r.json().catch(() => null) }; };
const xSession = randomUUID();
let xHold;
let yHoldId;
const browser = await chromium.launch({ channel: "chrome" });
try {
  // X reserves the only copy.
  const x = await json(`${PROXY}/holds`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": randomUUID() }, body: JSON.stringify({ variantId: "45762820669659", quantity: 1, sessionToken: xSession }) });
  xHold = x.body?.hold;
  log.xReserve = { status: x.status, hold: xHold?.status, draft: xHold?.draftOrderName };
  // Y opens the page while it is held.
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  await page.goto(`${STORE}/products/jliat-the-nature-of-nature`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const button = page.locator(ADD).first();
  const state = async () => ({ label: (await button.textContent()).trim(), disabled: await button.isDisabled() });
  log.yWhileHeld = await state();
  await page.screenshot({ path: `${OUT}/01-while-held.png` });
  // X releases; Y's page polls availability every 15 s.
  log.xRelease = (await json(`${PROXY}/holds/${xHold.id}/release`, { method: "POST", headers: { "content-type": "application/json", "x-hold-session": xSession } })).status;
  xHold = null;
  const t0 = Date.now();
  while (Date.now() - t0 < 40_000) {
    const s = await state();
    if (!s.disabled) break;
    await page.waitForTimeout(1000);
  }
  log.yAfterRelease = { ...(await state()), seconds: Math.round((Date.now() - t0) / 1000) };
  await page.screenshot({ path: `${OUT}/02-after-release.png` });
  // Y presses the button.
  const created = page.waitForResponse((r) => r.url().endsWith("/apps/hold-reservation/holds") && r.request().method() === "POST", { timeout: 30_000 }).catch(() => null);
  await button.click();
  const res = await created;
  const body = res ? await res.json().catch(() => null) : null;
  yHoldId = body?.hold?.id;
  log.yAdd = { status: res?.status(), hold: body?.hold?.status, draft: body?.hold?.draftOrderName };
  await page.locator("cart-drawer .on-hold-virtual-line").first().waitFor({ state: "visible", timeout: 20_000 }).catch(() => {});
  log.yDrawer = await page.locator("cart-drawer .on-hold-virtual-line").first().isVisible().catch(() => false);
  await page.screenshot({ path: `${OUT}/03-y-reserved.png` });
  if (yHoldId) {
    const released = page.waitForResponse((r) => r.url().includes(`/holds/${yHoldId}/release`), { timeout: 30_000 }).catch(() => null);
    await page.locator(`[data-on-hold-release="${yHoldId}"] >> visible=true`).first().click();
    log.yRelease = (await released)?.status();
    if (log.yRelease === 200) yHoldId = null;
  }
} finally {
  if (xHold) log.xCleanup = (await json(`${PROXY}/holds/${xHold.id}/release`, { method: "POST", headers: { "content-type": "application/json", "x-hold-session": xSession } })).status;
  await browser.close();
  log.yHoldLeft = yHoldId ?? null;
  console.log(JSON.stringify(log, null, 2));
  fs.writeFileSync(`${OUT}/summary.json`, JSON.stringify(log, null, 2));
  console.log(`Evidence: ${OUT}`);
}
