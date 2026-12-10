import { formatFinanceMoney as money } from './finance-dashboard.mjs';
import { compareWatchedProduct, maxSavingsComparisonBytes, parseSavingsComparisons } from './savings-comparison.mjs';
import { mountTopicAttachmentPicker } from './topic-attachment-picker.mjs';
import { knowledgeRecordUrl, sameKnowledgeScope } from './topic-knowledge.mjs';

export function compareGroceryOffers(item, product, shopOn) {
  const unitsPerPack = product.size * product.count * 1000;
  if (!shopOn || !Number.isSafeInteger(item.missing) || item.missing <= 0 || item.unit !== product.unit ||
      !Number.isSafeInteger(unitsPerPack) || unitsPerPack <= 0) return null;
  const quantity = Math.ceil(item.missing / unitsPerPack);
  const offers = compareWatchedProduct(product, shopOn, quantity).filter(offer => offer.totalCents !== null)
    .sort((first, second) => first.totalCents - second.totalCents);
  return { quantity, offers };
}

export function mountCookingOfferComparison(doc, { host, signal }) {
  const node = (tag, text) => {
    const element = doc.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const option = (key, label) => {
    const entry = node('option', label);
    entry.value = key;
    return entry;
  };
  const field = (label, input) => {
    const element = node('label', label);
    input.setAttribute('aria-label', label);
    element.append(input);
    return element;
  };
  const panel = node('details');
  panel.className = 'cc-cooking-offer-comparison';
  panel.hidden = true;
  const ingredient = node('select');
  const product = node('select');
  const fields = node('div');
  fields.hidden = true;
  const status = node('p');
  status.setAttribute('role', 'status');
  const offers = node('ul');
  fields.append(field('Missing ingredient', ingredient), field('Savings Review product', product), status, offers);
  let selection;
  let items = new Map();
  let shopOn;
  let kitchenScope;

  function render() {
    const show = Boolean(selection && items.size);
    fields.hidden = !show;
    offers.replaceChildren();
    status.textContent = '';
    if (!show) return;
    if (!sameKnowledgeScope(selection.scope, kitchenScope)) {
      status.textContent = 'Choose a comparison from the same Knowledge store as the meal plan.';
      return;
    }
    const needed = items.get(ingredient.value);
    const watched = product.value ? selection.products[Number(product.value)] : undefined;
    if (!needed || !watched) return;
    const comparison = compareGroceryOffers(needed, watched, shopOn);
    if (!comparison) {
      status.textContent = 'Choose a product with the ingredient unit and enter a shopping date.';
      return;
    }
    const { quantity, offers: matches } = comparison;
    if (!matches.length) {
      status.textContent = watched.market?.store ? 'No verified offer for these packs at the selected store on the shopping date.'
        : 'No verified offer for these packs on the shopping date in the selected area and channel.';
      return;
    }
    status.textContent = 'Compare ' + quantity + (quantity === 1 ? ' pack' : ' packs') + ' for the missing amount on ' + shopOn + '.';
    for (const offer of matches) {
      const result = node('li');
      const delivery = offer.market.channel === 'delivery';
      result.append(node('strong', offer.provider),
        node('p', money(offer.totalCents) + (delivery ? ' item total for ' : ' for ') + quantity + (quantity === 1 ? ' pack' : ' packs')),
        node('p', [offer.market.store, offer.market.area, offer.market.channel].join(' · ')),
        node('p', 'Checked ' + offer.checkedOn + (offer.expiresOn ? ' · Expires ' + offer.expiresOn : '')));
      if (delivery) result.append(node('p', offer.deliveryFeeCents === null ? 'Delivery fee unverified' : `Delivery fee ${money(offer.deliveryFeeCents)} per order`));
      if (offer.eligiblePacks) result.append(node('p', 'Multi-buy applies to ' + offer.eligiblePacks + ' of ' + quantity + ' packs.'));
      if (offer.savingCents > 0) result.append(node('p', money(offer.savingCents) + ' below the usual price'));
      else if (offer.savingCents < 0) result.append(node('p', money(-offer.savingCents) + ' above the usual price'));
      else if (offer.savingCents === null) result.append(node('p', 'Comparable usual price unavailable.'));
      const source = node('a', 'Open offer evidence');
      source.href = knowledgeRecordUrl(doc.defaultView.location.href, selection.scope, offer.evidence ?? selection.locator.id);
      source.target = '_blank';
      source.rel = 'noopener';
      result.append(source);
      offers.append(result);
    }
  }

  const picker = mountTopicAttachmentPicker(doc, {
    host, signal, kind: 'savings', recordLabel: 'Knowledge record for grocery offers',
    maxBytes: maxSavingsComparisonBytes, clearOnSelectionChange: true,
    onLoad({ text, locator, scope }) {
      const { products } = parseSavingsComparisons(text);
      if (!products.length) throw new Error('Choose a Savings Review attachment with at least one product.');
      selection = { products, locator, scope };
      product.replaceChildren(option('', 'Choose a product'), ...products.map((item, index) =>
        option(String(index), item.name + ' · ' + item.count + ' × ' + item.size + ' ' + item.unit)));
      render();
    },
    onClear() { selection = undefined; render(); }
  });
  ingredient.addEventListener('change', render, { signal });
  product.addEventListener('change', render, { signal });
  panel.append(node('summary', 'Compare Savings Review offers'), picker, fields);
  return {
    panel,
    update(list, date, scope) {
      shopOn = date;
      kitchenScope = scope;
      items = new Map(list.filter(item => item.missing > 0).map(item => [item.key, item]));
      const previous = ingredient.value;
      ingredient.replaceChildren(option('', 'Choose a missing ingredient'), ...[...items.values()].map(item => option(item.key, item.name)));
      if (items.has(previous)) ingredient.value = previous;
      panel.hidden = !items.size;
      render();
    }
  };
}
