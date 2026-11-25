import { CHECKOUT_GRACE_MS, productVariantGid } from "./domain.ts";
import { appSecret, equalText, hmacHex, validAdminLaunchRequest } from "./http.ts";
import { shopifyGraphql } from "./shopify.ts";
import { findHeldNow, findLatestEventId, findRecentActivity } from "./store.ts";
import type { ActivityRow, HeldRow, WorkerEnv } from "./types.ts";

// The store owner's view of reservations, shown when the app opens in Shopify admin.

export type ActivityKind = "reserved" | "checkout" | "released" | "expired" | "sold" | "failed" | "cleanup" | "problem";

export interface ActivityEntry {
  at: string;
  kind: ActivityKind;
  sentence: string;
  shopper: string;
  draftName: string | null;
}

interface HeldEntry {
  title: string;
  shopper: string;
  draftName: string | null;
  heldUntil: number;
  atCheckout: boolean;
}

// timeZone is null when Shopify did not answer: times then show in UTC.
// Nothing here depends on the current time, so the same rows always render the same page.
interface Snapshot {
  held: HeldEntry[];
  entries: ActivityEntry[];
  timeZone: string | null;
}

const FEED_LIMIT = 200;
const REFRESH_MS = 15_000;
const VIEW_TOKEN_TTL_MS = 8 * 60 * 60 * 1000;

type EventDetails = { json: Record<string, unknown> | null; text: string | null };
type EventContext = { title: string; details: EventDetails; checkoutStarted: boolean };
type EventView = { kind: ActivityKind; sentence: (event: EventContext) => string };

const withReason = (sentence: string, details: EventDetails) =>
  details.text ? `${sentence} ${details.text.trim().replace(/\.+$/, "")}.` : sentence;

// Every event type the Worker records (see recordEvent calls in holds.ts).
const EVENTS: Record<string, EventView> = {
  created: { kind: "reserved", sentence: ({ title }) => `Reserved "${title}".` },
  checkout_prepared: {
    kind: "checkout",
    sentence: ({ details }) => {
      const count = Number(details.json?.heldCount);
      if (!Number.isInteger(count) || count < 1) return "Went to checkout.";
      return `Went to checkout with ${count} reserved record${count === 1 ? "" : "s"}.`;
    },
  },
  released: {
    kind: "released",
    sentence: ({ title, details }) =>
      details.json?.source === "webhook_delete"
        ? `"${title}" is back on sale. Its Draft Order was deleted in Shopify.`
        : `"${title}" is back on sale. The shopper removed it from the cart.`,
  },
  release_pending: {
    kind: "released",
    sentence: ({ title }) => `"${title}" is going back on sale. Waiting for Shopify to confirm.`,
  },
  expired: {
    kind: "expired",
    sentence: ({ title, checkoutStarted }) =>
      checkoutStarted
        ? `"${title}" is back on sale. Checkout wasn't paid in time.`
        : `"${title}" is back on sale. The 10-minute timer ran out.`,
  },
  completed: { kind: "sold", sentence: ({ title }) => `"${title}" sold.` },
  failed: {
    kind: "failed",
    sentence: ({ title, details }) => withReason(`A reservation of "${title}" didn't go through.`, details),
  },
  orphan_draft_deleted: {
    kind: "cleanup",
    sentence: ({ title }) => `Deleted a leftover Draft Order for "${title}".`,
  },
  orphan_draft_cleanup_failed: {
    kind: "problem",
    sentence: ({ title, details }) => withReason(`Couldn't delete a leftover Draft Order for "${title}".`, details),
  },
};

const unknownEvent = (type: string): EventView => ({
  kind: "problem",
  sentence: ({ title, details }) =>
    withReason(`Unrecognized event "${type}" for "${title}".`, {
      json: null,
      text: details.text ?? (details.json && JSON.stringify(details.json)),
    }),
});

const KIND_LABELS: Record<ActivityKind, string> = {
  reserved: "Reserved",
  checkout: "Checkout",
  released: "Released",
  expired: "Expired",
  sold: "Sold",
  failed: "Failed",
  cleanup: "Cleanup",
  problem: "Problem",
};

function parseDetails(raw: string | null): EventDetails {
  if (!raw) return { json: null, text: null };
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) return { json: value as Record<string, unknown>, text: null };
  } catch {
    // A plain sentence.
  }
  return { json: null, text: raw };
}

const shopperLabel = (sessionHash: string) => `Shopper ${sessionHash.slice(0, 4).toUpperCase()}`;
const fallbackTitle = (variantId: string) => `Record ${variantId.split("/").pop()}`;

