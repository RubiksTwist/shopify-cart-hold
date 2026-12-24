import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it, mock } from "node:test";
import worker from "../src/index.ts";
import {
  CHECKOUT_GRACE_MS,
  READY_POLL_BUDGET_MS,
  SESSION_LOCK_LEASE_MS,
  SHARED_TOKEN_WAIT_MS,
  SHOPIFY_FETCH_TIMEOUT_MS,
  SHOPIFY_RESERVE_GRACE_MS,
} from "../src/domain.ts";
import { createHold, handleDraftOrderWebhook, prepareCheckout } from "../src/holds.ts";
import { activateHold, findHoldById } from "../src/store.ts";

const MIGRATIONS_DIR = path.resolve(import.meta.dirname, "../migrations");

describe("checkout ownership and failure recovery", () => {
  const id = "00000000-0000-0000-0000-000000000088";
  const cases = [
    { name: "foreign session cannot read a hold", method: "GET", suffix: "", session: "other", expected: 404 },
    { name: "foreign session cannot release a hold", method: "POST", suffix: "/release", session: "other", expected: 404 },
    { name: "foreign session cannot check out a hold", method: "POST", suffix: "/checkout", session: "other", expected: 404 },
    { name: "missing session cannot read a hold", method: "GET", suffix: "", session: "", expected: 404 },
    { name: "missing cart payload cannot prepare checkout", method: "POST", suffix: "/checkout", session: "owner", expected: 400 },
    { name: "expired reservation cannot prepare checkout", method: "POST", suffix: "/checkout", session: "owner", expected: 409, expired: true, body: { cartItems: [] } },
    { name: "Shopify checkout failure leaves hold active for retry", method: "POST", suffix: "/checkout", session: "owner", expected: 502, body: { cartItems: [{ variantId: 222, quantity: 1 }] } },
    { name: "Shopify release failure leaves hold active for retry", method: "POST", suffix: "/release", session: "owner", expected: 502 },
    { name: "duplicate reserved lines cannot reach Shopify checkout", method: "POST", suffix: "/checkout", session: "owner", expected: 409, body: { cartItems: [{ variantId: 111, quantity: 1 }, { variantId: 111, quantity: 1 }] } },
  ];
  for (const c of cases) it(c.name, async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const { ctx, flush } = makeCtx();
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("owner")));
    const hash = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
    const expiresAt = new Date(Date.now() + (c.expired ? -60_000 : 600_000)).toISOString();
    sqlite.prepare("INSERT INTO holds (id, shop_domain, variant_id, draft_order_id, invoice_url, session_hash, idempotency_key, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)")
      .run(id, env.SHOPIFY_STORE_DOMAIN, "gid://shopify/ProductVariant/111", "gid://shopify/DraftOrder/88", "https://example/invoice", hash, "failure-test", new Date().toISOString(), expiresAt);
    let checkoutCalls = 0;
    installShopifyFetchMock((query) => {
      if (query.includes("draftOrderUpdate")) {
        checkoutCalls++;
        return { data: { draftOrderUpdate: { draftOrder: null, userErrors: [{ message: "Injected Shopify outage" }] } } };
      }
      if (query.includes("draftOrderDelete")) return { data: { draftOrderDelete: { userErrors: [{ message: "Injected Shopify outage" }] } } };
      throw new Error(`Unexpected query: ${query}`);
    });
    const response = await worker.fetch(new Request(`https://worker.example/holds/${id}${c.suffix}`, {
      method: c.method,
      headers: { "content-type": "application/json", ...(c.session ? { "x-hold-session": c.session } : {}) },
      ...(c.body ? { body: JSON.stringify(c.body) } : {}),
    }), env, ctx);
    assert.equal(response.status, c.expected);
    const body = await response.json();
    assert.equal(typeof body.error, "string");
    assert.equal(body.checkoutUrl, undefined);
    assert.equal(checkoutCalls, c.expected === 502 && c.suffix === "/checkout" ? 1 : 0);
    await flush();
    assert.equal(sqlite.prepare("SELECT status FROM holds WHERE id = ?").get(id)?.status, "active");
    sqlite.close();
  });
});

function createSqliteD1(): { db: D1Database; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(":memory:");
  const migrationFiles = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  for (const file of migrationFiles) {
    sqlite.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));
  }

  const makeStmt = (sql: string, params: unknown[] = []) => ({
    bind(...nextParams: unknown[]) {
      return makeStmt(sql, nextParams);
    },
    async first<T = Record<string, unknown>>(): Promise<T | null> {
      const row = sqlite.prepare(sql).get(...params);
      return (row as T | undefined) ?? null;
    },
    async all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean; meta: Record<string, unknown> }> {
      const results = sqlite.prepare(sql).all(...params) as T[];
      return { results, success: true, meta: {} };
    },
    async run(): Promise<{ success: boolean; meta: { changes: number } }> {
      const info = sqlite.prepare(sql).run(...params);
      return { success: true, meta: { changes: Number(info.changes ?? 0) } };
    },
  });

  const db = {
    prepare(sql: string) {
      return makeStmt(sql);
    },
  } as unknown as D1Database;

  return { db, sqlite };
}

function makeEnv(db: D1Database, overrides: Record<string, unknown> = {}) {
  return {
    DB: db,
    ALLOWED_ORIGIN: "http://localhost:8787,https://fusetronsound-test.myshopify.com",
    ELIGIBLE_PRODUCT_TAG: "on-hold",
    ALLOW_DEMO_ROUTES: "true",
    SHOPIFY_API_SECRET: "test-api-secret",
    SHOPIFY_API_VERSION: "2026-07",
    SHOPIFY_STORE_DOMAIN: "fusetronsound-test.myshopify.com",
    SHOPIFY_CLIENT_ID: "test-client-id",
    SHOPIFY_CLIENT_SECRET: "test-client-secret",
    ...overrides,
  };
}

function makeCtx(): { ctx: ExecutionContext; flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  return {
    ctx,
    async flush() {
      await Promise.allSettled(pending);
    },
  };
}

async function signAppProxyUrl(rawUrl: string, secret: string): Promise<string> {
  const url = new URL(rawUrl);
  const grouped = new Map<string, string[]>();
  for (const [key, value] of url.searchParams) {
    if (key === "signature") continue;
    grouped.set(key, [...(grouped.get(key) ?? []), value]);
  }
  const message = [...grouped.entries()]
    .map(([key, values]) => `${key}=${values.join(",")}`)
    .sort()
    .join("");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
  const signature = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  url.searchParams.set("signature", signature);
  return url.toString();
}

type GraphqlMockHandler = (query: string, variables: Record<string, unknown>) => unknown;
type DraftLine = { variantId: string; quantity: number; customAttributes?: Array<{ key: string; value: string }> };
type Stock = { title?: string; available?: number; tracked?: boolean; policy?: "DENY" | "CONTINUE" };

const draftLinesResponse = (lines: DraftLine[] | undefined, status = "OPEN") => ({
  data: {
    draftOrder: lines
      ? { status, lineItems: { nodes: lines.map((line) => ({ quantity: line.quantity, variant: { id: line.variantId }, customAttributes: line.customAttributes ?? [] })) } }
      : null,
  },
});
const stockResponse = (ids: string[], stockOf: (id: string) => Stock) => ({
  data: {
    nodes: ids.map((id) => {
      const { title = `Item ${id.split("/").pop()}`, available = 25, tracked = true, policy = "DENY" } = stockOf(id);
      return { id, inventoryQuantity: available, inventoryPolicy: policy, product: { title }, inventoryItem: { tracked } };
    }),
  },
});

const originalFetch = globalThis.fetch;

