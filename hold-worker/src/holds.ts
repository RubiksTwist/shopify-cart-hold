import {
  HOLD_DURATION_MS,
  READY_POLL_BUDGET_MS,
  SESSION_LOCK_LEASE_MS,
  SESSION_LOCK_WAIT_MS,
  STALE_CREATING_MS,
  evaluateVariantEligibility,
  normalizedCartLines,
  now,
  productVariantGid,
  publicHold,
} from "./domain.ts";
import { jsonResponse, sha256 } from "./http.ts";
import {
  completeDraftOrder,
  createDraftOrder,
  deleteDraftOrder,
  fetchDraftLines,
  fetchDraftOrder,
  fetchStock,
  fetchVariantForEligibility,
  findOpenDraftOrderIdsByTag,
  holdDraftTag,
  updateDraftOrder,
} from "./shopify.ts";
import {
  activateHold,
  archiveTerminalHolds,
  claimAbandonedHold,
  findActiveHoldsByDraftOrderId,
  draftInCheckoutGrace,
  findActiveHoldsBySessionHash,
  findExpiredHolds,
  findHoldById,
  findHoldByIdempotencyKey,
  findHoldsByDraftOrderId,
  findLiveHoldBySessionVariant,
  findOpenDraftOrderIdsBySessionHash,
  findReleaseRequestedHolds,
  findStaleCreatingHolds,
  findVariantIdsBySessionHash,
  insertCreatingHold,
  markHoldCheckoutStarted,
  markHoldCompleted,
  markHoldFailed,
  markHoldReleaseRequested,
  markHoldResolved,
  recordEvent,
  recordHoldError,
  tryLockSession,
  unlockSession,
} from "./store.ts";
import type { CartLineInput, CheckoutOutcome, DraftOrderNode, Hold, NormalizedCartLine, ResolvableHoldStatus, WorkerEnv } from "./types.ts";

const READY_POLL_ATTEMPTS = 8;
const READY_POLL_DELAY_MS = 300;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForDraftOrderReady(env: WorkerEnv, initial: DraftOrderNode): Promise<DraftOrderNode | null> {
  if (initial.ready !== false) return initial;
  let current: DraftOrderNode | null = initial;
  const giveUpAt = Date.now() + READY_POLL_BUDGET_MS;
  for (let attempt = 0; attempt < READY_POLL_ATTEMPTS && Date.now() < giveUpAt; attempt += 1) {
    await sleep(READY_POLL_DELAY_MS);
    current = await fetchDraftOrder(env, initial.id);
    if (!current) return null;
    if (current.ready !== false) return current;
  }
  return current?.ready !== false ? current : null;
}

export async function checkAvailability(url: URL, env: WorkerEnv, origin?: string): Promise<Response> {
  const variantId = productVariantGid(url.searchParams.get("variantId"));
  if (!variantId) return jsonResponse({ error: "A valid variant is required." }, 400, origin);
  try {
    const variant = await fetchVariantForEligibility(env, variantId);
    const eligibility = evaluateVariantEligibility(variant, env.ELIGIBLE_PRODUCT_TAG);
    return jsonResponse({ available: eligibility.eligible }, 200, origin);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Availability could not be checked.";
    return jsonResponse({ error: message }, 502, origin);
  }
}

