import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { evaluateVariantEligibility, normalizedCartLines } from '../src/domain.ts';
import type { CartLineInput, VariantEligibilityNode } from '../src/types.ts';

const held = 'gid://shopify/ProductVariant/111';
const regular = 'gid://shopify/ProductVariant/222';

describe('reserved and ordinary checkout lines', () => {
  const cases: Array<{ name: string; input: CartLineInput[]; expected: CartLineInput[] }> = [
    { name: 'reserved item alone', input: [], expected: [{ variantId: held, quantity: 1 }] },
    { name: 'regular item plus missing reserved cart line', input: [{ variantId: 222, quantity: 2 }], expected: [{ variantId: regular, quantity: 2 }, { variantId: held, quantity: 1 }] },
    { name: 'existing reserved line is not doubled', input: [{ variantId: 111, quantity: 1 }, { variantId: 222, quantity: 2 }], expected: [{ variantId: held, quantity: 1 }, { variantId: regular, quantity: 2 }] },
    { name: 'reversed add order preserves both items', input: [{ variantId: 222, quantity: 2 }, { variantId: held, quantity: 1 }], expected: [{ variantId: regular, quantity: 2 }, { variantId: held, quantity: 1 }] },
    { name: 'duplicate regular lines preserve total quantity', input: [{ variantId: 222, quantity: 2 }, { variantId: regular, quantity: 3 }], expected: [{ variantId: regular, quantity: 5 }, { variantId: held, quantity: 1 }] },
  ];
  for (const c of cases) it(c.name, () => assert.deepEqual(normalizedCartLines(c.input, held), c.expected));
  for (const quantity of [0, -1, 1.5, 26, NaN, Infinity]) {
    it(`rejects ordinary quantity ${quantity}`, () => assert.throws(() => normalizedCartLines([{ variantId: 222, quantity }], held)));
  }
  it('rejects an invalid variant', () => assert.throws(() => normalizedCartLines([{ variantId: 'not-a-variant', quantity: 1 }], held)));
  it('rejects reserved quantity two', () => assert.throws(() => normalizedCartLines([{ variantId: 111, quantity: 2 }], held)));
  it('rejects two copies of the reserved variant in separate lines', () => {
    assert.throws(() => normalizedCartLines([{ variantId: 111, quantity: 1 }, { variantId: held, quantity: 1 }], held));
  });
  it('rejects duplicate ordinary lines whose total exceeds the limit', () => {
    assert.throws(() => normalizedCartLines([{ variantId: 222, quantity: 20 }, { variantId: regular, quantity: 20 }], held));
  });
});

describe('reservation eligibility', () => {
  const variant = (): VariantEligibilityNode => ({
    availableForSale: true,
    product: { tags: [' On-Hold '], status: 'ACTIVE', tracksInventory: true },
    inventoryItem: { inventoryLevels: { nodes: [{ quantities: [{ name: 'available', quantity: 1 }] }] } },
  });
  it('accepts the configured tag ignoring case and whitespace', () => assert.equal(evaluateVariantEligibility(variant(), 'ON-HOLD').eligible, true));
  it('rejects missing products', () => assert.equal(evaluateVariantEligibility(null).eligible, false));
  it('rejects ordinary products', () => {
    const item = variant(); item.product.tags = ['regular'];
    assert.equal(evaluateVariantEligibility(item).eligible, false);
  });
  for (const status of ['DRAFT', 'ARCHIVED']) it(`rejects ${status} products`, () => {
    const item = variant(); item.product.status = status;
    assert.equal(evaluateVariantEligibility(item).eligible, false);
  });
  it('rejects unavailable variants', () => {
    const item = variant(); item.availableForSale = false;
    assert.equal(evaluateVariantEligibility(item).eligible, false);
  });
  it('rejects untracked stock', () => {
    const item = variant(); item.product.tracksInventory = false;
    assert.equal(evaluateVariantEligibility(item).eligible, false);
  });
  it('rejects missing inventory data', () => {
    const item = variant(); delete item.inventoryItem;
    assert.equal(evaluateVariantEligibility(item).eligible, false);
  });
  it('rejects zero stock', () => {
    const item = variant(); item.inventoryItem = { inventoryLevels: { nodes: [{ quantities: [{ name: 'available', quantity: 0 }] }] } };
    assert.equal(evaluateVariantEligibility(item).eligible, false);
  });
});