function installShopifyFetchMock(handler: GraphqlMockHandler) {
  const calls: Array<{ url: string; query?: string; variables?: Record<string, unknown> }> = [];
  // Answers the two reads every test's Shopify needs: a draft holds the lines last
  // written to it, and everything is in stock. A test that cares handles them itself.
  const written = new Map<string, DraftLine[]>();
  const answer: GraphqlMockHandler = (query, variables) => {
    try {
      const result = handler(query, variables);
      const lines = (variables.input as { lineItems?: DraftLine[] } | undefined)?.lineItems;
      if (lines && variables.id) written.set(String(variables.id), lines);
      return result;
    } catch (error) {
      if (query.includes("DraftOrderLines")) return draftLinesResponse(written.get(String(variables.id)) ?? []);
      if (query.includes("CheckoutStock")) return stockResponse(variables.ids as string[], () => ({}));
      throw error;
    }
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/admin/oauth/access_token")) {
      calls.push({ url });
      return new Response(JSON.stringify({ access_token: "shpat_test_token", expires_in: 86400 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/graphql.json")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { query: string; variables: Record<string, unknown> };
      calls.push({ url, query: body.query, variables: body.variables });
      const result = answer(body.query, body.variables);
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  }) as typeof fetch;
  return calls;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("hold-worker behavior contract", () => {
  it("handles health, root test page, CORS preflight, and cross-origin rejection", async () => {
    const { db } = createSqliteD1();
    const env = makeEnv(db);
    const { ctx, flush } = makeCtx();

    const health = await worker.fetch(
      new Request("https://worker.example/health", { headers: { origin: "http://localhost:8787" } }),
      env as any,
      ctx,
    );
    assert.equal(health.status, 200);
    assert.equal(health.headers.get("access-control-allow-origin"), "http://localhost:8787");
    assert.deepEqual(await health.json(), { ok: true });

    const forbidden = await worker.fetch(
      new Request("https://worker.example/health", { headers: { origin: "https://evil.example" } }),
      env as any,
      ctx,
    );
    assert.equal(forbidden.status, 403);
    assert.deepEqual(await forbidden.json(), { error: "This storefront is not allowed to use the hold service." });

    const preflight = await worker.fetch(
      new Request("https://worker.example/holds", {
        method: "OPTIONS",
        headers: { origin: "https://fusetronsound-test.myshopify.com" },
      }),
      env as any,
      ctx,
    );
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "https://fusetronsound-test.myshopify.com");
    assert.equal(preflight.headers.get("access-control-allow-methods"), "GET, POST, OPTIONS");

    const page = await worker.fetch(new Request("https://worker.example/"), env as any, ctx);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type") ?? "", /text\/html/);
    assert.match(await page.text(), /One-hour record hold/);

    await flush();
  });

  it("verifies Shopify App Proxy HMAC signatures on /apps/hold-reservation/* routes", async () => {
    const { db } = createSqliteD1();
    const env = makeEnv(db);
    const { ctx, flush } = makeCtx();

    // /health bypasses App Proxy signature check
    const health = await worker.fetch(new Request("https://worker.example/apps/hold-reservation/health"), env as any, ctx);
    assert.equal(health.status, 200);

    // Unsigned proxied request is rejected with 401
    const unsigned = await worker.fetch(
      new Request("https://worker.example/apps/hold-reservation/holds/current"),
      env as any,
      ctx,
    );
    assert.equal(unsigned.status, 401);
    assert.deepEqual(await unsigned.json(), { error: "This storefront request could not be verified." });

    // Valid signed proxied request succeeds
    const ts = Math.floor(Date.now() / 1000);
    const signedUrl = await signAppProxyUrl(
      `https://worker.example/apps/hold-reservation/holds/current?shop=fusetronsound-test.myshopify.com&timestamp=${ts}&logged_in_customer_id=`,
      "test-api-secret",
    );
    const signed = await worker.fetch(new Request(signedUrl), env as any, ctx);
    assert.equal(signed.status, 200);
    assert.deepEqual(await signed.json(), { holds: [] });

    await flush();
  });

  it("checks variant availability via /availability", async () => {
    const { db } = createSqliteD1();
    const env = makeEnv(db);
    const { ctx, flush } = makeCtx();

    installShopifyFetchMock((query, variables) => {
      if (query.includes("productVariant")) {
        const isEligible = variables.id === "gid://shopify/ProductVariant/111";
        return {
          data: {
            productVariant: isEligible
              ? {
                  id: "gid://shopify/ProductVariant/111",
                  availableForSale: true,
                  product: { tags: ["On-Hold", "vinyl"], status: "ACTIVE", tracksInventory: true },
                  inventoryItem: { inventoryLevels: { nodes: [{ quantities: [{ name: "available", quantity: 2 }] }] } },
                }
              : {
                  id: String(variables.id),
                  availableForSale: true,
                  product: { tags: ["regular"], status: "ACTIVE", tracksInventory: true },
                  inventoryItem: { inventoryLevels: { nodes: [{ quantities: [{ name: "available", quantity: 2 }] }] } },
                },
          },
        };
      }
      throw new Error(`Unexpected query: ${query}`);
    });

    const bad = await worker.fetch(new Request("https://worker.example/availability?variantId=abc"), env as any, ctx);
    assert.equal(bad.status, 400);

    const ok = await worker.fetch(new Request("https://worker.example/availability?variantId=111"), env as any, ctx);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { available: true });

    const notEligible = await worker.fetch(new Request("https://worker.example/availability?variantId=222"), env as any, ctx);
    assert.equal(notEligible.status, 200);
    assert.deepEqual(await notEligible.json(), { available: false });

    await flush();
  });

  it("creates, deduplicates, retrieves, prepares checkout, completes, and releases holds", async () => {
    const { db } = createSqliteD1();
    const env = makeEnv(db);
    const { ctx, flush } = makeCtx();

    let updatedLineItems: Array<{ variantId: string; quantity: number }> = [];
    const futureExpiry = new Date(Date.now() + 10 * 60 * 1000).toISOString();

    installShopifyFetchMock((query, variables) => {
      if (query.includes("productVariant")) {
        return {
          data: {
            productVariant: {
              id: String(variables.id),
              availableForSale: true,
              product: { tags: ["on-hold"], status: "ACTIVE", tracksInventory: true },
              inventoryItem: { inventoryLevels: { nodes: [{ quantities: [{ name: "available", quantity: 1 }] }] } },
            },
          },
        };
      }
      if (query.includes("draftOrderCreate")) {
        return {
          data: {
            draftOrderCreate: {
              draftOrder: {
                id: "gid://shopify/DraftOrder/9001",
                name: "#D9001",
                invoiceUrl: "https://fusetronsound-test.myshopify.com/invoices/9001",
                reserveInventoryUntil: futureExpiry,
                status: "OPEN",
              },
              userErrors: [],
            },
          },
        };
      }
      if (query.includes("draftOrderUpdate")) {
        const input = variables.input as { lineItems: Array<{ variantId: string; quantity: number }> };
        updatedLineItems = input.lineItems;
        return {
          data: {
            draftOrderUpdate: {
              draftOrder: {
                id: "gid://shopify/DraftOrder/9001",
                invoiceUrl: "https://fusetronsound-test.myshopify.com/invoices/9001?updated=1",
                reserveInventoryUntil: futureExpiry,
                status: "OPEN",
              },
              userErrors: [],
            },
          },
        };
      }
      if (query.includes("draftOrderDelete")) {
        return {
          data: {
            draftOrderDelete: { deletedId: "gid://shopify/DraftOrder/9001", userErrors: [] },
          },
        };
      }
      if (query.includes("draftOrderComplete")) {
        return {
          data: {
            draftOrderComplete: { userErrors: [] },
          },
        };
      }
      throw new Error(`Unexpected query: ${query}`);
    });

    // Validation errors
    const badQty = await worker.fetch(
      new Request("https://worker.example/holds", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "k-bad-qty" },
        body: JSON.stringify({ variantId: "111", quantity: 2 }),
      }),
      env as any,
      ctx,
    );
    assert.equal(badQty.status, 400);

    // Create hold
    const createdRes = await worker.fetch(
      new Request("https://worker.example/holds", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "k-create-1" },
        body: JSON.stringify({ variantId: "111", sessionToken: "sess-1" }),
      }),
      env as any,
      ctx,
    );
    assert.equal(createdRes.status, 201);
    const createdBody = (await createdRes.json()) as { hold: any; sessionToken: string };
    assert.equal(createdBody.sessionToken, "sess-1");
    assert.equal(createdBody.hold.variantId, "gid://shopify/ProductVariant/111");
    assert.equal(createdBody.hold.status, "active");
    assert.equal(createdBody.hold.draftOrderName, "#D9001");

    // Idempotent replay
    const replayRes = await worker.fetch(
      new Request("https://worker.example/holds", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "k-create-1" },
        body: JSON.stringify({ variantId: "111", sessionToken: "sess-1" }),
      }),
      env as any,
      ctx,
    );
    assert.equal(replayRes.status, 200);
    assert.equal(((await replayRes.json()) as { hold: any }).hold.id, createdBody.hold.id);

    // Same session + variant with new idempotency key returns alreadyHeld: true
    const alreadyHeldRes = await worker.fetch(
      new Request("https://worker.example/holds", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "k-create-2" },
        body: JSON.stringify({ variantId: "111", sessionToken: "sess-1" }),
      }),
      env as any,
      ctx,
    );
    assert.equal(alreadyHeldRes.status, 200);
    const alreadyHeldBody = (await alreadyHeldRes.json()) as { hold: any; alreadyHeld?: boolean };
    assert.equal(alreadyHeldBody.alreadyHeld, true);
    assert.equal(alreadyHeldBody.hold.id, createdBody.hold.id);

    // GET /holds/current
    const currentRes = await worker.fetch(
      new Request("https://worker.example/holds/current", { headers: { "x-hold-session": "sess-1" } }),
      env as any,
      ctx,
    );
    assert.equal(currentRes.status, 200);
    const currentBody = (await currentRes.json()) as { holds: any[] };
    assert.equal(currentBody.holds.length, 1);

    // GET /holds/:id
    const singleRes = await worker.fetch(
      new Request(`https://worker.example/holds/${createdBody.hold.id}`, { headers: { "x-hold-session": "sess-1" } }),
      env as any,
      ctx,
    );
    assert.equal(singleRes.status, 200);
    assert.equal(((await singleRes.json()) as { hold: any }).hold.id, createdBody.hold.id);

    // POST /holds/:id/checkout appends held variant automatically when absent from cartItems
    const checkoutRes = await worker.fetch(
      new Request(`https://worker.example/holds/${createdBody.hold.id}/checkout`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-hold-session": "sess-1" },
        body: JSON.stringify({ cartItems: [{ variantId: "222", quantity: 2 }] }),
      }),
      env as any,
      ctx,
    );
    assert.equal(checkoutRes.status, 200);
    const checkoutBody = (await checkoutRes.json()) as { checkoutUrl: string };
    assert.match(checkoutBody.checkoutUrl, /updated=1/);
    assert.deepEqual(updatedLineItems, [
      { variantId: "gid://shopify/ProductVariant/222", quantity: 2 },
      { variantId: "gid://shopify/ProductVariant/111", quantity: 1 },
    ]);

    // POST /holds/:id/checkout rejects quantity != 1 for held variant
    const badCheckoutRes = await worker.fetch(
      new Request(`https://worker.example/holds/${createdBody.hold.id}/checkout`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-hold-session": "sess-1" },
        body: JSON.stringify({ cartItems: [{ variantId: "111", quantity: 2 }] }),
      }),
      env as any,
      ctx,
    );
    assert.equal(badCheckoutRes.status, 409);

    // POST /holds/:id/release
    const releaseRes = await worker.fetch(
      new Request(`https://worker.example/holds/${createdBody.hold.id}/release`, {
        method: "POST",
        headers: { "x-hold-session": "sess-1" },
      }),
      env as any,
      ctx,
    );
    assert.equal(releaseRes.status, 200);
    assert.equal(((await releaseRes.json()) as { hold: any }).hold.status, "released");

    // Second hold for complete flow
    const secondRes = await worker.fetch(
      new Request("https://worker.example/holds", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "k-create-3" },
        body: JSON.stringify({ variantId: "111", sessionToken: "sess-1" }),
      }),
      env as any,
      ctx,
    );
    assert.equal(secondRes.status, 201);
    const secondHold = ((await secondRes.json()) as { hold: any }).hold;

    const completeRes = await worker.fetch(
      new Request(`https://worker.example/holds/${secondHold.id}/complete`, {
        method: "POST",
        headers: { "x-hold-session": "sess-1" },
      }),
      env as any,
      ctx,
    );
    assert.equal(completeRes.status, 200);
    assert.equal(((await completeRes.json()) as { hold: any }).hold.status, "completed");

    await flush();
  });

  it("serves /demo/catalog, /demo/inventory, and /demo/reset", async () => {
    const { db } = createSqliteD1();
    const env = makeEnv(db);
    const { ctx, flush } = makeCtx();

    installShopifyFetchMock((query) => {
      if (query.includes("HoldCatalog")) {
        return {
          data: {
            products: {
              nodes: [
                {
                  title: "Rare LP",
                  variants: {
                    nodes: [
                      { id: "gid://shopify/ProductVariant/111", title: "Default", price: "45.00", availableForSale: true },
                      { id: "gid://shopify/ProductVariant/112", title: "Sold", price: "45.00", availableForSale: false },
                    ],
                  },
                },
              ],
            },
          },
        };
      }
      if (query.includes("DemoInventory")) {
        return {
          data: {
            nodes: [
              {
                id: "gid://shopify/ProductVariant/111",
                title: "Default",
                product: { title: "Rare LP" },
                inventoryItem: {
                  inventoryLevels: {
                    nodes: [
                      {
                        quantities: [
                          { name: "available", quantity: 3 },
                          { name: "committed", quantity: 2 },
                          { name: "on_hand", quantity: 5 },
                          { name: "reserved", quantity: 0 },
                        ],
                      },
                    ],
                  },
                },
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected query: ${query}`);
    });

    const catalogRes = await worker.fetch(new Request("https://worker.example/demo/catalog"), env as any, ctx);
    assert.equal(catalogRes.status, 200);
    const catalogBody = (await catalogRes.json()) as { variants: Array<{ id: string; label: string }> };
    assert.equal(catalogBody.variants.length, 1);
    assert.equal(catalogBody.variants[0].id, "gid://shopify/ProductVariant/111");

    const invRes = await worker.fetch(
      new Request("https://worker.example/demo/inventory?variantId=111"),
      env as any,
      ctx,
    );
    assert.equal(invRes.status, 200);
    const invBody = (await invRes.json()) as { products: any[] };
    assert.equal(invBody.products[0].available, 3);
    assert.equal(invBody.products[0].shopifyCommitted, 2);
    assert.equal(invBody.products[0].otherCommitted, 2);

    const resetRes = await worker.fetch(new Request("https://worker.example/demo/reset", { method: "POST" }), env as any, ctx);
    assert.equal(resetRes.status, 200);
    assert.deepEqual(await resetRes.json(), { released: 0 });

    await flush();
  });

  it("reconciles expired holds and archives old terminal holds via scheduled()", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const { ctx, flush } = makeCtx();

    const deletedIds: string[] = [];
    installShopifyFetchMock((query, variables) => {
      if (query.includes("draftOrderDelete")) {
        deletedIds.push((variables.input as { id: string }).id);
        return { data: { draftOrderDelete: { deletedId: (variables.input as { id: string }).id, userErrors: [] } } };
      }
      throw new Error(`Unexpected query: ${query}`);
    });

    const past = new Date(Date.now() - 60_000).toISOString();
    const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();

    sqlite
      .prepare(
        "INSERT INTO holds (id, shop_domain, variant_id, draft_order_id, draft_order_name, invoice_url, session_hash, idempotency_key, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)",
      )
      .run("00000000-0000-0000-0000-000000000001", "fusetronsound-test.myshopify.com", "gid://shopify/ProductVariant/111", "gid://shopify/DraftOrder/77", "#D77", "https://example/inv", "hash1", "idem-exp", past, past);

    sqlite
      .prepare(
        "INSERT INTO holds (id, shop_domain, variant_id, session_hash, idempotency_key, status, created_at, released_at) VALUES (?, ?, ?, ?, ?, 'released', ?, ?)",
      )
      .run("00000000-0000-0000-0000-000000000002", "fusetronsound-test.myshopify.com", "gid://shopify/ProductVariant/111", "hash2", "idem-old", oldDate, oldDate);

    await worker.scheduled({} as ScheduledController, env as any, ctx);
    await flush();

    assert.deepEqual(deletedIds, ["gid://shopify/DraftOrder/77"]);
    const expiredRow = sqlite
      .prepare("SELECT status, released_at FROM holds WHERE id = ?")
      .get("00000000-0000-0000-0000-000000000001") as { status: string; released_at: string | null };
    assert.equal(expiredRow.status, "expired");
    assert.ok(expiredRow.released_at);

    const archivedRow = sqlite
      .prepare("SELECT archived_at FROM holds WHERE id = ?")
      .get("00000000-0000-0000-0000-000000000002") as { archived_at: string | null };
    assert.ok(archivedRow.archived_at);
  });

  it("handles ineligible variants (409), force expire, and idempotent release when Draft Order is already gone", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const { ctx, flush } = makeCtx();

    installShopifyFetchMock((query, variables) => {
      if (query.includes("productVariant")) {
        if (variables.id === "gid://shopify/ProductVariant/301") {
          return {
            data: {
              productVariant: {
                id: "gid://shopify/ProductVariant/301",
                availableForSale: true,
                product: { tags: ["not-eligible"], status: "ACTIVE", tracksInventory: true },
                inventoryItem: { inventoryLevels: { nodes: [{ quantities: [{ name: "available", quantity: 1 }] }] } },
              },
            },
          };
        }
        return {
          data: {
            productVariant: {
              id: String(variables.id),
              availableForSale: true,
              product: { tags: ["on-hold"], status: "ACTIVE", tracksInventory: true },
              inventoryItem: { inventoryLevels: { nodes: [{ quantities: [{ name: "available", quantity: 0 }] }] } },
            },
          },
        };
      }
      if (query.includes("draftOrderDelete")) {
        return {
          data: {
            draftOrderDelete: { deletedId: null, userErrors: [{ field: ["id"], message: "Draft order not found" }] },
          },
        };
      }
      throw new Error(`Unexpected query: ${query}`);
    });

    const untagged = await worker.fetch(
      new Request("https://worker.example/holds", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "k-untagged" },
        body: JSON.stringify({ variantId: "301", sessionToken: "sess-edge" }),
      }),
      env as any,
      ctx,
    );
    assert.equal(untagged.status, 409);
    assert.deepEqual(await untagged.json(), { error: "This item is not eligible for a reservation." });

    const outOfStock = await worker.fetch(
      new Request("https://worker.example/holds", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "k-oos" },
        body: JSON.stringify({ variantId: "302", sessionToken: "sess-edge" }),
      }),
      env as any,
      ctx,
    );
    assert.equal(outOfStock.status, 409);
    assert.deepEqual(await outOfStock.json(), { error: "This item is no longer available to reserve." });

    // Seed an active hold whose Shopify Draft Order was already deleted externally
    const sessionDigest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("sess-edge"));
    const sessionHash = [...new Uint8Array(sessionDigest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const future = new Date(Date.now() + 60_000).toISOString();
    sqlite
      .prepare(
        "INSERT INTO holds (id, shop_domain, variant_id, draft_order_id, draft_order_name, invoice_url, session_hash, idempotency_key, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)",
      )
      .run("00000000-0000-0000-0000-000000000099", "fusetronsound-test.myshopify.com", "gid://shopify/ProductVariant/303", "gid://shopify/DraftOrder/99", "#D99", "https://example/inv99", sessionHash, "idem-99", future, future);

    const expireRes = await worker.fetch(
      new Request("https://worker.example/holds/00000000-0000-0000-0000-000000000099/expire", {
        method: "POST",
        headers: { "x-hold-session": "sess-edge" },
      }),
      env as any,
      ctx,
    );
    assert.equal(expireRes.status, 200);
    assert.equal(((await expireRes.json()) as { hold: any }).hold.status, "expired");

    await flush();
  });

  it("enforces production boundaries when ALLOW_DEMO_ROUTES is unset", async () => {
    const { db } = createSqliteD1();
    const env = makeEnv(db, { ALLOW_DEMO_ROUTES: undefined });
    const { ctx, flush } = makeCtx();

    const futureExpiry = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    installShopifyFetchMock((query, variables) => {
      if (query.includes("productVariant")) {
        return {
          data: {
            productVariant: {
              id: String(variables.id),
              availableForSale: true,
              product: { tags: ["on-hold"], status: "ACTIVE", tracksInventory: true },
              inventoryItem: { inventoryLevels: { nodes: [{ quantities: [{ name: "available", quantity: 1 }] }] } },
            },
          },
        };
      }
      if (query.includes("draftOrderCreate")) {
        return {
          data: {
            draftOrderCreate: {
              draftOrder: {
                id: "gid://shopify/DraftOrder/9010",
                name: "#D9010",
                invoiceUrl: "https://fusetron-development.myshopify.com/invoices/9010",
                reserveInventoryUntil: futureExpiry,
                status: "OPEN",
              },
              userErrors: [],
            },
          },
        };
      }
      throw new Error(`Unexpected query: ${query}`);
    });

    // Root returns status page without demo controls
    const rootRes = await worker.fetch(new Request("https://worker.example/"), env as any, ctx);
    assert.equal(rootRes.status, 200);
    const rootHtml = await rootRes.text();
    assert.match(rootHtml, /Fusetron Hold Service/);
    assert.doesNotMatch(rootHtml, /One-hour record hold/);

    // Demo routes are disabled
    for (const [method, route] of [
      ["GET", "/test"],
      ["GET", "/demo/catalog"],
      ["GET", "/demo/inventory"],
      ["POST", "/demo/reset"],
    ] as const) {
      const res = await worker.fetch(new Request(`https://worker.example${route}`, { method }), env as any, ctx);
      assert.equal(res.status, 404, `Expected 404 for ${method} ${route}`);
    }

    // Direct unproxied storefront API routes are rejected
    const directAvail = await worker.fetch(new Request("https://worker.example/availability?variantId=111"), env as any, ctx);
    assert.equal(directAvail.status, 401);
    const directHold = await worker.fetch(
      new Request("https://worker.example/holds", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ variantId: "111", sessionToken: "sess-prod" }),
      }),
      env as any,
      ctx,
    );
    assert.equal(directHold.status, 401);

    // Signed App Proxy create succeeds, but /complete is disabled
    const ts = Math.floor(Date.now() / 1000);
    const createUrl = await signAppProxyUrl(
      `https://worker.example/apps/hold-reservation/holds?shop=fusetronsound-test.myshopify.com&timestamp=${ts}`,
      "test-api-secret",
    );
    const createdRes = await worker.fetch(
      new Request(createUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "k-prod-1" },
        body: JSON.stringify({ variantId: "111", sessionToken: "sess-prod" }),
      }),
      env as any,
      ctx,
    );
    assert.equal(createdRes.status, 201);
    const { hold } = (await createdRes.json()) as { hold: { id: string } };

    const completeUrl = await signAppProxyUrl(
      `https://worker.example/apps/hold-reservation/holds/${hold.id}/complete?shop=fusetronsound-test.myshopify.com&timestamp=${ts}`,
      "test-api-secret",
    );
    const completeRes = await worker.fetch(
      new Request(completeUrl, { method: "POST", headers: { "x-hold-session": "sess-prod" } }),
      env as any,
      ctx,
    );
    assert.equal(completeRes.status, 404);

    // Webhook HMAC verification
    const webhookBody = JSON.stringify({ id: 12345, domain: "fusetronsound-test.myshopify.com" });
    const badWebhook = await worker.fetch(
      new Request("https://worker.example/webhooks/app/uninstalled", {
        method: "POST",
        headers: { "x-shopify-hmac-sha256": "invalid" },
        body: webhookBody,
      }),
      env as any,
      ctx,
    );
    assert.equal(badWebhook.status, 401);

    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode("test-api-secret"),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sigBytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(webhookBody)));
    const validHmac = btoa(String.fromCharCode(...sigBytes));
    const goodWebhook = await worker.fetch(
      new Request("https://worker.example/webhooks/app/uninstalled", {
        method: "POST",
        headers: { "x-shopify-hmac-sha256": validHmac },
        body: webhookBody,
      }),
      env as any,
      ctx,
    );
    assert.equal(goodWebhook.status, 200);
    assert.deepEqual(await goodWebhook.json(), { ok: true });

    await flush();
  });

  it("enables automatic discounts and discount codes, forwards notes/properties, and polls until draft order is ready", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const { ctx, flush } = makeCtx();

    const createInputs: Array<Record<string, unknown>> = [];
    const updateInputs: Array<Record<string, unknown>> = [];
    let readinessPolls = 0;
    const futureExpiry = new Date(Date.now() + 10 * 60 * 1000).toISOString();

    installShopifyFetchMock((query, variables) => {
      if (query.includes("productVariant")) {
        return {
          data: {
            productVariant: {
              id: String(variables.id),
              availableForSale: true,
              product: { tags: ["on-hold"], status: "ACTIVE", tracksInventory: true },
              inventoryItem: { inventoryLevels: { nodes: [{ quantities: [{ name: "available", quantity: 1 }] }] } },
            },
          },
        };
      }
      if (query.includes("draftOrderCreate")) {
        createInputs.push(variables.input as Record<string, unknown>);
        return {
          data: {
            draftOrderCreate: {
              draftOrder: {
                id: "gid://shopify/DraftOrder/9101",
                name: "#D9101",
                invoiceUrl: "https://fusetronsound-test.myshopify.com/invoices/9101",
                reserveInventoryUntil: futureExpiry,
                status: "OPEN",
                ready: true,
              },
              userErrors: [],
            },
          },
        };
      }
      if (query.includes("draftOrderUpdate")) {
        updateInputs.push(variables.input as Record<string, unknown>);
        return {
          data: {
            draftOrderUpdate: {
              draftOrder: {
                id: "gid://shopify/DraftOrder/9101",
                invoiceUrl: "https://fusetronsound-test.myshopify.com/invoices/9101?ready=0",
                reserveInventoryUntil: futureExpiry,
                status: "OPEN",
                ready: false,
              },
              userErrors: [],
            },
          },
        };
      }
      if (query.includes("DraftOrderReadiness")) {
        readinessPolls += 1;
        return {
          data: {
            draftOrder: {
              id: "gid://shopify/DraftOrder/9101",
              invoiceUrl: "https://fusetronsound-test.myshopify.com/invoices/9101?ready=1",
              reserveInventoryUntil: futureExpiry,
              status: "OPEN",
              ready: readinessPolls >= 2,
            },
          },
        };
      }
      throw new Error(`Unexpected query: ${query}`);
    });

    const createRes = await worker.fetch(
      new Request("https://worker.example/holds", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "k-opt1-create" },
        body: JSON.stringify({ variantId: "111", sessionToken: "sess-opt1" }),
      }),
      env as any,
      ctx,
    );
    assert.equal(createRes.status, 201);
    assert.equal(createInputs[0].acceptAutomaticDiscounts, true);
    assert.equal(createInputs[0].allowDiscountCodesInCheckout, true);
    const { hold } = (await createRes.json()) as { hold: { id: string } };

    const checkoutRes = await worker.fetch(
      new Request(`https://worker.example/holds/${hold.id}/checkout`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-hold-session": "sess-opt1" },
        body: JSON.stringify({
          note: "Please pack with stiffeners",
          cartItems: [{ variantId: "222", quantity: 2, properties: { Sleeve: "Poly", _internal: "skip" } }],
        }),
      }),
      env as any,
      ctx,
    );
    assert.equal(checkoutRes.status, 200);
    const checkoutBody = (await checkoutRes.json()) as { checkoutUrl: string };
    assert.match(checkoutBody.checkoutUrl, /ready=1/);
    assert.equal(readinessPolls, 2);
    assert.equal(updateInputs[0].acceptAutomaticDiscounts, true);
    assert.equal(updateInputs[0].allowDiscountCodesInCheckout, true);
    assert.equal(updateInputs[0].note, "Please pack with stiffeners");
    assert.deepEqual(updateInputs[0].lineItems, [
      { variantId: "gid://shopify/ProductVariant/222", quantity: 2, customAttributes: [{ key: "Sleeve", value: "Poly" }] },
      { variantId: "gid://shopify/ProductVariant/111", quantity: 1 },
    ]);

    await flush();
    sqlite.close();
  });

  it("reconciles completed and deleted draft orders via signed Shopify webhooks", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const { ctx, flush } = makeCtx();
    const future = new Date(Date.now() + 600_000).toISOString();

    sqlite
      .prepare(
        "INSERT INTO holds (id, shop_domain, variant_id, draft_order_id, draft_order_name, invoice_url, session_hash, idempotency_key, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)",
      )
      .run("00000000-0000-0000-0000-000000000101", env.SHOPIFY_STORE_DOMAIN, "gid://shopify/ProductVariant/111", "gid://shopify/DraftOrder/5001", "#D5001", "https://example/inv5001", "hash-a", "idem-5001", future, future);

    sqlite
      .prepare(
        "INSERT INTO holds (id, shop_domain, variant_id, draft_order_id, draft_order_name, invoice_url, session_hash, idempotency_key, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)",
      )
      .run("00000000-0000-0000-0000-000000000102", env.SHOPIFY_STORE_DOMAIN, "gid://shopify/ProductVariant/112", "gid://shopify/DraftOrder/5002", "#D5002", "https://example/inv5002", "hash-b", "idem-5002", future, future);

    const signWebhook = async (body: string) => {
      const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode("test-api-secret"),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const sigBytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
      return btoa(String.fromCharCode(...sigBytes));
    };

    const completeBody = JSON.stringify({
      id: 5001,
      admin_graphql_api_id: "gid://shopify/DraftOrder/5001",
      status: "completed",
      order_id: 987654321,
      completed_at: "2026-11-22T02:20:00Z",
    });

    const rejected = await worker.fetch(
      new Request("https://worker.example/webhooks/draft-orders/update", {
        method: "POST",
        headers: { "x-shopify-hmac-sha256": "bad-sig" },
        body: completeBody,
      }),
      env as any,
      ctx,
    );
    assert.equal(rejected.status, 401);

    const completedRes = await worker.fetch(
      new Request("https://worker.example/webhooks/draft-orders/update", {
        method: "POST",
        headers: { "x-shopify-hmac-sha256": await signWebhook(completeBody) },
        body: completeBody,
      }),
      env as any,
      ctx,
    );
    assert.equal(completedRes.status, 200);
    const row1 = sqlite.prepare("SELECT status FROM holds WHERE id = ?").get("00000000-0000-0000-0000-000000000101") as { status: string };
    assert.equal(row1.status, "completed");

    const deleteBody = JSON.stringify({ id: 5002, admin_graphql_api_id: "gid://shopify/DraftOrder/5002" });
    const deletedRes = await worker.fetch(
      new Request("https://worker.example/webhooks/draft-orders/delete", {
        method: "POST",
        headers: { "x-shopify-hmac-sha256": await signWebhook(deleteBody) },
        body: deleteBody,
      }),
      env as any,
      ctx,
    );
    assert.equal(deletedRes.status, 200);
    const row2 = sqlite.prepare("SELECT status FROM holds WHERE id = ?").get("00000000-0000-0000-0000-000000000102") as { status: string };
    assert.equal(row2.status, "released");

    await flush();
    sqlite.close();
  });

  it("shares one Draft Order across multiple reserved items in a session for combined checkout and partial release", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const { ctx, flush } = makeCtx();
    const futureExpiry = new Date(Date.now() + 10 * 60 * 1000).toISOString();

    let createCount = 0;
    let deleteCount = 0;
    const updatedSnapshots: Array<Array<{ variantId: string; quantity: number }>> = [];

    installShopifyFetchMock((query, variables) => {
      if (query.includes("productVariant")) {
        return {
          data: {
            productVariant: {
              id: String(variables.id),
              availableForSale: true,
              product: { tags: ["on-hold"], status: "ACTIVE", tracksInventory: true },
              inventoryItem: { inventoryLevels: { nodes: [{ quantities: [{ name: "available", quantity: 1 }] }] } },
            },
          },
        };
      }
      if (query.includes("draftOrderCreate")) {
        createCount += 1;
        return {
          data: {
            draftOrderCreate: {
              draftOrder: {
                id: "gid://shopify/DraftOrder/7701",
                name: "#D7701",
                invoiceUrl: "https://fusetronsound-test.myshopify.com/invoices/7701",
                reserveInventoryUntil: futureExpiry,
                status: "OPEN",
                ready: true,
              },
              userErrors: [],
            },
          },
        };
      }
      if (query.includes("draftOrderUpdate")) {
        const input = variables.input as { lineItems: Array<{ variantId: string; quantity: number }> };
        updatedSnapshots.push(input.lineItems);
        return {
          data: {
            draftOrderUpdate: {
              draftOrder: {
                id: "gid://shopify/DraftOrder/7701",
                invoiceUrl: "https://fusetronsound-test.myshopify.com/invoices/7701?updated=1",
                reserveInventoryUntil: futureExpiry,
                status: "OPEN",
                ready: true,
              },
              userErrors: [],
            },
          },
        };
      }
      if (query.includes("draftOrderDelete")) {
        deleteCount += 1;
        return { data: { draftOrderDelete: { deletedId: "gid://shopify/DraftOrder/7701", userErrors: [] } } };
      }
      throw new Error(`Unexpected query: ${query}`);
    });

    // Reserve item 111
    const first = await worker.fetch(
      new Request("https://worker.example/holds", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "k-multi-1" },
        body: JSON.stringify({ variantId: "111", sessionToken: "sess-multi" }),
      }),
      env as any,
      ctx,
    );
    assert.equal(first.status, 201);
    const hold1 = ((await first.json()) as { hold: { id: string } }).hold;

    // Reserve item 222 in the same session -> reuses Draft Order #D7701 via draftOrderUpdate
    const second = await worker.fetch(
      new Request("https://worker.example/holds", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "k-multi-2" },
        body: JSON.stringify({ variantId: "222", sessionToken: "sess-multi" }),
      }),
      env as any,
      ctx,
    );
    assert.equal(second.status, 201);
    const hold2 = ((await second.json()) as { hold: { id: string; draftOrderName: string } }).hold;
    assert.equal(createCount, 1);
    assert.equal(hold2.draftOrderName, "#D7701");
    assert.deepEqual(updatedSnapshots[0], [
      { variantId: "gid://shopify/ProductVariant/111", quantity: 1 },
      { variantId: "gid://shopify/ProductVariant/222", quantity: 1 },
    ]);

    // Combined checkout includes regular item 333 + BOTH reserved items 111 and 222
    const checkout = await worker.fetch(
      new Request(`https://worker.example/holds/${hold1.id}/checkout`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-hold-session": "sess-multi" },
        body: JSON.stringify({ cartItems: [{ variantId: "333", quantity: 2 }] }),
      }),
      env as any,
      ctx,
    );
    assert.equal(checkout.status, 200);
    assert.deepEqual(updatedSnapshots[1], [
      { variantId: "gid://shopify/ProductVariant/333", quantity: 2 },
      { variantId: "gid://shopify/ProductVariant/111", quantity: 1 },
      { variantId: "gid://shopify/ProductVariant/222", quantity: 1 },
    ]);

    // Releasing hold1 updates Draft Order to keep hold2 (does NOT delete the Draft Order)
    const release1 = await worker.fetch(
      new Request(`https://worker.example/holds/${hold1.id}/release`, {
        method: "POST",
        headers: { "x-hold-session": "sess-multi" },
      }),
      env as any,
      ctx,
    );
    assert.equal(release1.status, 200);
    assert.equal(deleteCount, 0);
    assert.deepEqual(updatedSnapshots[2], [
      { variantId: "gid://shopify/ProductVariant/222", quantity: 1 },
      { variantId: "gid://shopify/ProductVariant/333", quantity: 2 },
    ]);

    // Releasing the last hold2 deletes the Draft Order
    const release2 = await worker.fetch(
      new Request(`https://worker.example/holds/${hold2.id}/release`, {
        method: "POST",
        headers: { "x-hold-session": "sess-multi" },
      }),
      env as any,
      ctx,
    );
    assert.equal(release2.status, 200);
    assert.equal(deleteCount, 1);

    await flush();
    sqlite.close();
  });
});

