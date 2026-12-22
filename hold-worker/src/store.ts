import { ARCHIVE_AFTER_DAYS, CHECKOUT_GRACE_MS, now } from "./domain.ts";
import { sha256 } from "./http.ts";
import type { ActivityRow, HeldRow, Hold, HoldEventType, ResolvableHoldStatus, WorkerEnv } from "./types.ts";

const HOLD_COLUMNS =
  "id, variant_id, session_hash, draft_order_id, draft_order_name, invoice_url, status, created_at, expires_at, released_at, last_error";

export async function recordEvent(env: WorkerEnv, holdId: string, eventType: HoldEventType, details?: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO hold_events (hold_id, event_type, details, created_at) VALUES (?, ?, ?, ?)",
  )
    .bind(holdId, eventType, details ?? null, now())
    .run();
}

export async function findHoldById(env: WorkerEnv, holdId: string): Promise<Hold | null> {
  return env.DB.prepare(`SELECT ${HOLD_COLUMNS} FROM holds WHERE id = ?`).bind(holdId).first<Hold>();
}

export async function findHoldByDraftOrderId(env: WorkerEnv, draftOrderId: string): Promise<Hold | null> {
  return env.DB.prepare(`SELECT ${HOLD_COLUMNS} FROM holds WHERE draft_order_id = ? LIMIT 1`)
    .bind(draftOrderId)
    .first<Hold>();
}

export async function findHoldsByDraftOrderId(env: WorkerEnv, draftOrderId: string): Promise<Hold[]> {
  const rows = await env.DB.prepare(`SELECT ${HOLD_COLUMNS} FROM holds WHERE draft_order_id = ? ORDER BY created_at ASC`)
    .bind(draftOrderId)
    .all<Hold>();
  return rows.results;
}

export async function findActiveHoldsByDraftOrderId(env: WorkerEnv, draftOrderId: string): Promise<Hold[]> {
  const rows = await env.DB.prepare(
    `SELECT ${HOLD_COLUMNS} FROM holds WHERE draft_order_id = ? AND status = 'active' AND released_at IS NULL ORDER BY created_at ASC`,
  )
    .bind(draftOrderId)
    .all<Hold>();
  return rows.results;
}

export async function findActiveHoldsBySessionHash(env: WorkerEnv, sessionHash: string): Promise<Hold[]> {
  const rows = await env.DB.prepare(
    `SELECT ${HOLD_COLUMNS} FROM holds WHERE session_hash = ? AND status = 'active' AND released_at IS NULL AND draft_order_id IS NOT NULL ORDER BY created_at ASC`,
  )
    .bind(sessionHash)
    .all<Hold>();
  return rows.results;
}

// Every record this shopper has ever tried to reserve, whatever became of it.
export async function findVariantIdsBySessionHash(env: WorkerEnv, sessionHash: string): Promise<string[]> {
  const rows = await env.DB.prepare("SELECT DISTINCT variant_id FROM holds WHERE session_hash = ?")
    .bind(sessionHash)
    .all<{ variant_id: string }>();
  return rows.results.map((row) => row.variant_id);
}

// The shopper's Draft Orders that still reserve stock, including one kept past its
// deadline because its checkout started.
export async function findOpenDraftOrderIdsBySessionHash(env: WorkerEnv, sessionHash: string): Promise<string[]> {
  const rows = await env.DB.prepare(
    "SELECT DISTINCT draft_order_id FROM holds WHERE session_hash = ? AND status IN ('active', 'expired', 'release_requested') AND released_at IS NULL AND draft_order_id IS NOT NULL",
  )
    .bind(sessionHash)
    .all<{ draft_order_id: string }>();
  return rows.results.map((row) => row.draft_order_id);
}

export async function findOwnedHold(env: WorkerEnv, holdId: string, sessionToken: string): Promise<Hold | null> {
  const sessionHash = await sha256(sessionToken);
  return env.DB.prepare(`SELECT ${HOLD_COLUMNS} FROM holds WHERE id = ? AND session_hash = ?`)
    .bind(holdId, sessionHash)
    .first<Hold>();
}

