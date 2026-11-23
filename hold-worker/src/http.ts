import type { WorkerEnv } from "./types.ts";

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

// Storefront calls arrive through Shopify's App Proxy, which replaces any 5xx answer
// with its own HTML error page, so the shopper sees only the storefront's generic
// error. A message the shopper must read needs a 4xx status.
export function jsonResponse(body: unknown, status = 200, origin?: string): Response {
  const headers = new Headers(JSON_HEADERS);
  if (origin) {
    headers.set("access-control-allow-origin", origin);
    headers.set("vary", "Origin");
  }
  return new Response(JSON.stringify(body), { status, headers });
}

export function corsPreflightResponse(origin?: string): Response {
  const headers = new Headers();
  if (origin) {
    headers.set("access-control-allow-origin", origin);
    headers.set("access-control-allow-methods", "GET, POST, OPTIONS");
    headers.set("access-control-allow-headers", "content-type, idempotency-key, x-hold-session");
    headers.set("access-control-max-age", "86400");
    headers.set("vary", "Origin");
  }
  return new Response(null, { status: 204, headers });
}

export function requestOrigin(request: Request, env: WorkerEnv): string | undefined {
  const origin = request.headers.get("origin");
  if (!origin) return undefined;
  const workerOrigin = new URL(request.url).origin;
  const allowedOrigins = env.ALLOWED_ORIGIN.split(",").map((value) => value.trim());
  return allowedOrigins.includes(origin) || origin === workerOrigin ? origin : undefined;
}

export function rejectCrossOrigin(request: Request, env: WorkerEnv): Response | null {
  if (request.headers.has("origin") && !requestOrigin(request, env)) {
    return jsonResponse({ error: "This storefront is not allowed to use the hold service." }, 403);
  }
  return null;
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left[index] ^ right[index];
  return difference === 0;
}

export async function validAppProxyRequest(request: Request, env: WorkerEnv): Promise<boolean> {
  const url = new URL(request.url);
  const signature = url.searchParams.get("signature");
  const sharedSecret = env.SHOPIFY_API_SECRET || env.SHOPIFY_CLIENT_SECRET;
  if (!signature || !sharedSecret) return false;
  if (url.searchParams.get("shop") !== env.SHOPIFY_STORE_DOMAIN) return false;

  const timestamp = Number(url.searchParams.get("timestamp"));
  if (!Number.isFinite(timestamp) || Math.abs(Date.now() - timestamp * 1000) > 5 * 60 * 1000) return false;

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
    new TextEncoder().encode(sharedSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
  const supplied = new Uint8Array(signature.match(/.{1,2}/g)?.map((byte) => Number.parseInt(byte, 16)) ?? []);
  return equalBytes(digest, supplied);
}

export async function sha256(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function validWebhookRequest(request: Request, rawBody: string, env: WorkerEnv): Promise<boolean> {
  const hmacHeader = request.headers.get("x-shopify-hmac-sha256")?.trim();
  const sharedSecret = env.SHOPIFY_API_SECRET || env.SHOPIFY_CLIENT_SECRET;
  if (!hmacHeader || !sharedSecret) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(sharedSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody)));
  let supplied: Uint8Array;
  try {
    const binary = atob(hmacHeader);
    supplied = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) supplied[index] = binary.charCodeAt(index);
  } catch {
    return false;
  }
  return equalBytes(digest, supplied);
}
