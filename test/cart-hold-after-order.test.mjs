import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const asset = (name) => fs.readFileSync(new URL(`../extensions/fusetron-hold/assets/${name}`, import.meta.url), 'utf8');
const scripts = [asset('cart-hold-core.js'), asset('cart-hold.js')];
const line = (variant, quantity) => ({ key: `${variant}:key`, variant_id: variant, quantity });
const ordered = (variant, quantity) => ({ variantId: `gid://shopify/ProductVariant/${variant}`, quantity });

// One shopper who went to checkout with hold-1: their cart and storage, shared by
// every page they open, and what the hold service says became of that checkout.
function shopperAfterCheckout({ cart, checkout }) {
  const shopper = { cart, checkout, serviceDown: false, storage: new Map([['on-hold:session', 'shopper'], ['on-hold:pending-checkout', 'hold-1']]) };

  // Runs the shipped scripts as one page load. With closeDuring, the shopper leaves
  // while that request is on its way, so the page never sees the answer. cartDelay is
  // how many milliseconds this page takes to read the cart. Resolves once the page is
  // done with the order: it then asks for the shopper's current holds.
  shopper.openPage = ({ closeDuring, cartDelay = 2 } = {}) => new Promise((finished) => {
    const element = () => ({ classList: { add() {} }, dataset: {}, prepend() {}, setAttribute() {}, querySelector: () => null });
    const root = { dataset: { proxyPath: '/apps/hold-reservation' } };
    const respond = (url, init) => {
      if (url === '/apps/hold-reservation/holds/current') return Response.json({ holds: [] });
      if (url === '/apps/hold-reservation/holds/hold-1') {
        if (shopper.serviceDown) return Response.json({ error: 'Try again.' }, { status: 502 });
        const status = { open: 'active', paid: 'completed', closed: 'released' }[shopper.checkout.status];
        return Response.json({ hold: { id: 'hold-1', status }, checkout: shopper.checkout });
      }
      if (url === '/cart.js') return Response.json({ items: shopper.cart });
      if (url === '/cart/clear.js') shopper.cart = [];
      if (url === '/cart/update.js') {
        const { updates } = JSON.parse(init.body);
        shopper.cart = shopper.cart.map((item) => ({ ...item, quantity: updates[item.key] ?? item.quantity })).filter((item) => item.quantity);
      }
      return Response.json({});
    };
    const window = { location: { pathname: '/' }, Shopify: { routes: { root: '/' } }, addEventListener() {} };
    const context = vm.createContext({
      window,
      document: { body: element(), createElement: element, querySelector: (selector) => (selector === '#on-hold-storefront' ? root : null), querySelectorAll: () => [], addEventListener() {} },
      localStorage: {
        getItem: (key) => shopper.storage.get(key) ?? null,
        setItem: (key, value) => shopper.storage.set(key, value),
        removeItem: (key) => shopper.storage.delete(key),
      },
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      fetch: async (url, init) => {
        if (url === closeDuring || url === '/apps/hold-reservation/holds/current') finished();
        if (url === closeDuring) return new Promise(() => {});
        await new Promise((resolve) => setTimeout(resolve, url === '/cart.js' ? cartDelay : 2));
        return respond(url, init);
      },
      MutationObserver: class { observe() {} },
      HTMLInputElement: class {},
      setInterval() {},
      clearInterval() {},
      setTimeout() {},
    });
    for (const script of scripts) vm.runInContext(script, context);
  });
  shopper.follows = () => shopper.storage.get('on-hold:pending-checkout');
  return shopper;
}

test('a paid order takes only what it contained out of the cart', async () => {
  const shopper = shopperAfterCheckout({
    cart: [line(900, 1), line(901, 3), line(902, 1)],
    checkout: { status: 'paid', items: [ordered(111, 1), ordered(900, 1), ordered(901, 2)] },
  });
  await shopper.openPage();
  assert.deepEqual(shopper.cart, [line(901, 1), line(902, 1)]);
  assert.equal(shopper.follows(), undefined);
});

test('three pages opened at once take the order out of the cart once', async () => {
  const shopper = shopperAfterCheckout({ cart: [line(900, 3)], checkout: { status: 'paid', items: [ordered(900, 1)] } });
  // The slower pages read a cart the first one has already updated.
  await Promise.all([shopper.openPage(), shopper.openPage({ cartDelay: 15 }), shopper.openPage({ cartDelay: 30 })]);
  assert.deepEqual(shopper.cart, [line(900, 2)]);
});

test('a page closed before it could update the cart leaves the work to the next page', async () => {
  const shopper = shopperAfterCheckout({ cart: [line(900, 1), line(901, 1)], checkout: { status: 'paid', items: [ordered(900, 1)] } });
  await shopper.openPage({ closeDuring: '/cart.js' });
  assert.deepEqual(shopper.cart, [line(900, 1), line(901, 1)]);
  await shopper.openPage();
  assert.deepEqual(shopper.cart, [line(901, 1)]);
});

test('an order the hold service cannot show yet is tried again on the next page', async () => {
  const shopper = shopperAfterCheckout({ cart: [line(900, 1)], checkout: { status: 'paid', items: [ordered(900, 1)] } });
  shopper.serviceDown = true;
  await shopper.openPage();
  assert.deepEqual(shopper.cart, [line(900, 1)]);
  shopper.serviceDown = false;
  await shopper.openPage();
  assert.deepEqual(shopper.cart, []);
});

test('a checkout is followed while it is open and forgotten once it closes unpaid', async () => {
  const shopper = shopperAfterCheckout({ cart: [line(900, 1)], checkout: { status: 'open' } });
  await shopper.openPage();
  assert.equal(shopper.follows(), 'hold-1');
  shopper.checkout = { status: 'closed' };
  await shopper.openPage();
  assert.equal(shopper.follows(), undefined);
  assert.deepEqual(shopper.cart, [line(900, 1)]);
});