describe("hold lifecycle races", () => {
  const eligibleVariant = (id: unknown) => ({
    data: {
      productVariant: {
        id: String(id),
        availableForSale: true,
        product: { tags: ["on-hold"], status: "ACTIVE", tracksInventory: true },
        inventoryItem: { inventoryLevels: { nodes: [{ quantities: [{ name: "available", quantity: 1 }] }] } },
      },
    },
  });
  const createdDraft = (reserveInventoryUntil: unknown) => ({
    data: {
      draftOrderCreate: {
        draftOrder: {
          id: "gid://shopify/DraftOrder/7001",
          name: "#D7001",
          invoiceUrl: "https://fusetronsound-test.myshopify.com/invoices/7001",
          reserveInventoryUntil,
          status: "OPEN",
        },
        userErrors: [],
      },
    },
  });
  const addToCart = (key: string) =>
    new Request("https://worker.example/holds", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ variantId: "111", quantity: 1, sessionToken: "shopper" }),
    });
  const insertCreating = async (sqlite: DatabaseSync, env: ReturnType<typeof makeEnv>, createdAt: string) => {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("shopper")));
    const hash = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
    sqlite.prepare("INSERT INTO holds (id, shop_domain, variant_id, session_hash, idempotency_key, status, created_at) VALUES (?, ?, ?, ?, ?, 'creating', ?)")
      .run("00000000-0000-0000-0000-0000000000c1", env.SHOPIFY_STORE_DOMAIN, "gid://shopify/ProductVariant/111", hash, "cut-off", createdAt);
  };

  it("Shopify keeps the copy reserved 30 minutes past the shopper's 10-minute deadline", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const { ctx, flush } = makeCtx();
    const calls = installShopifyFetchMock((query, variables) => {
      if (query.includes("productVariant")) return eligibleVariant(variables.id);
      if (query.includes("draftOrderCreate")) return createdDraft((variables.input as { reserveInventoryUntil: string }).reserveInventoryUntil);
      throw new Error(`Unexpected query: ${query}`);
    });
    const response = await worker.fetch(addToCart("grace"), env as any, ctx);
    assert.equal(response.status, 201);
    const { hold } = await response.json();
    const shopperDeadline = Date.parse(hold.expiresAt);
    assert.ok(Math.abs(shopperDeadline - (Date.now() + 10 * 60_000)) < 5_000, "shopper sees a 10-minute hold");
    const sent = calls.find((call) => call.query?.includes("draftOrderCreate"))!.variables!.input as { reserveInventoryUntil: string };
    assert.equal(Date.parse(sent.reserveInventoryUntil) - shopperDeadline, 30 * 60_000);
    assert.equal(sqlite.prepare("SELECT expires_at FROM holds").get()?.expires_at, hold.expiresAt);
    await flush();
    sqlite.close();
  });

  it("a hold still being created is never reported as an active reservation", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const { ctx, flush } = makeCtx();
    await insertCreating(sqlite, env, new Date().toISOString());
    installShopifyFetchMock((query, variables) => {
      if (query.includes("productVariant")) return eligibleVariant(variables.id);
      throw new Error(`Unexpected query: ${query}`);
    });
    const response = await worker.fetch(addToCart("again"), env as any, ctx);
    const body = await response.json();
    assert.equal(response.status, 423);
    assert.equal(body.alreadyHeld, undefined);
    assert.equal(body.hold, undefined);
    await flush();
    sqlite.close();
  });

  it("an Add cut off mid-request no longer blocks the shopper: its orphan draft is deleted and the next Add makes a fresh hold", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const { ctx, flush } = makeCtx();
    await insertCreating(sqlite, env, new Date(Date.now() - 3 * 60_000).toISOString());
    const orphanTag = "on-hold-00000000-0000-0000-0000-0000000000c1";
    const order: string[] = [];
    const calls = installShopifyFetchMock((query, variables) => {
      if (query.includes("draftOrders(")) {
        order.push("search");
        return { data: { draftOrders: { nodes: [
          { id: "gid://shopify/DraftOrder/6001", status: "OPEN", tags: ["on-hold-reservation", orphanTag] },
          { id: "gid://shopify/DraftOrder/6002", status: "OPEN", tags: ["on-hold-reservation", `${orphanTag}-other`] },
        ] } } };
      }
      if (query.includes("draftOrderDelete")) {
        order.push(`delete ${(variables.input as { id: string }).id}`);
        return { data: { draftOrderDelete: { deletedId: (variables.input as { id: string }).id, userErrors: [] } } };
      }
      if (query.includes("productVariant")) {
        order.push("stock check");
        return eligibleVariant(variables.id);
      }
      if (query.includes("draftOrderCreate")) return createdDraft((variables.input as { reserveInventoryUntil: string }).reserveInventoryUntil);
      throw new Error(`Unexpected query: ${query}`);
    });
    const response = await worker.fetch(addToCart("after-cut-off"), env as any, ctx);
    const body = await response.json();
    assert.equal(response.status, 201);
    assert.equal(body.hold.status, "active");
    assert.equal(body.alreadyHeld, undefined);
    assert.deepEqual(order.slice(0, 3), ["search", "delete gid://shopify/DraftOrder/6001", "stock check"], "the copy is freed before the stock check");
    assert.equal(calls.find((c) => c.query?.includes("draftOrders("))?.variables?.query, `tag:"${orphanTag}"`);
    const created = calls.find((c) => c.query?.includes("draftOrderCreate"))!.variables!.input as { tags: string[] };
    assert.deepEqual(created.tags, ["on-hold-reservation", `on-hold-${body.hold.id}`]);
    await flush();
    assert.equal(sqlite.prepare("SELECT status FROM holds WHERE idempotency_key = 'cut-off'").get()?.status, "failed");
    sqlite.close();
  });

  it("two shoppers adding the last copy at once: one reservation, the other is told to retry", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    let stock = 1;
    let draftsCreated = 0;
    // Shopify reserves on every Draft Order, even past zero; only the Worker can keep it to one.
    installShopifyFetchMock((query, variables) => {
      if (query.includes("productVariant")) {
        const variant = eligibleVariant(variables.id);
        variant.data.productVariant.inventoryItem.inventoryLevels.nodes[0].quantities[0].quantity = stock;
        return variant;
      }
      if (query.includes("draftOrderCreate")) {
        draftsCreated += 1;
        stock -= 1;
        return createdDraft((variables.input as { reserveInventoryUntil: string }).reserveInventoryUntil);
      }
      throw new Error(`Unexpected query: ${query}`);
    });
    // Shopify answers in milliseconds, not instantly, so both Adds are in flight together.
    const instantShopify = globalThis.fetch;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return instantShopify(...args);
    }) as typeof fetch;
    const shopper = (session: string, key: string) =>
      new Request("https://worker.example/holds", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify({ variantId: "111", quantity: 1, sessionToken: session }),
      });
    const a = makeCtx();
    const b = makeCtx();
    const [first, second] = await Promise.all([
      worker.fetch(shopper("shopper-a", "race-a"), env as any, a.ctx),
      worker.fetch(shopper("shopper-b", "race-b"), env as any, b.ctx),
    ]);
    await Promise.all([a.flush(), b.flush()]);
    assert.deepEqual([first.status, second.status].sort(), [201, 423]);
    assert.equal(draftsCreated, 1);
    const loser = first.status === 423 ? first : second;
    assert.match((await loser.json()).error, /Someone else is reserving this record/);

    // The loser's retry sees the copy is gone instead of reserving it again.
    const retry = await worker.fetch(shopper(first.status === 423 ? "shopper-a" : "shopper-b", "race-retry"), env as any, makeCtx().ctx);
    assert.equal(retry.status, 409);
    assert.equal(draftsCreated, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM holds WHERE status = 'active'").get()?.n, 1);
    sqlite.close();
  });

  it("the same shopper adding twice at once (two tabs) is told their own reservation is being set up", async () => {
    const { db, sqlite } = createSqliteD1();
    // Both tabs pass the same-session check before either inserts its row.
    let arrived = 0;
    let releaseBoth: () => void = () => {};
    const bothChecked = new Promise<void>((resolve) => { releaseBoth = resolve; });
    const barrierDb = {
      prepare(sql: string) {
        const stmt = (db as any).prepare(sql);
        if (!sql.includes("session_hash = ? AND variant_id = ?")) return stmt;
        return {
          bind: (...params: unknown[]) => {
            const bound = stmt.bind(...params);
            return {
              ...bound,
              first: async () => {
                const row = await bound.first();
                if (arrived < 2) {
                  arrived += 1;
                  if (arrived === 2) releaseBoth();
                  await bothChecked;
                }
                return row;
              },
            };
          },
        };
      },
    };
    const env = makeEnv(barrierDb as any);
    installShopifyFetchMock((query, variables) => {
      if (query.includes("productVariant")) return eligibleVariant(variables.id);
      if (query.includes("draftOrderCreate")) return createdDraft((variables.input as { reserveInventoryUntil: string }).reserveInventoryUntil);
      throw new Error(`Unexpected query: ${query}`);
    });
    const instantShopify = globalThis.fetch;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return instantShopify(...args);
    }) as typeof fetch;
    const [first, second] = await Promise.all([
      worker.fetch(addToCart("tab-1"), env as any, makeCtx().ctx),
      worker.fetch(addToCart("tab-2"), env as any, makeCtx().ctx),
    ]);
    assert.deepEqual([first.status, second.status].sort(), [201, 423]);
    const loser = first.status === 423 ? first : second;
    assert.match((await loser.json()).error, /Your reservation is still being set up/);
    sqlite.close();
  });

  it("an Add that outlives the abandon cutoff does not revive its hold and deletes its own draft", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const deleted: string[] = [];
    installShopifyFetchMock((query, variables) => {
      if (query.includes("productVariant")) return eligibleVariant(variables.id);
      if (query.includes("draftOrderCreate")) {
        // While Shopify was slow, cleanup gave up on this Add.
        sqlite.prepare("UPDATE holds SET status = 'failed', last_error = 'Hold creation did not finish.' WHERE status = 'creating'").run();
        return createdDraft((variables.input as { reserveInventoryUntil: string }).reserveInventoryUntil);
      }
      if (query.includes("draftOrderDelete")) {
        deleted.push((variables.input as { id: string }).id);
        return { data: { draftOrderDelete: { deletedId: (variables.input as { id: string }).id, userErrors: [] } } };
      }
      throw new Error(`Unexpected query: ${query}`);
    });
    const response = await worker.fetch(addToCart("slow"), env as any, makeCtx().ctx);
    const body = await response.json();
    assert.equal(response.status, 423);
    assert.match(body.error, /took too long/);
    assert.equal(body.hold, undefined);
    assert.deepEqual(deleted, ["gid://shopify/DraftOrder/7001"]);
    assert.equal(sqlite.prepare("SELECT status FROM holds").get()?.status, "failed");
    const events = (sqlite.prepare("SELECT event_type FROM hold_events").all() as Array<{ event_type: string }>).map((e) => e.event_type);
    assert.equal(events.includes("created"), false);
    sqlite.close();
  });

  it("a failure after Shopify returned the draft deletes it by id, without relying on search", async () => {
    const { db, sqlite } = createSqliteD1();
    // D1 fails the write that would record the new Draft Order.
    const failingDb = {
      prepare(sql: string) {
        if (sql.includes("SET draft_order_id")) {
          return { bind: () => ({ run: async () => { throw new Error("D1 write failed"); } }) };
        }
        return (db as any).prepare(sql);
      },
    };
    const env = makeEnv(failingDb as any);
    const deleted: string[] = [];
    installShopifyFetchMock((query, variables) => {
      if (query.includes("productVariant")) return eligibleVariant(variables.id);
      if (query.includes("draftOrderCreate")) return createdDraft((variables.input as { reserveInventoryUntil: string }).reserveInventoryUntil);
      if (query.includes("draftOrderDelete")) {
        deleted.push((variables.input as { id: string }).id);
        return { data: { draftOrderDelete: { deletedId: (variables.input as { id: string }).id, userErrors: [] } } };
      }
      throw new Error(`Unexpected query: ${query}`);
    });
    const response = await worker.fetch(addToCart("d1-fails"), env as any, makeCtx().ctx);
    assert.equal(response.status, 502);
    assert.equal(sqlite.prepare("SELECT status FROM holds").get()?.status, "failed");
    assert.deepEqual(deleted, ["gid://shopify/DraftOrder/7001"]);
    sqlite.close();
  });

  it("when Shopify's create call itself fails, the hold stays 'creating' for cleanup to search later", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const calls = installShopifyFetchMock((query, variables) => {
      if (query.includes("productVariant")) return eligibleVariant(variables.id);
      if (query.includes("draftOrderCreate")) return { errors: [{ message: "Internal error. Looks like something went wrong on our end." }] };
      throw new Error(`Unexpected query: ${query}`);
    });
    const response = await worker.fetch(addToCart("create-fails"), env as any, makeCtx().ctx);
    assert.equal(response.status, 502);
    const row = sqlite.prepare("SELECT status, last_error FROM holds").get() as { status: string; last_error: string };
    assert.equal(row.status, "creating");
    assert.match(row.last_error, /Internal error/);
    assert.equal(calls.some((c) => c.query?.includes("draftOrders(") || c.query?.includes("draftOrderDelete")), false);
    sqlite.close();
  });

  it("a slow Add on a shared draft rolls back to the holds active now, not the ones it saw earlier", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("shopper")));
    const hash = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
    const later = new Date(Date.now() + 8 * 60_000).toISOString();
    const sibling = sqlite.prepare("INSERT INTO holds (id, shop_domain, variant_id, draft_order_id, draft_order_name, invoice_url, session_hash, idempotency_key, status, created_at, expires_at) VALUES (?, ?, ?, 'gid://shopify/DraftOrder/5001', '#D5001', 'https://example/invoice', ?, ?, 'active', ?, ?)");
    sibling.run("00000000-0000-0000-0000-0000000000a1", env.SHOPIFY_STORE_DOMAIN, "gid://shopify/ProductVariant/201", hash, "sib-1", new Date(Date.now() - 2000).toISOString(), later);
    sibling.run("00000000-0000-0000-0000-0000000000a2", env.SHOPIFY_STORE_DOMAIN, "gid://shopify/ProductVariant/202", hash, "sib-2", new Date(Date.now() - 1000).toISOString(), later);
    const updates: string[][] = [];
    installShopifyFetchMock((query, variables) => {
      if (query.includes("productVariant")) return eligibleVariant(variables.id);
      if (query.includes("draftOrderUpdate")) {
        const lines = (variables.input as { lineItems: Array<{ variantId: string }> }).lineItems.map((l) => l.variantId);
        updates.push(lines);
        if (updates.length === 1) {
          // While Shopify was slow: the shopper released sibling 202 and cleanup gave up on this Add.
          sqlite.prepare("UPDATE holds SET status = 'released', released_at = ? WHERE idempotency_key = 'sib-2'").run(new Date().toISOString());
          sqlite.prepare("UPDATE holds SET status = 'failed' WHERE status = 'creating'").run();
        }
        return { data: { draftOrderUpdate: { draftOrder: { id: "gid://shopify/DraftOrder/5001", invoiceUrl: "https://example/invoice", reserveInventoryUntil: later, status: "OPEN" }, userErrors: [] } } };
      }
      throw new Error(`Unexpected query: ${query}`);
    });
    const response = await worker.fetch(addToCart("shared-slow"), env as any, makeCtx().ctx);
    assert.equal(response.status, 423);
    assert.deepEqual(updates[0], ["gid://shopify/ProductVariant/201", "gid://shopify/ProductVariant/202", "gid://shopify/ProductVariant/111"]);
    assert.deepEqual(updates[1], ["gid://shopify/ProductVariant/201"]);
    sqlite.close();
  });

  it("a new Add fails another shopper's stalled Add first, so its late activation cannot double-reserve", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    // Shopper A's Add has been stuck in Shopify for 70 s; its row is still 'creating'.
    const stalled = "00000000-0000-0000-0000-0000000000b1";
    sqlite.prepare("INSERT INTO holds (id, shop_domain, variant_id, session_hash, idempotency_key, status, created_at) VALUES (?, ?, ?, ?, ?, 'creating', ?)")
      .run(stalled, env.SHOPIFY_STORE_DOMAIN, "gid://shopify/ProductVariant/111", "shopper-a-hash", "stalled", new Date(Date.now() - 70_000).toISOString());
    installShopifyFetchMock((query, variables) => {
      if (query.includes("draftOrders(")) return { data: { draftOrders: { nodes: [] } } };
      if (query.includes("productVariant")) return eligibleVariant(variables.id);
      if (query.includes("draftOrderCreate")) return createdDraft((variables.input as { reserveInventoryUntil: string }).reserveInventoryUntil);
      throw new Error(`Unexpected query: ${query}`);
    });
    // Call createHold directly: worker.fetch also starts reconcile in the background,
    // which may or may not fail A's row first. B's Add must not depend on that.
    const response = await createHold(addToCart("shopper-b"), env as any);
    assert.equal(response.status, 201);
    assert.equal(sqlite.prepare("SELECT status FROM holds WHERE id = ?").get(stalled)?.status, "failed");
    // A's Shopify call finally returns: its activation is refused.
    const late = await activateHold(env as any, { holdId: stalled, draftOrderId: "gid://shopify/DraftOrder/9999", draftOrderName: "#D9999", invoiceUrl: "https://example/i", expiresAt: new Date(Date.now() + 600_000).toISOString() });
    assert.equal(late, null);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM holds WHERE status = 'active'").get()?.n, 1);
    sqlite.close();
  });

  it("deleting a draft that cleanup already removed is not logged as a cleanup failure", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    installShopifyFetchMock((query, variables) => {
      if (query.includes("productVariant")) return eligibleVariant(variables.id);
      if (query.includes("draftOrderCreate")) {
        sqlite.prepare("UPDATE holds SET status = 'failed' WHERE status = 'creating'").run();
        return createdDraft((variables.input as { reserveInventoryUntil: string }).reserveInventoryUntil);
      }
      if (query.includes("draftOrderDelete")) {
        return { data: { draftOrderDelete: { deletedId: null, userErrors: [{ field: ["id"], message: "Draft order not found" }] } } };
      }
      throw new Error(`Unexpected query: ${query}`);
    });
    const response = await worker.fetch(addToCart("already-gone"), env as any, makeCtx().ctx);
    assert.equal(response.status, 423);
    const events = (sqlite.prepare("SELECT event_type FROM hold_events").all() as Array<{ event_type: string }>).map((e) => e.event_type);
    assert.deepEqual(events, []);
    sqlite.close();
  });

  it("a cut-off Add stops blocking the record after one minute", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    await insertCreating(sqlite, env, new Date(Date.now() - 70_000).toISOString());
    installShopifyFetchMock((query) => {
      if (query.includes("draftOrders(")) return { data: { draftOrders: { nodes: [] } } };
      throw new Error(`Unexpected query: ${query}`);
    });
    const { ctx, flush } = makeCtx();
    await worker.scheduled({} as ScheduledController, env as any, ctx);
    await flush();
    assert.equal(sqlite.prepare("SELECT status FROM holds").get()?.status, "failed");
    sqlite.close();
  });

  it("two cleanups racing on one abandoned hold fail it and delete its orphan once", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    await insertCreating(sqlite, env, new Date(Date.now() - 3 * 60_000).toISOString());
    const orphanTag = "on-hold-00000000-0000-0000-0000-0000000000c1";
    let deletes = 0;
    installShopifyFetchMock((query) => {
      if (query.includes("draftOrders(")) return { data: { draftOrders: { nodes: [{ id: "gid://shopify/DraftOrder/6001", status: "OPEN", tags: [orphanTag] }] } } };
      if (query.includes("draftOrderDelete")) {
        deletes += 1;
        return { data: { draftOrderDelete: { deletedId: "gid://shopify/DraftOrder/6001", userErrors: [] } } };
      }
      throw new Error(`Unexpected query: ${query}`);
    });
    const a = makeCtx();
    const b = makeCtx();
    await Promise.all([worker.scheduled({} as ScheduledController, env as any, a.ctx), worker.scheduled({} as ScheduledController, env as any, b.ctx)]);
    await Promise.all([a.flush(), b.flush()]);
    const events = (sqlite.prepare("SELECT event_type FROM hold_events").all() as Array<{ event_type: string }>).map((e) => e.event_type);
    assert.deepEqual(events, ["failed", "orphan_draft_deleted"]);
    assert.equal(deletes, 1);
    sqlite.close();
  });

  it("a failed orphan lookup still frees the shopper and is recorded", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    await insertCreating(sqlite, env, new Date(Date.now() - 3 * 60_000).toISOString());
    installShopifyFetchMock((query) => {
      if (query.includes("draftOrders(")) return { errors: [{ message: "Throttled" }] };
      throw new Error(`Unexpected query: ${query}`);
    });
    const { ctx, flush } = makeCtx();
    await worker.scheduled({} as ScheduledController, env as any, ctx);
    await flush();
    assert.equal(sqlite.prepare("SELECT status FROM holds").get()?.status, "failed");
    const events = (sqlite.prepare("SELECT event_type, details FROM hold_events").all() as Array<{ event_type: string; details: string }>);
    assert.deepEqual(events.map((e) => e.event_type), ["failed", "orphan_draft_cleanup_failed"]);
    assert.equal(events[1].details, "Throttled");
    sqlite.close();
  });

  it("the scheduled reconcile fails abandoned creating holds and leaves fresh ones alone", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    await insertCreating(sqlite, env, new Date(Date.now() - 3 * 60_000).toISOString());
    sqlite.prepare("INSERT INTO holds (id, shop_domain, variant_id, session_hash, idempotency_key, status, created_at) VALUES (?, ?, ?, ?, ?, 'creating', ?)")
      .run("00000000-0000-0000-0000-0000000000c2", env.SHOPIFY_STORE_DOMAIN, "gid://shopify/ProductVariant/222", "other", "in-flight", new Date().toISOString());
    installShopifyFetchMock((query) => {
      if (query.includes("draftOrders(")) return { data: { draftOrders: { nodes: [] } } };
      throw new Error(`Unexpected query: ${query}`);
    });
    const { ctx, flush } = makeCtx();
    await worker.scheduled({} as ScheduledController, env as any, ctx);
    await flush();
    const statuses = Object.fromEntries(
      (sqlite.prepare("SELECT idempotency_key, status FROM holds").all() as Array<{ idempotency_key: string; status: string }>).map((r) => [r.idempotency_key, r.status]),
    );
    assert.deepEqual(statuses, { "cut-off": "failed", "in-flight": "creating" });
    sqlite.close();
  });
});

