import { adminActivity, adminHome } from "./admin.ts";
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
      return demoRoutesEnabled ? testPage() : adminHome(url, env);
    }
    if (request.method === "GET" && url.pathname === "/admin/activity") return adminActivity(url, env);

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
