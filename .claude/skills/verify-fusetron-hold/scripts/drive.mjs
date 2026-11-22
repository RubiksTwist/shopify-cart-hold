#!/usr/bin/env node
// Drives the hold feature and writes evidence to verification/runs/<stamp>-<journey>/.
// Usage:
//   node drive.mjs setup                                   install Playwright outside the repo (once)
//   node drive.mjs service-guards [--base <worker url>]    HTTP only, no state change
//   node drive.mjs product-page [--headed]                 live storefront, read-only
//   node drive.mjs reserve-release --live-hold [--fixture R|R2] [--headed]
//   node drive.mjs mixed-checkout --live-hold [--headed]   stops at Shopify checkout, never pays
//   node drive.mjs release --run <run dir>                 release a hold a crashed run left behind
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { DEPLOYED_WORKER, FIXTURES, PROXY, STOREFRONT, d1Query, getJson, makeReport, newRunDir, parseArgs } from "./lib.mjs";

const TOOLS_DIR = path.join(os.tmpdir(), "verify-fusetron-hold-tools");
const PLAYWRIGHT_VERSION = "1.65.1";
const ADD_BUTTON = 'form[data-type="add-to-cart-form"] button[name="add"]';
const HOLD_LINE = "cart-drawer .on-hold-virtual-line, cart-drawer .on-hold-panel";
const TIMER = /Reserved for \d{2}:\d{2} minutes/;

const { positional, flags } = parseArgs(process.argv.slice(2));
const journey = positional[0];

function loadPlaywright() {
  try {
    return createRequire(path.join(TOOLS_DIR, "package.json"))("playwright");
  } catch {
    console.error(`Playwright missing. Run: node ${path.relative(process.cwd(), process.argv[1])} setup`);
    process.exit(2);
  }
}

async function openBrowser(dir) {
  const { chromium } = loadPlaywright();
  const headless = !flags.headed;
  const browser = await chromium.launch({ channel: "chrome", headless }).catch(() => chromium.launch({ headless }));
  const network = fs.createWriteStream(path.join(dir, "network.jsonl"));
  const consoleLog = fs.createWriteStream(path.join(dir, "console.log"));
  const contexts = [];
  let shots = 0;
  async function newContext(label) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.tracing.start({ screenshots: true, snapshots: true });
    context.on("response", async (res) => {
      const url = res.url();
      if (!url.includes("/apps/hold-reservation") && !/\/cart(\/[a-z]+)?\.js|\/cart\/add/.test(url)) return;
      let body;
      try { body = await res.json(); } catch { body = null; }
      network.write(`${JSON.stringify({ at: new Date().toISOString(), context: label, method: res.request().method(), url, status: res.status(), body })}\n`);
    });
    context.on("console", (msg) => consoleLog.write(`[${label}] ${msg.type()}: ${msg.text()}\n`));
    contexts.push({ context, label });
    return context;
  }
  return {
    newContext,
    async shot(page, name) {
      shots += 1;
      await page.screenshot({ path: path.join(dir, `${String(shots).padStart(2, "0")}-${name}.png`), fullPage: false });
    },
    async close() {
      for (const { context, label } of contexts) await context.tracing.stop({ path: path.join(dir, `trace-${label}.zip`) }).catch(() => {});
      await browser.close();
      network.end();
      consoleLog.end();
    },
  };
}

const proxyResponse = (page, pathPart, method = "GET") =>
  page.waitForResponse((r) => r.url().includes(`/apps/hold-reservation${pathPart}`) && r.request().method() === method, { timeout: 30_000 });

async function availability(variant) {
  return getJson(`${PROXY}/availability?variantId=${variant}`);
}

function d1Hold(id) {
  if (flags["no-wrangler"]) return { skipped: true };
  const r = d1Query(`SELECT id, status, variant_id, draft_order_name, expires_at, released_at, last_error FROM holds WHERE id = '${id.replace(/[^0-9a-f-]/gi, "")}'`);
  return r.ok ? r.rows[0] ?? null : { error: r.error };
}