function activityEntry(row: ActivityRow, titles: Map<string, string>): ActivityEntry {
  const view = EVENTS[row.event_type] ?? unknownEvent(row.event_type);
  const title = titles.get(row.variant_id) ?? fallbackTitle(row.variant_id);
  return {
    at: row.created_at,
    kind: view.kind,
    sentence: view.sentence({ title, details: parseDetails(row.details), checkoutStarted: row.checkout_started_at !== null }),
    shopper: shopperLabel(row.session_hash),
    draftName: row.draft_order_name,
  };
}

function heldEntry(row: HeldRow, titles: Map<string, string>): HeldEntry {
  const checkoutUntil = row.checkout_expires_at ? Date.parse(row.checkout_expires_at) + CHECKOUT_GRACE_MS : 0;
  return {
    title: titles.get(row.variant_id) ?? fallbackTitle(row.variant_id),
    shopper: shopperLabel(row.session_hash),
    draftName: row.draft_order_name,
    heldUntil: Math.max(Date.parse(row.expires_at), checkoutUntil),
    atCheckout: row.checkout_expires_at !== null,
  };
}

type StoreLookup = {
  data?: {
    shop?: { ianaTimezone?: string };
    nodes?: Array<{ id?: string; title?: string; product?: { title?: string } } | null>;
  };
};

// One Shopify call per render: record titles and the store's timezone.
async function lookupStore(env: WorkerEnv, variantIds: string[]): Promise<{ titles: Map<string, string>; timeZone: string | null }> {
  const ids = [...new Set(variantIds.map(productVariantGid).filter((id): id is string => id !== null))].slice(0, 250);
  try {
    const result = await shopifyGraphql<StoreLookup>(
      env,
      `#graphql
        query AdminActivityLookup($ids: [ID!]!) {
          shop { ianaTimezone }
          nodes(ids: $ids) { ... on ProductVariant { id title product { title } } }
        }
      `,
      { ids },
    );
    const titles = new Map<string, string>();
    for (const node of result.data?.nodes ?? []) {
      const product = node?.product?.title;
      if (!node?.id || !product) continue;
      titles.set(node.id, node.title && node.title !== "Default Title" ? `${product} (${node.title})` : product);
    }
    return { titles, timeZone: knownTimeZone(result.data?.shop?.ianaTimezone) };
  } catch (error) {
    console.warn("Admin activity could not reach Shopify", error);
    return { titles: new Map(), timeZone: null };
  }
}

function knownTimeZone(timeZone: string | undefined): string | null {
  if (!timeZone) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return timeZone;
  } catch {
    return null;
  }
}

const findHeld = (env: WorkerEnv) => findHeldNow(env, new Date(Date.now()).toISOString());

// Every change to the page records a new event or changes how many records are held.
const activityVersion = (latestEventId: number, heldCount: number) => `${latestEventId}.${heldCount}`;

async function loadActivity(env: WorkerEnv, heldRows: HeldRow[]) {
  const rows = await findRecentActivity(env, FEED_LIMIT);
  const { titles, timeZone } = await lookupStore(env, [...heldRows, ...rows].map((row) => row.variant_id));
  return {
    fragment: renderActivity({
      held: heldRows.map((row) => heldEntry(row, titles)),
      entries: rows.map((row) => activityEntry(row, titles)),
      timeZone,
    }),
    // A page drawn without Shopify's answer is never current, so the next refresh asks again.
    version: timeZone ? activityVersion(rows[0]?.id ?? 0, heldRows.length) : "",
    timeZone,
  };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function clock(timeZone: string | null) {
  const zone = timeZone ?? "UTC";
  const suffix = timeZone ? "" : " UTC";
  const time = new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" });
  const dayKey = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
  const dayName = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "long", month: "long", day: "numeric" });
  return {
    time: (at: number) => time.format(at) + suffix,
    dayKey: (at: number) => dayKey.format(at),
    dayName: (at: number) => dayName.format(at),
  };
}

const who = (shopper: string, draftName: string | null) =>
  escapeHtml(draftName ? `${shopper} · Draft Order ${draftName}` : shopper);

