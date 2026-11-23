import { productVariantGid } from "./domain.ts";
import { resolveHold } from "./holds.ts";
import { jsonResponse } from "./http.ts";
import { fetchCatalog, fetchInventoryNodes } from "./shopify.ts";
import { countActiveHoldsByVariant, findActiveHoldsForSessionReset } from "./store.ts";
import type { WorkerEnv } from "./types.ts";

const TEST_VARIANTS = [
  { id: "gid://shopify/ProductVariant/49642925916419", label: "The Draft Snowboard" },
  { id: "gid://shopify/ProductVariant/49642926309635", label: "The Compare at Price Snowboard" },
  { id: "gid://shopify/ProductVariant/49642925949187", label: "The Minimal Snowboard" },
];

export function testPage(): Response {
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Fusetron Draft Holds</title><style>
    *{box-sizing:border-box}body{margin:0;background:#f6f3ef;color:#1f1b1b;font:16px/1.5 system-ui,sans-serif}main{max-width:840px;margin:auto;padding:32px 20px 60px}h1{font-size:32px;letter-spacing:-.04em;margin:0 0 6px}p{color:#5f5754}.panel{background:#fff;border:1px solid #ded7d0;padding:24px;margin-top:24px}.field{display:grid;gap:7px;max-width:620px}.field label{font-weight:700}select{padding:11px;border:1px solid #9d9690;border-radius:4px;background:white;font:inherit}button{border:0;border-radius:3px;background:#1f1b1b;color:white;padding:11px 15px;font:inherit;font-weight:700;cursor:pointer}button.secondary{background:#ede8e2;color:#1f1b1b}button:disabled{opacity:.55;cursor:wait}.actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:18px}.notice{min-height:24px;margin-top:16px;color:#5f5754}.notice.error{color:#b42318}.notice.success{color:#16803c}.metrics{display:grid;grid-template-columns:repeat(4,minmax(120px,1fr));gap:10px;margin-top:20px}.metric{background:#f3efea;padding:13px}.metric span{display:block;font-size:11px;font-weight:800;color:#746b66;text-transform:uppercase}.metric b{display:block;font-size:26px;margin-top:6px}.hold{margin-top:18px;padding:14px;background:#edf7f0;border-left:4px solid #16803c;color:#145f2f}.hold a{color:inherit;font-weight:700}@media(max-width:620px){.metrics{grid-template-columns:repeat(2,1fr)}}
  </style><main><h1>One-hour record hold</h1><p>Choose an eligible record, check Shopify inventory, then reserve one unit of each distinct record for one hour.</p><section class="panel"><div class="field"><label for="record">Record to reserve</label><select id="record"><option>Loading eligible records…</option></select></div><div class="actions"><button class="secondary" id="check" type="button">Check Shopify inventory</button><button class="secondary" id="refresh" type="button">Refresh status</button><button id="reserve" type="button">Reserve for 1 hour</button></div><div id="notice" class="notice" role="status"></div><div id="inventory" hidden><h2>Shopify inventory</h2><div class="metrics"><div class="metric"><span>Available</span><b id="available">—</b></div><div class="metric"><span>Reserved</span><b id="reserved">—</b></div><div class="metric"><span>Committed</span><b id="committed">—</b></div><div class="metric"><span>On hand</span><b id="onhand">—</b></div></div></div><div id="holds" hidden></div></section></main><script>
    const record=document.querySelector('#record'),notice=document.querySelector('#notice'),check=document.querySelector('#check'),refresh=document.querySelector('#refresh'),reserve=document.querySelector('#reserve'),inventory=document.querySelector('#inventory'),holds=document.querySelector('#holds'),sessionKey='fusetron-admin-hold-session';
    const setNotice=(text,kind='')=>{notice.textContent=text;notice.className='notice '+kind};
    const api=async(path,options={})=>{const token=sessionStorage.getItem(sessionKey);const res=await fetch(path,{...options,headers:{'content-type':'application/json',...(token?{'x-hold-session':token}:{}),...(options.headers||{})}});const body=await res.json().catch(()=>({}));if(!res.ok)throw new Error(body.error||'Request failed.');return body};
    const setBusy=(busy)=>{check.disabled=busy;refresh.disabled=busy;reserve.disabled=busy};
    function showHolds(items){const active=(items||[]).filter(item=>item.status==='active');holds.replaceChildren();if(!active.length){holds.hidden=true;return}active.forEach(current=>{const expires=new Date(current.expiresAt).toLocaleString(),entry=document.createElement('div');entry.className='hold';entry.innerHTML='Reserved until <strong>'+expires+'</strong>. <a href="'+current.invoiceUrl+'" target="_blank" rel="noreferrer">Open secure invoice checkout</a> <button class="secondary" type="button">Release reservation</button>';entry.querySelector('button').addEventListener('click',()=>releaseReservation(current.id));holds.append(entry)});holds.hidden=false}
    async function checkInventory(){if(!record.value)return setNotice('Choose a record first.','error');setBusy(true);try{setNotice('Checking Shopify inventory…');const data=await api('/demo/inventory?variantId='+encodeURIComponent(record.value));const item=data.products?.[0];if(!item)throw new Error('Shopify could not find this variant.');document.querySelector('#available').textContent=item.available;document.querySelector('#reserved').textContent=item.activeReservationHolds;document.querySelector('#committed').textContent=item.shopifyCommitted;document.querySelector('#onhand').textContent=item.onHand;inventory.hidden=false;setNotice('Inventory checked.','success')}catch(error){setNotice(error.message,'error')}finally{setBusy(false)}}
    async function reserveRecord(){if(!record.value)return setNotice('Choose a record first.','error');setBusy(true);try{setNotice('Creating the Shopify reservation…');const data=await api('/holds',{method:'POST',headers:{'idempotency-key':crypto.randomUUID()},body:JSON.stringify({variantId:record.value,quantity:1,sessionToken:sessionStorage.getItem(sessionKey)||undefined})});sessionStorage.setItem(sessionKey,data.sessionToken);await refreshStatus();setNotice('Record reserved for one hour.','success');await checkInventory()}catch(error){setNotice(error.message,'error')}finally{setBusy(false)}}
    async function refreshStatus(){setBusy(true);try{const data=await api('/holds/current');showHolds(data.holds);if(record.value)await checkInventory();else setNotice(data.holds?.length?'Active reservations restored.':'No active reservations in this browser session.','success')}catch(error){setNotice(error.message,'error')}finally{setBusy(false)}}
    async function releaseReservation(id){setBusy(true);try{setNotice('Releasing the Shopify reservation…');await api('/holds/'+id+'/release',{method:'POST'});await refreshStatus();setNotice('Reservation released and its Draft Order removed.','success');if(record.value)await checkInventory()}catch(error){setNotice(error.message,'error')}finally{setBusy(false)}}
    async function loadCatalog(){try{const data=await api('/demo/catalog');record.innerHTML='<option value="">Choose a record</option>'+data.variants.map(v=>'<option value="'+v.id+'">'+v.label.replaceAll('&','&amp;').replaceAll('<','&lt;')+'</option>').join('');if(!data.variants.length)setNotice('No eligible on-hold records were found.','error')}catch(error){record.innerHTML='<option value="">Unable to load records</option>';setNotice(error.message,'error')}}
    check.addEventListener('click',checkInventory);refresh.addEventListener('click',refreshStatus);reserve.addEventListener('click',reserveRecord);loadCatalog().then(refreshStatus);
  </script></html>`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

export async function demoCatalog(env: WorkerEnv, origin?: string): Promise<Response> {
  try {
    const result = await fetchCatalog(env);
    const variants = (result.data?.products?.nodes ?? []).flatMap((product) =>
      (product.variants?.nodes ?? [])
        .filter((variant) => variant.availableForSale)
        .map((variant) => ({
          id: variant.id,
          label: `${product.title} — ${variant.title} ($${variant.price})`,
        })),
    );
    return jsonResponse({ variants }, 200, origin);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to load eligible records.";
    return jsonResponse({ error: message }, 502, origin);
  }
}

export async function demoInventory(request: Request, env: WorkerEnv, origin?: string): Promise<Response> {
  try {
    const activeHoldsByVariant = await countActiveHoldsByVariant(env);
    const requestedVariant = productVariantGid(new URL(request.url).searchParams.get("variantId"));
    const ids = requestedVariant ? [requestedVariant] : TEST_VARIANTS.map((variant) => variant.id);
    const result = await fetchInventoryNodes(env, ids);
    const products = (result.data?.nodes ?? [])
      .filter((variant): variant is NonNullable<typeof variant> => Boolean(variant))
      .map((variant) => {
        const level = variant.inventoryItem?.inventoryLevels.nodes[0];
        const quantities = Object.fromEntries((level?.quantities ?? []).map((quantity) => [quantity.name, quantity.quantity]));
        const shopifyCommitted = quantities.committed ?? 0;
        const activeReservationHolds = activeHoldsByVariant.get(variant.id) ?? 0;
        return {
          id: variant.id,
          title: variant.product.title,
          variantTitle: variant.title,
          location: "Shopify inventory",
          available: quantities.available ?? 0,
          onHand: quantities.on_hand ?? 0,
          shopifyCommitted,
          activeReservationHolds,
          otherCommitted: Math.max(0, shopifyCommitted - activeReservationHolds),
          shopifyReserved: quantities.reserved ?? 0,
        };
      });
    return jsonResponse({ products }, 200, origin);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to read Shopify inventory.";
    return jsonResponse({ error: `Unable to load demo inventory: ${message}` }, 502, origin);
  }
}

export async function resetDemo(request: Request, env: WorkerEnv, origin?: string): Promise<Response> {
  const sessionToken = request.headers.get("x-hold-session")?.trim();
  if (!sessionToken) return jsonResponse({ released: 0 }, 200, origin);
  const holds = await findActiveHoldsForSessionReset(env, sessionToken);
  let released = 0;
  for (const hold of holds) {
    const result = await resolveHold(hold, env, "released", origin);
    if (result.ok) released += 1;
  }
  return jsonResponse({ released }, 200, origin);
}