export async function findHoldByIdempotencyKey(env: WorkerEnv, idempotencyKey: string): Promise<Hold | null> {
  return env.DB.prepare(`SELECT ${HOLD_COLUMNS} FROM holds WHERE idempotency_key = ? LIMIT 1`)
    .bind(idempotencyKey)
    .first<Hold>();
}

export async function findLiveHoldBySessionVariant(
  env: WorkerEnv,
  sessionHash: string,
  variantId: string,
): Promise<Hold | null> {
  return env.DB.prepare(
    `SELECT ${HOLD_COLUMNS} FROM holds WHERE session_hash = ? AND variant_id = ? AND status IN ('creating', 'active', 'release_requested') LIMIT 1`,
  )
    .bind(sessionHash, variantId)
    .first<Hold>();
}

export async function findActiveHoldsBySession(env: WorkerEnv, sessionToken: string): Promise<Hold[]> {
  const sessionHash = await sha256(sessionToken);
  const holds = await env.DB.prepare(
    `SELECT ${HOLD_COLUMNS} FROM holds WHERE session_hash = ? AND status IN ('creating', 'active', 'release_requested') ORDER BY created_at DESC`,
  )
    .bind(sessionHash)
    .all<Hold>();
  return holds.results;
}

export async function findActiveHoldsForSessionReset(env: WorkerEnv, sessionToken: string): Promise<Hold[]> {
  const sessionHash = await sha256(sessionToken);
  const holds = await env.DB.prepare(
    `SELECT ${HOLD_COLUMNS} FROM holds WHERE session_hash = ? AND status = 'active'`,
  )
    .bind(sessionHash)
    .all<Hold>();
  return holds.results;
}

// A Draft Order is in its checkout grace while one of its active holds started
// checkout and that hold's deadline is less than CHECKOUT_GRACE_MS ago. Checkout is
// recorded on the holds it covered, so a later Add on the same draft is kept with them.
// `draft` is the SQL for the Draft Order id; the deadline cutoff is bound after it.
const inCheckoutGrace = (draft: string) => `EXISTS (
  SELECT 1 FROM holds AS checkout
  WHERE checkout.draft_order_id = ${draft} AND checkout.status = 'active'
    AND checkout.checkout_started_at IS NOT NULL AND checkout.expires_at > ?
)`;
const checkoutGraceAfter = (timestamp: string) => new Date(Date.parse(timestamp) - CHECKOUT_GRACE_MS).toISOString();

// Holds past their deadline, except those on a Draft Order in its checkout grace.
export async function findExpiredHolds(env: WorkerEnv, timestamp: string): Promise<Hold[]> {
  const expired = await env.DB.prepare(
    `SELECT ${HOLD_COLUMNS} FROM holds WHERE status IN ('active', 'expired') AND released_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?
     AND NOT ${inCheckoutGrace("holds.draft_order_id")}`,
  )
    .bind(timestamp, checkoutGraceAfter(timestamp))
    .all<Hold>();
  return expired.results;
}

export async function findHeldNow(env: WorkerEnv, timestamp: string): Promise<HeldRow[]> {
  const rows = await env.DB.prepare(
    `SELECT variant_id, session_hash, draft_order_name, expires_at,
       (SELECT MAX(checkout.expires_at) FROM holds AS checkout
        WHERE checkout.draft_order_id = holds.draft_order_id AND checkout.status = 'active'
          AND checkout.checkout_started_at IS NOT NULL) AS draft_checkout_deadline
     FROM holds WHERE status = 'active' AND released_at IS NULL AND expires_at IS NOT NULL
       AND (expires_at > ? OR ${inCheckoutGrace("holds.draft_order_id")})
     ORDER BY expires_at ASC`,
  )
    .bind(timestamp, checkoutGraceAfter(timestamp))
    .all<HeldRow>();
  return rows.results;
}

