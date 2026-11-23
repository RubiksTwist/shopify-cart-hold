import { demoCatalog, demoInventory, resetDemo, testPage } from "./demo.ts";
import { publicHold } from "./domain.ts";
import {
  checkAvailability,
  completeHold,
  createHold,
  handleDraftOrderWebhook,
  prepareCheckout,
  reconcileAndArchive,
  resolveHold,
} from "./holds.ts";
import {
  corsPreflightResponse,
  jsonResponse,
  rejectCrossOrigin,
  requestOrigin,
  validAppProxyRequest,
  validWebhookRequest,
} from "./http.ts";
import { findActiveHoldsBySession, findOwnedHold } from "./store.ts";
import type { WorkerEnv } from "./types.ts";

function statusPage(shopDomain: string): Response {
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Fusetron Hold Service</title>
    <style>
      body { font-family: system-ui, sans-serif; margin: 2rem; color: #1f2328; background: #f8f7f4; }
      main { max-width: 36rem; background: #fff; border: 1px solid #e5e1d8; padding: 1.5rem; }
      h1 { margin-top: 0; font-size: 1.25rem; }
      p { margin: 0.5rem 0; line-height: 1.5; }
      code { font-family: ui-monospace, monospace; }
    </style>
  </head>
  <body>
    <main>
      <h1>Fusetron Hold Service</h1>
      <p>The 10-minute cart reservation service is active for <code>${shopDomain}</code>.</p>
      <p>Storefront requests are verified through Shopify App Proxy.</p>
    </main>
  </body>
</html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    ctx.waitUntil(reconcileAndArchive(env));
    const crossOrigin = rejectCrossOrigin(request, env);
    if (crossOrigin) return crossOrigin;
    const origin = requestOrigin(request, env);
    const url = new URL(request.url);
    const demoRoutesEnabled = env.ALLOW_DEMO_ROUTES === "true";
    const proxiedStorefrontRequest = url.pathname.startsWith("/apps/hold-reservation");
    const path = url.pathname.replace(/^\/apps\/hold-reservation(?=\/|$)/, "") || "/";

    if (request.method === "OPTIONS") return corsPreflightResponse(origin);
    if (request.method === "GET" && path === "/health") return jsonResponse({ ok: true }, 200, origin);

    if (request.method === "POST" && url.pathname === "/webhooks/app/uninstalled") {
      const rawBody = await request.text();
      if (!(await validWebhookRequest(request, rawBody, env))) {
        return jsonResponse({ error: "Webhook signature could not be verified." }, 401);
      }
      return jsonResponse({ ok: true }, 200);
    }

    if (request.method === "POST" && url.pathname === "/webhooks/draft-orders/update") {
      const rawBody = await request.text();
      if (!(await validWebhookRequest(request, rawBody, env))) {
        return jsonResponse({ error: "Webhook signature could not be verified." }, 401);
      }
      return handleDraftOrderWebhook("update", rawBody, env);
    }

    if (request.method === "POST" && url.pathname === "/webhooks/draft-orders/delete") {
      const rawBody = await request.text();
      if (!(await validWebhookRequest(request, rawBody, env))) {
        return jsonResponse({ error: "Webhook signature could not be verified." }, 401);
      }
      return handleDraftOrderWebhook("delete", rawBody, env);
    }

    if (request.method === "GET" && path === "/" && !proxiedStorefrontRequest) {
      return demoRoutesEnabled ? testPage() : statusPage(env.SHOPIFY_STORE_DOMAIN);
    }

    if (demoRoutesEnabled) {
      if (request.method === "GET" && path === "/test") return testPage();
      if (request.method === "GET" && path === "/demo/catalog") return demoCatalog(env, origin);
      if (request.method === "GET" && path === "/demo/inventory") return demoInventory(request, env, origin);
      if (request.method === "POST" && path === "/demo/reset") return resetDemo(request, env, origin);
    }

    const requiresProxyVerification = proxiedStorefrontRequest || !demoRoutesEnabled;
    const isStorefrontApiRoute = path === "/availability" || path === "/holds" || path.startsWith("/holds/");
    if (isStorefrontApiRoute && requiresProxyVerification) {
      if (!proxiedStorefrontRequest || !(await validAppProxyRequest(request, env))) {
        return jsonResponse({ error: "This storefront request could not be verified." }, 401, origin);
      }
    }

    if (request.method === "GET" && path === "/availability") return checkAvailability(url, env, origin);
    if (request.method === "POST" && path === "/holds") return createHold(request, env, origin);

    const sessionToken = request.headers.get("x-hold-session")?.trim();
    if (request.method === "GET" && path === "/holds/current") {
      return jsonResponse(
        { holds: sessionToken ? (await findActiveHoldsBySession(env, sessionToken)).map(publicHold) : [] },
        200,
        origin,
      );
    }

    const holdMatch = path.match(/^\/holds\/([0-9a-f-]{36})(?:\/(release|complete|expire|checkout))?$/i);
    if (holdMatch && sessionToken) {
      const hold = await findOwnedHold(env, holdMatch[1], sessionToken);
      if (!hold) return jsonResponse({ error: "Hold not found." }, 404, origin);
      if (request.method === "GET" && !holdMatch[2]) return jsonResponse({ hold: publicHold(hold) }, 200, origin);
      if (request.method === "POST" && holdMatch[2] === "checkout") return prepareCheckout(request, hold, env, origin);
      if (request.method === "POST" && holdMatch[2] === "release") return resolveHold(hold, env, "released", origin);
      if (request.method === "POST" && holdMatch[2] === "complete" && demoRoutesEnabled) {
        return completeHold(hold, env, origin);
      }
      if (request.method === "POST" && holdMatch[2] === "expire") return resolveHold(hold, env, "expired", origin);
    }

    return jsonResponse({ error: "Not found." }, 404, origin);
  },

  async scheduled(_controller: ScheduledController, env: WorkerEnv, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(reconcileAndArchive(env));
  },
};
