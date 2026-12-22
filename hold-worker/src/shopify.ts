import type {
  CatalogResponse,
  CheckoutStockResponse,
  DraftOrderLinesResponse,
  DraftOrderResponse,
  EligibilityResponse,
  InventoryResponse,
  NormalizedCartLine,
  ShopifyAccessToken,
  VariantEligibilityNode,
  WorkerEnv,
} from "./types.ts";
import { SHARED_TOKEN_WAIT_MS, SHOPIFY_FETCH_TIMEOUT_MS, shopifyReserveUntil } from "./domain.ts";

let cachedShopifyAccessToken: ShopifyAccessToken | undefined;
let refreshingShopifyAccessToken: Promise<ShopifyAccessToken> | undefined;

async function requestOrganizationAccessToken(env: WorkerEnv): Promise<ShopifyAccessToken> {
  const response = await fetch(`https://${env.SHOPIFY_STORE_DOMAIN}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    signal: AbortSignal.timeout(SHOPIFY_FETCH_TIMEOUT_MS),
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: env.SHOPIFY_CLIENT_ID,
      client_secret: env.SHOPIFY_CLIENT_SECRET,
    }),
  });
  const rawPayload = await response.text();
  let payload: { access_token?: string; expires_in?: number; error?: string; error_description?: string };
  try {
    payload = JSON.parse(rawPayload);
  } catch {
    throw new Error(`Shopify organization token request returned HTTP ${response.status}.`);
  }
  if (!response.ok || !payload.access_token || !payload.expires_in) {
    throw new Error(
      `Shopify organization token request failed: ${payload.error_description || payload.error || `HTTP ${response.status}`}`,
    );
  }
  return { value: payload.access_token, expiresAt: Date.now() + payload.expires_in * 1000 };
}

async function shopifyAccessToken(env: WorkerEnv): Promise<string> {
  const refreshBufferMs = 60_000;
  if (cachedShopifyAccessToken && cachedShopifyAccessToken.expiresAt > Date.now() + refreshBufferMs) {
    return cachedShopifyAccessToken.value;
  }

  // Cloudflare drops the request that started a refresh when its visitor leaves, and
  // then the refresh never settles. So wait for it only briefly, on a timer of this
  // request's own, before fetching a token here.
  if (refreshingShopifyAccessToken) {
    const shared = await Promise.race([
      refreshingShopifyAccessToken.catch(() => undefined),
      new Promise<undefined>((resolve) => setTimeout(resolve, SHARED_TOKEN_WAIT_MS)),
    ]);
    if (shared) return shared.value;
  }

  const refresh = requestOrganizationAccessToken(env);
  refreshingShopifyAccessToken = refresh;
  try {
    const token = await refresh;
    cachedShopifyAccessToken = token;
    return token.value;
  } finally {
    if (refreshingShopifyAccessToken === refresh) refreshingShopifyAccessToken = undefined;
  }
}

async function sendShopifyGraphql(env: WorkerEnv, query: string, variables: Record<string, unknown>): Promise<Response> {
  const apiVersion = env.SHOPIFY_API_VERSION || "2026-07";
  const accessToken = await shopifyAccessToken(env);
  return fetch(`https://${env.SHOPIFY_STORE_DOMAIN}/admin/api/${apiVersion}/graphql.json`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-shopify-access-token": accessToken,
    },
    signal: AbortSignal.timeout(SHOPIFY_FETCH_TIMEOUT_MS),
    body: JSON.stringify({ query, variables }),
  });
}

export async function shopifyGraphql<T = DraftOrderResponse>(
  env: WorkerEnv,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  let shopifyResponse = await sendShopifyGraphql(env, query, variables);
  if (shopifyResponse.status === 401) {
    cachedShopifyAccessToken = undefined;
    shopifyResponse = await sendShopifyGraphql(env, query, variables);
  }
  const payload = (await shopifyResponse.json()) as T & { errors?: Array<{ message: string }> };
  const errors = Array.isArray(payload.errors) ? payload.errors : [];
  if (!shopifyResponse.ok) {
    throw new Error(errors.map((error) => error.message).join("; ") || `Shopify returned HTTP ${shopifyResponse.status}`);
  }
  if (errors.length) throw new Error(errors.map((error) => error.message).join("; "));
  return payload;
}

