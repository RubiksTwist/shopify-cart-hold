(() => {
  const root = document.querySelector('#on-hold-storefront');
  if (!root) return;

  const cartContract = window.FusetronCartHold;

  const basePath = root.dataset.proxyPath.replace(/\/$/, '');
  const eligibleTag = (root.dataset.eligibleTag || 'on-hold').trim().toLocaleLowerCase();
  const sessionKey = 'on-hold:session';
  const metadataKey = 'on-hold:metadata';
  const pendingCheckoutKey = 'on-hold:pending-checkout';
  const syncKey = 'on-hold:sync';
  let activeHolds = [];
  let timer;
  let latestCart;
  const holdMetadata = new Map();
  const holdMetadataRequests = new Map();
  // Read the current product's tags from Liquid so the submit handler can make
  // its decision synchronously. Regular products must never have their native
  // Shopify cart submission intercepted.
  let productEligibility = false;
  try {
    productEligibility = cartContract.productIsEligible(JSON.parse(root.dataset.productTags || '[]'), eligibleTag);
  } catch {}
  let cartItemsByKey = new Map();
  if (productEligibility && window.location.pathname.includes('/products/')) {
    document.body.classList.add('on-hold-eligible-product');
  }

  const numericId = (id) => String(id || '').replace(/^gid:\/\/shopify\/ProductVariant\//, '');
  const readStorage = (key) => {
    try {
      const localValue = localStorage.getItem(key);
      if (localValue) return localValue;
      const legacyValue = sessionStorage.getItem(key);
      if (legacyValue) {
        localStorage.setItem(key, legacyValue);
        sessionStorage.removeItem(key);
        return legacyValue;
      }
      return '';
    } catch {
      try { return sessionStorage.getItem(key) || ''; } catch { return ''; }
    }
  };
  const writeStorage = (key, value) => {
    try { localStorage.setItem(key, value); } catch {
      try { sessionStorage.setItem(key, value); } catch {}
    }
  };
  const removeStorage = (key) => {
    try { localStorage.removeItem(key); } catch {}
    try { sessionStorage.removeItem(key); } catch {}
  };
  const notifyOtherTabs = () => writeStorage(syncKey, String(Date.now()));
  const sessionToken = () => readStorage(sessionKey);
  const savedMetadata = (variantId) => {
    try {
      return JSON.parse(readStorage(metadataKey) || '{}')[String(variantId)];
    } catch {
      return undefined;
    }
  };
  const saveMetadata = (variantId, metadata) => {
    if (!metadata) return;
    try {
      const saved = JSON.parse(readStorage(metadataKey) || '{}');
      saved[String(variantId)] = metadata;
      writeStorage(metadataKey, JSON.stringify(saved));
    } catch {}
  };
  const message = (text) => {
    const region = document.querySelector('#CartDrawer-LiveRegionText');
    if (region) region.textContent = text;
    const host = document.querySelector('cart-drawer .drawer__contents, #main-cart-items .js-contents, main');
    if (!host || !text) return;
    let notice = host.querySelector('.on-hold-cart-message');
    if (!notice) {
      notice = document.createElement('p');
      notice.className = 'on-hold-cart-message';
      notice.setAttribute('role', 'alert');
      host.prepend(notice);
    }
    notice.textContent = text;
  };

  function productMessage(form, submitter, text) {
    let region = form.querySelector('.on-hold-message');
    if (!region) {
      region = document.createElement('p');
      region.className = 'on-hold-message';
      region.setAttribute('role', 'alert');
      // Keep the explanation next to the action that caused it. The cart drawer
      // live region is not rendered on every product page.
      submitter.insertAdjacentElement('afterend', region);
    }
    region.textContent = text;
  }

  function markSoldOut(submitter) {
    const labelProperty = submitter instanceof HTMLInputElement ? 'value' : 'textContent';
    if (!submitter.dataset.onHoldOriginalLabel) {
      submitter.dataset.onHoldOriginalLabel = submitter[labelProperty].trim();
    }
    submitter.dataset.onHoldUnavailable = 'true';
    submitter.disabled = true;
    submitter.setAttribute('aria-disabled', 'true');
    submitter.removeAttribute('aria-busy');
    submitter[labelProperty] = window.variantStrings?.soldOut || 'Sold out';
  }

  function restoreAvailableAction(form, submitter) {
    // The theme's own "Sold out" is stale once the hold service reports a free copy.
    const staleThemeSoldOut = submitter.disabled && cartContract.showsSoldOut(submitter.textContent.trim(), window.variantStrings);
    if (submitter.dataset.onHoldUnavailable !== 'true' && !staleThemeSoldOut) return;
    submitter.disabled = false;
    submitter.removeAttribute('aria-disabled');
    submitter.removeAttribute('aria-busy');
    submitter.textContent = cartContract.availableActionLabel(submitter.dataset.onHoldOriginalLabel, window.variantStrings);
    delete submitter.dataset.onHoldUnavailable;
    delete submitter.dataset.onHoldOriginalLabel;
    form.querySelector('.on-hold-message')?.remove();
  }

  async function request(path, options = {}) {
    const response = await fetch(`${basePath}${path}`, {
      ...options,
      headers: {
        'content-type': 'application/json',
        ...(sessionToken() ? { 'x-hold-session': sessionToken() } : {}),
        ...(options.headers || {}),
      },
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(body.error || 'The reservation service is unavailable.');
      error.status = response.status;
      throw error;
    }
    if (body.sessionToken) writeStorage(sessionKey, body.sessionToken);
    return body;
  }

  async function reconcileCompletedCheckout() {
    const pendingHoldId = readStorage(pendingCheckoutKey);
    if (!pendingHoldId || !sessionToken()) return;
    try {
      const { checkout } = await request(`/holds/${encodeURIComponent(pendingHoldId)}`);
      if (checkout.status === 'open') return;
      const paid = checkout.status === 'paid';
      const updates = paid ? cartContract.cartUpdatesAfterOrder((await getCart()).items, checkout.items) : {};
      // Several events and tabs get here at once, and taking the order out twice also
      // takes items added since. The page sends the update without waiting in between,
      // so one that closes before this check leaves the work to the next page.
      if (readStorage(pendingCheckoutKey) !== pendingHoldId) return;
      removeStorage(pendingCheckoutKey);
      if (!paid) return;
      if (Object.keys(updates).length) {
        await fetch(`${window.Shopify.routes.root}cart/update.js`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ updates }),
        });
      }
      notifyOtherTabs();
      message('Your order is complete and your cart has been updated.');
    } catch (error) {
      if (error.status === 404) removeStorage(pendingCheckoutKey);
    }
  }

  function remaining(expiresAt) {
    return Math.max(0, Math.ceil((Date.parse(expiresAt) - Date.now()) / 1000));
  }

  function displayTime(expiresAt) {
    const seconds = remaining(expiresAt);
    return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  }

  async function restoreHolds() {
    if (!sessionToken()) return [];
    await reconcileCompletedCheckout();
    const body = await request('/holds/current');
    activeHolds = cartContract.activeHoldsFromResponse(body.holds, Date.now());
    return activeHolds;
  }

  function holdForVariant(variantId) {
    return activeHolds.find((hold) => numericId(hold.variantId) === String(variantId));
  }

  function variantForLine(line) {
    if (!line) return undefined;
    return line.dataset.variantId
      || line.querySelector('[data-quantity-variant-id]')?.dataset.quantityVariantId
      || cartItemsByKey.get(line.dataset.key)?.variant_id;
  }

  async function getCart() {
    const cart = await fetch(`${window.Shopify.routes.root}cart.js`).then((response) => response.json());
    cartItemsByKey = new Map((cart.items || []).map((item) => [item.key, item]));
    latestCart = cart;
    return cart;
  }

  function heldLinesMissingFromCart(cart) {
    return cartContract.missingHolds(activeHolds, cart);
  }

  async function metadataForHold(hold) {
    const variantId = numericId(hold.variantId);
    if (holdMetadata.has(variantId)) return holdMetadata.get(variantId);
    const saved = savedMetadata(variantId);
    if (saved) {
      holdMetadata.set(variantId, saved);
      return saved;
    }
    if (!holdMetadataRequests.has(variantId)) {
      holdMetadataRequests.set(variantId, fetch(`${window.Shopify.routes.root}variants/${variantId}.js`)
        .then((response) => response.ok ? response.json() : null)
        .catch(() => null)
        .then((metadata) => {
          holdMetadata.set(variantId, metadata);
          saveMetadata(variantId, metadata);
          return metadata;
        }));
    }
    return holdMetadataRequests.get(variantId);
  }

  function formatMoney(cents, currency) {
    try {
      return new Intl.NumberFormat(document.documentElement.lang || undefined, {
        style: 'currency',
        currency: currency || 'USD',
      }).format(cents / 100);
    } catch {
      return String(cents);
    }
  }

  function virtualHoldLine(hold, metadata) {
    const line = document.createElement('article');
    line.className = 'on-hold-virtual-line';
    line.dataset.holdId = hold.id;

    const media = document.createElement('div');
    media.className = 'on-hold-virtual-line__media';
    const imageUrl = metadata?.featured_image?.url || metadata?.featured_image?.src || metadata?.image;
    if (imageUrl) {
      const image = document.createElement('img');
      image.src = imageUrl;
      image.alt = '';
      image.width = 100;
      image.height = 100;
      image.loading = 'lazy';
      media.append(image);
    }

    const details = document.createElement('div');
    details.className = 'on-hold-virtual-line__details';
    const title = document.createElement('strong');
    title.className = 'on-hold-virtual-line__title';
    title.textContent = metadata?.name || 'Reserved record';
    const detail = document.createElement('p');
    detail.className = 'on-hold-virtual-line__detail';
    detail.textContent = metadata?.public_title ? `Title: ${metadata.public_title}` : 'Quantity: 1';
    const timerElement = document.createElement('strong');
    timerElement.className = 'on-hold-virtual-line__timer';
    timerElement.dataset.onHoldTimer = hold.id;
    timerElement.textContent = `Reserved for ${displayTime(hold.expiresAt)} minutes`;
    const quantity = document.createElement('span');
    quantity.className = 'on-hold-virtual-line__quantity';
    quantity.textContent = 'Quantity: 1';
    const price = document.createElement('span');
    price.className = 'on-hold-virtual-line__price';
    price.textContent = Number.isFinite(Number(metadata?.price)) ? formatMoney(Number(metadata.price), latestCart?.currency) : 'Price confirmed at secure checkout';
    const releaseButton = document.createElement('button');
    releaseButton.type = 'button';
    releaseButton.className = 'button button--tertiary on-hold-virtual-line__release';
    releaseButton.dataset.onHoldRelease = hold.id;
    releaseButton.textContent = 'Release reservation';
    details.append(title, detail, price, timerElement, quantity, releaseButton);
    line.append(media, details);
    return line;
  }

  function renderVirtualHolds(cart) {
    const missingHolds = heldLinesMissingFromCart(cart || latestCart);
    const cartIsEmpty = Number(cart?.item_count || 0) === 0;
    document.body.classList.toggle('on-hold-has-reservations', activeHolds.length > 0);
    let hosts = Array.from(document.querySelectorAll('cart-drawer .drawer__contents'));
    if (!cartIsEmpty) hosts.push(...document.querySelectorAll('#main-cart-items .js-contents'));
    if (cartIsEmpty && window.location.pathname === '/cart' && missingHolds.length) {
      let fallback = document.querySelector('.on-hold-cart-fallback');
      if (!fallback) {
        fallback = document.createElement('section');
        fallback.className = 'on-hold-cart-fallback';
        fallback.setAttribute('aria-label', 'Reserved items');
        const main = document.querySelector('main') || document.body;
        main.prepend(fallback);
      }
      hosts.push(fallback);
    }
    if (!missingHolds.length) document.querySelector('.on-hold-cart-fallback')?.remove();
    hosts.forEach((host) => {
      let container = host.querySelector(':scope > .on-hold-virtual-lines');
      if (!missingHolds.length) {
        container?.remove();
        return;
      }
      if (!container) {
        container = document.createElement('section');
        container.className = 'on-hold-virtual-lines';
        container.setAttribute('aria-label', 'Reserved items');
        host.append(container);
      }
      const heading = document.createElement('div');
      heading.className = 'on-hold-virtual-lines__head';
      const productHeading = document.createElement('span');
      productHeading.textContent = 'Product';
      const totalHeading = document.createElement('span');
      totalHeading.textContent = 'Total';
      heading.append(productHeading, totalHeading);
      container.replaceChildren(heading, ...missingHolds.map((hold) => virtualHoldLine(hold, holdMetadata.get(numericId(hold.variantId)))));
      if (host.classList.contains('on-hold-cart-fallback')) {
        const checkout = document.createElement('button');
        checkout.type = 'button';
        checkout.className = 'button on-hold-secure-checkout';
        checkout.textContent = 'Continue to secure checkout';
        container.append(checkout);
      }
    });

    // Shopify reports an empty cart after it removes a Draft Order allocation.
    // Keep the drawer usable because the reservation still has a secure checkout.
    if (missingHolds.length) {
      document.querySelectorAll('cart-drawer, cart-drawer-items').forEach((element) => element.classList.remove('is-empty'));
      document.querySelectorAll('cart-drawer .drawer__inner-empty').forEach((element) => {
        element.hidden = true;
        element.style.setProperty('display', 'none', 'important');
      });
      document.querySelectorAll('#CartDrawer-Checkout, #checkout, .cart__checkout-button').forEach((button) => { button.disabled = false; });
    } else if (cartIsEmpty) {
      document.querySelectorAll('cart-drawer, cart-drawer-items').forEach((element) => element.classList.add('is-empty'));
      document.querySelectorAll('cart-drawer .drawer__inner-empty').forEach((element) => {
        element.hidden = false;
        element.style.removeProperty('display');
      });
      document.querySelectorAll('#CartDrawer-Checkout, #checkout, .cart__checkout-button').forEach((button) => { button.disabled = true; });
    }

    const summary = cartContract.secureCheckoutSummary(activeHolds, cart, holdMetadata);
    document.querySelectorAll('.totals__total-value').forEach((total) => {
      const nextTotal = summary.pricesAvailable
        ? formatMoney(summary.totalPrice, cart?.currency)
        : 'Secure checkout total will be confirmed';
      if (total.textContent !== nextTotal) total.textContent = nextTotal;
    });
    const count = summary.itemCount;
    document.querySelectorAll('#cart-icon-bubble').forEach((bubble) => {
      let countBubble = bubble.querySelector('.cart-count-bubble');
      if (!countBubble && count) {
        countBubble = document.createElement('div');
        countBubble.className = 'cart-count-bubble';
        bubble.append(countBubble);
      }
      if (!countBubble) return;
      if (countBubble.textContent === `${count}${count} items in cart`) return;
      countBubble.replaceChildren();
      const visibleCount = document.createElement('span');
      visibleCount.setAttribute('aria-hidden', 'true');
      visibleCount.textContent = String(count);
      const description = document.createElement('span');
      description.className = 'visually-hidden';
      description.textContent = `${count} items in cart`;
      countBubble.append(visibleCount, description);
    });

    missingHolds.forEach((hold) => {
      if (holdMetadata.has(numericId(hold.variantId))) return;
      metadataForHold(hold).then((metadata) => {
        if (!metadata || !activeHolds.some((candidate) => candidate.id === hold.id)) return;
        renderVirtualHolds(latestCart);
      });
    });
  }

  async function cartLineKeyForVariant(variantId) {
    const cart = await getCart();
    return cart.items.find((item) => String(item.variant_id) === String(variantId))?.key;
  }

  async function release(hold, cartLineKey) {
    await request(`/holds/${hold.id}/release`, { method: 'POST' });
    activeHolds = activeHolds.filter((candidate) => candidate.id !== hold.id);
    if (cartLineKey) {
      await fetch(`${window.Shopify.routes.root}cart/change.js`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: cartLineKey, quantity: 0, sections: ['cart-drawer', 'cart-icon-bubble'] }),
      });
    }
    notifyOtherTabs();
    message('Reservation released.');
  }

  function renderPanels() {
    document.querySelectorAll('cart-drawer .cart-item, cart-drawer .cart-items__table-row').forEach((line) => {
      const variantId = variantForLine(line);
      const details = line.querySelector('.cart-item__details, .cart-items__details');
      if (!variantId || !details || details.querySelector('.on-hold-panel-host')) return;
      const host = document.createElement('div');
      host.className = 'on-hold-panel-host';
      host.dataset.variantId = variantId;
      details.append(host);
    });
    document.querySelectorAll('cart-drawer .cart-item, cart-drawer .cart-items__table-row').forEach((line) => {
      const hold = holdForVariant(variantForLine(line));
      const quantityInput = line.querySelector('quantity-input, quantity-selector');
      const wrapper = line.querySelector('.cart-item__quantity-wrapper, .cart-items__quantity-controls');
      if (!hold || !quantityInput || !wrapper) return;
      quantityInput.hidden = true;
      quantityInput.setAttribute('aria-hidden', 'true');
      quantityInput.style.setProperty('display', 'none', 'important');
      if (!wrapper.querySelector('.on-hold-quantity')) {
        const quantity = document.createElement('span');
        quantity.className = 'on-hold-quantity';
        quantity.textContent = 'Quantity: 1';
        wrapper.prepend(quantity);
      }
    });
    document.querySelectorAll('.on-hold-panel-host').forEach((host) => {
      const hold = holdForVariant(host.dataset.variantId);
      if (!hold) {
        if (host.childNodes.length) host.replaceChildren();
        return;
      }
      let panel = host.querySelector('.on-hold-panel');
      if (!panel) {
        panel = document.createElement('section');
        panel.className = 'on-hold-panel';
        host.replaceChildren(panel);
      }
      panel.dataset.holdId = hold.id;
      let timerElement = panel.querySelector('.on-hold-panel__timer');
      if (!timerElement) {
        timerElement = document.createElement('strong');
        timerElement.className = 'on-hold-panel__timer';
        panel.append(timerElement);
      }
      timerElement.textContent = `Reserved for ${displayTime(hold.expiresAt)} minutes`;
    });
    renderVirtualHolds(latestCart);
  }

  function tick() {
    let expired = false;
    document.querySelectorAll('.on-hold-panel, [data-on-hold-timer]').forEach((panel) => {
      const holdId = panel.dataset.holdId || panel.dataset.onHoldTimer;
      const hold = activeHolds.find((candidate) => candidate.id === holdId);
      if (!hold) return;
      const seconds = remaining(hold.expiresAt);
      const timerElement = panel.matches('[data-on-hold-timer]') ? panel : panel.querySelector('.on-hold-panel__timer');
      if (!timerElement) return;
      timerElement.textContent = `Reserved for ${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')} minutes`;
      expired ||= seconds === 0;
    });
    if (expired) restoreHolds().then(() => {
      renderPanels();
      message('Your reservation has expired.');
    }).catch(() => message('Reservation status is being confirmed.'));
  }

  async function refreshDrawer() {
    await getCart();
    // Horizon owns its cart section update lifecycle. Reloading after a hold is
    // released keeps its drawer, count, and accessibility state consistent.
    window.location.reload();
  }

  async function currentProductIsEligible() {
    return productEligibility;
  }

  async function refreshProductAvailability() {
    if (!window.location.pathname.includes('/products/') || !(await currentProductIsEligible())) return;
    const forms = document.querySelectorAll('form[action*="/cart/add"]');
    await Promise.all(Array.from(forms).map(async (form) => {
      const variantId = form.querySelector('[name="id"]')?.value;
      const submitter = form.querySelector('[type="submit"]');
      // Do not guess while a theme is still resolving a variant selection.
      if (!variantId || !submitter) return;
      // An active hold owned by this browser is reusable, even if its cart
      // line needs to be restored after another cart update.
      if (holdForVariant(variantId)) {
        restoreAvailableAction(form, submitter);
        return;
      }

      const availability = await request(`/availability?variantId=${encodeURIComponent(variantId)}`);
      // The shopper may have picked another variant while this answer was in flight.
      if (form.querySelector('[name="id"]')?.value !== variantId) return;
      if (availability.available) {
        restoreAvailableAction(form, submitter);
        return;
      }

      const unavailableMessage = 'This record is sold out.';
      productMessage(form, submitter, unavailableMessage);
      message(unavailableMessage);
      markSoldOut(submitter);
    }));
  }

  const productPathFrom = (url) => new URL(url, window.location.href).pathname.match(/\/products\/[^/]+/)?.[0];
  const productRequests = new Map();
  function productJson(productPath) {
    if (!productRequests.has(productPath)) {
      const request = fetch(`${productPath}.js`).then((response) => {
        if (!response.ok) throw new Error('This record could not be loaded. Please try again.');
        return response.json();
      });
      request.catch(() => productRequests.delete(productPath));
      productRequests.set(productPath, request);
    }
    return productRequests.get(productPath);
  }

  async function variantForProductForm(form, productPath) {
    const field = form.querySelector('[name="id"]');
    if (field?.value) return field.value;

    // Some exported Dawn-derived themes leave the selected variant field blank
    // until their own variant controller has run. Resolve the selected, sellable
    // variant from Shopify's product payload so reservation remains available.
    const product = await productJson(productPath);
    const selectedValues = Array.from(document.querySelectorAll(`input[form="${form.id}"][type="radio"]:checked`))
      .map((input) => input.value)
      .filter(Boolean);
    const variant = (product.variants || []).find((candidate) => (
      candidate.available !== false
      && (!selectedValues.length || selectedValues.every((value) => candidate.options?.includes(value)))
    ));
    if (!variant?.id) return undefined;
    if (field) field.value = String(variant.id);
    return String(variant.id);
  }

  async function cacheProductMetadata(productPath, variantId) {
    try {
      const product = await productJson(productPath);
      const variant = (product.variants || []).find((candidate) => String(candidate.id) === String(variantId));
      const metadata = {
        name: `${product.title || 'Reserved record'}${variant?.public_title ? ` - ${variant.public_title}` : ''}`,
        public_title: variant?.public_title,
        price: variant?.price,
        image: variant?.featured_image?.src || product.featured_image || product.images?.[0],
      };
      holdMetadata.set(String(variantId), metadata);
      saveMetadata(variantId, metadata);
    } catch {}
  }

  async function addReservedItem(form, submitter, productPath) {
    submitter.disabled = true;
    submitter.setAttribute('aria-busy', 'true');
    let unavailable = false;
    let reserved = false;
    try {
      const variant = await variantForProductForm(form, productPath);
      const quantity = Number(form.querySelector('[name="quantity"]')?.value || 1);
      if (!variant || quantity !== 1) throw new Error('Rare items can be reserved one at a time.');
      await restoreHolds();
      const created = await request('/holds', {
        method: 'POST',
        headers: { 'idempotency-key': crypto.randomUUID() },
        body: JSON.stringify({ variantId: variant, quantity, sessionToken: sessionToken() || undefined }),
      });
      activeHolds = [...activeHolds.filter((hold) => hold.id !== created.hold.id), created.hold];
      notifyOtherTabs();
      await cacheProductMetadata(productPath, variant);
      if (created.alreadyHeld) {
        productMessage(form, submitter, 'Your existing reservation is active and is included in secure checkout.');
      } else {
        productMessage(form, submitter, 'This record is reserved for you for 10 minutes and is included in secure checkout.');
      }
      // A Draft Order already owns this inventory. Do not add it to Shopify's
      // ordinary cart, which drops that allocation when another item is added.
      await getCart();
      renderPanels();
      document.querySelector('cart-drawer')?.open(submitter);
      reserved = true;
    } catch (error) {
      if (error.status === 409) {
        unavailable = true;
        const unavailableMessage = 'Sorry, this record was just reserved by another shopper and is now sold out.';
        productMessage(form, submitter, unavailableMessage);
        message(unavailableMessage);
        markSoldOut(submitter);
      } else {
        productMessage(form, submitter, error.message);
        message(error.message);
      }
    } finally {
      if (!unavailable) submitter.disabled = false;
      submitter.removeAttribute('aria-busy');
    }
    return reserved;
  }

  document.addEventListener('submit', async (event) => {
    const form = event.target.closest('form[action*="/cart/add"]');
    if (
      !form
      || !window.location.pathname.includes('/products/')
      || productEligibility !== true
    ) return;
    event.preventDefault();
    // Dawn also listens for this submit event. Stop it here so a tagged item is
    // added only by the reservation flow below, not by both handlers.
    event.stopPropagation();
    const submitter = event.submitter || form.querySelector('[type="submit"]');
    await addReservedItem(form, submitter, productPathFrom(window.location.href));
  }, true);

  const replayingQuickView = new WeakSet();
  function replayToQuickView(button) {
    replayingQuickView.add(button);
    button.click();
    replayingQuickView.delete(button);
  }
  const closeQuickView = () => document.querySelector('.sca-fancybox-close')?.click();

  // Squirai Quick View adds to cart from a jQuery click handler on .sca-qv-cartbtn; its form has no /cart/add action, so no submit reaches the listener above.
  document.addEventListener('click', async (event) => {
    const button = event.target.closest('.sca-qv-cartbtn');
    if (!button || replayingQuickView.has(button)) return;
    const form = button.form || document.querySelector('#sca-qv-add-item-form');
    const detailHref = document.querySelector('#sca-qv-detail')?.getAttribute('href');
    const productPath = detailHref && productPathFrom(detailHref);
    if (!form || !productPath) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const eligible = await productJson(productPath)
      .then((product) => cartContract.productIsEligible(product.tags, eligibleTag))
      .catch(() => false);
    if (!eligible) {
      replayToQuickView(button);
      return;
    }
    if (await addReservedItem(form, button, productPath)) closeQuickView();
  }, true);

  document.addEventListener('change', (event) => {
    if (event.target.closest('form[action*="/cart/add"]')) {
      refreshProductAvailability().catch(() => {});
    }
  });

  document.addEventListener('click', async (event) => {
    const virtualReleaseButton = event.target.closest('[data-on-hold-release]');
    if (virtualReleaseButton) {
      const hold = activeHolds.find((candidate) => candidate.id === virtualReleaseButton.dataset.onHoldRelease);
      if (!hold) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      try {
        await release(hold);
        await getCart();
        renderPanels();
      } catch (error) {
        message(error.message);
      }
      return;
    }
    const removeButton = event.target.closest('cart-remove-button, .cart-items__remove');
    if (!removeButton) return;
    const line = removeButton.closest('.cart-item, .cart-items__table-row');
    const hold = holdForVariant(variantForLine(line));
    if (!hold) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    try {
      await release(hold, line.dataset.cartLineKey || await cartLineKeyForVariant(variantForLine(line)));
      await refreshDrawer();
    } catch (error) {
      message(error.message);
    }
  }, true);

  document.addEventListener('click', (event) => {
    const quantityInput = event.target.closest('quantity-input, quantity-selector');
    if (!quantityInput || !holdForVariant(variantForLine(quantityInput.closest('.cart-item, .cart-items__table-row')))) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);

  document.addEventListener('click', async (event) => {
    const button = event.target.closest('#CartDrawer-Checkout, cart-drawer #checkout, #checkout, .cart__checkout-button, .on-hold-secure-checkout');
    if (!button || !activeHolds.length) return;
    event.preventDefault();
    const hold = activeHolds[0];
    button.disabled = true;
    try {
      const cart = await getCart();
      const result = await request(`/holds/${hold.id}/checkout`, {
        method: 'POST',
        body: JSON.stringify({
          note: cart.note || undefined,
          cartItems: cart.items.map((item) => ({
            variantId: item.variant_id,
            quantity: item.quantity,
            key: item.key,
            properties: item.properties || undefined,
          })),
        }),
      });
      writeStorage(pendingCheckoutKey, hold.id);
      window.location.assign(result.checkoutUrl);
    } catch (error) {
      button.disabled = false;
      message(error.message);
    }
  }, true);

  document.addEventListener('on-hold:cart-drawer-rendered', () => restoreHolds().then(getCart).then(renderPanels).catch(() => message('Reservation status could not be restored.')));
  if (typeof subscribe === 'function' && typeof PUB_SUB_EVENTS !== 'undefined') {
    subscribe(PUB_SUB_EVENTS.cartUpdate, () => {
      restoreHolds().then(getCart).then(renderPanels).catch(() => message('Reservation status could not be restored.'));
    });
  }
  window.addEventListener('pageshow', () => restoreHolds().then(getCart).then(renderPanels).catch((error) => message(error.message || 'Reservation status could not be restored.')));
  window.addEventListener('online', () => restoreHolds().then(getCart).then(renderPanels).catch((error) => message(error.message || 'Reservation status could not be restored.')));
  window.addEventListener('storage', (event) => {
    if (event.key !== sessionKey && event.key !== syncKey) return;
    restoreHolds()
      .then(getCart)
      .then(() => {
        renderPanels();
        return refreshProductAvailability();
      })
      .catch(() => {});
  });
  let renderScheduled = false;
  new MutationObserver((mutations) => {
    // Rendering an app-owned reservation line is itself a DOM mutation. It is
    // not a Shopify cart redraw and must not schedule another cart fetch.
    if (!cartContract.shouldRefreshAfterMutations(mutations)) return;
    if (renderScheduled) return;
    renderScheduled = true;
    requestAnimationFrame(() => {
      renderScheduled = false;
      getCart().then(renderPanels).catch(() => {});
    });
  }).observe(document.body, { childList: true, subtree: true });
  clearInterval(timer);
  timer = setInterval(tick, 1000);
  restoreHolds().then(getCart).then(renderPanels).catch((error) => message(error.message || 'Reservation status could not be restored.'));
  setTimeout(() => refreshProductAvailability().catch(() => {}), 500);
  setInterval(() => refreshProductAvailability().catch(() => {}), 15_000);
})();