export async function createHold(request: Request, env: WorkerEnv, origin?: string): Promise<Response> {
  const input = await request
    .json<{ variantId?: string | number; quantity?: number; sessionToken?: string }>()
    .catch(() => null);
  const variantId = productVariantGid(input?.variantId);
  const sessionToken = input?.sessionToken?.trim() || crypto.randomUUID();
  const idempotencyKey = request.headers.get("idempotency-key")?.trim() ?? "";

  if (!variantId) return jsonResponse({ error: "Choose a valid Shopify product variant." }, 400, origin);
  if ((input?.quantity ?? 1) !== 1) return jsonResponse({ error: "Rare items can be reserved one at a time." }, 400, origin);
  if (!idempotencyKey || idempotencyKey.length > 100) return jsonResponse({ error: "An idempotency key is required." }, 400, origin);

  const sessionHash = await sha256(sessionToken);
  const previous = await findHoldByIdempotencyKey(env, idempotencyKey);
  if (previous) return jsonResponse({ hold: publicHold(previous), sessionToken }, 200, origin);

  const existingVariantHold = await findLiveHoldBySessionVariant(env, sessionHash, variantId);
  if (existingVariantHold?.status === "creating") {
    if (!isStaleCreating(existingVariantHold)) return stillCreatingResponse(sessionToken, origin);
    await failAbandonedHold(env, existingVariantHold.id);
  } else if (existingVariantHold) {
    return alreadyHeldResponse(existingVariantHold, sessionToken, origin);
  }

  // A stalled Add by another shopper no longer blocks the record, but fail its row
  // before claiming: a late activateHold then returns null and that Add deletes its
  // own draft, instead of both going active on one copy.
  const staleCutoff = new Date(Date.now() - STALE_CREATING_MS).toISOString();
  for (const stale of await findStaleCreatingHolds(env, staleCutoff)) {
    if (stale.variant_id === variantId) await failAbandonedHold(env, stale.id);
  }

  // Claim the record before reading Shopify stock. Shopify will reserve the same
  // copy on two Draft Orders, so two Adds must never both pass the stock check.
  const holdId = crypto.randomUUID();
  const createdAt = now();
  try {
    const claimed = await insertCreatingHold(env, {
      holdId,
      variantId,
      sessionHash,
      idempotencyKey,
      createdAt,
      otherCreatingAfter: staleCutoff,
    });
    if (!claimed) {
      // The Add holding the record may be this shopper's own, from another tab.
      const own = await findLiveHoldBySessionVariant(env, sessionHash, variantId);
      if (own?.status === "creating") return stillCreatingResponse(sessionToken, origin);
      if (own) return alreadyHeldResponse(own, sessionToken, origin);
      return jsonResponse(
        { sessionToken, error: "Someone else is reserving this record right now. Please try again in a moment." },
        423,
        origin,
      );
    }
  } catch {
    const existing = await findLiveHoldBySessionVariant(env, sessionHash, variantId);
    if (existing?.status === "creating") return stillCreatingResponse(sessionToken, origin);
    return jsonResponse(
      { hold: existing ? publicHold(existing) : null, sessionToken, error: existing ? undefined : "Could not start this hold." },
      existing ? 200 : 409,
      origin,
    );
  }

  const refuse = async (error: string, status: number) => {
    await markHoldFailed(env, holdId, error);
    return jsonResponse({ error }, status, origin);
  };
  try {
    const variant = await fetchVariantForEligibility(env, variantId);
    const eligibility = evaluateVariantEligibility(variant, env.ELIGIBLE_PRODUCT_TAG);
    if (!eligibility.eligible) return refuse(eligibility.message, 409);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : "Unable to check Shopify inventory.", 502);
  }

  return withSessionLock(
    env,
    sessionHash,
    () => refuse("Your other reservation is still being updated. Please try again in a moment.", 423),
    () => reserveOnSessionDraft(env, holdId, variantId, sessionHash, sessionToken, refuse, origin),
  );
}