async function pageFetch(page, url, init) {
  return page.evaluate(async ({ url, init }) => {
    const session = localStorage.getItem("on-hold:session") || sessionStorage.getItem("on-hold:session") || "";
    const res = await fetch(url, { ...init, headers: { "content-type": "application/json", ...(session ? { "x-hold-session": session } : {}) } });
    return { status: res.status, body: await res.json().catch(() => null) };
  }, { url, init });
}

// Last-resort release so a failed journey never strands live inventory.
async function emergencyRelease(page, hold, report) {
  if (!hold || hold.released) return;
  let result = page ? await pageFetch(page, `/apps/hold-reservation/holds/${hold.id}/release`, { method: "POST" }).catch((e) => ({ error: String(e) })) : null;
  if (!result || result.status !== 200) {
    result = await getJson(`${PROXY}/holds/${hold.id}/release`, { method: "POST", headers: { "content-type": "application/json", "x-hold-session": hold.sessionToken } }).catch((e) => ({ error: String(e) }));
  }
  report.check("cleanup: emergency release of our hold", result.status === 200, result);
}

// ---------- journeys ----------

async function serviceGuards({ report, dir }) {
  const base = (flags.base || DEPLOYED_WORKER).replace(/\/$/, "");
  const R = FIXTURES.R.variant;
  const h = await getJson(`${base}/health`);
  report.check("GET /health is ok", h.status === 200 && h.body?.ok === true, h);
  const root = await fetch(`${base}/`).then(async (r) => ({ status: r.status, text: await r.text() }));
  report.check("GET / is the status page, not the demo test page", root.status === 200 && root.text.includes("Fusetron Hold Service") && !root.text.includes('id="reserve"'), { status: root.status });
  const direct = await getJson(`${base}/availability?variantId=${R}`);
  report.check("unproxied /availability is refused", direct.status === 401, direct);
  const forged = await getJson(`${base}/apps/hold-reservation/availability?variantId=${R}&shop=fusetron-development.myshopify.com&timestamp=${Math.floor(Date.now() / 1000)}&signature=${"0".repeat(64)}`);
  report.check("forged app proxy signature is refused", forged.status === 401, forged);
  const hold = await getJson(`${base}/holds`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "guard" }, body: JSON.stringify({ variantId: R, quantity: 1 }) });
  report.check("unproxied POST /holds is refused", hold.status === 401, hold);
  const demo = await getJson(`${base}/demo/catalog`);
  report.check("demo routes are disabled", demo.status === 404, demo);
  const hook = await getJson(`${base}/webhooks/draft-orders/update`, { method: "POST", headers: { "x-shopify-hmac-sha256": "AAAA" }, body: "{}" });
  report.check("webhook with a bad HMAC is refused", hook.status === 401, hook);
  const cors = await getJson(`${base}/health`, { headers: { origin: "https://evil.example" } });
  report.check("foreign Origin is refused", cors.status === 403, cors);
  return { base };
}

