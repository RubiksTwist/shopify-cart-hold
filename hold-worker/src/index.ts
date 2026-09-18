interface Env {
  DB: D1Database;
  ALLOWED_ORIGIN: string;
  SHOPIFY_API_VERSION: string;
  SHOPIFY_STORE_DOMAIN: string;
  SHOPIFY_CLIENT_ID: string;
  SHOPIFY_CLIENT_SECRET: string;
  SHOPIFY_REFRESH_TOKEN: string;
}

type HoldStatus = "creating" | "active" | "release_requested" | "released" | "expired" | "completed" | "failed";

type ShopifyAccessToken = { value: string; expiresAt: number };

let cachedShopifyAccessToken: ShopifyAccessToken | undefined;
let refreshingShopifyAccessToken: Promise<ShopifyAccessToken> | undefined;

type Hold = {
  id: string;
  variant_id: string;
  draft_order_id: string | null;
  draft_order_name: string | null;
  invoice_url: string | null;
  status: HoldStatus;
  created_at: string;
  expires_at: string | null;
  released_at: string | null;
  last_error: string | null;
};

type DraftOrderResponse = {
  data?: {
    draftOrderCreate?: {
      draftOrder?: { id: string; name: string; invoiceUrl: string; reserveInventoryUntil: string; status: string };
      userErrors: Array<{ field: string[] | null; message: string }>;
    };
    draftOrderUpdate?: {
      draftOrder?: { id: string; reserveInventoryUntil: string | null; status: string };
      userErrors: Array<{ field: string[] | null; message: string }>;
    };
    draftOrderDelete?: {
      deletedId?: string | null;
      userErrors: Array<{ field: string[] | null; message: string }>;
    };
    draftOrderComplete?: {
      userErrors: Array<{ field: string[] | null; message: string }>;
    };
  };
  errors?: Array<{ message: string }>;
};

type InventoryResponse = {
  data?: {
    nodes?: Array<{
        id: string;
        title: string;
        product: { title: string };
        inventoryItem?: {
          inventoryLevels: {
            nodes: Array<{
              quantities: Array<{ name: string; quantity: number }>;
            }>;
          };
        };
    }>;
  };
  errors?: Array<{ message: string }>;
};

const HOLD_DURATION_MS = 60 * 60 * 1000;
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const TEST_VARIANTS = [
  { id: "gid://shopify/ProductVariant/49642925916419", label: "The Draft Snowboard" },
  { id: "gid://shopify/ProductVariant/49642926309635", label: "The Compare at Price Snowboard" },
  { id: "gid://shopify/ProductVariant/49642925949187", label: "The Minimal Snowboard" },
];

function now(): string {
  return new Date().toISOString();
}