export async function fetchVariantForEligibility(
  env: WorkerEnv,
  variantId: string,
): Promise<VariantEligibilityNode | null | undefined> {
  const result = await shopifyGraphql<EligibilityResponse>(
    env,
    `#graphql
      query HoldEligibleVariant($id: ID!) {
        productVariant(id: $id) {
          id
          availableForSale
          product { tags status tracksInventory }
          inventoryItem {
            inventoryLevels(first: 10) {
              nodes { quantities(names: ["available"]) { name quantity } }
            }
          }
        }
      }
    `,
    { id: variantId },
  );
  return result.data?.productVariant;
}

// Lets cleanup find a Draft Order whose id never reached D1 (the request was cut off).
export function holdDraftTag(holdId: string): string {
  return `on-hold-${holdId}`;
}

export async function createDraftOrder(env: WorkerEnv, variantId: string, expiresAt: string, holdId: string) {
  const result = await shopifyGraphql<DraftOrderResponse>(
    env,
    `#graphql
      mutation CreateOneHourHold($input: DraftOrderInput!) {
        draftOrderCreate(input: $input) {
          draftOrder { id name invoiceUrl reserveInventoryUntil status ready }
          userErrors { field message }
        }
      }
    `,
    {
      input: {
        lineItems: [{ variantId, quantity: 1 }],
        reserveInventoryUntil: shopifyReserveUntil(expiresAt),
        acceptAutomaticDiscounts: true,
        allowDiscountCodesInCheckout: true,
        tags: ["on-hold-reservation", holdDraftTag(holdId)],
      },
    },
  );
  const payload = result.data?.draftOrderCreate;
  const errors = payload?.userErrors ?? [];
  if (!payload?.draftOrder || errors.length) {
    throw new Error(errors.map((error) => error.message).join("; ") || "Shopify did not create a draft order.");
  }
  return payload.draftOrder;
}

export async function updateDraftOrder(
  env: WorkerEnv,
  draftOrderId: string,
  lineItems: NormalizedCartLine[],
  expiresAt: string,
  note?: string,
) {
  const input: Record<string, unknown> = {
    lineItems,
    reserveInventoryUntil: shopifyReserveUntil(expiresAt),
    acceptAutomaticDiscounts: true,
    allowDiscountCodesInCheckout: true,
  };
  if (typeof note === "string" && note.trim()) {
    input.note = note.trim().slice(0, 5000);
  }
  const result = await shopifyGraphql<DraftOrderResponse>(
    env,
    `#graphql
      mutation PrepareHeldCheckout($id: ID!, $input: DraftOrderInput!) {
        draftOrderUpdate(id: $id, input: $input) {
          draftOrder { id invoiceUrl reserveInventoryUntil status ready }
          userErrors { field message }
        }
      }
    `,
    {
      id: draftOrderId,
      input,
    },
  );
  const payload = result.data?.draftOrderUpdate;
  const errors = payload?.userErrors ?? [];
  if (!payload?.draftOrder || errors.length) {
    throw new Error(errors.map((error) => error.message).join("; ") || "Shopify could not prepare checkout.");
  }
  return payload.draftOrder;
}

export async function fetchDraftOrder(env: WorkerEnv, draftOrderId: string) {
  const result = await shopifyGraphql<DraftOrderResponse>(
    env,
    `#graphql
      query DraftOrderReadiness($id: ID!) {
        draftOrder(id: $id) {
          id
          invoiceUrl
          reserveInventoryUntil
          status
          ready
        }
      }
    `,
    { id: draftOrderId },
  );
  return result.data?.draftOrder ?? null;
}

// The variants on a Draft Order now. No lines when it is gone.
export async function fetchDraftLines(
  env: WorkerEnv,
  draftOrderId: string,
): Promise<{ paid: boolean; lines: NormalizedCartLine[] }> {
  const result = await shopifyGraphql<DraftOrderLinesResponse>(
    env,
    `#graphql
      query DraftOrderLines($id: ID!) {
        draftOrder(id: $id) {
          status
          lineItems(first: 250) {
            nodes { quantity variant { id } customAttributes { key value } }
          }
        }
      }
    `,
    { id: draftOrderId },
  );
  const draft = result.data?.draftOrder;
  const lines = (draft?.lineItems.nodes ?? []).flatMap(({ quantity, variant, customAttributes }) => {
    if (!variant) return [];
    const attributes = customAttributes.flatMap(({ key, value }) => (value ? [{ key, value }] : []));
    return [{ variantId: variant.id, quantity, ...(attributes.length ? { customAttributes: attributes } : {}) }];
  });
  return { paid: draft?.status === "COMPLETED", lines };
}