export async function findRecentActivity(env: WorkerEnv, limit: number): Promise<ActivityRow[]> {
  const rows = await env.DB.prepare(
    `SELECT e.id, e.event_type, e.details, e.created_at, h.variant_id, h.session_hash, h.draft_order_name, h.checkout_started_at
     FROM hold_events AS e JOIN holds AS h ON h.id = e.hold_id
     ORDER BY e.id DESC LIMIT ?`,
  )
    .bind(limit)
    .all<ActivityRow>();
  return rows.results;
}

export async function draftInCheckoutGrace(env: WorkerEnv, draftOrderId: string, timestamp: string): Promise<boolean> {
  const row = await env.DB.prepare(`SELECT ${inCheckoutGrace("?")} AS in_grace`)
    .bind(draftOrderId, checkoutGraceAfter(timestamp))
    .first<{ in_grace: number }>();
  return row?.in_grace === 1;
}

export async function findStaleCreatingHolds(env: WorkerEnv, createdBefore: string): Promise<Hold[]> {
  const rows = await env.DB.prepare(`SELECT ${HOLD_COLUMNS} FROM holds WHERE status = 'creating' AND created_at <= ?`)
    .bind(createdBefore)
    .all<Hold>();
  return rows.results;
}

export async function countActiveHoldsByVariant(env: WorkerEnv): Promise<Map<string, number>> {
  const rows = await env.DB.prepare(
    "SELECT variant_id, COUNT(*) AS quantity FROM holds WHERE status = 'active' AND released_at IS NULL AND expires_at > ? GROUP BY variant_id",
  )
    .bind(now())
    .all<{ variant_id: string; quantity: number }>();
  return new Map(rows.results.map((row) => [row.variant_id, Number(row.quantity)]));
}

export async function insertCreatingHold(
  env: WorkerEnv,
  params: {
    holdId: string;
    variantId: string;
    sessionHash: string;
    idempotencyKey: string;
    createdAt: string;
    otherCreatingAfter: string;
  },
): Promise<boolean> {
  // One statement, so D1 applies it atomically: no row when another Add for this
  // record is still creating (and younger than the abandon cutoff).
  const result = await env.DB.prepare(
    `INSERT INTO holds (id, shop_domain, variant_id, session_hash, idempotency_key, status, created_at)
     SELECT ?, ?, ?, ?, ?, 'creating', ?
     WHERE NOT EXISTS (SELECT 1 FROM holds WHERE variant_id = ? AND status = 'creating' AND created_at > ?)`,
  )
    .bind(
      params.holdId,
      env.SHOPIFY_STORE_DOMAIN,
      params.variantId,
      params.sessionHash,
      params.idempotencyKey,
      params.createdAt,
      params.variantId,
      params.otherCreatingAfter,
    )
    .run();
  return result.meta.changes === 1;
}

export async function activateHold(
  env: WorkerEnv,
  params: { holdId: string; draftOrderId: string; draftOrderName: string; invoiceUrl: string; expiresAt: string },
): Promise<Hold | null> {
  // Null when the row is no longer 'creating': cleanup gave up on it while Shopify was slow.
  const result = await env.DB.prepare(
    "UPDATE holds SET draft_order_id = ?, draft_order_name = ?, invoice_url = ?, status = 'active', expires_at = ?, last_error = NULL WHERE id = ? AND status = 'creating'",
  )
    .bind(params.draftOrderId, params.draftOrderName, params.invoiceUrl, params.expiresAt, params.holdId)
    .run();
  if (result.meta.changes !== 1) return null;
  return findHoldById(env, params.holdId);
}

export async function markHoldFailed(env: WorkerEnv, holdId: string, errorMessage: string): Promise<void> {
  await env.DB.prepare("UPDATE holds SET status = 'failed', last_error = ? WHERE id = ?")
    .bind(errorMessage, holdId)
    .run();
}

