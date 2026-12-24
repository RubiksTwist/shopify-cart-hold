export interface WorkerEnv {
  DB: D1Database;
  ALLOWED_ORIGIN: string;
  ELIGIBLE_PRODUCT_TAG?: string;
  ALLOW_DEMO_ROUTES?: string;
  SHOPIFY_API_SECRET?: string;
  SHOPIFY_API_VERSION: string;
  SHOPIFY_STORE_DOMAIN: string;
  SHOPIFY_CLIENT_ID: string;
  SHOPIFY_CLIENT_SECRET: string;
}

export type HoldStatus =
  | "creating"
  | "active"
  | "release_requested"
  | "released"
  | "expired"
  | "completed"
  | "failed";

export type ResolvableHoldStatus = "released" | "expired" | "completed";

export type HoldEventType =
  | ResolvableHoldStatus
  | "created"
  | "checkout_prepared"
  | "release_pending"
  | "failed"
  | "orphan_draft_deleted"
  | "orphan_draft_cleanup_failed";

export type ShopifyAccessToken = { value: string; expiresAt: number };

export type Hold = {
  id: string;
  variant_id: string;
  session_hash: string;
  draft_order_id: string | null;
  draft_order_name: string | null;
  invoice_url: string | null;
  status: HoldStatus;
  created_at: string;
  expires_at: string | null;
  released_at: string | null;
  last_error: string | null;
};

export type ActivityRow = {
  id: number;
  event_type: string;
  details: string | null;
  created_at: string;
  variant_id: string;
  session_hash: string;
  draft_order_name: string | null;
  checkout_started_at: string | null;
};

export type HeldRow = {
  variant_id: string;
  session_hash: string;
  draft_order_name: string | null;
  expires_at: string;
  draft_checkout_deadline: string | null;
};

export type PublicHold = {
  id: string;
  variantId: string;
  status: HoldStatus;
  expiresAt: string | null;
  invoiceUrl: string | null;
  draftOrderName: string | null;
};

export type CartLineAttribute = { key: string; value: string };
export type CartLineInput = {
  variantId?: string | number;
  quantity?: number;
  key?: string;
  properties?: Record<string, unknown> | null;
};
// What became of the Draft Order a hold was on.
export type CheckoutOutcome =
  | { status: "open" | "closed" }
  | { status: "paid"; items: Array<{ variantId: string; quantity: number }> };
export type NormalizedCartLine = {
  variantId: string;
  quantity: number;
  customAttributes?: CartLineAttribute[];
};

export type VariantEligibilityNode = {
  id?: string;
  availableForSale: boolean;
  product: { tags: string[]; status: string; tracksInventory: boolean };
  inventoryItem?: {
    inventoryLevels: { nodes: Array<{ quantities: Array<{ name: string; quantity: number }> }> };
  };
};

export type VariantEligibility =
  | { eligible: true }
  | { eligible: false; reason: "not_eligible" | "unavailable"; message: string };

export type DraftOrderNode = {
  id: string;
  name?: string;
  invoiceUrl: string;
  reserveInventoryUntil: string | null;
  status: string;
  ready?: boolean;
};

export type DraftOrderLinesResponse = {
  data?: {
    draftOrder?: {
      status: string;
      lineItems: {
        nodes: Array<{
          quantity: number;
          variant: { id: string } | null;
          customAttributes: Array<{ key: string; value: string | null }>;
        }>;
      };
    } | null;
  };
};

export type CheckoutStockResponse = {
  data?: {
    nodes?: Array<{
      id: string;
      inventoryQuantity: number | null;
      inventoryPolicy: "DENY" | "CONTINUE";
      product: { title: string };
      inventoryItem: { tracked: boolean };
    } | null>;
  };
};

export type DraftOrderResponse = {
  data?: {
    draftOrder?: DraftOrderNode | null;
    draftOrderCreate?: {
      draftOrder?: DraftOrderNode & { name: string; reserveInventoryUntil: string };
      userErrors: Array<{ field: string[] | null; message: string }>;
    };
    draftOrderUpdate?: {
      draftOrder?: DraftOrderNode;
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

export type EligibilityResponse = {
  data?: {
    productVariant?: VariantEligibilityNode | null;
  };
  errors?: Array<{ message: string }>;
};

export type CatalogResponse = {
  data?: {
    products?: {
      nodes?: Array<{
        title: string;
        variants?: {
          nodes?: Array<{
            id: string;
            title: string;
            price: string;
            availableForSale: boolean;
          }>;
        };
      }>;
    };
  };
  errors?: Array<{ message: string }>;
};

export type InventoryResponse = {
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
    } | null>;
  };
  errors?: Array<{ message: string }>;
};