async function productPage({ report, dir }) {
  const b = await openBrowser(dir);
  const mutations = [];
  try {
    const context = await b.newContext("shopper");
    context.on("request", (req) => {
      if (req.method() !== "GET" && (req.url().includes("/apps/hold-reservation") || req.url().includes("/cart/"))) mutations.push(`${req.method()} ${req.url()}`);
    });
    const page = await context.newPage();
    const R = FIXTURES.R;
    const avail = proxyResponse(page, "/availability");
    await page.goto(`${STOREFRONT}/products/${R.handle}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#on-hold-storefront", { state: "attached" });
    report.check("R page: app embed root present", true);
    report.check("R page: body marked on-hold-eligible-product", await page.evaluate(() => document.body.classList.contains("on-hold-eligible-product")));
    const res = await avail;
    const body = await res.json();
    report.check("R page: storefront asked the proxy for availability", res.status() === 200 && typeof body.available === "boolean", { status: res.status(), body });
    await page.waitForTimeout(1000);
    const button = page.locator(ADD_BUTTON).first();
    const label = (await button.textContent()).trim();
    const disabled = await button.isDisabled();
    report.check("R page: add button state matches availability", body.available ? !disabled && label !== "Sold out" : disabled && label === "Sold out", { available: body.available, label, disabled });
    await b.shot(page, "R-product-page");

    const N = FIXTURES.N;
    let nAvailabilityCalls = 0;
    page.on("request", (req) => { if (req.url().includes("/apps/hold-reservation/availability")) nAvailabilityCalls += 1; });
    await page.goto(`${STOREFRONT}/products/${N.handle}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#on-hold-storefront", { state: "attached" });
    await page.waitForTimeout(2500);
    report.check("N page: not marked eligible", !(await page.evaluate(() => document.body.classList.contains("on-hold-eligible-product"))));
    report.check("N page: no availability call (ordinary add is never intercepted)", nAvailabilityCalls === 0, { nAvailabilityCalls });
    report.check("N page: add button untouched", (await page.locator(ADD_BUTTON).first().textContent()).trim() !== "Sold out");
    await b.shot(page, "N-product-page");

    const cart = await page.evaluate(() => fetch("/cart.js").then((r) => r.json()));
    report.check("no side effects: cart still empty", cart.item_count === 0, { item_count: cart.item_count });
    report.check("no side effects: no POST to hold service or cart", mutations.length === 0, mutations);
  } finally {
    await b.close();
  }
  return {};
}

async function reserveRelease({ report, dir }) {
  requireLiveHold();
  const fixture = FIXTURES[flags.fixture || "R"];
  const before = await availability(fixture.variant);
  if (!report.check(`precondition: ${fixture.handle} reservable`, before.body?.available === true, before)) return {};
  const b = await openBrowser(dir);
  let page;
  let hold;
  try {
    page = await (await b.newContext("shopper")).newPage();
    const avail = proxyResponse(page, "/availability");
    await page.goto(`${STOREFRONT}/products/${fixture.handle}`, { waitUntil: "domcontentloaded" });
    await avail;
    await b.shot(page, "before-add");
    const created = proxyResponse(page, "/holds", "POST");
    await page.locator(ADD_BUTTON).first().click();
    const res = await created;
    const body = await res.json();
    hold = { id: body.hold?.id, sessionToken: body.sessionToken };
    fs.writeFileSync(path.join(dir, "hold.json"), JSON.stringify(hold, null, 2));
    const minutes = (Date.parse(body.hold?.expiresAt) - Date.now()) / 60000;
    report.check("POST /holds created an active hold", [200, 201].includes(res.status()) && body.hold?.status === "active", { status: res.status(), hold: body.hold });
    report.check("hold expires in about 10 minutes", minutes > 8 && minutes <= 10.5, { minutes: Number(minutes.toFixed(2)) });
    const line = page.locator(HOLD_LINE).first();
    await line.waitFor({ state: "visible", timeout: 20_000 });
    const text = await line.innerText();
    report.check("drawer shows the reserved line with a countdown", TIMER.test(text) && text.includes("Release reservation"), text);
    report.check("browser kept a hold session token", Boolean(await page.evaluate(() => localStorage.getItem("on-hold:session"))));
    await b.shot(page, "drawer-reserved");
    const nativeCart = await page.evaluate(() => fetch("/cart.js").then((r) => r.json()));
    report.check("reserved item is not in Shopify's native cart", !nativeCart.items.some((i) => String(i.variant_id) === fixture.variant), { items: nativeCart.items.map((i) => i.variant_id) });
    const current = await pageFetch(page, "/apps/hold-reservation/holds/current", { method: "GET" });
    report.check("GET /holds/current returns this hold", current.body?.holds?.some((h) => h.id === hold.id && h.status === "active"), current);
    const row = d1Hold(hold.id);
    report.check("D1 row is active with a Draft Order", row?.skipped || (row?.status === "active" && Boolean(row?.draft_order_name)), row);
    const other = await availability(fixture.variant);
    report.check("second shopper availability recorded (false when stock was 1)", other.status === 200, other);

    const released = proxyResponse(page, `/holds/${hold.id}/release`, "POST");
    await page.locator(`[data-on-hold-release="${hold.id}"]`).first().click();
    const rel = await released;
    report.check("POST /holds/:id/release succeeded", rel.status() === 200, { status: rel.status(), body: await rel.json().catch(() => null) });
    hold.released = rel.status() === 200;
    await page.locator(`[data-on-hold-release="${hold.id}"]`).first().waitFor({ state: "detached", timeout: 20_000 }).catch(() => {});
    report.check("drawer no longer shows the reserved line", (await page.locator(`[data-on-hold-release="${hold.id}"]`).count()) === 0);
    await b.shot(page, "drawer-released");
    const after = await pageFetch(page, "/apps/hold-reservation/holds/current", { method: "GET" });
    report.check("GET /holds/current is empty", !(after.body?.holds ?? []).some((h) => h.id === hold.id), after);
    const finalRow = d1Hold(hold.id);
    report.check("D1 row left the active state", finalRow?.skipped || ["released", "release_requested"].includes(finalRow?.status), finalRow);
    const back = await availability(fixture.variant);
    report.check("fixture reservable again", back.body?.available === true, back);
  } finally {
    await emergencyRelease(page, hold, report).catch(() => {});
    await b.close();
  }
  return { hold };
}

async function mixedCheckout({ report, dir }) {
  requireLiveHold();
  const { R, N } = FIXTURES;
  const before = await availability(R.variant);
  if (!report.check("precondition: R reservable", before.body?.available === true, before)) return {};
  const b = await openBrowser(dir);
  let page;
  let hold;
  try {
    page = await (await b.newContext("shopper")).newPage();
    await page.goto(`${STOREFRONT}/products/${N.handle}`, { waitUntil: "domcontentloaded" });
    const added = page.waitForResponse((r) => r.url().includes("/cart/add") && r.request().method() === "POST", { timeout: 30_000 });
    await page.locator(ADD_BUTTON).first().click();
    report.check("N added through the native cart", (await added).status() === 200);

    const avail = proxyResponse(page, "/availability");
    await page.goto(`${STOREFRONT}/products/${R.handle}`, { waitUntil: "domcontentloaded" });
    await avail;
    const created = proxyResponse(page, "/holds", "POST");
    await page.locator(ADD_BUTTON).first().click();
    const res = await created;
    const body = await res.json();
    hold = { id: body.hold?.id, sessionToken: body.sessionToken };
    fs.writeFileSync(path.join(dir, "hold.json"), JSON.stringify(hold, null, 2));
    report.check("R hold created", [200, 201].includes(res.status()) && body.hold?.status === "active", body.hold);
    await page.locator(HOLD_LINE).first().waitFor({ state: "visible", timeout: 20_000 });
    const drawer = await page.locator("cart-drawer").innerText();
    report.check("drawer shows both R and N", drawer.includes("JLIAT") && drawer.includes("INSTANT"), drawer.slice(0, 600));
    const total = (await page.locator("cart-drawer .totals__total-value").first().textContent()).trim();
    const expected = ((R.cents + N.cents) / 100).toFixed(2);
    report.check(`drawer total counts each item once ($${expected})`, total.includes(expected), total);
    await b.shot(page, "drawer-mixed");

    const prepared = proxyResponse(page, `/holds/${hold.id}/checkout`, "POST");
    await page.locator("#CartDrawer-Checkout").click();
    const prep = await prepared;
    // The browser leaves the page as soon as this answers, so its body is gone; the next check proves where it led.
    report.check("POST /holds/:id/checkout succeeded", prep.status() === 200, { status: prep.status() });
    await page.waitForURL((u) => !u.pathname.startsWith("/products/"), { timeout: 45_000 });
    await page.waitForLoadState("domcontentloaded");
    await page.waitForTimeout(4000);
    const checkoutText = await page.locator("body").innerText();
    report.check("first navigation reached checkout, not 'invoice is not available'", !/not available yet/i.test(checkoutText), page.url());
    report.check("checkout lists R and N", checkoutText.includes("JLIAT") && checkoutText.includes("INSTANT"), checkoutText.slice(0, 800));
    await b.shot(page, "checkout");

    // Leave checkout unpaid. Release R from the full cart page.
    await page.goto(`${STOREFRONT}/cart`, { waitUntil: "domcontentloaded" });
    // The closed drawer holds a hidden copy of the same button; use the one on the page.
    const releaseButton = page.locator(`[data-on-hold-release="${hold.id}"] >> visible=true`).first();
    await releaseButton.waitFor({ state: "visible", timeout: 20_000 });
    await b.shot(page, "cart-page-reserved");
    const released = proxyResponse(page, `/holds/${hold.id}/release`, "POST");
    await releaseButton.click();
    const rel = await released;
    hold.released = rel.status() === 200;
    report.check("released R from the cart page", hold.released, { status: rel.status() });
    const row = d1Hold(hold.id);
    report.check("D1 row left the active state", row?.skipped || ["released", "release_requested"].includes(row?.status), row);
  } finally {
    await emergencyRelease(page, hold, report).catch(() => {});
    await b.close();
  }
  return { hold };
}

async function releaseStranded({ report }) {
  const runDir = flags.run;
  const hold = JSON.parse(fs.readFileSync(path.join(runDir, "hold.json"), "utf8"));
  await emergencyRelease(null, hold, report);
  console.log(JSON.stringify(d1Hold(hold.id)));
  return {};
}

function requireLiveHold() {
  if (flags["live-hold"]) return;
  console.error("This journey reserves real inventory on www.fusetronsound.com and creates a Shopify Draft Order.\nRe-run with --live-hold only when the user has approved live holds for this task.");
  process.exit(2);
}

function setup() {
  fs.mkdirSync(TOOLS_DIR, { recursive: true });
  if (!fs.existsSync(path.join(TOOLS_DIR, "package.json"))) fs.writeFileSync(path.join(TOOLS_DIR, "package.json"), '{"private":true}');
  const r = spawnSync("npm", ["install", `playwright@${PLAYWRIGHT_VERSION}`, "--no-audit", "--no-fund"], { cwd: TOOLS_DIR, stdio: "inherit", shell: true });
  if (r.status !== 0) process.exit(r.status ?? 1);
  console.log(`Playwright ${PLAYWRIGHT_VERSION} installed in ${TOOLS_DIR}. Uses installed Chrome; if absent run: npx --prefix "${TOOLS_DIR}" playwright install chromium`);
}

const journeys = { "service-guards": serviceGuards, "product-page": productPage, "reserve-release": reserveRelease, "mixed-checkout": mixedCheckout, release: releaseStranded };
if (journey === "setup") { setup(); process.exit(0); }
if (!journeys[journey]) {
  console.error(`Unknown journey "${journey ?? ""}". One of: setup, ${Object.keys(journeys).join(", ")}`);
  process.exit(2);
}
if (journey === "reserve-release" || journey === "mixed-checkout") requireLiveHold();
const dir = journey === "release" ? undefined : newRunDir(journey);
const report = makeReport(dir);
let extra = {};
try {
  extra = (await journeys[journey]({ report, dir })) ?? {};
} catch (error) {
  report.check("journey ran to the end without an exception", false, String(error?.stack || error));
}
const summary = report.write({ journey, ...extra });
if (dir) console.log(`Evidence: ${dir}`);
process.exit(summary.failed ? 1 : 0);
