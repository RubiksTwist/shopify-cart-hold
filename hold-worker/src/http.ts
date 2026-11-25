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

// Constant-time, so a caller cannot learn a signature one character at a time.
export function equalText(left: string, right: string): boolean {
  return equalBytes(new TextEncoder().encode(left), new TextEncoder().encode(right));
}

export function appSecret(env: WorkerEnv): string | undefined {
  return env.SHOPIFY_API_SECRET || env.SHOPIFY_CLIENT_SECRET;
}

const toHex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

async function hmacSha256(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
}

export async function hmacHex(secret: string, message: string): Promise<string> {
  return toHex(await hmacSha256(secret, message));
}

// Shopify signed this request for our shop within the last 5 minutes.
function freshFromShop(params: URLSearchParams, env: WorkerEnv): boolean {
  if (params.get("shop") !== env.SHOPIFY_STORE_DOMAIN) return false;
  const timestamp = Number(params.get("timestamp"));
  return Number.isFinite(timestamp) && Math.abs(Date.now() - timestamp * 1000) <= 5 * 60 * 1000;
}

export async function validAppProxyRequest(request: Request, env: WorkerEnv): Promise<boolean> {
  const url = new URL(request.url);
  const signature = url.searchParams.get("signature");
  const sharedSecret = appSecret(env);
  if (!signature || !sharedSecret || !freshFromShop(url.searchParams, env)) return false;

  const grouped = new Map<string, string[]>();
  for (const [key, value] of url.searchParams) {
    if (key === "signature") continue;
    grouped.set(key, [...(grouped.get(key) ?? []), value]);
  }
  const message = [...grouped.entries()]
    .map(([key, values]) => `${key}=${values.join(",")}`)
    .sort()
    .join("");
  return equalText(await hmacHex(sharedSecret, message), signature.toLowerCase());
}

// Shopify admin opens the embedded app with every query parameter but `hmac` signed:
// sorted by key, joined as key=value with &, HMAC-SHA256 hex with the app secret.
export async function validAdminLaunchRequest(url: URL, env: WorkerEnv): Promise<boolean> {
  const hmac = url.searchParams.get("hmac");
  const secret = appSecret(env);
  if (!hmac || !secret || !freshFromShop(url.searchParams, env)) return false;
  const message = [...url.searchParams]
    .filter(([key]) => key !== "hmac")
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
  return equalText(await hmacHex(secret, message), hmac.toLowerCase());
}

export async function sha256(value: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
}

export async function validWebhookRequest(request: Request, rawBody: string, env: WorkerEnv): Promise<boolean> {
  const hmacHeader = request.headers.get("x-shopify-hmac-sha256")?.trim();
  const sharedSecret = appSecret(env);
  if (!hmacHeader || !sharedSecret) return false;

  const digest = await hmacSha256(sharedSecret, rawBody);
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
