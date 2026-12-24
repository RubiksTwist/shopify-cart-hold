import assert from 'node:assert/strict';
import test from 'node:test';

globalThis.window = globalThis;
await import('../extensions/fusetron-hold/assets/cart-hold-core.js');

const heldGate = {
  id: 'hold-gate',
  variantId: 'gid://shopify/ProductVariant/45065195421915',
  status: 'active',
  expiresAt: '2030-01-01T00:10:00.000Z',
};

test('keeps an active reservation visible and included after Shopify drops its native line for a regular add', () => {
  const cartAfterRegularAdd = {
    item_count: 1,
    total_price: 3400,
    currency: 'USD',
    items: [{ variant_id: 51235592077531, quantity: 1 }],
  };
  const metadata = new Map([['45065195421915', { name: 'GATE - The Numbers - LP', price: 2300 }]]);

  const summary = globalThis.FusetronCartHold.secureCheckoutSummary([heldGate], cartAfterRegularAdd, metadata);

  assert.deepEqual(summary.reservations.map((hold) => hold.id), ['hold-gate']);
  assert.equal(summary.itemCount, 2);
  assert.equal(summary.totalPrice, 5700);
});

test('does not duplicate a held product while Shopify still renders its native cart line', () => {
  const cartWithNativeHeldLine = {
    item_count: 2,
    total_price: 5700,
    items: [
      { variant_id: 45065195421915, quantity: 1 },
      { variant_id: 51235592077531, quantity: 1 },
    ],
  };

  const summary = globalThis.FusetronCartHold.secureCheckoutSummary([heldGate], cartWithNativeHeldLine, new Map());

  assert.deepEqual(summary.reservations, []);
  assert.equal(summary.itemCount, 2);
  assert.equal(summary.totalPrice, 5700);
});

test('keeps a hold-only cart checkoutable and prices it once', () => {
  const metadata = new Map([['45065195421915', { price: 2300 }]]);

  const summary = globalThis.FusetronCartHold.secureCheckoutSummary([heldGate], { item_count: 0, total_price: 0 }, metadata);

  assert.equal(summary.itemCount, 1);
  assert.equal(summary.totalPrice, 2300);
});

test('does not present a partial total before reserved-item metadata loads', () => {
  const summary = globalThis.FusetronCartHold.secureCheckoutSummary([heldGate], { item_count: 1, total_price: 3400 }, new Map());

  assert.equal(summary.pricesAvailable, false);
  assert.equal(summary.itemCount, 2);
});

test('removes expired holds instead of silently retaining virtual cart lines', () => {
  const now = Date.parse('2030-01-01T00:10:00.000Z');
  const expired = { ...heldGate, expiresAt: '2030-01-01T00:09:59.000Z' };

  assert.deepEqual(globalThis.FusetronCartHold.activeHoldsFromResponse([expired], now), []);
});

test('does not refetch the cart for its own virtual-line DOM mutations', () => {
  const virtualMutation = { target: { closest: () => ({}) } };
  const totalMutation = { target: { closest: (selector) => selector.includes('.totals') ? ({}) : null } };
  const themeMutation = { target: { closest: () => null } };

  assert.equal(globalThis.FusetronCartHold.shouldRefreshAfterMutations([virtualMutation]), false);
  assert.equal(globalThis.FusetronCartHold.shouldRefreshAfterMutations([totalMutation]), false);
  assert.equal(globalThis.FusetronCartHold.shouldRefreshAfterMutations([themeMutation]), true);
});

test('restores the add label, not the theme\'s own "Sold out", when a held copy frees up', () => {
  const strings = { addToCart: 'Add to cart', soldOut: 'Sold out' };
  const { availableActionLabel, showsSoldOut } = globalThis.FusetronCartHold;
  assert.equal(availableActionLabel('Sold out', strings), 'Add to cart');
  assert.equal(availableActionLabel(undefined, strings), 'Add to cart');
  assert.equal(availableActionLabel('Pre-order', strings), 'Pre-order');
  assert.equal(availableActionLabel('Sold out', undefined), 'Add to cart');
  assert.equal(showsSoldOut('Sold out', strings), true);
  assert.equal(showsSoldOut('Add to cart', strings), false);
});

test('treats a record as reservable only when it carries the hold tag', () => {
  const { productIsEligible } = globalThis.FusetronCartHold;
  assert.equal(productIsEligible(['Noise', 'On-Hold'], 'on-hold'), true);
  assert.equal(productIsEligible(['on-hold-later', 'noise'], 'on-hold'), false);
  assert.equal(productIsEligible([], 'on-hold'), false);
  assert.equal(productIsEligible(null, 'on-hold'), false);
  assert.equal(productIsEligible([''], ''), false);
});

test('after an order, counts one variant across all of its cart lines', () => {
  const cart = [
    { key: 'gift:1', variant_id: 1, quantity: 1 },
    { key: 'plain:1', variant_id: 1, quantity: 2 },
  ];
  const ordered = [{ variantId: 'gid://shopify/ProductVariant/1', quantity: 1 }, { variantId: 'gid://shopify/ProductVariant/1', quantity: 1 }];

  assert.deepEqual(globalThis.FusetronCartHold.cartUpdatesAfterOrder(cart, ordered), { 'gift:1': 0, 'plain:1': 1 });
});