// Adds the claimed record to the shopper's shared Draft Order, or creates one.
// Runs under the session lock: the lines written here are the shopper's holds as
// D1 has them now, and no other request writes this draft until it finishes.
async function reserveOnSessionDraft(
  env: WorkerEnv,
  holdId: string,
  variantId: string,
  sessionHash: string,
  sessionToken: string,
  refuse: (error: string, status: number) => Promise<Response>,
  origin?: string,
): Promise<Response> {
  const existingSessionHolds = (await findActiveHoldsBySessionHash(env, sessionHash)).filter(
    (candidate) => candidate.draft_order_id && candidate.expires_at && Date.parse(candidate.expires_at) > Date.now(),
  );
  if (existingSessionHolds.length >= 10) return refuse("You can reserve up to 10 rare items at a time.", 409);

  const sharedDraft = existingSessionHolds[0];
  const expiresAt = sharedDraft?.expires_at || new Date(Date.now() + HOLD_DURATION_MS).toISOString();
  // The Draft Order this Add created, once Shopify has returned it.
  let createdDraftId: string | null = null;
  try {
    if (sharedDraft?.draft_order_id) {
      const heldVariantIds = [...existingSessionHolds.map((candidate) => candidate.variant_id), variantId];
      const mergedLineItems = await sharedDraftLines(env, sharedDraft.draft_order_id, sessionHash, heldVariantIds);
      const updatedDraft = await updateDraftOrder(env, sharedDraft.draft_order_id, mergedLineItems, expiresAt);
      const hold = await activateHold(env, {
        holdId,
        draftOrderId: updatedDraft.id,
        draftOrderName: sharedDraft.draft_order_name || "",
        invoiceUrl: updatedDraft.invoiceUrl,
        expiresAt,
      });
      if (!hold) {
        await restoreSharedDraft(env, sharedDraft.draft_order_id, holdId, sessionHash);
        return tookTooLongResponse(sessionToken, origin);
      }
      await recordEvent(env, holdId, "created", JSON.stringify({ draftOrderId: updatedDraft.id, sharedDraft: true }));
      return jsonResponse({ hold: publicHold(hold), sessionToken }, 201, origin);
    }

    const draft = await createDraftOrder(env, variantId, expiresAt, holdId);
    createdDraftId = draft.id;
    const hold = await activateHold(env, {
      holdId,
      draftOrderId: draft.id,
      draftOrderName: draft.name,
      invoiceUrl: draft.invoiceUrl,
      expiresAt,
    });
    if (!hold) {
      // Cleanup gave up on this Add while Shopify was slow and may not have found this draft.
      await deleteCreatedDraft(env, holdId, draft.id);
      return tookTooLongResponse(sessionToken, origin);
    }
    await recordEvent(env, holdId, "created", JSON.stringify({ draftOrderId: draft.id }));
    return jsonResponse({ hold: publicHold(hold), sessionToken }, 201, origin);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown Shopify error.";
    if (!sharedDraft?.draft_order_id && !createdDraftId) {
      // createDraftOrder failed, so Shopify may or may not have made the draft, and its
      // search may not list it yet. Leave the row 'creating': abandoned-hold cleanup
      // fails it and searches by tag once it is STALE_CREATING_MS old.
      await recordHoldError(env, holdId, message);
    } else {
      await markHoldFailed(env, holdId, message);
      await recordEvent(env, holdId, "failed", message);
      if (createdDraftId) await deleteCreatedDraft(env, holdId, createdDraftId);
      else if (sharedDraft?.draft_order_id) await restoreSharedDraft(env, sharedDraft.draft_order_id, holdId, sessionHash);
    }
    return jsonResponse({ error: "Shopify could not create the hold. No checkout link was issued." }, 502, origin);
  }
}

export async function readHold(hold: Hold, env: WorkerEnv, origin?: string): Promise<Response> {
  try {
    return jsonResponse({ hold: publicHold(hold), checkout: await checkoutOutcome(env, hold) }, 200, origin);
  } catch (error) {
    await recordHoldError(env, hold.id, errorText(error));
    return jsonResponse({ error: "Your order could not be read yet. Please try again." }, 502, origin);
  }
}

