import type {
  CartLineInput,
  Hold,
  NormalizedCartLine,
  PublicHold,
  VariantEligibility,
  VariantEligibilityNode,
} from "./types.ts";

export const HOLD_DURATION_MS = 10 * 60 * 1000;
// A Draft Order whose checkout has started is kept this long past the shopper's
// deadline, so a shopper paying at the last minute can finish.
export const CHECKOUT_GRACE_MS = 10 * 60 * 1000;
// Shopify keeps reserving past the shopper's deadline and the checkout grace, so
// the Worker deletes the Draft Order (5-minute cron, or sooner on any request)
// while the copy is still reserved, even if two cron runs are skipped. If Shopify
// freed it first, another shopper could reserve the copy while the expired invoice
// is still payable.
export const SHOPIFY_RESERVE_GRACE_MS = CHECKOUT_GRACE_MS + 20 * 60 * 1000;
// Requests that change a shopper's shared Draft Order take turns. A request waits
// this long for its turn, and a lock whose request was cut off frees itself after
// the lease. Every Shopify call times out, and checkout stops polling after
// READY_POLL_BUDGET_MS, so a request finishes well inside its lease.
export const SESSION_LOCK_WAIT_MS = 4 * 1000;
export const SESSION_LOCK_LEASE_MS = 60 * 1000;
export const SHOPIFY_FETCH_TIMEOUT_MS = 6 * 1000;
export const READY_POLL_BUDGET_MS = 10 * 1000;
// How long a request waits for a Shopify token another request is fetching.
export const SHARED_TOKEN_WAIT_MS = 2 * 1000;
// A 'creating' hold whose request never finished (the invocation was cut off) is
// abandoned after this long. Every other Add of the record waits on it until
// then, so keep it short; activateHold refuses a row cleanup already failed, so
// a slower request cannot revive it.
export const STALE_CREATING_MS = 60 * 1000;

export function shopifyReserveUntil(expiresAt: string): string {
  return new Date(Date.parse(expiresAt) + SHOPIFY_RESERVE_GRACE_MS).toISOString();
}
// Archiving marks terminal holds as historical after 30 days without deleting
// or redacting records, keeping full reservation history for reporting.
export const ARCHIVE_AFTER_DAYS = 30;

export function now(): string {
  return new Date().toISOString();
}

export function productVariantGid(value: string | number | null | undefined): string | null {
  const raw = String(value ?? "").trim();
  if (/^gid:\/\/shopify\/ProductVariant\/\d+$/.test(raw)) return raw;
  return /^\d+$/.test(raw) ? `gid://shopify/ProductVariant/${raw}` : null;
}

export function publicHold(hold: Hold): PublicHold {
  return {
    id: hold.id,
    variantId: hold.variant_id,
    status: hold.status,
    expiresAt: hold.expires_at,
    invoiceUrl: hold.invoice_url,
    draftOrderName: hold.draft_order_name,
  };
}

export function evaluateVariantEligibility(
  variant: VariantEligibilityNode | null | undefined,
  configuredTag?: string,
): VariantEligibility {
  if (!variant || variant.product.status !== "ACTIVE") {
    return { eligible: false, reason: "unavailable", message: "This item is no longer available to reserve." };
  }

  const eligibleTag = (configuredTag || "on-hold").trim().toLocaleLowerCase();
  if (!variant.product.tags.some((tag) => tag.trim().toLocaleLowerCase() === eligibleTag)) {
    return { eligible: false, reason: "not_eligible", message: "This item is not eligible for a reservation." };
  }

  if (!variant.availableForSale || !variant.product.tracksInventory) {
    return { eligible: false, reason: "unavailable", message: "This item is no longer available to reserve." };
  }

  const available =
    variant.inventoryItem?.inventoryLevels.nodes.reduce(
      (total, level) => total + (level.quantities.find((quantity) => quantity.name === "available")?.quantity ?? 0),
      0,
    ) ?? 0;

  if (available < 1) {
    return { eligible: false, reason: "unavailable", message: "This item is no longer available to reserve." };
  }

  return { eligible: true };
}

function normalizedCustomAttributes(properties: Record<string, unknown> | null | undefined) {
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return undefined;
  const attributes = Object.entries(properties)
    .filter(([key, value]) => key.trim() && !key.startsWith("_") && value !== null && value !== undefined && String(value).trim() !== "")
    .slice(0, 20)
    .map(([key, value]) => ({ key: key.trim().slice(0, 255), value: String(value).trim().slice(0, 1000) }));
  return attributes.length ? attributes : undefined;
}

export function normalizedCartLines(input: CartLineInput[], heldVariantIds: string | string[]): NormalizedCartLine[] {
  const heldSet = new Set(Array.isArray(heldVariantIds) ? heldVariantIds : [heldVariantIds]);
  const lines = new Map<string, { quantity: number; customAttributes?: Array<{ key: string; value: string }> }>();
  for (const item of input) {
    const variantId = productVariantGid(item.variantId);
    const quantity = Number(item.quantity);
    if (!variantId || !Number.isInteger(quantity) || quantity < 1 || quantity > 25) {
      throw new Error("The cart contains an invalid item.");
    }
    const existing = lines.get(variantId);
    const totalQuantity = (existing?.quantity ?? 0) + quantity;
    if (heldSet.has(variantId) && totalQuantity !== 1) {
      throw new Error("The reserved item must remain at quantity one.");
    }
    if (totalQuantity > 25) throw new Error("The cart contains an invalid item.");
    const customAttributes = existing?.customAttributes ?? normalizedCustomAttributes(item.properties);
    lines.set(variantId, customAttributes ? { quantity: totalQuantity, customAttributes } : { quantity: totalQuantity });
  }
  // Reservations are shown separately from Shopify's ordinary cart because
  // the shared Draft Order already owns the held units. Include each held
  // variant when preparing checkout instead of adding them to the cart.
  for (const heldVariantId of heldSet) {
    if (!lines.has(heldVariantId)) lines.set(heldVariantId, { quantity: 1 });
  }
  return [...lines.entries()].map(([variantId, entry]) =>
    entry.customAttributes ? { variantId, quantity: entry.quantity, customAttributes: entry.customAttributes } : { variantId, quantity: entry.quantity },
  );
}
