import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import worker from "../src/index.ts";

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

const originalFetch = globalThis.fetch;

function installShopifyFetchMock(handler: GraphqlMockHandler) {
  const calls: Array<{ url: string; query?: string; variables?: Record<string, unknown> }> = [];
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
      const result = handler(body.query, body.variables);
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
    assert.deepEqual(updatedSnapshots[2], [{ variantId: "gid://shopify/ProductVariant/222", quantity: 1 }]);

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