// Asks every hold on the Draft Order, because a shopper can release one record and
// still pay for the others.
async function checkoutOutcome(env: WorkerEnv, hold: Hold): Promise<CheckoutOutcome> {
  const holds = hold.draft_order_id ? await findHoldsByDraftOrderId(env, hold.draft_order_id) : [hold];
  if (hold.draft_order_id && holds.some((candidate) => candidate.status === "completed")) {
    const { lines } = await fetchDraftLines(env, hold.draft_order_id);
    return { status: "paid", items: lines.map(({ variantId, quantity }) => ({ variantId, quantity })) };
  }
  const open = holds.some((candidate) => ["creating", "active", "release_requested"].includes(candidate.status));
  return { status: open ? "open" : "closed" };
}

export async function prepareCheckout(request: Request, hold: Hold, env: WorkerEnv, origin?: string): Promise<Response> {
  return withSessionLock(
    env,
    hold.session_hash,
    () => jsonResponse({ error: "Your reservation is being updated. Please click Checkout again in a moment." }, 423, origin),
    // Another request may have changed the hold while this one waited.
    async () => prepareCheckoutOnDraft(request, (await findHoldById(env, hold.id)) ?? hold, env, origin),
  );
}

async function prepareCheckoutOnDraft(request: Request, hold: Hold, env: WorkerEnv, origin?: string): Promise<Response> {
  const input = await request.json<{ cartItems?: CartLineInput[]; note?: string | null }>().catch(() => null);
  if (!Array.isArray(input?.cartItems)) {
    return jsonResponse({ error: "Your cart could not be read. Please try again." }, 400, origin);
  }
  if (hold.status !== "active" || !hold.draft_order_id || !hold.expires_at || Date.parse(hold.expires_at) <= Date.now()) {
    return jsonResponse({ error: "This reservation is no longer active." }, 409, origin);
  }

  const siblingHolds = (await findActiveHoldsByDraftOrderId(env, hold.draft_order_id)).filter(
    (candidate) => candidate.expires_at && Date.parse(candidate.expires_at) > Date.now(),
  );
  const activeDraftHolds = siblingHolds.length ? siblingHolds : [hold];
  const heldVariantIds = activeDraftHolds.map((candidate) => candidate.variant_id);

  let lineItems: NormalizedCartLine[];
  try {
    lineItems = normalizedCartLines(input.cartItems, heldVariantIds);
  } catch (error) {
    return jsonResponse({ error: error instanceof Error ? error.message : "Your cart could not be prepared." }, 409, origin);
  }

  try {
    const ordinaryItems = lineItems.filter((line) => !heldVariantIds.includes(line.variantId));
    const draftOrderId = hold.draft_order_id;
    const expiresAt = hold.expires_at;
    // Shopify reserves the copies when the update returns. Until then another shopper's
    // checkout would read the same stock, so checkouts take turns from read to write.
    const updated = await withSessionLock<DraftOrderNode | Response>(
      env,
      CHECKOUT_STOCK_LOCK,
      () => jsonResponse({ error: "Checkout is busy. Please click Checkout again in a moment." }, 423, origin),
      async () => {
        const missing = await outOfStockTitles(env, hold.session_hash, ordinaryItems);
        if (missing.length) {
          return jsonResponse({ error: `Not enough left in stock: ${missing.join(", ")}. Please update your cart and try again.` }, 409, origin);
        }
        return updateDraftOrder(env, draftOrderId, lineItems, expiresAt, input.note ?? undefined);
      },
    );
    if (updated instanceof Response) return updated;
    const readyDraft = await waitForDraftOrderReady(env, updated);
    if (!readyDraft?.invoiceUrl) {
      await recordHoldError(env, hold.id, "Draft Order invoice was not ready after polling.");
      return jsonResponse(
        { error: "Shopify is still preparing your secure checkout. Please click Checkout again in a moment." },
        423,
        origin,
      );
    }
    await Promise.all(activeDraftHolds.map((candidate) => markHoldCheckoutStarted(env, candidate.id)));
    await settlePendingReleases(env, hold.draft_order_id);
    await recordEvent(
      env,
      hold.id,
      "checkout_prepared",
      JSON.stringify({ lineCount: lineItems.length, heldCount: heldVariantIds.length }),
    );
    return jsonResponse({ checkoutUrl: readyDraft.invoiceUrl, expiresAt: hold.expires_at }, 200, origin);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Shopify could not prepare checkout.";
    await recordHoldError(env, hold.id, message);
    return jsonResponse({ error: "Shopify could not prepare secure checkout. Please try again." }, 502, origin);
  }
}