// The live part of the page. The page embeds it once and the refresh replaces it.
function renderActivity({ held, entries, timeZone }: Snapshot): string {
  const format = clock(timeZone);

  const heldList = held.length
    ? `<ul class="held">${held
        .map(
          (hold) => `<li><span class="title">${escapeHtml(hold.title)}</span><span class="when">${escapeHtml(
            `${hold.atCheckout ? "At checkout, held until" : "Reserved until"} ${format.time(hold.heldUntil)}`,
          )}</span><span class="who">${who(hold.shopper, hold.draftName)}</span></li>`,
        )
        .join("")}</ul>`
    : `<p class="empty">Nothing is reserved right now.</p>`;

  const days: string[] = [];
  let openDay: string | null = null;
  for (const entry of entries) {
    const at = Date.parse(entry.at);
    const key = format.dayKey(at);
    if (key !== openDay) {
      if (openDay) days.push("</ol>");
      days.push(`<h3>${escapeHtml(format.dayName(at))}</h3><ol class="feed">`);
      openDay = key;
    }
    days.push(
      `<li class="kind-${entry.kind}"><time datetime="${escapeHtml(entry.at)}">${escapeHtml(format.time(at))}</time><span class="badge">${
        KIND_LABELS[entry.kind]
      }</span><span class="text"><span class="sentence">${escapeHtml(entry.sentence)}</span><span class="who">${who(
        entry.shopper,
        entry.draftName,
      )}</span></span></li>`,
    );
  }
  if (openDay) days.push("</ol>");
  const feed = days.length ? days.join("") : `<p class="empty">No reservations yet.</p>`;

  const fallback = timeZone
    ? ""
    : `<p class="notice">${escapeHtml("Shopify didn't answer, so records show by number and times are in UTC.")}</p>`;

  return `${fallback}<section><h2>Held right now</h2>${heldList}</section><section><h2>Recent activity</h2>${feed}</section>`;
}

const STYLE = `
  body { font-family: system-ui, sans-serif; margin: 2rem; color: #1f2328; background: #f8f7f4; }
  main { max-width: 44rem; background: #fff; border: 1px solid #e5e1d8; padding: 1.5rem; }
  h1 { margin-top: 0; font-size: 1.25rem; }
  h2 { font-size: 1rem; margin: 1.5rem 0 0.5rem; }
  h3 { font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.04em; color: #6e6a62; margin: 1rem 0 0.25rem; }
  p { margin: 0.5rem 0; line-height: 1.5; }
  code { font-family: ui-monospace, monospace; }
  ul, ol { list-style: none; margin: 0; padding: 0; }
  li { padding: 0.5rem 0; border-top: 1px solid #f0ede6; line-height: 1.4; }
  .held li { display: flex; flex-wrap: wrap; gap: 0.25rem 0.75rem; align-items: baseline; }
  .held .title { font-weight: 600; }
  .held .when { color: #8a5a00; }
  .held .who { flex-basis: 100%; }
  .feed li { display: grid; grid-template-columns: 6.75rem 5.5rem 1fr; gap: 0.75rem; align-items: baseline; }
  .feed time { color: #6e6a62; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .text { display: flex; flex-direction: column; }
  .who { color: #6e6a62; font-size: 0.85rem; }
  .badge { font-size: 0.75rem; font-weight: 600; border-radius: 999px; padding: 0.1rem 0.5rem; text-align: center; background: #eeece7; color: #4a4740; }
  .kind-reserved .badge { background: #e3edfb; color: #1d4f91; }
  .kind-checkout .badge { background: #eee5fa; color: #5b2a91; }
  .kind-expired .badge { background: #fbf0d9; color: #7a5200; }
  .kind-sold .badge { background: #e1f3e6; color: #1e6b34; }
  .kind-failed .badge, .kind-problem .badge { background: #fbe4e2; color: #9b1c12; }
  .empty, #checked { color: #6e6a62; }
  .notice { background: #fbf0d9; border: 1px solid #f0dcae; padding: 0.5rem 0.75rem; }
  @media (max-width: 32rem) {
    body { margin: 1rem; }
    .feed li { grid-template-columns: 6.75rem 1fr; }
    .feed .badge { justify-self: start; }
    .feed .text { grid-column: 1 / -1; }
  }
`;

