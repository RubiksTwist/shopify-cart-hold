(() => {
  const numericVariantId = (id) => String(id || '').replace(/^gid:\/\/shopify\/ProductVariant\//, '');

  function productIsEligible(tags, eligibleTag) {
    const wanted = String(eligibleTag || '').trim().toLocaleLowerCase();
    return Boolean(wanted) && Array.isArray(tags) && tags.some((tag) => String(tag).trim().toLocaleLowerCase() === wanted);
  }

  function missingHolds(activeHolds, cart) {
    const cartVariantIds = new Set((cart?.items || []).map((item) => String(item.variant_id)));
    return activeHolds.filter((hold) => !cartVariantIds.has(numericVariantId(hold.variantId)));
  }

  function activeHoldsFromResponse(holds, currentTime) {
    return (holds || []).filter((hold) => hold.status === 'active' && Date.parse(hold.expiresAt) > currentTime);
  }

  function shouldRefreshAfterMutations(mutations) {
    return !mutations.every((mutation) => mutation.target.closest?.('.on-hold-virtual-lines, .on-hold-cart-fallback, .on-hold-panel-host, .on-hold-cart-message, #cart-icon-bubble, .totals'));
  }

  function secureCheckoutSummary(activeHolds, cart, metadataByVariant) {
    const reservations = missingHolds(activeHolds, cart);
    const pricesAvailable = reservations.every((hold) => Number.isFinite(Number(metadataByVariant.get(numericVariantId(hold.variantId))?.price)));
    return {
      reservations,
      itemCount: Number(cart?.item_count || 0) + reservations.length,
      pricesAvailable,
      totalPrice: Number(cart?.total_price || 0) + reservations.reduce(
        (total, hold) => total + Number(metadataByVariant.get(numericVariantId(hold.variantId))?.price || 0),
        0,
      ),
    };
  }

  // The new quantity of each cart line a paid order used up, by line key.
  function cartUpdatesAfterOrder(cartItems, ordered) {
    const bought = new Map();
    for (const item of ordered) {
      const variantId = numericVariantId(item.variantId);
      bought.set(variantId, (bought.get(variantId) || 0) + item.quantity);
    }
    const updates = {};
    for (const line of cartItems) {
      const variantId = String(line.variant_id);
      const taken = Math.min(line.quantity, bought.get(variantId) || 0);
      if (!taken) continue;
      bought.set(variantId, bought.get(variantId) - taken);
      updates[line.key] = line.quantity - taken;
    }
    return updates;
  }

  // The theme renders its own "Sold out" when the page loads while another shopper
  // holds the copy, so that text is never the label to restore.
  function showsSoldOut(label, strings) {
    return label === (strings?.soldOut || 'Sold out');
  }

  function availableActionLabel(originalLabel, strings) {
    return originalLabel && !showsSoldOut(originalLabel, strings) ? originalLabel : strings?.addToCart || 'Add to cart';
  }

  window.FusetronCartHold = {
    activeHoldsFromResponse,
    availableActionLabel,
    cartUpdatesAfterOrder,
    missingHolds,
    productIsEligible,
    secureCheckoutSummary,
    shouldRefreshAfterMutations,
    showsSoldOut,
  };
})();