describe("Shopify access token", () => {
  // A fresh copy of the module has no token yet, like a Worker that just started.
  let copies = 0;
  const coldShopify = async (): Promise<typeof import("../src/shopify.ts")> => import(`../src/shopify.ts?cold=${++copies}`);
  const tokenResponse = () => Response.json({ access_token: "shpat_test_token", expires_in: 86400 });
  const installTokenMock = (requestToken: (attempt: number) => Promise<Response>) => {
    const seen = { tokenRequests: 0 };
    globalThis.fetch = (async (input: RequestInfo | URL) =>
      String(input).endsWith("/admin/oauth/access_token") ? requestToken(++seen.tokenRequests) : Response.json({ data: {} })) as typeof fetch;
    return seen;
  };
  const env = makeEnv({} as D1Database) as any;

  afterEach(() => mock.timers.reset());

  it("a visitor who leaves during the token request does not hold up the visitors after them", { timeout: 5_000 }, async () => {
    const { shopifyGraphql } = await coldShopify();
    // Cloudflare drops the first visitor's request when they leave, so it never settles.
    const seen = installTokenMock((attempt) => (attempt === 1 ? new Promise(() => {}) : Promise.resolve(tokenResponse())));
    mock.timers.enable({ apis: ["setTimeout"] });
    void shopifyGraphql(env, "query A", {});
    const next = shopifyGraphql(env, "query B", {});
    mock.timers.tick(SHARED_TOKEN_WAIT_MS);
    assert.deepEqual(await next, { data: {} });
    assert.deepEqual(await shopifyGraphql(env, "query C", {}), { data: {} });
    assert.equal(seen.tokenRequests, 2);
  });

  it("visitors who arrive together share one token request", async () => {
    const { shopifyGraphql } = await coldShopify();
    const seen = installTokenMock(async () => tokenResponse());
    await Promise.all(Array.from({ length: 5 }, () => shopifyGraphql(env, "query", {})));
    assert.equal(seen.tokenRequests, 1);
  });

  it("a failed token request is retried by the visitor who was waiting on it", async () => {
    const { shopifyGraphql } = await coldShopify();
    const seen = installTokenMock(async (attempt) => (attempt === 1 ? new Response("busy", { status: 503 }) : tokenResponse()));
    const [first, second] = await Promise.allSettled([shopifyGraphql(env, "query A", {}), shopifyGraphql(env, "query B", {})]);
    assert.deepEqual([first.status, second.status], ["rejected", "fulfilled"]);
    assert.equal(seen.tokenRequests, 2);
  });
});

