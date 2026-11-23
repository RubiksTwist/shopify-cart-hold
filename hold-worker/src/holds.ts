import {
  HOLD_DURATION_MS,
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
  fetchDraftOrder,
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
  findActiveHoldsBySessionHash,
  findExpiredHolds,
  findHoldByIdempotencyKey,
  findHoldsByDraftOrderId,
  findLiveHoldBySessionVariant,
  findStaleCreatingHolds,
  insertCreatingHold,
  markHoldCheckoutStarted,
  markHoldCompleted,
  markHoldFailed,
  markHoldResolved,
  recordEvent,
  recordHoldError,
} from "./store.ts";
import type { CartLineInput, DraftOrderNode, Hold, NormalizedCartLine, ResolvableHoldStatus, WorkerEnv } from "./types.ts";

const READY_POLL_ATTEMPTS = 8;
const READY_POLL_DELAY_MS = 300;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForDraftOrderReady(env: WorkerEnv, initial: DraftOrderNode): Promise<DraftOrderNode | null> {
  if (initial.ready !== false) return initial;
  let current: DraftOrderNode | null = initial;
  for (let attempt = 0; attempt < READY_POLL_ATTEMPTS; attempt += 1) {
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
    return jsonResponse({ hold: publicHold(existingVariantHold), sessionToken, alreadyHeld: true }, 200, origin);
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
      if (own) return jsonResponse({ hold: publicHold(own), sessionToken, alreadyHeld: true }, 200, origin);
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
      const mergedLineItems: NormalizedCartLine[] = [
        ...existingSessionHolds.map((candidate) => ({ variantId: candidate.variant_id, quantity: 1 })),
        { variantId, quantity: 1 },
      ];
      const updatedDraft = await updateDraftOrder(env, sharedDraft.draft_order_id, mergedLineItems, expiresAt);
      const hold = await activateHold(env, {
        holdId,
        draftOrderId: updatedDraft.id,
        draftOrderName: sharedDraft.draft_order_name || "",
        invoiceUrl: updatedDraft.invoiceUrl,
        expiresAt,
      });
      if (!hold) {
        await restoreSharedDraft(env, sharedDraft.draft_order_id, holdId);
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
      else if (sharedDraft?.draft_order_id) await restoreSharedDraft(env, sharedDraft.draft_order_id, holdId);
    }
    return jsonResponse({ error: "Shopify could not create the hold. No checkout link was issued." }, 502, origin);
  }
}

export async function prepareCheckout(request: Request, hold: Hold, env: WorkerEnv, origin?: string): Promise<Response> {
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
    const updated = await updateDraftOrder(env, hold.draft_order_id, lineItems, hold.expires_at, input.note ?? undefined);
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
        remainingHolds.map((candidate) => ({ variantId: candidate.variant_id, quantity: 1 })),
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

function tookTooLongResponse(sessionToken: string, origin?: string): Response {
  return jsonResponse({ sessionToken, error: "Reserving took too long. Please try again." }, 423, origin);
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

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

// Rebuilds a shared Draft Order from the holds active on it now, so a line this Add
// added never reserves stock without a hold behind it, and lines that other holds
// added or released meanwhile stay as D1 records them.
async function restoreSharedDraft(env: WorkerEnv, draftOrderId: string, holdId: string): Promise<void> {
  try {
    const remaining = (await findActiveHoldsByDraftOrderId(env, draftOrderId)).filter(
      (candidate) => candidate.id !== holdId && candidate.expires_at && Date.parse(candidate.expires_at) > Date.now(),
    );
    if (remaining.length) {
      await updateDraftOrder(
        env,
        draftOrderId,
        remaining.map((candidate) => ({ variantId: candidate.variant_id, quantity: 1 })),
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
    const result = await resolveHold({ ...hold, status: "active" }, env, "expired");
    if (result.ok) released += 1;
  }
  return released;
}

export async function reconcileAndArchive(env: WorkerEnv): Promise<number> {
  await reconcileExpired(env);
  return archiveTerminalHolds(env);
}