function page(body: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Fusetron Hold Service</title>
    <style>${STYLE}</style>
  </head>
  <body>
${body}
  </body>
</html>`;
}

// Asks for the list only when it changed: the Worker answers 204 when ?after= is still current.
const REFRESH_SCRIPT = `
  const activity = document.getElementById("activity");
  const notice = document.getElementById("notice");
  const checked = document.getElementById("checked");
  const source = "/admin/activity?token=" + encodeURIComponent(activity.dataset.token) + "&after=";
  let version = activity.dataset.version;
  let timeZone = activity.dataset.timeZone;
  let stopped = false;
  function show(message) { notice.textContent = message; notice.hidden = false; }
  function stamp() {
    const options = { hour: "numeric", minute: "2-digit", second: "2-digit" };
    let time;
    try {
      time = new Intl.DateTimeFormat("en-US", { ...options, timeZone: timeZone || "UTC" }).format(new Date()) + (timeZone ? "" : " UTC");
    } catch {
      // This browser does not know the store's time zone: show the viewer's own time.
      time = new Intl.DateTimeFormat("en-US", options).format(new Date());
    }
    checked.textContent = "Last checked " + time + ".";
  }
  async function refresh() {
    if (stopped || document.hidden) return;
    try {
      const response = await fetch(source + encodeURIComponent(version), { cache: "no-store" });
      if (response.status === 401) {
        stopped = true;
        show("Reopen the app from your Shopify admin to keep this updating.");
        return;
      }
      if (response.status === 200) {
        activity.innerHTML = await response.text();
        version = response.headers.get("x-activity-version") || "";
        timeZone = response.headers.get("x-activity-time-zone") || "";
      } else if (response.status !== 204) {
        throw new Error("HTTP " + response.status);
      }
      notice.hidden = true;
      stamp();
    } catch {
      show("Couldn't update just now. Trying again shortly.");
    }
  }
  stamp();
  setInterval(refresh, ${REFRESH_MS});
  document.addEventListener("visibilitychange", refresh);
`;

function html(body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...headers } });
}

const viewTokenMessage = (env: WorkerEnv, expiry: string) => `admin-activity:${env.SHOPIFY_STORE_DOMAIN}:${expiry}`;

async function issueViewToken(env: WorkerEnv, secret: string): Promise<string> {
  const expiry = String(Date.now() + VIEW_TOKEN_TTL_MS);
  return `${expiry}.${await hmacHex(secret, viewTokenMessage(env, expiry))}`;
}

async function validViewToken(env: WorkerEnv, token: string | null): Promise<boolean> {
  const secret = appSecret(env);
  const [expiry, signature] = token?.split(".") ?? [];
  if (!secret || !expiry || !signature || !/^\d+$/.test(expiry) || Number(expiry) <= Date.now()) return false;
  return equalText(await hmacHex(secret, viewTokenMessage(env, expiry)), signature);
}

// GET /: the full activity page for a verified Shopify admin launch, else a status note.
export async function adminHome(url: URL, env: WorkerEnv): Promise<Response> {
  const secret = appSecret(env);
  if (!secret || !(await validAdminLaunchRequest(url, env))) {
    return html(
      page(`    <main>
      <h1>Fusetron Hold Service</h1>
      <p>The 10-minute cart reservation service is active for <code>${escapeHtml(env.SHOPIFY_STORE_DOMAIN)}</code>.</p>
      <p>Storefront requests are verified through Shopify App Proxy.</p>
      <p>Open this app from your Shopify admin to see reservation activity.</p>
    </main>`),
    );
  }
  const [token, heldRows] = await Promise.all([issueViewToken(env, secret), findHeld(env)]);
  const activity = await loadActivity(env, heldRows);
  return html(
    page(`    <main>
      <h1>Reservation activity</h1>
      <p>What shoppers did with on-hold records at <code>${escapeHtml(env.SHOPIFY_STORE_DOMAIN)}</code>. This page checks for new activity every ${REFRESH_MS / 1000} seconds. <span id="checked"></span></p>
      <p id="notice" class="notice" role="status" hidden></p>
      <div id="activity" data-token="${escapeHtml(token)}" data-version="${escapeHtml(activity.version)}" data-time-zone="${escapeHtml(
        activity.timeZone ?? "",
      )}">${activity.fragment}</div>
    </main>
    <script>${REFRESH_SCRIPT}</script>`),
  );
}

// GET /admin/activity?token=…&after=<version>: 204 when the page is current, else its live part.
export async function adminActivity(url: URL, env: WorkerEnv): Promise<Response> {
  if (!(await validViewToken(env, url.searchParams.get("token")))) {
    return new Response("Reopen the app from your Shopify admin.", {
      status: 401,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  const [latestEventId, heldRows] = await Promise.all([findLatestEventId(env), findHeld(env)]);
  if (url.searchParams.get("after") === activityVersion(latestEventId, heldRows.length)) {
    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  }
  const activity = await loadActivity(env, heldRows);
  return html(activity.fragment, {
    "x-activity-version": activity.version,
    "x-activity-time-zone": activity.timeZone ?? "",
  });
}