describe("shared Draft Order writes and checkout expiry", () => {
  const sessionHashOf = async (session: string) => {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(session)));
    return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
  };
  const variantGid = (id: string) => `gid://shopify/ProductVariant/${id}`;
  const add = (variant: string, key: string) =>
    new Request("https://worker.example/holds", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ variantId: variant, quantity: 1, sessionToken: "shopper" }),
    });
  const insertActive = async (
    sqlite: DatabaseSync,
    id: string,
    variant: string,
    draft: string,
    expiresAt: string,
    checkoutStartedAt: string | null = null,
  ) => {
    sqlite.prepare("INSERT INTO holds (id, shop_domain, variant_id, draft_order_id, draft_order_name, invoice_url, session_hash, idempotency_key, status, created_at, expires_at, checkout_started_at) VALUES (?, 'fusetronsound-test.myshopify.com', ?, ?, '#D1', 'https://example/invoice', ?, ?, 'active', ?, ?, ?)")
      .run(id, variantGid(variant), draft, await sessionHashOf("shopper"), `key-${id}`, new Date(Date.now() - 5000).toISOString(), expiresAt, checkoutStartedAt);
  };

  // A Shopify stand-in that keeps each Draft Order's lines. draftOrderUpdate replaces
  // them, as Shopify does, and every call takes a few milliseconds.
  const fakeShopify = (drafts: Map<string, string[]>) => {
    let created = 0;
    const calls = installShopifyFetchMock((query, variables) => {
      if (query.includes("productVariant")) {
        return {
          data: {
            productVariant: {
              id: String(variables.id),
              availableForSale: true,
              product: { tags: ["on-hold"], status: "ACTIVE", tracksInventory: true },
              inventoryItem: { inventoryLevels: { nodes: [{ quantities: [{ name: "available", quantity: 1 }] }] } },
            },
          },
        };
      }
      const input = variables.input as { lineItems?: Array<{ variantId: string }>; id?: string };
      if (query.includes("draftOrderCreate")) {
        created += 1;
        const id = `gid://shopify/DraftOrder/${9000 + created}`;
        drafts.set(id, input.lineItems!.map((line) => line.variantId));
        return { data: { draftOrderCreate: { draftOrder: { id, name: `#D${9000 + created}`, invoiceUrl: `https://example/invoices/${created}`, status: "OPEN", ready: true }, userErrors: [] } } };
      }
      if (query.includes("draftOrderUpdate")) {
        const id = String(variables.id);
        if (!drafts.has(id)) return { data: { draftOrderUpdate: { draftOrder: null, userErrors: [{ message: "Draft order not found" }] } } };
        drafts.set(id, input.lineItems!.map((line) => line.variantId));
        return { data: { draftOrderUpdate: { draftOrder: { id, invoiceUrl: "https://example/invoice", status: "OPEN", ready: true }, userErrors: [] } } };
      }
      if (query.includes("draftOrderDelete")) {
        drafts.delete(input.id!);
        return { data: { draftOrderDelete: { deletedId: input.id, userErrors: [] } } };
      }
      throw new Error(`Unexpected query: ${query}`);
    });
    const instant = globalThis.fetch;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return instant(...args);
    }) as typeof fetch;
    return calls;
  };

  it("two records added at once by one shopper both stay reserved on their shared Draft Order", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const draft = "gid://shopify/DraftOrder/5001";
    const drafts = new Map([[draft, [variantGid("201")]]]);
    await insertActive(sqlite, "00000000-0000-0000-0000-0000000000e1", "201", draft, new Date(Date.now() + 8 * 60_000).toISOString());
    fakeShopify(drafts);
    const a = makeCtx();
    const b = makeCtx();
    const responses = await Promise.all([
      worker.fetch(add("111", "pair-1"), env as any, a.ctx),
      worker.fetch(add("112", "pair-2"), env as any, b.ctx),
    ]);
    await Promise.all([a.flush(), b.flush()]);
    assert.deepEqual(responses.map((response) => response.status), [201, 201]);
    assert.deepEqual([...drafts.get(draft)!].sort(), [variantGid("111"), variantGid("112"), variantGid("201")]);
    sqlite.close();
  });

  it("a shopper's first two Adds at once share one Draft Order", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const drafts = new Map<string, string[]>();
    fakeShopify(drafts);
    const a = makeCtx();
    const b = makeCtx();
    const responses = await Promise.all([
      worker.fetch(add("111", "first-1"), env as any, a.ctx),
      worker.fetch(add("112", "first-2"), env as any, b.ctx),
    ]);
    await Promise.all([a.flush(), b.flush()]);
    assert.deepEqual(responses.map((response) => response.status), [201, 201]);
    assert.equal(drafts.size, 1);
    assert.deepEqual([...drafts.values()][0].sort(), [variantGid("111"), variantGid("112")]);
    const draftIds = sqlite.prepare("SELECT DISTINCT draft_order_id FROM holds WHERE status = 'active'").all();
    assert.equal(draftIds.length, 1);
    sqlite.close();
  });

  it("releasing one record while adding another leaves exactly the held records on the Draft Order", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const draft = "gid://shopify/DraftOrder/5002";
    const drafts = new Map([[draft, [variantGid("201"), variantGid("202")]]]);
    const later = new Date(Date.now() + 8 * 60_000).toISOString();
    await insertActive(sqlite, "00000000-0000-0000-0000-0000000000e2", "201", draft, later);
    await insertActive(sqlite, "00000000-0000-0000-0000-0000000000e3", "202", draft, later);
    fakeShopify(drafts);
    // The release reaches Shopify first, but Shopify is slow to apply it, so the Add runs in between.
    const shopify = globalThis.fetch;
    let updates = 0;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      if (String(args[1]?.body ?? "").includes("draftOrderUpdate") && ++updates === 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return shopify(...args);
    }) as typeof fetch;
    const a = makeCtx();
    const b = makeCtx();
    const [released, added] = await Promise.all([
      worker.fetch(new Request("https://worker.example/holds/00000000-0000-0000-0000-0000000000e2/release", {
        method: "POST",
        headers: { "x-hold-session": "shopper" },
      }), env as any, a.ctx),
      worker.fetch(add("111", "during-release"), env as any, b.ctx),
    ]);
    await Promise.all([a.flush(), b.flush()]);
    assert.equal(released.status, 200);
    assert.equal(added.status, 201);
    assert.deepEqual([...drafts.get(draft)!].sort(), [variantGid("111"), variantGid("202")]);
    sqlite.close();
  });

  it("while another request is updating the shopper's Draft Order, Add, release and checkout wait, then ask to retry", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const draft = "gid://shopify/DraftOrder/5003";
    const drafts = new Map([[draft, [variantGid("201")]]]);
    await insertActive(sqlite, "00000000-0000-0000-0000-0000000000e4", "201", draft, new Date(Date.now() + 8 * 60_000).toISOString());
    // A request that is still running holds the shopper's lock.
    sqlite.prepare("INSERT INTO session_locks (session_hash, token, expires_at) VALUES (?, 'other-request', ?)")
      .run(await sessionHashOf("shopper"), new Date(Date.now() + 60_000).toISOString());
    const calls = fakeShopify(drafts);
    const hold = "https://worker.example/holds/00000000-0000-0000-0000-0000000000e4";
    const started = Date.now();
    const responses = await Promise.all([
      worker.fetch(add("111", "busy-add"), env as any, makeCtx().ctx),
      worker.fetch(new Request(`${hold}/release`, { method: "POST", headers: { "x-hold-session": "shopper" } }), env as any, makeCtx().ctx),
      worker.fetch(new Request(`${hold}/checkout`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-hold-session": "shopper" },
        body: JSON.stringify({ cartItems: [] }),
      }), env as any, makeCtx().ctx),
    ]);
    assert.deepEqual(responses.map((response) => response.status), [423, 423, 423]);
    for (const response of responses) assert.match((await response.json()).error, /try again|Checkout again/);
    assert.ok(Date.now() - started >= 3_000, "each request waited for the lock before giving up");
    assert.equal(calls.filter((call) => /draftOrder(Create|Update|Delete)/.test(call.query ?? "")).length, 0);
    assert.deepEqual(drafts.get(draft), [variantGid("201")]);
    assert.equal(sqlite.prepare("SELECT status FROM holds WHERE idempotency_key = 'busy-add'").get()?.status, "failed");
    assert.equal(sqlite.prepare("SELECT status FROM holds WHERE id = '00000000-0000-0000-0000-0000000000e4'").get()?.status, "active");
    sqlite.close();
  });

  it("a lock left by a request that was cut off is taken over once its lease runs out", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    sqlite.prepare("INSERT INTO session_locks (session_hash, token, expires_at) VALUES (?, 'cut-off', ?)")
      .run(await sessionHashOf("shopper"), new Date(Date.now() - 1000).toISOString());
    const drafts = new Map<string, string[]>();
    fakeShopify(drafts);
    const response = await worker.fetch(add("111", "after-cut-off"), env as any, makeCtx().ctx);
    assert.equal(response.status, 201);
    assert.equal(drafts.size, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM session_locks").get()?.n, 0);
    sqlite.close();
  });

  it("a Draft Order whose checkout has started is kept past the shopper's deadline, then deleted after the checkout grace", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const inCheckout = "gid://shopify/DraftOrder/5004";
    const noCheckout = "gid://shopify/DraftOrder/5005";
    const drafts = new Map([
      [inCheckout, [variantGid("201"), variantGid("202")]],
      [noCheckout, [variantGid("203")]],
    ]);
    const justExpired = new Date(Date.now() - 60_000).toISOString();
    // Checkout started on the shared draft before the shopper's second Add, so only one of its holds records it.
    await insertActive(sqlite, "00000000-0000-0000-0000-0000000000e5", "201", inCheckout, justExpired, new Date(Date.now() - 2 * 60_000).toISOString());
    await insertActive(sqlite, "00000000-0000-0000-0000-0000000000e6", "202", inCheckout, justExpired);
    await insertActive(sqlite, "00000000-0000-0000-0000-0000000000e7", "203", noCheckout, justExpired);
    fakeShopify(drafts);
    const first = makeCtx();
    await worker.scheduled({} as ScheduledController, env as any, first.ctx);
    await first.flush();
    assert.deepEqual([...drafts.keys()], [inCheckout], "only the draft without a checkout is deleted at the deadline");
    const statusOf = (id: string) => sqlite.prepare("SELECT status FROM holds WHERE id = ?").get(id)?.status;
    assert.equal(statusOf("00000000-0000-0000-0000-0000000000e5"), "active");
    assert.equal(statusOf("00000000-0000-0000-0000-0000000000e6"), "active");
    assert.equal(statusOf("00000000-0000-0000-0000-0000000000e7"), "expired");

    const pastGrace = new Date(Date.now() - CHECKOUT_GRACE_MS - 60_000).toISOString();
    sqlite.prepare("UPDATE holds SET expires_at = ? WHERE draft_order_id = ?").run(pastGrace, inCheckout);
    const second = makeCtx();
    await worker.scheduled({} as ScheduledController, env as any, second.ctx);
    await second.flush();
    assert.equal(drafts.size, 0);
    assert.equal(statusOf("00000000-0000-0000-0000-0000000000e5"), "expired");
    assert.equal(statusOf("00000000-0000-0000-0000-0000000000e6"), "expired");
    sqlite.close();
  });

  it("a checkout that finishes while the expiry pass waits for the lock keeps its Draft Order", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const draft = "gid://shopify/DraftOrder/5006";
    const drafts = new Map([[draft, [variantGid("201")]]]);
    const id = "00000000-0000-0000-0000-0000000000e8";
    await insertActive(sqlite, id, "201", draft, new Date(Date.now() - 1000).toISOString());
    // Checkout is still running and holds the lock when the deadline passes.
    sqlite.prepare("INSERT INTO session_locks (session_hash, token, expires_at) VALUES (?, 'checkout', ?)")
      .run(await sessionHashOf("shopper"), new Date(Date.now() + 800).toISOString());
    fakeShopify(drafts);
    const { ctx, flush } = makeCtx();
    await worker.scheduled({} as ScheduledController, env as any, ctx);
    await new Promise((resolve) => setTimeout(resolve, 300));
    sqlite.prepare("UPDATE holds SET checkout_started_at = ? WHERE id = ?").run(new Date().toISOString(), id);
    await flush();
    assert.deepEqual(drafts.get(draft), [variantGid("201")]);
    assert.equal(sqlite.prepare("SELECT status FROM holds WHERE id = ?").get(id)?.status, "active");
    sqlite.close();
  });

  it("adding the same record again while its old hold is past the deadline asks the shopper to wait", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const draft = "gid://shopify/DraftOrder/5007";
    const drafts = new Map([[draft, [variantGid("201")]]]);
    await insertActive(sqlite, "00000000-0000-0000-0000-0000000000e9", "201", draft, new Date(Date.now() - 60_000).toISOString(), new Date(Date.now() - 2 * 60_000).toISOString());
    const calls = fakeShopify(drafts);
    const { ctx, flush } = makeCtx();
    const response = await worker.fetch(add("201", "again-in-grace"), env as any, ctx);
    await flush();
    const body = await response.json();
    assert.equal(response.status, 423);
    assert.equal(body.alreadyHeld, undefined);
    assert.equal(body.hold, undefined);
    assert.match(body.error, /still being closed/);
    assert.equal(calls.filter((call) => /draftOrder(Create|Update|Delete)/.test(call.query ?? "")).length, 0);
    sqlite.close();
  });

  it("a release whose Shopify call times out stops counting as held, and the expiry pass finishes it from D1", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const id = "00000000-0000-0000-0000-0000000000ea";
    const draft = "gid://shopify/DraftOrder/5008";
    const later = new Date(Date.now() + 8 * 60_000).toISOString();
    await insertActive(sqlite, id, "201", draft, later);
    await insertActive(sqlite, "00000000-0000-0000-0000-0000000000eb", "202", draft, later);
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/admin/oauth/access_token")) {
        return new Response(JSON.stringify({ access_token: "shpat_test_token", expires_in: 86400 }), { status: 200 });
      }
      // Shopify hangs: only the request's own timeout ends the call.
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    }) as typeof fetch;
    const started = Date.now();
    const response = await worker.fetch(new Request(`https://worker.example/holds/${id}/release`, {
      method: "POST",
      headers: { "x-hold-session": "shopper" },
    }), env as any, makeCtx().ctx);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).hold.status, "release_requested");
    assert.ok(Date.now() - started < SESSION_LOCK_LEASE_MS, "the request ended well inside its lease");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM session_locks").get()?.n, 0);
    assert.equal(sqlite.prepare("SELECT status FROM holds WHERE id = ?").get(id)?.status, "release_requested");

    // Shopify answers again (it never applied the change). The shopper's next request
    // lists the hold as not active, and its expiry pass rebuilds the draft from D1.
    const drafts = new Map([[draft, [variantGid("201"), variantGid("202")]]]);
    fakeShopify(drafts);
    const pass = makeCtx();
    const current = await worker.fetch(new Request("https://worker.example/holds/current", { headers: { "x-hold-session": "shopper" } }), env as any, pass.ctx);
    const listed = (await current.json()).holds as Array<{ id: string; status: string }>;
    assert.deepEqual(listed.filter((hold) => hold.status === "active").map((hold) => hold.id), ["00000000-0000-0000-0000-0000000000eb"]);
    await pass.flush();
    assert.deepEqual(drafts.get(draft), [variantGid("202")]);
    assert.equal(sqlite.prepare("SELECT status FROM holds WHERE id = ?").get(id)?.status, "released");
    sqlite.close();
  });

  it("a checkout after a timed-out release settles it, so the expiry pass doesn't strip the invoice's cart items", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const draft = "gid://shopify/DraftOrder/5011";
    const later = new Date(Date.now() + 8 * 60_000).toISOString();
    await insertActive(sqlite, "00000000-0000-0000-0000-0000000000ee", "201", draft, later);
    await insertActive(sqlite, "00000000-0000-0000-0000-0000000000ef", "202", draft, later);
    sqlite.prepare("UPDATE holds SET status = 'release_requested' WHERE id = '00000000-0000-0000-0000-0000000000ef'").run();
    const drafts = new Map([[draft, [variantGid("201"), variantGid("202")]]]);
    fakeShopify(drafts);
    // Called directly, so no background pass finishes the pending release before checkout writes.
    const checkout = await prepareCheckout(new Request("https://worker.example/holds/00000000-0000-0000-0000-0000000000ee/checkout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cartItems: [{ variantId: "999", quantity: 1 }] }),
    }), (await findHoldById(env as any, "00000000-0000-0000-0000-0000000000ee"))!, env as any);
    assert.equal(checkout.status, 200);
    assert.deepEqual([...drafts.get(draft)!].sort(), [variantGid("201"), variantGid("999")]);
    const pass = makeCtx();
    await worker.scheduled({} as ScheduledController, env as any, pass.ctx);
    await pass.flush();
    assert.deepEqual([...drafts.get(draft)!].sort(), [variantGid("201"), variantGid("999")]);
    assert.equal(sqlite.prepare("SELECT status FROM holds WHERE id = '00000000-0000-0000-0000-0000000000ef'").get()?.status, "released");
    sqlite.close();
  });

  it("adding a record again while its release is pending asks the shopper to wait", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    await insertActive(sqlite, "00000000-0000-0000-0000-0000000000ec", "201", "gid://shopify/DraftOrder/5009", new Date(Date.now() + 8 * 60_000).toISOString());
    sqlite.prepare("UPDATE holds SET status = 'release_requested' WHERE id = '00000000-0000-0000-0000-0000000000ec'").run();
    // The pending release can't reach Shopify yet, so this test only sees the Add's answer.
    sqlite.prepare("INSERT INTO session_locks (session_hash, token, expires_at) VALUES (?, 'busy', ?)")
      .run(await sessionHashOf("shopper"), new Date(Date.now() + 60_000).toISOString());
    const calls = fakeShopify(new Map());
    const { ctx, flush } = makeCtx();
    const response = await worker.fetch(add("201", "again-while-pending"), env as any, ctx);
    await flush();
    const body = await response.json();
    assert.equal(response.status, 423);
    assert.equal(body.alreadyHeld, undefined);
    assert.match(body.error, /still being closed/);
    assert.equal(calls.filter((call) => /draftOrder(Create|Update|Delete)/.test(call.query ?? "")).length, 0);
    sqlite.close();
  });

  it("the expiry pass skips a shopper whose lock is busy instead of waiting, and leaves the hold for the next pass", async () => {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db);
    const draft = "gid://shopify/DraftOrder/5010";
    const drafts = new Map([[draft, [variantGid("201")]]]);
    await insertActive(sqlite, "00000000-0000-0000-0000-0000000000ed", "201", draft, new Date(Date.now() - 60_000).toISOString());
    sqlite.prepare("INSERT INTO session_locks (session_hash, token, expires_at) VALUES (?, 'busy', ?)")
      .run(await sessionHashOf("shopper"), new Date(Date.now() + 60_000).toISOString());
    fakeShopify(drafts);
    const { ctx, flush } = makeCtx();
    const started = Date.now();
    await worker.scheduled({} as ScheduledController, env as any, ctx);
    await flush();
    assert.ok(Date.now() - started < 1_000, "the pass did not wait for the lock");
    assert.deepEqual(drafts.get(draft), [variantGid("201")]);
    assert.equal(sqlite.prepare("SELECT status FROM holds WHERE id = '00000000-0000-0000-0000-0000000000ed'").get()?.status, "active");
    sqlite.close();
  });

  it("the Worker deletes a checkout-grace Draft Order before Shopify frees the copy, even if two cron runs are skipped", () => {
    const wrangler = fs.readFileSync(path.resolve(import.meta.dirname, "../wrangler.jsonc"), "utf8");
    assert.match(wrangler, /"crons": \["\*\/5 \* \* \* \*"\]/);
    const cronIntervalMs = 5 * 60_000;
    assert.ok(CHECKOUT_GRACE_MS + 3 * cronIntervalMs < SHOPIFY_RESERVE_GRACE_MS);
    assert.equal(CHECKOUT_GRACE_MS, 10 * 60_000);
  });

  it("a request holding the lock finishes inside its lease even when every Shopify call is slow", () => {
    const call = SHOPIFY_FETCH_TIMEOUT_MS;
    // A token lasts a day, so a request fetches one when it starts cold and at most
    // one more, with one repeated call, if Shopify answers 401.
    const token = SHARED_TOKEN_WAIT_MS + call;
    const tokens = token + call + token;
    // Checkout: stock, the shopper's own drafts (read together) and the write, then
    // readiness polling until its budget ends, plus one last call.
    const checkout = tokens + 3 * call + READY_POLL_BUDGET_MS + call;
    // A failed Add on a shared draft: read and write, then the rollback's read and write.
    const failedAdd = tokens + 4 * call;
    for (const [name, worst] of Object.entries({ checkout, failedAdd })) {
      assert.ok(worst < SESSION_LOCK_LEASE_MS, `${name}: ${worst} ms must be under the ${SESSION_LOCK_LEASE_MS} ms lease`);
    }
  });
});

