-- Records the point at which the browser was sent to a Draft Order checkout.
-- Keep the hold active until Shopify order lifecycle evidence confirms completion.
ALTER TABLE holds ADD COLUMN checkout_started_at TEXT;