function response(body: unknown, status = 200, origin?: string): Response {
  const headers = new Headers(JSON_HEADERS);
  if (origin) {
    headers.set("access-control-allow-origin", origin);
    headers.set("vary", "Origin");
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function requestOrigin(request: Request, env: Env): string | undefined {
  const origin = request.headers.get("origin");
  if (!origin) return undefined;
  const workerOrigin = new URL(request.url).origin;
  const allowedOrigins = env.ALLOWED_ORIGIN.split(",").map((value) => value.trim());
  return allowedOrigins.includes(origin) || origin === workerOrigin ? origin : undefined;
}

function rejectCrossOrigin(request: Request, env: Env): Response | null {
  if (request.headers.has("origin") && !requestOrigin(request, env)) {
    return response({ error: "This storefront is not allowed to use the hold service." }, 403);
  }
  return null;
}

async function sha256(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function publicHold(hold: Hold) {
  return {
    id: hold.id,
    variantId: hold.variant_id,
    status: hold.status,
    expiresAt: hold.expires_at,
    invoiceUrl: hold.invoice_url,
    draftOrderName: hold.draft_order_name,
  };
}

function testPage(): Response {
  const products = JSON.stringify(TEST_VARIANTS).replace(/</g, "\\u003c");
  const inventoryGuide = `<section class="learn" aria-labelledby="inventory-title"><div class="eyebrow">Inventory truth</div><h2 id="inventory-title">Shopify owns stock. D1 owns the hold workflow.</h2><p>We do not recreate inventory in D1. Shopify is the authoritative ledger for what is physically present, sellable, reserved, and committed to orders.</p><div class="credential-grid"><div class="credential"><b>Sellable · available</b><span>Units Shopify can currently sell. A real reservation reduces this number.</span></div><div class="credential"><b>Physical and expected · on hand, incoming</b><span>On hand is the physical count at a location; incoming is stock expected through Shopify’s receiving and transfer flows.</span></div><div class="credential"><b>Order and hold · reserved, committed</b><span>Reserved is held by Shopify, such as through a Draft Order. Committed is allocated to an order that still needs fulfillment.</span></div><div class="credential"><b>Excluded · unavailable, damaged, quality control, safety stock</b><span>These states keep units out of normal sale for their respective operational reasons.</span></div></div><div class="infrastructure"><h3>Why D1 still exists</h3><p>D1 is not a second inventory ledger. It connects a browser hold to its Shopify Draft Order, stores expiry and outcome, prevents duplicate clicks from creating duplicate Draft Orders, and lets onHold reconcile interrupted requests. Shopify remains the source of truth for inventory and checkout.</p></div><p><small>Inventory states are managed by Shopify’s inventory system, not free-form labels the app should set directly. onHold asks Shopify to reserve or release inventory through the Draft Order workflow.</small></p></section>`;
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Fusetron hold demo</title><style>
  *{box-sizing:border-box}body{margin:0;background:#f4f1ed;color:#1d1a1b;font:16px/1.45 system-ui,sans-serif}main{max-width:1120px;margin:auto;padding:34px 20px 64px}.eyebrow{color:#786e68;font-size:12px;font-weight:700;letter-spacing:.12em;text-transform:uppercase}h1{margin:4px 0 8px;font-size:clamp(30px,5vw,48px);letter-spacing:-.04em}p{margin:8px 0}.intro{max-width:720px;color:#615957}.toolbar{display:flex;gap:12px;align-items:center;justify-content:space-between;margin:28px 0 20px;padding:16px;background:#fff;border:1px solid #ded8d2}.products{display:grid;grid-template-columns:repeat(auto-fit,minmax(245px,1fr));gap:16px}.card,.panel{background:#fff;border:1px solid #ded8d2;padding:20px}.card h2{margin:4px 0 16px;font-size:21px}.stock{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:16px 0}.stock div{padding:10px 8px;background:#f4f1ed}.stock span{display:block;color:#786e68;font-size:11px;font-weight:700;text-transform:uppercase}.stock b{font-size:22px}.hold{border-top:1px solid #ded8d2;margin-top:18px;padding-top:16px}.timer{font-size:36px;font-variant-numeric:tabular-nums;letter-spacing:-.04em}.state{display:inline-block;padding:3px 8px;background:#ece6df;border-radius:999px;font-size:12px;font-weight:700;text-transform:uppercase}.actions{display:grid;gap:8px;margin-top:12px}button{appearance:none;border:0;background:#211d1e;color:#fff;cursor:pointer;padding:11px 14px;font:inherit;font-weight:650}button.secondary{background:#eee8e2;color:#211d1e}button.warn{background:#8a3b2e}button:disabled{cursor:wait;opacity:.55}.hidden{display:none}.details{margin-top:26px;display:grid;grid-template-columns:1fr 1fr;gap:16px}.panel h2{margin:0 0 12px;font-size:18px}pre{min-height:160px;max-height:360px;margin:0;overflow:auto;padding:14px;background:#201d1e;color:#f6f0ea;font:12px/1.45 ui-monospace,monospace;white-space:pre-wrap}.log{margin:0;padding:0;list-style:none;max-height:360px;overflow:auto}.log li{padding:10px 0;border-bottom:1px solid #eee8e2}.log time{color:#786e68;font-size:12px;margin-right:8px}.learn{margin-top:26px;background:#fff;border:1px solid #ded8d2;padding:24px}.learn h2{margin:4px 0 8px;font-size:28px;letter-spacing:-.03em}.learn h3{margin:24px 0 6px;font-size:17px}.flow{display:grid;grid-template-columns:1fr auto 1fr auto 1fr;gap:10px;align-items:center;margin:22px 0}.flow-step{min-height:132px;padding:16px;background:#f4f1ed;border:1px solid #ded8d2}.flow-step strong{display:block;font-size:17px}.flow-step small{display:block;margin-top:7px;color:#615957}.flow-arrow{font-size:28px;color:#8a3b2e}.infrastructure{padding:16px;background:#201d1e;color:#f6f0ea}.infrastructure p{color:#d8d1ca}.credential-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:12px}.credential{padding:14px;border:1px solid #ded8d2}.credential b{display:block}.credential span{display:block;margin-top:5px;color:#615957;font-size:14px}@media(max-width:680px){.details{grid-template-columns:1fr}.toolbar{align-items:stretch;flex-direction:column}.flow{grid-template-columns:1fr}.flow-arrow{transform:rotate(90deg);text-align:center}.credential-grid{grid-template-columns:1fr}}
  </style><main><div class="eyebrow">Fusetron · live Shopify development demo</div><h1>Reserve a record. Watch the state change.</h1><p class="intro">Every button calls the real Cloudflare Worker. The Worker records the hold in D1 and asks Shopify to reserve or release inventory through a Draft Order.</p><div class="toolbar"><span id="notice" role="status">Loading live inventory…</span><button class="secondary" id="reset">Reset this demo run</button></div><section class="products" id="products"></section><section class="details"><div class="panel"><h2>Latest API exchange</h2><pre id="api">Waiting for an action.</pre></div><div class="panel"><h2>Event log</h2><ol class="log" id="log"></ol></div></section><section class="learn" aria-labelledby="flow-title"><div class="eyebrow">Under the hood</div><h2 id="flow-title">One hold, three systems</h2><p>This is the live path behind each reservation button.</p><div class="flow" role="img" aria-label="A shopper uses the Shopify storefront, which calls the Cloudflare hold service and D1 database; Cloudflare uses Shopify Draft Orders and inventory, then returns the result to the storefront."><div class="flow-step"><strong>1 · Shopify storefront</strong><small>Shopify hosts the customer-facing page. The shopper starts, releases, expires, or completes a hold there.</small></div><div class="flow-arrow" aria-hidden="true">→</div><div class="flow-step"><strong>2 · Cloudflare hold service</strong><small>The Worker validates the request, keeps the durable hold record in D1, and fetches a short-lived Shopify access token when needed.</small></div><div class="flow-arrow" aria-hidden="true">→</div><div class="flow-step"><strong>3 · Shopify Admin API</strong><small>A Draft Order reserves or releases the real inventory and supplies the secure invoice checkout link.</small></div></div><div class="infrastructure"><h3>Infrastructure</h3><p><strong>Shopify</strong> hosts the storefront and customer experience. <strong>Cloudflare Worker</strong> runs the hold API behind it, and <strong>D1</strong> stores the hold ID, state, expiry, and Shopify Draft Order reference. <strong>Shopify Admin API</strong> remains the source of truth for inventory and checkout. The browser never receives an Admin credential.</p></div><h3>Credential model</h3><div class="credential-grid"><div class="credential"><b>Authentication · proving the app</b><span>The client ID identifies the onHold app; the client secret proves to Shopify that the Worker is allowed to request tokens. Both stay in Cloudflare secrets.</span></div><div class="credential"><b>Authorization · permission to act</b><span>Shopify issues a refresh credential and short-lived Admin access tokens after the shop approves scopes such as inventory read and Draft Order write.</span></div><div class="credential"><b>Access token · API credential</b><span>The Worker sends this temporary token to Shopify for each Admin API call. It does not identify a shopper and is refreshed automatically.</span></div><div class="credential"><b>Demo session · browser state</b><span>This page keeps a separate demo session token only to associate the browser with its hold. It is not Shopify authentication.</span></div></div></section></main><script>
  const products=${products},sessionKey='fusetron-demo-session',holdsKey='fusetron-demo-holds',apiBase=location.pathname.startsWith('/apps/hold-reservation')?'/apps/hold-reservation':'';let holds=JSON.parse(sessionStorage.getItem(holdsKey)||'{}'),inventory=[];
  const $=s=>document.querySelector(s),escape=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  function save(){sessionStorage.setItem(holdsKey,JSON.stringify(holds))}function log(text){const li=document.createElement('li'),t=new Date().toLocaleTimeString();li.innerHTML='<time>'+t+'</time>'+escape(text);$('#log').prepend(li)}function api(method,path,payload,result){$('#api').textContent=JSON.stringify({request:{method,path,body:payload||null},response:result},null,2)}
  async function request(path,options={}){const token=sessionStorage.getItem(sessionKey),method=options.method||'GET',body=options.body?JSON.parse(options.body):null;let response,data;try{response=await fetch(apiBase+path,{...options,headers:{'content-type':'application/json',...(options.headers||{}),...(token?{'x-hold-session':token}:{})}});data=await response.json()}catch(error){data={error:error.message}}api(method,apiBase+path,body,data);if(!response?.ok)throw new Error(data.error||'Request failed');return data}
  function clock(expires){const s=Math.max(0,Math.ceil((Date.parse(expires)-Date.now())/1000));return String(Math.floor(s/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0')}
  function item(id){return inventory.find(x=>x.id===id)||{available:'—',reserved:'—',onHand:'—'}}
  function render(){const now=Date.now();$('#products').innerHTML=products.map(p=>{const h=holds[p.id],i=item(p.id),active=h&&h.status==='active';return '<article class="card"><div class="eyebrow">'+escape(i.location||'Shopify inventory')+'</div><h2>'+escape(p.label)+'</h2><div class="stock"><div><span>Available</span><b>'+escape(i.available)+'</b></div><div><span>Reserved</span><b>'+escape(i.reserved)+'</b></div><div><span>On hand</span><b>'+escape(i.onHand)+'</b></div></div>'+(active?'<div class="hold"><span class="state">Active</span><div class="timer" data-expires="'+escape(h.expiresAt)+'">'+clock(h.expiresAt)+'</div><small>Hold '+escape(h.id)+'</small><div class="actions"><a href="'+escape(h.invoiceUrl||'#')+'" target="_blank" rel="noreferrer"><button>Open Shopify checkout</button></a><button class="secondary" data-action="complete" data-id="'+p.id+'">Complete checkout</button><button class="secondary" data-action="release" data-id="'+p.id+'">Remove from cart</button><button class="warn" data-action="expire" data-id="'+p.id+'">Force expire</button></div></div>':'<button data-action="reserve" data-id="'+p.id+'">Reserve for 60 minutes</button>')+'</article>'}).join('');document.querySelectorAll('[data-action]').forEach(b=>b.onclick=()=>act(b.dataset.action,b.dataset.id));}
  async function refresh(){inventory=(await request('/demo/inventory')).products;render();$('#notice').textContent='Live inventory refreshed '+new Date().toLocaleTimeString()}
  async function act(action,variantId){const p=products.find(x=>x.id===variantId);try{if(action==='reserve'){ $('#notice').textContent='Creating Shopify reservation…';const body=await request('/holds',{method:'POST',headers:{'idempotency-key':crypto.randomUUID()},body:JSON.stringify({variantId,sessionToken:sessionStorage.getItem(sessionKey)||undefined})});sessionStorage.setItem(sessionKey,body.sessionToken);holds[variantId]=body.hold;save();log('Reserved '+p.label+' · '+body.hold.id)}else{const h=holds[variantId],path='/holds/'+h.id+'/'+action;$('#notice').textContent='Updating real hold…';const body=await request(path,{method:'POST'});holds[variantId]=body.hold;save();log((action==='complete'?'Completed':action==='expire'?'Forced expiry for':'Released')+' '+p.label)}await refresh()}catch(error){$('#notice').textContent=error.message;log('Error: '+error.message)}}
  $('#reset').onclick=async()=>{try{$('#reset').disabled=true;const body=await request('/demo/reset',{method:'POST'});holds={};save();log('Reset demo run · '+body.released+' live hold(s) released');await refresh()}catch(error){$('#notice').textContent=error.message}finally{$('#reset').disabled=false}};
  setInterval(()=>document.querySelectorAll('[data-expires]').forEach(e=>e.textContent=clock(e.dataset.expires)),1000);refresh().catch(e=>{$('#notice').textContent=e.message});
  </script></html>`.replace("</main><script>", `${inventoryGuide}</main><script>`), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

async function recordEvent(env: Env, holdId: string, eventType: string, details?: string) {
  await env.DB.prepare(
    "INSERT INTO hold_events (hold_id, event_type, details, created_at) VALUES (?, ?, ?, ?)",
  ).bind(holdId, eventType, details ?? null, now()).run();
}

async function shopifyGraphql<T = DraftOrderResponse>(env: Env, query: string, variables: Record<string, unknown>): Promise<T> {
  let shopifyResponse = await sendShopifyGraphql(env, query, variables);
  if (shopifyResponse.status === 401) {
    cachedShopifyAccessToken = undefined;
    shopifyResponse = await sendShopifyGraphql(env, query, variables);
  }
  const payload = await shopifyResponse.json() as T & { errors?: Array<{ message: string }> };
  const errors = Array.isArray(payload.errors) ? payload.errors : [];
  if (!shopifyResponse.ok) throw new Error(errors.map((error) => error.message).join("; ") || `Shopify returned HTTP ${shopifyResponse.status}`);
  if (errors.length) throw new Error(errors.map((error) => error.message).join("; "));
  return payload;
}

async function sendShopifyGraphql(env: Env, query: string, variables: Record<string, unknown>): Promise<Response> {
  const apiVersion = env.SHOPIFY_API_VERSION || "2026-07";
  const accessToken = await shopifyAccessToken(env);
  return fetch(`https://${env.SHOPIFY_STORE_DOMAIN}/admin/api/${apiVersion}/graphql.json`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-shopify-access-token": accessToken,
    },
    body: JSON.stringify({ query, variables }),
  });
}

async function shopifyAccessToken(env: Env): Promise<string> {
  const refreshBufferMs = 60_000;
  if (cachedShopifyAccessToken && cachedShopifyAccessToken.expiresAt > Date.now() + refreshBufferMs) {
    return cachedShopifyAccessToken.value;
  }

  if (!refreshingShopifyAccessToken) {
    refreshingShopifyAccessToken = refreshShopifyAccessToken(env);
  }

  try {
    const token = await refreshingShopifyAccessToken;
    cachedShopifyAccessToken = token;
    return token.value;
  } finally {
    refreshingShopifyAccessToken = undefined;
  }
}

async function refreshShopifyAccessToken(env: Env): Promise<ShopifyAccessToken> {
  const response = await fetch(`https://${env.SHOPIFY_STORE_DOMAIN}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_id: env.SHOPIFY_CLIENT_ID,
      client_secret: env.SHOPIFY_CLIENT_SECRET,
      grant_type: "refresh_token",
      refresh_token: env.SHOPIFY_REFRESH_TOKEN,
    }),
  });
  const payload = await response.json() as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
  if (!response.ok || !payload.access_token || !payload.expires_in) {
    throw new Error(`Shopify token refresh failed: ${payload.error_description || payload.error || `HTTP ${response.status}`}`);
  }
  return { value: payload.access_token, expiresAt: Date.now() + (payload.expires_in * 1000) };
}

async function demoInventory(env: Env, origin?: string): Promise<Response> {
  try {
    const result = await shopifyGraphql<InventoryResponse>(env, `#graphql
    query DemoInventory($ids: [ID!]!) {
      nodes(ids: $ids) {
        ... on ProductVariant {
          id title product { title }
          inventoryItem { inventoryLevels(first: 10) { nodes { quantities(names: ["available", "reserved", "on_hand"]) { name quantity } } } }
        }
      }
    }
    `, { ids: TEST_VARIANTS.map((variant) => variant.id) });
    const products = (result.data?.nodes ?? []).filter((variant): variant is NonNullable<typeof variant> => Boolean(variant)).map((variant) => {
      const level = variant.inventoryItem?.inventoryLevels.nodes[0];
      const quantities = Object.fromEntries((level?.quantities ?? []).map((quantity) => [quantity.name, quantity.quantity]));
      return { id: variant.id, title: variant.product.title, variantTitle: variant.title, location: "Shopify inventory", available: quantities.available ?? 0, reserved: quantities.reserved ?? 0, onHand: quantities.on_hand ?? 0 };
    });
    return response({ products }, 200, origin);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to read Shopify inventory.";
    return response({ error: `Unable to load demo inventory: ${message}` }, 502, origin);
  }
}

async function availableInventory(env: Env, variantId: string): Promise<number> {
  const result = await shopifyGraphql<InventoryResponse>(env, `#graphql
    query HoldAvailability($id: ID!) {
      nodes(ids: [$id]) {
        ... on ProductVariant {
          inventoryItem { inventoryLevels(first: 10) { nodes { quantities(names: ["available"]) { name quantity } } } }
        }
      }
    }
  `, { id: variantId });
  const variant = result.data?.nodes?.[0];
  if (!variant) throw new Error("Shopify could not find this product variant.");
  return (variant.inventoryItem?.inventoryLevels.nodes ?? []).reduce(
    (total, level) => total + (level.quantities.find((quantity) => quantity.name === "available")?.quantity ?? 0), 0,
  );
}

async function findOwnedHold(env: Env, holdId: string, sessionToken: string): Promise<Hold | null> {
  const sessionHash = await sha256(sessionToken);
  return env.DB.prepare(
    "SELECT id, variant_id, draft_order_id, draft_order_name, invoice_url, status, created_at, expires_at, released_at, last_error FROM holds WHERE id = ? AND session_hash = ?",
  ).bind(holdId, sessionHash).first<Hold>();
}

async function createHold(request: Request, env: Env, origin?: string): Promise<Response> {
  const input = await request.json<{ variantId?: string; sessionToken?: string }>().catch(() => null);
  const variantId = input?.variantId?.trim() ?? "";
  const sessionToken = input?.sessionToken?.trim() || crypto.randomUUID();
  const idempotencyKey = request.headers.get("idempotency-key")?.trim() ?? "";

  if (!variantId.startsWith("gid://shopify/ProductVariant/")) return response({ error: "Choose a valid Shopify product variant." }, 400, origin);
  if (!idempotencyKey || idempotencyKey.length > 100) return response({ error: "An idempotency key is required." }, 400, origin);

  const sessionHash = await sha256(sessionToken);
  const previous = await env.DB.prepare(
    "SELECT id, variant_id, draft_order_id, draft_order_name, invoice_url, status, created_at, expires_at, released_at, last_error FROM holds WHERE idempotency_key = ? OR (session_hash = ? AND variant_id = ? AND status IN ('creating', 'active', 'release_requested')) LIMIT 1",
  ).bind(idempotencyKey, sessionHash, variantId).first<Hold>();
  if (previous) return response({ hold: publicHold(previous), sessionToken }, 200, origin);

  try {
    if (await availableInventory(env, variantId) <= 0) {
      return response({ error: "This item is no longer available to reserve." }, 409, origin);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to check Shopify inventory.";
    return response({ error: message }, 502, origin);
  }

  const holdId = crypto.randomUUID();
  const createdAt = now();
  try {
    await env.DB.prepare(
      "INSERT INTO holds (id, shop_domain, variant_id, session_hash, idempotency_key, status, created_at) VALUES (?, ?, ?, ?, ?, 'creating', ?)",
    ).bind(holdId, env.SHOPIFY_STORE_DOMAIN, variantId, sessionHash, idempotencyKey, createdAt).run();
  } catch {
    const existing = await env.DB.prepare(
      "SELECT id, variant_id, draft_order_id, draft_order_name, invoice_url, status, created_at, expires_at, released_at, last_error FROM holds WHERE session_hash = ? AND variant_id = ? AND status IN ('creating', 'active', 'release_requested') LIMIT 1",
    ).bind(sessionHash, variantId).first<Hold>();
    return response({ hold: existing ? publicHold(existing) : null, sessionToken, error: existing ? undefined : "Could not start this hold." }, existing ? 200 : 409, origin);
  }

  const expiresAt = new Date(Date.now() + HOLD_DURATION_MS).toISOString();
  try {
    const result = await shopifyGraphql(env, `#graphql
      mutation CreateOneHourHold($input: DraftOrderInput!) {
        draftOrderCreate(input: $input) {
          draftOrder { id name invoiceUrl reserveInventoryUntil status }
          userErrors { field message }
        }
      }
    `, {
      input: {
        lineItems: [{ variantId, quantity: 1 }],
        reserveInventoryUntil: expiresAt,
        tags: ["fusetron-hold-test"],
      },
    });
    const payload = result.data?.draftOrderCreate;
    const errors = payload?.userErrors ?? [];
    if (!payload?.draftOrder || errors.length) throw new Error(errors.map((error) => error.message).join("; ") || "Shopify did not create a draft order.");

    const draft = payload.draftOrder;
    await env.DB.prepare(
      "UPDATE holds SET draft_order_id = ?, draft_order_name = ?, invoice_url = ?, status = 'active', expires_at = ?, last_error = NULL WHERE id = ?",
    ).bind(draft.id, draft.name, draft.invoiceUrl, draft.reserveInventoryUntil, holdId).run();
    await recordEvent(env, holdId, "created", JSON.stringify({ draftOrderId: draft.id }));
    const hold = await env.DB.prepare(
      "SELECT id, variant_id, draft_order_id, draft_order_name, invoice_url, status, created_at, expires_at, released_at, last_error FROM holds WHERE id = ?",
    ).bind(holdId).first<Hold>();
    return response({ hold: hold && publicHold(hold), sessionToken }, 201, origin);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown Shopify error.";
    await env.DB.prepare("UPDATE holds SET status = 'failed', last_error = ? WHERE id = ?").bind(message, holdId).run();
    await recordEvent(env, holdId, "failed", message);
    return response({ error: "Shopify could not create the hold. No checkout link was issued." }, 502, origin);
  }
}

async function releaseHold(hold: Hold, env: Env, origin?: string): Promise<Response> {
  return resolveHold(hold, env, "released", origin);
}

async function resolveHold(hold: Hold, env: Env, status: "released" | "expired" | "completed", origin?: string): Promise<Response> {
  if (hold.status !== "active" || !hold.draft_order_id) return response({ hold: publicHold(hold) }, 200, origin);
  const resolvedAt = now();
  try {
    const result = await shopifyGraphql(env, `#graphql
      mutation ResolveDemoHold($input: DraftOrderDeleteInput!) {
        draftOrderDelete(input: $input) { deletedId userErrors { field message } }
      }
    `, { input: { id: hold.draft_order_id } });
    const errors = result.data?.draftOrderDelete?.userErrors ?? [];
    if (errors.length) throw new Error(errors.map((error) => error.message).join("; "));
    await env.DB.prepare("UPDATE holds SET status = ?, expires_at = ?, released_at = ?, completed_at = CASE WHEN ? = 'completed' THEN ? ELSE completed_at END WHERE id = ?")
      .bind(status, resolvedAt, resolvedAt, status, resolvedAt, hold.id).run();
    await recordEvent(env, hold.id, status, "Demo action released the Shopify inventory reservation.");
    const updated = await env.DB.prepare("SELECT id, variant_id, draft_order_id, draft_order_name, invoice_url, status, created_at, expires_at, released_at, last_error FROM holds WHERE id = ?").bind(hold.id).first<Hold>();
    return response({ hold: updated && publicHold(updated) }, 200, origin);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown Shopify error.";
    await env.DB.prepare("UPDATE holds SET last_error = ? WHERE id = ?").bind(message, hold.id).run();
    return response({ error: "Shopify could not resolve this demo hold yet." }, 502, origin);
  }
}

async function completeHold(hold: Hold, env: Env, origin?: string): Promise<Response> {
  if (hold.status !== "active" || !hold.draft_order_id) return response({ hold: publicHold(hold) }, 200, origin);
  const completedAt = now();
  try {
    const result = await shopifyGraphql(env, `#graphql
      mutation CompleteDemoHold($id: ID!) {
        draftOrderComplete(id: $id, paymentPending: true) { userErrors { field message } }
      }
    `, { id: hold.draft_order_id });
    const errors = result.data?.draftOrderComplete?.userErrors ?? [];
    if (errors.length) throw new Error(errors.map((error) => error.message).join("; "));
    await env.DB.prepare("UPDATE holds SET status = 'completed', expires_at = ?, completed_at = ?, last_error = NULL WHERE id = ?")
      .bind(completedAt, completedAt, hold.id).run();
    await recordEvent(env, hold.id, "completed", "Shopify converted the Draft Order to a payment-pending order; inventory remains committed.");
    const updated = await env.DB.prepare("SELECT id, variant_id, draft_order_id, draft_order_name, invoice_url, status, created_at, expires_at, released_at, last_error FROM holds WHERE id = ?").bind(hold.id).first<Hold>();
    return response({ hold: updated && publicHold(updated) }, 200, origin);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown Shopify error.";
    await env.DB.prepare("UPDATE holds SET last_error = ? WHERE id = ?").bind(message, hold.id).run();
    return response({ error: "Shopify could not complete this checkout yet." }, 502, origin);
  }
}

async function resetDemo(request: Request, env: Env, origin?: string): Promise<Response> {
  const sessionToken = request.headers.get("x-hold-session")?.trim();
  if (!sessionToken) return response({ released: 0 }, 200, origin);
  const sessionHash = await sha256(sessionToken);
  const holds = await env.DB.prepare("SELECT id, variant_id, draft_order_id, draft_order_name, invoice_url, status, created_at, expires_at, released_at, last_error FROM holds WHERE session_hash = ? AND status = 'active'").bind(sessionHash).all<Hold>();
  let released = 0;
  for (const hold of holds.results) {
    const result = await resolveHold(hold, env, "released", origin);
    if (result.ok) released++;
  }
  return response({ released }, 200, origin);
}

async function reconcileExpired(env: Env) {
  const timestamp = now();
  const result = await env.DB.prepare(
    "UPDATE holds SET status = CASE WHEN status = 'release_requested' THEN 'released' ELSE 'expired' END, last_reconciled_at = ? WHERE status IN ('active', 'release_requested') AND expires_at IS NOT NULL AND expires_at <= ?",
  ).bind(timestamp, timestamp).run();
  return result.meta.changes ?? 0;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const crossOrigin = rejectCrossOrigin(request, env);
    if (crossOrigin) return crossOrigin;
    const origin = requestOrigin(request, env);
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/apps\/hold-reservation(?=\/|$)/, "") || "/";

    if (request.method === "OPTIONS") {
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
    if (request.method === "GET" && path === "/health") return response({ ok: true }, 200, origin);
    if (request.method === "GET" && (path === "/test" || path === "/")) return testPage();
    if (request.method === "GET" && path === "/demo/inventory") return demoInventory(env, origin);
    if (request.method === "POST" && path === "/demo/reset") return resetDemo(request, env, origin);
    if (request.method === "POST" && path === "/holds") return createHold(request, env, origin);

    const holdMatch = path.match(/^\/holds\/([0-9a-f-]{36})(?:\/(release|complete|expire))?$/i);
    const sessionToken = request.headers.get("x-hold-session")?.trim();
    if (holdMatch && sessionToken) {
      const hold = await findOwnedHold(env, holdMatch[1], sessionToken);
      if (!hold) return response({ error: "Hold not found." }, 404, origin);
      if (request.method === "GET" && !holdMatch[2]) return response({ hold: publicHold(hold) }, 200, origin);
      if (request.method === "POST" && holdMatch[2] === "release") return releaseHold(hold, env, origin);
      if (request.method === "POST" && holdMatch[2] === "complete") return completeHold(hold, env, origin);
      if (request.method === "POST" && holdMatch[2] === "expire") return resolveHold(hold, env, "expired", origin);
    }
    return response({ error: "Not found." }, 404, origin);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(reconcileExpired(env));
  },
};