describe("ordinary cart items on a shared Draft Order", () => {
  const RECORD = "gid://shopify/ProductVariant/111";
  const SECOND_RECORD = "gid://shopify/ProductVariant/112";
  const LP = "gid://shopify/ProductVariant/900";
  const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

  // One store with one shopper's holds. Every open draft reserves its lines, and
  // Shopify lets a draft reserve more than there is, so stock can go below zero.
  async function openStore(onHand: Record<string, Stock>) {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db) as any;
    const hashOf = async (session: string) => {
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(session)));
      return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
    };
    const sessionHash = await hashOf("shopper");
    const drafts = new Map<string, { status: string; lines: DraftLine[] }>();
    const failing = { nextUpdate: false, reads: false };
    const available = (id: string) =>
      (onHand[id]?.available ?? 1) - [...drafts.values()].filter((draft) => draft.status === "OPEN").flatMap((draft) => draft.lines)
        .filter((line) => line.variantId === id).reduce((sum, line) => sum + line.quantity, 0);
    const calls = installShopifyFetchMock((query, variables) => {
      const id = String(variables.id);
      if (query.includes("DraftOrderLines")) {
        return failing.reads ? { errors: [{ message: "Injected Shopify outage" }] } : draftLinesResponse(drafts.get(id)?.lines, drafts.get(id)?.status);
      }
      if (query.includes("CheckoutStock")) return stockResponse(variables.ids as string[], (variant) => ({ ...onHand[variant], available: available(variant) }));
      if (query.includes("productVariant")) {
        return { data: { productVariant: { id, availableForSale: true, product: { tags: ["on-hold"], status: "ACTIVE", tracksInventory: true }, inventoryItem: { inventoryLevels: { nodes: [{ quantities: [{ name: "available", quantity: available(id) }] }] } } } } };
      }
      if (query.includes("draftOrderUpdate")) {
        drafts.get(id)!.lines = (variables.input as { lineItems: DraftLine[] }).lineItems;
        if (failing.nextUpdate) {
          failing.nextUpdate = false;
          throw new Error("Shopify applied the update, then the connection dropped.");
        }
        return { data: { draftOrderUpdate: { draftOrder: { id, invoiceUrl: "https://example/invoice", status: "OPEN", ready: true }, userErrors: [] } } };
      }
      throw new Error(`Unexpected query: ${query}`);
    });
    const send = async (path: string, body?: unknown, session = "shopper") => {
      const { ctx, flush } = makeCtx();
      const response = await worker.fetch(new Request(`https://worker.example/holds${path}`, {
        method: body ? "POST" : "GET",
        headers: { "content-type": "application/json", "x-hold-session": session, "idempotency-key": crypto.randomUUID() },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }), env, ctx);
      await flush();
      return { status: response.status, body: (await response.json()) as { error?: string; checkoutUrl?: string; checkout?: unknown } };
    };
    return {
      db,
      sqlite,
      drafts,
      failing,
      available,
      updates: () => calls.filter((call) => call.query?.includes("draftOrderUpdate")).length,
      async otherShopper(id: string, variantId: string, draftId: string) {
        sqlite.prepare("INSERT INTO holds (id, shop_domain, variant_id, draft_order_id, draft_order_name, invoice_url, session_hash, idempotency_key, status, created_at, expires_at) VALUES (?, ?, ?, ?, '#D2', 'https://example/invoice', ?, ?, 'active', ?, ?)")
          .run(id, env.SHOPIFY_STORE_DOMAIN, variantId, draftId, await hashOf("other shopper"), id, new Date().toISOString(), inMinutes(8));
        drafts.set(draftId, { status: "OPEN", lines: [{ variantId, quantity: 1 }] });
        return {
          checkout: (...cartItems: Array<{ variantId: string; quantity: number }>) => send(`/${id}/checkout`, { cartItems }, "other shopper"),
        };
      },
      hold(id: string, variantId: string, draftId: string, { expiresAt = inMinutes(8), checkoutStartedAt = null as string | null } = {}) {
        sqlite.prepare("INSERT INTO holds (id, shop_domain, variant_id, draft_order_id, draft_order_name, invoice_url, session_hash, idempotency_key, status, created_at, expires_at, checkout_started_at) VALUES (?, ?, ?, ?, '#D1', 'https://example/invoice', ?, ?, 'active', ?, ?, ?)")
          .run(id, env.SHOPIFY_STORE_DOMAIN, variantId, draftId, sessionHash, id, new Date().toISOString(), expiresAt, checkoutStartedAt);
        const draft = drafts.get(draftId) ?? { status: "OPEN", lines: [] };
        draft.lines.push({ variantId, quantity: 1 });
        drafts.set(draftId, draft);
        return {
          checkout: (...cartItems: Array<{ variantId: string; quantity: number; properties?: Record<string, string> }>) => send(`/${id}/checkout`, { cartItems }),
          release: () => send(`/${id}/release`, {}),
          read: () => send(`/${id}`),
        };
      },
      add: (variantId: string) => send("", { variantId, quantity: 1, sessionToken: "shopper" }),
      // The shopper pays, and Shopify's webhook tells the Worker.
      async pay(draftId: string) {
        drafts.get(draftId)!.status = "COMPLETED";
        await handleDraftOrderWebhook("update", JSON.stringify({ admin_graphql_api_id: draftId, status: "completed" }), env);
      },
    };
  }
  const HOLD_1 = "00000000-0000-0000-0000-000000000901";
  const HOLD_2 = "00000000-0000-0000-0000-000000000902";

  it("checkout refuses an item whose last copy another shopper has reserved, and names it", async () => {
    const store = await openStore({ [LP]: { title: "Rare LP", available: 1 } });
    store.drafts.set("another shopper's draft", { status: "OPEN", lines: [{ variantId: LP, quantity: 1 }] });
    const hold = store.hold(HOLD_1, RECORD, "gid://shopify/DraftOrder/1");
    const { status, body } = await hold.checkout({ variantId: LP, quantity: 1 });
    assert.equal(status, 409);
    assert.match(body.error!, /Rare LP/);
    assert.equal(store.updates(), 0);
    assert.equal(store.available(LP), 0);
    assert.equal(store.sqlite.prepare("SELECT status FROM holds WHERE id = ?").get(HOLD_1)?.status, "active");
    store.sqlite.close();
  });

  it("two shoppers who click Checkout at once on the last copy can't both get it", async () => {
    const store = await openStore({ [LP]: { title: "Rare LP", available: 1 } });
    const mine = store.hold(HOLD_1, RECORD, "gid://shopify/DraftOrder/1");
    const theirs = await store.otherShopper(HOLD_2, SECOND_RECORD, "gid://shopify/DraftOrder/2");
    // Shopify takes time to answer, so both stock reads can land before either write.
    const shopify = globalThis.fetch;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return shopify(...args);
    }) as typeof fetch;
    const results = await Promise.all([mine.checkout({ variantId: LP, quantity: 1 }), theirs.checkout({ variantId: LP, quantity: 1 })]);
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
    assert.match(results.find((result) => result.status === 409)!.body.error!, /Rare LP/);
    assert.equal(store.available(LP), 0);
    store.sqlite.close();
  });

  it("a second click on Checkout is not refused for the copy the first click reserved", async () => {
    const store = await openStore({ [LP]: { available: 1 } });
    const hold = store.hold(HOLD_1, RECORD, "gid://shopify/DraftOrder/1");
    assert.equal((await hold.checkout({ variantId: LP, quantity: 1 })).status, 200);
    assert.equal(store.available(LP), 0);
    assert.equal((await hold.checkout({ variantId: LP, quantity: 1 })).status, 200);
    assert.equal((await hold.checkout({ variantId: LP, quantity: 2 })).status, 409);
    store.sqlite.close();
  });

  it("a new reservation can check out the copy the shopper's own earlier Draft Order still reserves", async () => {
    // Its checkout ran out of time, or its release has not reached Shopify yet.
    for (const status of ["active", "release_requested"]) {
      const store = await openStore({ [LP]: { available: 1 } });
      store.hold(HOLD_1, RECORD, "gid://shopify/DraftOrder/1", { expiresAt: inMinutes(-1), checkoutStartedAt: inMinutes(-5) });
      store.sqlite.prepare("UPDATE holds SET status = ?").run(status);
      store.drafts.get("gid://shopify/DraftOrder/1")!.lines.push({ variantId: LP, quantity: 1 });
      const hold = store.hold(HOLD_2, SECOND_RECORD, "gid://shopify/DraftOrder/2");
      assert.equal(store.available(LP), 0);
      assert.equal((await hold.checkout({ variantId: LP, quantity: 1 })).status, 200, status);
      store.sqlite.close();
    }
  });

  it("a hold reports what its paid order contained, also when another record on the order was released", async () => {
    const store = await openStore({ [LP]: { available: 5 } });
    const released = store.hold(HOLD_1, RECORD, "gid://shopify/DraftOrder/1");
    const paid = store.hold(HOLD_2, SECOND_RECORD, "gid://shopify/DraftOrder/1");
    await released.checkout({ variantId: LP, quantity: 2 });
    await released.release();
    assert.deepEqual((await released.read()).body.checkout, { status: "open" });
    await store.pay("gid://shopify/DraftOrder/1");
    const checkout = { status: "paid", items: [{ variantId: SECOND_RECORD, quantity: 1 }, { variantId: LP, quantity: 2 }] };
    assert.deepEqual((await released.read()).body.checkout, checkout);
    assert.deepEqual((await paid.read()).body.checkout, checkout);
    store.sqlite.close();
  });

  it("a hold whose Draft Order ended unpaid reports a closed checkout", async () => {
    const store = await openStore({});
    const hold = store.hold(HOLD_1, RECORD, "gid://shopify/DraftOrder/1");
    await handleDraftOrderWebhook("delete", JSON.stringify({ admin_graphql_api_id: "gid://shopify/DraftOrder/1" }), makeEnv(store.db) as any);
    assert.deepEqual((await hold.read()).body.checkout, { status: "closed" });
    store.sqlite.close();
  });

  it("a paid order Shopify can't show yet is an error to retry, not an empty order", async () => {
    const store = await openStore({});
    const hold = store.hold(HOLD_1, RECORD, "gid://shopify/DraftOrder/1");
    await store.pay("gid://shopify/DraftOrder/1");
    store.failing.reads = true;
    const { status, body } = await hold.read();
    assert.equal(status, 502);
    assert.equal(body.checkout, undefined);
    store.sqlite.close();
  });

  it("a copy the shopper already paid for does not count as still theirs to check out", async () => {
    const store = await openStore({ [LP]: { available: 0 } });
    // Shopify completed this order, and its webhook has not arrived yet.
    store.hold(HOLD_1, RECORD, "gid://shopify/DraftOrder/1");
    store.drafts.set("gid://shopify/DraftOrder/1", { status: "COMPLETED", lines: [{ variantId: LP, quantity: 1 }] });
    const hold = store.hold(HOLD_2, SECOND_RECORD, "gid://shopify/DraftOrder/2");
    assert.equal((await hold.checkout({ variantId: LP, quantity: 1 })).status, 409);
    store.sqlite.close();
  });

  const GIFT_LP = { variantId: LP, quantity: 2, customAttributes: [{ key: "Note", value: "gift" }] };

  it("reserving another record keeps the cart items an earlier Checkout put on the order", async () => {
    const store = await openStore({ [LP]: { available: 5 } });
    const hold = store.hold(HOLD_1, RECORD, "gid://shopify/DraftOrder/1");
    assert.equal((await hold.checkout({ variantId: LP, quantity: 2, properties: { Note: "gift" } })).status, 200);
    assert.equal((await store.add(SECOND_RECORD)).status, 201);
    assert.deepEqual(store.drafts.get("gid://shopify/DraftOrder/1")!.lines, [
      { variantId: RECORD, quantity: 1 },
      { variantId: SECOND_RECORD, quantity: 1 },
      GIFT_LP,
    ]);
    store.sqlite.close();
  });

  it("releasing a record keeps the cart items and drops only that record", async () => {
    const store = await openStore({ [LP]: { available: 5 } });
    const first = store.hold(HOLD_1, RECORD, "gid://shopify/DraftOrder/1");
    store.hold(HOLD_2, SECOND_RECORD, "gid://shopify/DraftOrder/1");
    assert.equal((await first.checkout({ variantId: LP, quantity: 2, properties: { Note: "gift" } })).status, 200);
    assert.equal((await first.release()).status, 200);
    assert.deepEqual(store.drafts.get("gid://shopify/DraftOrder/1")!.lines, [{ variantId: SECOND_RECORD, quantity: 1 }, GIFT_LP]);
    assert.equal(store.available(RECORD), 1);
    store.sqlite.close();
  });

  it("an Add that fails after Shopify applied it frees the record and keeps the cart items", async () => {
    const store = await openStore({ [LP]: { available: 5 } });
    const hold = store.hold(HOLD_1, RECORD, "gid://shopify/DraftOrder/1");
    assert.equal((await hold.checkout({ variantId: LP, quantity: 2, properties: { Note: "gift" } })).status, 200);
    store.failing.nextUpdate = true;
    assert.equal((await store.add(SECOND_RECORD)).status, 502);
    assert.deepEqual(store.drafts.get("gid://shopify/DraftOrder/1")!.lines, [{ variantId: RECORD, quantity: 1 }, GIFT_LP]);
    assert.equal(store.available(SECOND_RECORD), 1);
    store.sqlite.close();
  });

  it("items Shopify sells without stock still check out", async () => {
    const PREORDER = "gid://shopify/ProductVariant/901";
    const GIFT_CARD = "gid://shopify/ProductVariant/902";
    const store = await openStore({ [PREORDER]: { available: 0, policy: "CONTINUE" }, [GIFT_CARD]: { available: 0, tracked: false } });
    const hold = store.hold(HOLD_1, RECORD, "gid://shopify/DraftOrder/1");
    assert.equal((await hold.checkout({ variantId: PREORDER, quantity: 2 }, { variantId: GIFT_CARD, quantity: 1 })).status, 200);
    store.sqlite.close();
  });
});