// What Shopify can still sell of each variant, by id. Infinity when it sells the
// variant without stock. inventoryQuantity is one field per variant; reading every
// location instead could push a large cart over Shopify's cost limit for one query.
export async function fetchStock(
  env: WorkerEnv,
  variantIds: string[],
): Promise<Map<string, { title: string; available: number }>> {
  const result = await shopifyGraphql<CheckoutStockResponse>(
    env,
    `#graphql
      query CheckoutStock($ids: [ID!]!) {
        nodes(ids: $ids) {
          ... on ProductVariant {
            id
            inventoryQuantity
            inventoryPolicy
            product { title }
            inventoryItem { tracked }
          }
        }
      }
    `,
    { ids: variantIds },
  );
  const stock = new Map<string, { title: string; available: number }>();
  for (const variant of result.data?.nodes ?? []) {
    if (!variant) continue;
    const limited = variant.inventoryItem.tracked && variant.inventoryPolicy === "DENY";
    stock.set(variant.id, { title: variant.product.title, available: limited ? (variant.inventoryQuantity ?? 0) : Infinity });
  }
  return stock;
}

export async function deleteDraftOrder(env: WorkerEnv, draftOrderId: string): Promise<void> {
  const result = await shopifyGraphql<DraftOrderResponse>(
    env,
    `#graphql
      mutation ResolveDemoHold($input: DraftOrderDeleteInput!) {
        draftOrderDelete(input: $input) { deletedId userErrors { field message } }
      }
    `,
    { input: { id: draftOrderId } },
  );
  const errors = result.data?.draftOrderDelete?.userErrors ?? [];
  if (errors.length) throw new Error(errors.map((error) => error.message).join("; "));
}

export async function findOpenDraftOrderIdsByTag(env: WorkerEnv, tag: string): Promise<string[]> {
  const result = await shopifyGraphql<{
    data?: { draftOrders?: { nodes?: Array<{ id: string; status: string; tags: string[] }> } };
    errors?: Array<{ message: string }>;
  }>(
    env,
    `#graphql
      query DraftOrdersByHoldTag($query: String!) {
        draftOrders(first: 5, query: $query) { nodes { id status tags } }
      }
    `,
    { query: `tag:"${tag}"` },
  );
  if (result.errors?.length) throw new Error(result.errors.map((error) => error.message).join("; "));
  // Search is fuzzy; only an exact tag match on an open draft is ours to delete.
  return (result.data?.draftOrders?.nodes ?? [])
    .filter((node) => node.status === "OPEN" && node.tags.includes(tag))
    .map((node) => node.id);
}

export async function completeDraftOrder(env: WorkerEnv, draftOrderId: string): Promise<void> {
  const result = await shopifyGraphql<DraftOrderResponse>(
    env,
    `#graphql
      mutation CompleteDemoHold($id: ID!) {
        draftOrderComplete(id: $id, paymentPending: true) { userErrors { field message } }
      }
    `,
    { id: draftOrderId },
  );
  const errors = result.data?.draftOrderComplete?.userErrors ?? [];
  if (errors.length) throw new Error(errors.map((error) => error.message).join("; "));
}

export async function fetchCatalog(env: WorkerEnv): Promise<CatalogResponse> {
  return shopifyGraphql<CatalogResponse>(
    env,
    `#graphql
      query HoldCatalog {
        products(first: 50, query: "tag:on-hold") {
          nodes {
            title
            variants(first: 50) {
              nodes { id title price availableForSale }
            }
          }
        }
      }
    `,
    {},
  );
}

export async function fetchInventoryNodes(env: WorkerEnv, ids: string[]): Promise<InventoryResponse> {
  return shopifyGraphql<InventoryResponse>(
    env,
    `#graphql
      query DemoInventory($ids: [ID!]!) {
        nodes(ids: $ids) {
          ... on ProductVariant {
            id title product { title }
            inventoryItem {
              inventoryLevels(first: 10) {
                nodes { quantities(names: ["available", "reserved", "committed", "on_hand"]) { name quantity } }
              }
            }
          }
        }
      }
    `,
    { ids },
  );
}