// The items Shopify can't cover, by title. Shopify lets a Draft Order reserve more
// than is in stock, so without this checkout would sell a copy another shopper holds.
async function outOfStockTitles(env: WorkerEnv, sessionHash: string, items: NormalizedCartLine[]): Promise<string[]> {
  if (!items.length) return [];
  const stock = await fetchStock(env, items.map((item) => item.variantId));
  const available = (variantId: string) => stock.get(variantId)?.available ?? 0;
  const short = items.filter((item) => available(item.variantId) < item.quantity);
  if (!short.length) return [];

  // The missing copies may be the shopper's own: an earlier click on Checkout
  // reserved them, on this Draft Order or on one whose checkout ran out of time.
  const draftOrderIds = await findOpenDraftOrderIdsBySessionHash(env, sessionHash);
  const drafts = await Promise.all(draftOrderIds.map((id) => fetchDraftLines(env, id)));
  const own = drafts.flatMap((draft) => (draft.paid ? [] : draft.lines));
  const reservedByShopper = (variantId: string) =>
    own.filter((line) => line.variantId === variantId).reduce((total, line) => total + line.quantity, 0);
  return short
    .filter((item) => available(item.variantId) + reservedByShopper(item.variantId) < item.quantity)
    .map((item) => stock.get(item.variantId)?.title ?? "an item that is no longer sold");
}

export async function handleDraftOrderWebhook(
  action: "update" | "delete",
  rawBody: string,
  env: WorkerEnv,
): Promise<Response> {
  let payload: { id?: number | string; admin_graphql_api_id?: string; status?: string; order_id?: number | string | null; completed_at?: string | null };
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return jsonResponse({ error: "Invalid webhook payload." }, 400);
  }

  const draftOrderId =
    payload.admin_graphql_api_id || (payload.id ? `gid://shopify/DraftOrder/${payload.id}` : null);
  if (!draftOrderId) return jsonResponse({ ok: true }, 200);

  const holds = (await findHoldsByDraftOrderId(env, draftOrderId)).filter(
    (hold) => hold.status !== "completed" && hold.status !== "released" && hold.status !== "expired",
  );
  if (!holds.length) return jsonResponse({ ok: true }, 200);

  if (action === "update") {
    const status = String(payload.status || "").toLowerCase();
    if (status === "completed" || payload.order_id) {
      const completedAt = payload.completed_at || now();
      for (const hold of holds) {
        await markHoldCompleted(env, hold.id, completedAt);
        await recordEvent(
          env,
          hold.id,
          "completed",
          JSON.stringify({ source: "webhook", orderId: payload.order_id ?? null }),
        );
      }
    }
    return jsonResponse({ ok: true }, 200);
  }

  const resolvedAt = now();
  for (const hold of holds) {
    await markHoldResolved(env, hold.id, "released", resolvedAt);
    await recordEvent(env, hold.id, "released", JSON.stringify({ source: "webhook_delete" }));
  }
  return jsonResponse({ ok: true }, 200);
}

