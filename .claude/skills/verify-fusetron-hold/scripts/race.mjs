#!/usr/bin/env node
// Two shoppers in separate browsers press Add on the last copy at the same instant (matrix F08).
// Usage: node race.mjs --live-hold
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
const OUT = newRunDir("race");
// Live: two shoppers in separate browsers click Add on the last copy at the same instant.

const STORE = "https://www.fusetronsound.com";
const ADD = 'form[data-type="add-to-cart-form"] button[name="add"]';
const summary = {};

const pre = await fetch(`${STORE}/apps/hold-reservation/availability?variantId=45762820669659`).then((r) => r.json());
if (pre.available !== true) { console.log("JLIAT is not reservable now; not racing.", pre); process.exit(1); }
const browser = await chromium.launch({ channel: "chrome" });
const shoppers = [];
try {
  for (const name of ["A", "B"]) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const avail = page.waitForResponse((r) => r.url().includes("/apps/hold-reservation/availability"), { timeout: 30_000 });
    await page.goto(`${STORE}/products/jliat-the-nature-of-nature`, { waitUntil: "domcontentloaded" });
    await avail;
    await page.waitForTimeout(500);
    shoppers.push({ name, context, page });
  }
  const responses = shoppers.map(({ page }) =>
    page.waitForResponse((r) => r.url().endsWith("/apps/hold-reservation/holds") && r.request().method() === "POST", { timeout: 30_000 }).catch(() => null));
  await Promise.all(shoppers.map(({ page }) => page.locator(ADD).first().click()));
  for (const [i, s] of shoppers.entries()) {
    const res = await responses[i];
    s.status = res?.status() ?? "no request";
    s.body = res ? await res.json().catch(() => null) : null;
  }
  await shoppers[0].page.waitForTimeout(3000);
  for (const s of shoppers) {
    const button = s.page.locator(ADD).first();
    summary[s.name] = {
      status: s.status,
      error: s.body?.error,
      hold: s.body?.hold?.status,
      draft: s.body?.hold?.draftOrderName,
      button: (await button.textContent()).trim(),
      buttonDisabled: await button.isDisabled(),
      productMessage: (await s.page.locator("form[data-type='add-to-cart-form'] .on-hold-message").first().textContent().catch(() => null))?.trim() ?? null,
      drawerLine: await s.page.locator("cart-drawer .on-hold-virtual-line").first().isVisible().catch(() => false),
    };
    await s.page.screenshot({ path: `${OUT}/${s.name}-after-click.png` });
  }
  console.log(JSON.stringify(summary, null, 2));
} finally {
  for (const s of shoppers) {
    const id = s.body?.hold?.id;
    if (id && s.body.hold.status === "active") {
      const released = s.page.waitForResponse((r) => r.url().includes(`/holds/${id}/release`), { timeout: 30_000 }).catch(() => null);
      await s.page.locator(`[data-on-hold-release="${id}"] >> visible=true`).first().click().catch(() => {});
      summary[`${s.name}-release`] = (await released)?.status() ?? "not released";
    }
  }
  await browser.close();
  console.log("releases:", JSON.stringify(Object.fromEntries(Object.entries(summary).filter(([k]) => k.endsWith("release")))));
  fs.writeFileSync(`${OUT}/summary.json`, JSON.stringify(summary, null, 2));
  console.log(`Evidence: ${OUT}`);
}