// True only for the one caller that moves the row out of 'creating'.
export async function claimAbandonedHold(env: WorkerEnv, holdId: string): Promise<boolean> {
  const result = await env.DB.prepare(
    "UPDATE holds SET status = 'failed', last_error = 'Hold creation did not finish.' WHERE id = ? AND status = 'creating'",
  )
    .bind(holdId)
    .run();
  return result.meta.changes === 1;
}

export async function markHoldResolved(
  env: WorkerEnv,
  holdId: string,
  status: ResolvableHoldStatus,
  resolvedAt: string,
): Promise<Hold | null> {
  await env.DB.prepare(
    "UPDATE holds SET status = ?, expires_at = ?, released_at = ?, completed_at = CASE WHEN ? = 'completed' THEN ? ELSE completed_at END WHERE id = ?",
  )
    .bind(status, resolvedAt, resolvedAt, status, resolvedAt, holdId)
    .run();
  return findHoldById(env, holdId);
}

export async function markHoldReleaseRequested(env: WorkerEnv, holdId: string, errorMessage: string): Promise<Hold | null> {
  await env.DB.prepare("UPDATE holds SET status = 'release_requested', last_error = ? WHERE id = ? AND status = 'active'")
    .bind(errorMessage, holdId)
    .run();
  return findHoldById(env, holdId);
}

export async function findReleaseRequestedHolds(env: WorkerEnv): Promise<Hold[]> {
  const rows = await env.DB.prepare(`SELECT ${HOLD_COLUMNS} FROM holds WHERE status = 'release_requested' AND released_at IS NULL`).all<Hold>();
  return rows.results;
}

export async function markHoldCompleted(env: WorkerEnv, holdId: string, completedAt: string): Promise<Hold | null> {
  await env.DB.prepare(
    "UPDATE holds SET status = 'completed', expires_at = ?, completed_at = ?, last_error = NULL WHERE id = ?",
  )
    .bind(completedAt, completedAt, holdId)
    .run();
  return findHoldById(env, holdId);
}

export async function markHoldCheckoutStarted(env: WorkerEnv, holdId: string): Promise<void> {
  await env.DB.prepare("UPDATE holds SET checkout_started_at = ?, last_error = NULL WHERE id = ?")
    .bind(now(), holdId)
    .run();
}

// One statement, so D1 applies it atomically: true when this request now holds the
// session's lock, either because nobody did or because the holder's lease ran out.
export async function tryLockSession(env: WorkerEnv, sessionHash: string, token: string, leaseMs: number): Promise<boolean> {
  const at = Date.now();
  const result = await env.DB.prepare(
    `INSERT INTO session_locks (session_hash, token, expires_at) VALUES (?, ?, ?)
     ON CONFLICT(session_hash) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
     WHERE session_locks.expires_at <= ?`,
  )
    .bind(sessionHash, token, new Date(at + leaseMs).toISOString(), new Date(at).toISOString())
    .run();
  return result.meta.changes === 1;
}

export async function unlockSession(env: WorkerEnv, sessionHash: string, token: string): Promise<void> {
  await env.DB.prepare("DELETE FROM session_locks WHERE session_hash = ? AND token = ?").bind(sessionHash, token).run();
}

export async function recordHoldError(env: WorkerEnv, holdId: string, message: string): Promise<void> {
  await env.DB.prepare("UPDATE holds SET last_error = ? WHERE id = ?").bind(message, holdId).run();
}

export async function archiveTerminalHolds(env: WorkerEnv): Promise<number> {
  const cutoff = new Date(Date.now() - ARCHIVE_AFTER_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const archivedAt = now();
  const result = await env.DB.prepare(`
    UPDATE holds
    SET archived_at = ?
    WHERE archived_at IS NULL
      AND (
        (status IN ('released', 'expired') AND released_at IS NOT NULL AND released_at <= ?)
        OR (status = 'completed' AND completed_at IS NOT NULL AND completed_at <= ?)
        OR (status = 'failed' AND created_at <= ?)
      )
  `)
    .bind(archivedAt, cutoff, cutoff, cutoff)
    .run();
  return result.meta.changes ?? 0;
}