export async function resolveHold(
  hold: Hold,
  env: WorkerEnv,
  status: ResolvableHoldStatus,
  origin?: string,
  // The expiry pass runs in the background and is cut off 30 s after the response,
  // so it skips a busy shopper instead of waiting; the next pass retries.
  { waitForLock = true }: { waitForLock?: boolean } = {},
): Promise<Response> {
  if (hold.status !== "active" || !hold.draft_order_id) return jsonResponse({ hold: publicHold(hold) }, 200, origin);
  return withSessionLock(
    env,
    hold.session_hash,
    () => jsonResponse({ error: "Your reservation is being updated. Please try again in a moment." }, 423, origin),
    async () => {
      // Another request may have released, expired or completed it while this one waited.
      const current = await findHoldById(env, hold.id);
      const resolvable = ["active", "expired", "release_requested"];
      if (!current || current.released_at || !resolvable.includes(current.status)) {
        return jsonResponse({ hold: current && publicHold(current) }, 200, origin);
      }
      // A checkout that finished while this expiry waited for the lock starts the grace.
      if (status === "expired" && current.draft_order_id && (await draftInCheckoutGrace(env, current.draft_order_id, now()))) {
        return jsonResponse({ hold: publicHold(current) }, 200, origin);
      }
      return resolveHoldOnDraft({ ...current, status: "active" }, env, status, origin);
    },
    waitForLock ? SESSION_LOCK_WAIT_MS : 0,
  );
}

async function resolveHoldOnDraft(
  hold: Hold,
  env: WorkerEnv,
  status: ResolvableHoldStatus,
  origin?: string,
): Promise<Response> {
  if (hold.status !== "active" || !hold.draft_order_id) return jsonResponse({ hold: publicHold(hold) }, 200, origin);
  const resolvedAt = now();
  try {
    const remainingHolds = (await findActiveHoldsByDraftOrderId(env, hold.draft_order_id)).filter(
      (candidate) => candidate.id !== hold.id && candidate.expires_at && Date.parse(candidate.expires_at) > Date.now(),
    );
    if (remainingHolds.length) {
      const remainingExpiresAt = remainingHolds[0].expires_at!;
      await updateDraftOrder(
        env,
        hold.draft_order_id,
        await sharedDraftLines(env, hold.draft_order_id, hold.session_hash, remainingHolds.map((candidate) => candidate.variant_id)),
        remainingExpiresAt,
      );
    } else {
      await deleteDraftOrder(env, hold.draft_order_id);
    }
    const updated = await markHoldResolved(env, hold.id, status, resolvedAt);
    await recordEvent(
      env,
      hold.id,
      status,
      remainingHolds.length
        ? "Removed released item from shared Shopify Draft Order."
        : "Demo action released the Shopify inventory reservation.",
    );
    return jsonResponse({ hold: updated && publicHold(updated) }, 200, origin);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown Shopify error.";
    if (status !== "completed" && /draft order not found/i.test(message)) {
      const updated = await markHoldResolved(env, hold.id, status, resolvedAt);
      await recordEvent(env, hold.id, status, "Draft Order was already removed; reconciled the reservation record.");
      return jsonResponse({ hold: updated && publicHold(updated) }, 200, origin);
    }
    if (status !== "completed" && isTimeout(error)) {
      // Shopify may have applied the change after the Worker stopped waiting, so the
      // copy may already be free. Stop treating the hold as active (it leaves checkout
      // and the storefront); the expiry pass rebuilds the draft from D1 and finishes.
      const pending = await markHoldReleaseRequested(env, hold.id, message);
      await recordEvent(env, hold.id, "release_pending", message);
      return jsonResponse({ hold: pending && publicHold(pending) }, 200, origin);
    }
    await recordHoldError(env, hold.id, message);
    return jsonResponse({ error: "Shopify could not resolve this demo hold yet." }, 502, origin);
  }
}

export async function completeHold(hold: Hold, env: WorkerEnv, origin?: string): Promise<Response> {
  if (hold.status !== "active" || !hold.draft_order_id) return jsonResponse({ hold: publicHold(hold) }, 200, origin);
  const completedAt = now();
  try {
    await completeDraftOrder(env, hold.draft_order_id);
    const updated = await markHoldCompleted(env, hold.id, completedAt);
    await recordEvent(
      env,
      hold.id,
      "completed",
      "Shopify converted the Draft Order to a payment-pending order; inventory remains committed.",
    );
    return jsonResponse({ hold: updated && publicHold(updated) }, 200, origin);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown Shopify error.";
    await recordHoldError(env, hold.id, message);
    return jsonResponse({ error: "Shopify could not complete this checkout yet." }, 502, origin);
  }
}

