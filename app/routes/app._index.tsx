import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useEffect, useState } from "react";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";

const HOLD_DURATION_MS = 60 * 60 * 1000;

function formatRemainingTime(expiresAt: string, currentTime: number) {
  const remainingSeconds = Math.max(0, Math.ceil((Date.parse(expiresAt) - currentTime) / 1000));
  const minutes = Math.floor(remainingSeconds / 60);
  const seconds = remainingSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

type Variant = { id: string; title: string; price: string };
type Product = { title: string; variants: { nodes: Variant[] } };
type InventorySnapshot = {
  tracked: boolean;
  levels: Array<{ location: string; quantities: Record<string, number> }>;
};

async function readInventoryEvidence(admin: any, variantId: string): Promise<InventorySnapshot> {
  const response = await admin.graphql(
    `#graphql
      query InventoryEvidence($id: ID!) {
        productVariant(id: $id) {
          inventoryItem {
            tracked
            inventoryLevels(first: 5) {
              nodes {
                quantities(names: ["available", "committed", "on_hand", "reserved"]) {
                  name
                  quantity
                }
              }
            }
          }
        }
      }
    `,
    { variables: { id: variantId } },
  );
  const result = await response.json();
  const item = result.data?.productVariant?.inventoryItem;
  const levels = (item?.inventoryLevels?.nodes ?? []) as Array<{
    quantities: Array<{ name: string; quantity: number }>;
  }>;

  return {
    tracked: Boolean(item?.tracked),
    levels: levels.map((level, index) => ({
      location: `Inventory level ${index + 1}`,
      quantities: Object.fromEntries(level.quantities.map((quantity) => [quantity.name, quantity.quantity])),
    })),
  };
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const response = await admin.graphql(
    `#graphql
      query ProductsForHoldPrototype {
        products(first: 25) {
          nodes {
            title
            variants(first: 10) {
              nodes {
                id
                title
                price
              }
            }
          }
        }
      }
    `,
  );
  const result = await response.json();
  return { products: (result.data?.products?.nodes ?? []) as Product[] };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const formData = await request.formData();
  const variantId = String(formData.get("variantId") || "");
  const intent = String(formData.get("intent") || "hold");

  if (!variantId.startsWith("gid://shopify/ProductVariant/")) {
    return { draftOrder: null, errors: [], inventory: null, error: "Choose a record before creating a hold." };
  }

  const before = await readInventoryEvidence(admin, variantId);
  if (intent === "inspect") {
    return { draftOrder: null, errors: [], inventory: { before, after: before }, error: null };
  }
  const reserveInventoryUntil = new Date(Date.now() + HOLD_DURATION_MS).toISOString();
  const response = await admin.graphql(
    `#graphql
      mutation CreateOneHourHold($input: DraftOrderInput!) {
        draftOrderCreate(input: $input) {
          draftOrder {
            id
            name
            invoiceUrl
            reserveInventoryUntil
            status
          }
          userErrors {
            field
            message
          }
        }
      }
    `,
    {
      variables: {
        input: {
          lineItems: [{ variantId, quantity: 1 }],
          reserveInventoryUntil,
          tags: ["on-hold-prototype"],
        },
      },
    },
  );
  const result = await response.json();
  const payload = result.data?.draftOrderCreate;
  const after = await readInventoryEvidence(admin, variantId);

  return { draftOrder: payload?.draftOrder ?? null, errors: payload?.userErrors ?? [], inventory: { before, after }, error: null };
};

export default function Index() {
  const fetcher = useFetcher<typeof action>();
  const { products } = useLoaderData<typeof loader>();
  const hold = fetcher.data?.draftOrder;
  const evidence = fetcher.data?.inventory;
  const [currentTime, setCurrentTime] = useState(() => Date.now());

  useEffect(() => {
    if (!hold?.reserveInventoryUntil) return;
    setCurrentTime(Date.now());
    const interval = window.setInterval(() => setCurrentTime(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, [hold?.reserveInventoryUntil]);

  const remainingTime = hold?.reserveInventoryUntil ? formatRemainingTime(hold.reserveInventoryUntil, currentTime) : null;

  return (
    <s-page heading="10-minute record hold">
      <s-section heading="Native Shopify draft-order reservation">
        <s-paragraph>
          This test creates a Shopify Draft Order that reserves one record for 10 minutes, then provides the buyer&apos;s secure invoice checkout link.
        </s-paragraph>
        <fetcher.Form method="post">
          <s-stack direction="block" gap="base">
            <label htmlFor="variantId">Record to reserve</label>
            <select id="variantId" name="variantId" required style={{ maxWidth: "36rem", padding: "0.6rem" }}>
              <option value="">Choose a record</option>
              {products.flatMap((product) => product.variants.nodes.map((variant) => (
                <option key={variant.id} value={variant.id}>
                  {product.title} — {variant.title} (${variant.price})
                </option>
              )))}
            </select>
            <s-stack direction="inline" gap="base">
              <button type="submit" name="intent" value="inspect">Check Shopify inventory</button>
              <s-button type="submit" name="intent" value="hold" {...(fetcher.state !== "idle" ? { loading: true } : {})}>
                Reserve for 10 minutes
              </s-button>
            </s-stack>
          </s-stack>
        </fetcher.Form>
      </s-section>

      {fetcher.data?.error && <s-section heading="Hold not created"><s-paragraph>{fetcher.data.error}</s-paragraph></s-section>}

      {fetcher.data?.errors?.length ? (
        <s-section heading="Shopify could not create the hold">
          {fetcher.data.errors.map((error: { field?: string[] | null; message: string }) => <s-paragraph key={`${error.field}-${error.message}`}>{error.message}</s-paragraph>)}
        </s-section>
      ) : null}

      {hold && (
        <s-section heading={`Hold created: ${hold.name}`}>
          <s-paragraph>Shopify has reserved the variant until {hold.reserveInventoryUntil}.</s-paragraph>
          <s-paragraph>{remainingTime === "00:00" ? "This hold has expired." : `Time remaining: ${remainingTime}`}</s-paragraph>
          <s-link href={hold.invoiceUrl} target="_blank">Open secure invoice checkout</s-link>
        </s-section>
      )}

      {evidence && (
        <s-section heading="Shopify inventory evidence">
          <s-paragraph>
            These values are read directly from Shopify immediately before and after the Draft Order mutation.
          </s-paragraph>
          <table style={{ borderCollapse: "collapse", width: "100%" }}>
            <thead>
              <tr><th>Location</th><th>Available</th><th>Reserved</th><th>Committed</th><th>On hand</th></tr>
            </thead>
            <tbody>
              {evidence.before.levels.map((level, index) => {
                const after = evidence.after.levels[index];
                return (
                  <tr key={level.location}>
                    <td>{level.location}</td>
                    <td>{level.quantities.available ?? 0} → {after?.quantities.available ?? 0}</td>
                    <td>{level.quantities.reserved ?? 0} → {after?.quantities.reserved ?? 0}</td>
                    <td>{level.quantities.committed ?? 0} → {after?.quantities.committed ?? 0}</td>
                    <td>{level.quantities.on_hand ?? 0} → {after?.quantities.on_hand ?? 0}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </s-section>
      )}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