describe("admin activity page", () => {
  const SECRET = "test-api-secret";
  const SHOP = "fusetronsound-test.myshopify.com";
  const SESSION_A = "3609ab".padEnd(64, "0");
  const SESSION_B = "c0ffee".padEnd(64, "1");
  const minutes = (count: number) => new Date(Date.now() + count * 60_000).toISOString();

  async function hex(secret: string, message: string): Promise<string> {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
    return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  async function launchUrl({ shop = SHOP, timestamp = Math.floor(Date.now() / 1000) } = {}): Promise<URL> {
    const params: Record<string, string> = {
      embedded: "1",
      host: "YWRtaW4uc2hvcGlmeS5jb20vc3RvcmUvZnVzZXRyb24",
      id_token: "header.payload.signature",
      locale: "en",
      session: "f00d",
      shop,
      timestamp: String(timestamp),
    };
    const message = Object.keys(params).sort().map((key) => `${key}=${params[key]}`).join("&");
    const url = new URL("https://worker.example/");
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    url.searchParams.set("hmac", await hex(SECRET, message));
    return url;
  }

  type SeedHold = {
    variant: string;
    session: string;
    status: string;
    createdAt: string;
    expiresAt: string;
    draft?: string;
    checkoutAt?: string | null;
    releasedAt?: string | null;
  };

  function setup() {
    const { db, sqlite } = createSqliteD1();
    const env = makeEnv(db, { ALLOW_DEMO_ROUTES: undefined });
    let n = 0;
    const hold = (fields: SeedHold) => {
      const id = `00000000-0000-0000-0000-${String(++n).padStart(12, "0")}`;
      const draft = fields.draft ?? String(n);
      sqlite.prepare(
        "INSERT INTO holds (id, shop_domain, variant_id, draft_order_id, draft_order_name, session_hash, idempotency_key, status, created_at, expires_at, released_at, checkout_started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(id, SHOP, `gid://shopify/ProductVariant/${fields.variant}`, `gid://shopify/DraftOrder/${draft}`, `#D${draft}`, fields.session, `key-${n}`, fields.status, fields.createdAt, fields.expiresAt, fields.releasedAt ?? null, fields.checkoutAt ?? null);
      return id;
    };
    const event = (holdId: string, type: string, details: string | null, createdAt: string) =>
      sqlite.prepare("INSERT INTO hold_events (hold_id, event_type, details, created_at) VALUES (?, ?, ?, ?)").run(holdId, type, details, createdAt);
    return { env, sqlite, hold, event };
  }

  function seedTypicalDay({ hold, event }: ReturnType<typeof setup>) {
    for (const variant of ["111", "222", "333"]) {
      const id = hold({ variant, session: SESSION_A, status: "expired", draft: "1", createdAt: minutes(-40), expiresAt: minutes(-10), checkoutAt: minutes(-35), releasedAt: minutes(-10) });
      event(id, "created", JSON.stringify({ draftOrderId: "gid://shopify/DraftOrder/1" }), minutes(-40));
      if (variant === "111") event(id, "checkout_prepared", JSON.stringify({ lineCount: 4, heldCount: 3 }), minutes(-35));
      event(id, "expired", "Demo action released the Shopify inventory reservation.", minutes(-10));
    }
    const removed = hold({ variant: "444", session: SESSION_B, status: "released", draft: "2", createdAt: minutes(-8), expiresAt: minutes(-6), releasedAt: minutes(-6) });
    event(removed, "created", null, minutes(-8));
    event(removed, "released", "Removed released item from shared Shopify Draft Order.", minutes(-6));
    hold({ variant: "555", session: SESSION_B, status: "active", draft: "3", createdAt: minutes(-5), expiresAt: minutes(5) });
    hold({ variant: "666", session: SESSION_A, status: "active", draft: "4", createdAt: minutes(-12), expiresAt: minutes(-2), checkoutAt: minutes(-4) });
  }

  function mockStore(titles: Record<string, string>) {
    return installShopifyFetchMock((query, variables) => {
      if (!query.includes("AdminActivityLookup")) throw new Error(`Unexpected query: ${query}`);
      return {
        data: {
          shop: { ianaTimezone: "America/Toronto" },
          nodes: (variables.ids as string[]).map((id) => {
            const title = titles[id.split("/").pop()!];
            return title ? { id, title: "Default Title", product: { title } } : null;
          }),
        },
      };
    });
  }

  const tokenFrom = (html: string) => html.match(/data-token="([^"]+)"/)?.[1] ?? "";
  const versionFrom = (html: string) => html.match(/data-version="([^"]*)"/)?.[1] ?? "";
  const dayName = (at: string, timeZone: string) =>
    new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long", month: "long", day: "numeric" }).format(Date.parse(at));

  async function openPage(seed: ReturnType<typeof setup>, ctx: ReturnType<typeof makeCtx>["ctx"]) {
    const html = await (await worker.fetch(new Request(await launchUrl()), seed.env as any, ctx)).text();
    const poll = (after?: string) =>
      worker.fetch(
        new Request(`https://worker.example/admin/activity?token=${encodeURIComponent(tokenFrom(html))}${after === undefined ? "" : `&after=${encodeURIComponent(after)}`}`),
        seed.env as any,
        ctx,
      );
    return { html, version: versionFrom(html), poll };
  }

  async function atTime<T>(offsetMs: number, run: () => Promise<T>): Promise<T> {
    const realNow = Date.now;
    Date.now = () => realNow() + offsetMs;
    try {
      return await run();
    } finally {
      Date.now = realNow;
    }
  }

  it("an unsigned visit shows only the status note, never activity", async () => {
    const seed = setup();
    seedTypicalDay(seed);
    const calls = mockStore({ "111": "Nature Of Nature" });
    const { ctx, flush } = makeCtx();
    const response = await worker.fetch(new Request("https://worker.example/"), seed.env as any, ctx);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.match(html, /Open this app from your Shopify admin to see reservation activity\./);
    assert.doesNotMatch(html, /Nature Of Nature|Shopper|data-token|Reserved/);
    assert.equal(calls.filter((call) => call.query).length, 0);
    await flush();
    seed.sqlite.close();
  });

  it("a signed Shopify admin launch shows what shoppers did, with titles escaped", async () => {
    const seed = setup();
    seedTypicalDay(seed);
    const calls = mockStore({
      "111": "Nature Of Nature",
      "222": `<script>alert("x")</script> & Co`,
      "333": "The Numbers",
      "444": "Instant",
      "555": "Live One",
      "666": "Paying Now",
    });
    const { ctx, flush } = makeCtx();
    const response = await worker.fetch(new Request(await launchUrl()), seed.env as any, ctx);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-frame-options"), null);
    assert.match(html, /Reserved &quot;Nature Of Nature&quot;\.</);
    assert.match(html, /Went to checkout with 3 reserved records\.</);
    assert.match(html, /&quot;The Numbers&quot; is back on sale\. Checkout wasn&#39;t paid in time\.</);
    assert.match(html, /&quot;Instant&quot; is back on sale\. The shopper removed it from the cart\.</);
    assert.match(html, /Shopper 3609 · Draft Order #D1/);
    assert.match(html, /Shopper C0FF/);
    assert.match(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt; &amp; Co/);
    assert.doesNotMatch(html, /<script>alert/);
    assert.match(html, new RegExp(`<h3>${dayName(minutes(-6), "America/Toronto")}</h3>`));
    assert.doesNotMatch(html, /Today|Yesterday|min left|Updated/);
    assert.doesNotMatch(html, /[—–]/);
    assert.match(html, /Live One<\/span><span class="when">Reserved until \d{1,2}:\d{2}\s[AP]M</);
    assert.match(html, /Paying Now<\/span><span class="when">At checkout, held until \d{1,2}:\d{2}\s[AP]M</);
    assert.doesNotMatch(html, /Instant<\/span><span class="when">/);
    assert.match(html, /data-token="\d+\.[0-9a-f]{64}"/);
    assert.match(html, /data-version="9\.2"/);
    assert.match(html, /data-time-zone="America\/Toronto"/);
    assert.match(html, /checks for new activity every 15 seconds\. <span id="checked"><\/span>/);
    assert.equal(calls.filter((call) => call.query).length, 1);
    await flush();
    seed.sqlite.close();
  });

  it("rejects a launch whose signature, shop or timestamp does not check out", async () => {
    const seed = setup();
    seedTypicalDay(seed);
    mockStore({ "111": "Nature Of Nature" });
    const tamperedParam = await launchUrl();
    tamperedParam.searchParams.set("locale", "fr");
    const tamperedHmac = await launchUrl();
    tamperedHmac.searchParams.set("hmac", "0".repeat(64));
    const stale = await launchUrl({ timestamp: Math.floor(Date.now() / 1000) - 10 * 60 });
    const otherShop = await launchUrl({ shop: "someone-else.myshopify.com" });
    for (const url of [tamperedParam, tamperedHmac, stale, otherShop]) {
      const { ctx, flush } = makeCtx();
      const html = await (await worker.fetch(new Request(url), seed.env as any, ctx)).text();
      assert.match(html, /Open this app from your Shopify admin/, url.search);
      assert.doesNotMatch(html, /data-token|Nature Of Nature/, url.search);
      await flush();
    }
    seed.sqlite.close();
  });

  it("serves the live fragment only for a valid, unexpired view token", async () => {
    const seed = setup();
    seedTypicalDay(seed);
    mockStore({ "111": "Nature Of Nature" });
    const { ctx, flush } = makeCtx();
    const token = tokenFrom(await (await worker.fetch(new Request(await launchUrl()), seed.env as any, ctx)).text());
    const fetchFragment = async (value: string | null) =>
      worker.fetch(
        new Request(`https://worker.example/admin/activity${value === null ? "" : `?token=${encodeURIComponent(value)}`}`),
        seed.env as any,
        ctx,
      );

    const ok = await fetchFragment(token);
    assert.equal(ok.status, 200);
    const fragment = await ok.text();
    assert.match(fragment, /Reserved &quot;Nature Of Nature&quot;\./);
    assert.doesNotMatch(fragment, /<html|<script|Updated/);
    assert.equal(ok.headers.get("x-activity-version"), "9.2");
    assert.equal(ok.headers.get("x-activity-time-zone"), "America/Toronto");

    const [expiry, signature] = token.split(".");
    const past = String(Date.now() - 1000);
    const pastSigned = `${past}.${await hex(SECRET, `admin-activity:${SHOP}:${past}`)}`;
    for (const bad of [null, "", "garbage", `${expiry}.${"0".repeat(64)}`, `${Number(expiry) + 1}.${signature}`, pastSigned]) {
      const response = await fetchFragment(bad);
      assert.equal(response.status, 401, String(bad));
      assert.doesNotMatch(await response.text(), /Nature Of Nature/);
    }

    const realNow = Date.now;
    Date.now = () => realNow() + 8 * 60 * 60 * 1000 + 1000;
    try {
      assert.equal((await fetchFragment(token)).status, 401);
    } finally {
      Date.now = realNow;
    }
    await flush();
    seed.sqlite.close();
  });

  it("still renders when Shopify cannot name the records, using record numbers and UTC, and asks again on the next refresh", async () => {
    const seed = setup();
    seedTypicalDay(seed);
    installShopifyFetchMock(() => ({ errors: [{ message: "Throttled" }] }));
    const { ctx, flush } = makeCtx();
    const { html, version, poll } = await openPage(seed, ctx);
    assert.match(html, /Reserved &quot;Record 111&quot;\./);
    assert.match(html, /Went to checkout with 3 reserved records\./);
    assert.match(html, /<time datetime="[^"]+">\d{1,2}:\d{2}\s[AP]M UTC<\/time>/);
    assert.match(html, /Reserved until \d{1,2}:\d{2}\s[AP]M UTC</);
    assert.match(html, /<p class="notice">Shopify didn&#39;t answer, so records show by number and times are in UTC\.<\/p><section>/);
    assert.match(html, /data-time-zone=""/);
    assert.equal(version, "");
    const response = await poll(version);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-activity-time-zone"), "");
    assert.equal(response.headers.get("x-activity-version"), "");
    assert.match(await response.text(), /Shopify didn&#39;t answer/);

    mockStore({ "111": "Nature Of Nature" });
    const recovered = await poll(version);
    assert.equal(recovered.status, 200);
    assert.equal(recovered.headers.get("x-activity-version"), "9.2");
    assert.equal(recovered.headers.get("x-activity-time-zone"), "America/Toronto");
    assert.match(await recovered.text(), /Reserved &quot;Nature Of Nature&quot;\./);
    await flush();
    seed.sqlite.close();
  });

  it("shows an event type it does not know as a problem, with its raw name", async () => {
    const seed = setup();
    const id = seed.hold({ variant: "111", session: SESSION_A, status: "failed", createdAt: minutes(-3), expiresAt: minutes(7) });
    seed.event(id, "mystery_event", "<b>bold</b> claim", minutes(-1));
    seed.event(id, "toString", null, minutes(-2));
    mockStore({ "111": "Nature Of Nature" });
    const { ctx, flush } = makeCtx();
    const html = await (await worker.fetch(new Request(await launchUrl()), seed.env as any, ctx)).text();
    assert.match(html, /<li class="kind-problem">(?:(?!<\/li>).)*<span class="badge">Problem<\/span>/);
    assert.match(html, /Unrecognized event &quot;mystery_event&quot; for &quot;Nature Of Nature&quot;\. &lt;b&gt;bold&lt;\/b&gt; claim\.</);
    assert.match(html, /Unrecognized event &quot;toString&quot; for &quot;Nature Of Nature&quot;\.</);
    await flush();
    seed.sqlite.close();
  });

  it("shows UTC times, without blaming Shopify, when the store's time zone is one the Worker does not know", async () => {
    const seed = setup();
    seedTypicalDay(seed);
    const calls = installShopifyFetchMock((_query, variables) => ({
      data: {
        shop: { ianaTimezone: "Mars/Olympus_Mons" },
        nodes: (variables.ids as string[]).map((id) => ({ id, title: "Default Title", product: { title: `Title ${id.split("/").pop()}` } })),
      },
    }));
    const { ctx, flush } = makeCtx();
    const { html, version, poll } = await openPage(seed, ctx);
    assert.match(html, /Reserved &quot;Title 111&quot;\./);
    assert.match(html, /<time datetime="[^"]+">\d{1,2}:\d{2}\s[AP]M UTC<\/time>/);
    assert.doesNotMatch(html, /Shopify didn&#39;t answer/);
    assert.match(html, /data-time-zone=""/);
    assert.equal(version, "9.2");
    const callsBefore = calls.length;
    assert.equal((await poll(version)).status, 204);
    assert.equal(calls.length, callsBefore);
    await flush();
    seed.sqlite.close();
  });

  it("an idle refresh answers 204 without asking Shopify, and a new event brings the list back", async () => {
    const seed = setup();
    seedTypicalDay(seed);
    const calls = mockStore({ "111": "Nature Of Nature", "555": "Live One" });
    const { ctx, flush } = makeCtx();
    const { version, poll } = await openPage(seed, ctx);
    assert.equal(version, "9.2");

    const callsBefore = calls.length;
    const idle = await poll(version);
    assert.equal(idle.status, 204);
    assert.equal(idle.headers.get("cache-control"), "no-store");
    assert.equal(await idle.text(), "");
    assert.equal(calls.length, callsBefore);

    for (const after of [undefined, "", "8.2", "9.1"]) {
      const response = await poll(after);
      assert.equal(response.status, 200, String(after));
      assert.equal(response.headers.get("x-activity-version"), "9.2", String(after));
    }

    const live = seed.sqlite.prepare("SELECT id FROM holds WHERE variant_id = ?").get("gid://shopify/ProductVariant/555") as { id: string };
    seed.event(live.id, "created", null, minutes(0));
    const changed = await poll(version);
    assert.equal(changed.status, 200);
    assert.equal(changed.headers.get("x-activity-version"), "10.2");
    assert.match(await changed.text(), /Reserved &quot;Live One&quot;\./);
    assert.equal((await poll("10.2")).status, 204);
    await flush();
    seed.sqlite.close();
  });

  it("a hold running out changes the version on its own", async () => {
    const seed = setup();
    seedTypicalDay(seed);
    mockStore({ "555": "Live One" });
    const { ctx, flush } = makeCtx();
    const { version, poll } = await openPage(seed, ctx);
    const response = await atTime(6 * 60_000, () => poll(version));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-activity-version"), "9.1");
    assert.doesNotMatch(await response.text(), /Live One<\/span><span class="when">/);
    await flush();
    seed.sqlite.close();
  });

  it("renders the same rows the same way whatever the time", async () => {
    const seed = setup();
    seedTypicalDay(seed);
    mockStore({ "111": "Nature Of Nature", "555": "Live One", "666": "Paying Now" });
    const { ctx, flush } = makeCtx();
    const { poll } = await openPage(seed, ctx);
    const first = await (await poll()).text();
    const later = await atTime(2 * 60_000, async () => (await poll()).text());
    assert.match(first, /Live One/);
    assert.equal(later, first);
    await flush();
    seed.sqlite.close();
  });
});