function isStaleCreating(hold: Hold): boolean {
  return Date.parse(hold.created_at) <= Date.now() - STALE_CREATING_MS;
}

function stillCreatingResponse(sessionToken: string, origin?: string): Response {
  return jsonResponse(
    { sessionToken, error: "Your reservation is still being set up. Please try again in a moment." },
    423,
    origin,
  );
}

// A hold past its deadline is closing: kept for a checkout that is still open, or
// about to be expired. Don't report it as a reservation the shopper still has.
function alreadyHeldResponse(hold: Hold, sessionToken: string, origin?: string): Response {
  if (hold.status === "release_requested" || (hold.expires_at && Date.parse(hold.expires_at) <= Date.now())) {
    return jsonResponse(
      { sessionToken, error: "Your earlier reservation of this record is still being closed. Please try again in a few minutes." },
      423,
      origin,
    );
  }
  return jsonResponse({ hold: publicHold(hold), sessionToken, alreadyHeld: true }, 200, origin);
}

function tookTooLongResponse(sessionToken: string, origin?: string): Response {
  return jsonResponse({ sessionToken, error: "Reserving took too long. Please try again." }, 423, origin);
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
// A Shopify call the Worker stopped waiting for (SHOPIFY_FETCH_TIMEOUT_MS).
const isTimeout = (error: unknown) => error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");

const SESSION_LOCK_RETRY_MS = 100;
// A key in session_locks that no session hash can take.
const CHECKOUT_STOCK_LOCK = "checkout-stock";

// Checkout just rewrote this Draft Order from its active holds, so a release still
// pending on it is done. Finishing it later would rewrite the draft again and drop
// the cart items checkout added.
async function settlePendingReleases(env: WorkerEnv, draftOrderId: string): Promise<void> {
  for (const pending of await findHoldsByDraftOrderId(env, draftOrderId)) {
    if (pending.status !== "release_requested" || pending.released_at) continue;
    await markHoldResolved(env, pending.id, "released", now());
    await recordEvent(env, pending.id, "released", "Checkout rewrote the Draft Order without it.");
  }
}

// Runs fn while holding the shopper's session lock. Shopify replaces a Draft Order's
// lines on every update, so two requests writing one shopper's draft at once can
// drop a held record or keep a released one. onBusy answers when the lock does not
// come free within SESSION_LOCK_WAIT_MS.
async function withSessionLock<T = Response>(
  env: WorkerEnv,
  sessionHash: string,
  onBusy: () => T | Promise<T>,
  fn: () => Promise<T>,
  waitMs = SESSION_LOCK_WAIT_MS,
): Promise<T> {
  const token = crypto.randomUUID();
  const giveUpAt = Date.now() + waitMs;
  while (!(await tryLockSession(env, sessionHash, token, SESSION_LOCK_LEASE_MS))) {
    if (Date.now() >= giveUpAt) return onBusy();
    await sleep(SESSION_LOCK_RETRY_MS);
  }
  try {
    return await fn();
  } finally {
    await unlockSession(env, sessionHash, token);
  }
}

// Deletes a Draft Order this Add created but could not hand to a hold.
async function deleteCreatedDraft(env: WorkerEnv, holdId: string, draftOrderId: string): Promise<void> {
  try {
    await deleteDraftOrder(env, draftOrderId);
    await recordEvent(env, holdId, "orphan_draft_deleted", JSON.stringify({ draftOrderId }));
  } catch (error) {
    // Abandoned-hold cleanup may already have deleted it.
    if (/draft order not found/i.test(errorText(error))) return;
    await recordEvent(env, holdId, "orphan_draft_cleanup_failed", errorText(error));
  }
}

// The lines to write to a shared Draft Order: the records held on it, then the cart
// items an earlier Checkout put there. A line for any other record this shopper has
// tried to reserve is dropped, because it could be left over from an Add that failed.
async function sharedDraftLines(
  env: WorkerEnv,
  draftOrderId: string,
  sessionHash: string,
  heldVariantIds: string[],
): Promise<NormalizedCartLine[]> {
  const records = new Set(await findVariantIdsBySessionHash(env, sessionHash));
  const { lines } = await fetchDraftLines(env, draftOrderId);
  const cartItems = lines.filter((line) => !records.has(line.variantId));
  return [...heldVariantIds.map((variantId) => ({ variantId, quantity: 1 })), ...cartItems];
}

// Rebuilds a shared Draft Order around the holds active on it now, so a line this Add
// added never reserves stock without a hold behind it, and lines that other holds
// added or released meanwhile stay as D1 records them.
async function restoreSharedDraft(env: WorkerEnv, draftOrderId: string, holdId: string, sessionHash: string): Promise<void> {
  try {
    const remaining = (await findActiveHoldsByDraftOrderId(env, draftOrderId)).filter(
      (candidate) => candidate.id !== holdId && candidate.expires_at && Date.parse(candidate.expires_at) > Date.now(),
    );
    if (remaining.length) {
      await updateDraftOrder(
        env,
        draftOrderId,
        await sharedDraftLines(env, draftOrderId, sessionHash, remaining.map((candidate) => candidate.variant_id)),
        remaining[0].expires_at!,
      );
    } else {
      await deleteDraftOrder(env, draftOrderId);
    }
  } catch (error) {
    await recordEvent(env, holdId, "orphan_draft_cleanup_failed", errorText(error));
  }
}

// The request that created this row ended before it could record the Draft Order.
// No checkout link was issued for it.
async function failAbandonedHold(env: WorkerEnv, holdId: string): Promise<void> {
  if (!(await claimAbandonedHold(env, holdId))) return;
  await recordEvent(env, holdId, "failed", "Abandoned while creating.");
  await deleteOrphanDraft(env, holdId);
}

// Deletes the Draft Order Shopify made for this hold, found by its hold tag, so the
// copy goes back on sale now. If that fails, Shopify still frees it at its own deadline.
async function deleteOrphanDraft(env: WorkerEnv, holdId: string): Promise<void> {
  try {
    for (const draftOrderId of await findOpenDraftOrderIdsByTag(env, holdDraftTag(holdId))) {
      await deleteDraftOrder(env, draftOrderId);
      await recordEvent(env, holdId, "orphan_draft_deleted", JSON.stringify({ draftOrderId }));
    }
  } catch (error) {
    await recordEvent(env, holdId, "orphan_draft_cleanup_failed", error instanceof Error ? error.message : String(error));
  }
}

export async function reconcileExpired(env: WorkerEnv): Promise<number> {
  for (const hold of await findStaleCreatingHolds(env, new Date(Date.now() - STALE_CREATING_MS).toISOString())) {
    await failAbandonedHold(env, hold.id);
  }
  const expired = await findExpiredHolds(env, now());
  let released = 0;
  for (const hold of expired) {
    const result = await resolveHold({ ...hold, status: "active" }, env, "expired", undefined, { waitForLock: false });
    if (result.ok) released += 1;
  }
  // Releases whose Shopify call timed out: finish them from what D1 holds now.
  for (const hold of await findReleaseRequestedHolds(env)) {
    const status = hold.expires_at && Date.parse(hold.expires_at) <= Date.now() ? "expired" : "released";
    await resolveHold({ ...hold, status: "active" }, env, status, undefined, { waitForLock: false });
  }
  return released;
}

export async function reconcileAndArchive(env: WorkerEnv): Promise<number> {
  await reconcileExpired(env);
  return archiveTerminalHolds(env);
}