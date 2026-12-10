import { parseFinanceDate } from './finance-csv.mjs';

const dayMillis = 86_400_000;
const units = new Set(['ml', 'g', 'each']);
const channels = new Set(['in-store', 'pickup', 'delivery']);
export const maxSavingsComparisonBytes = 256 * 1024;
export const savingsRefreshLabel = name => name.replace(/\.[a-f0-9]{64}\.savings-refresh\.json$/iu, '') || 'Savings Review update';

function text(value) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('Use a label for each product, policy and provider.');
  return value.trim();
}

function integer(value, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new TypeError('Use exact amounts in cents and whole pack counts.');
  return value;
}

function date(value, optional = false) {
  if (optional && value == null) return null;
  parseFinanceDate(value);
  return value;
}

function entries(value, normalize) {
  if (!Array.isArray(value)) throw new TypeError('Use an array for the listed comparisons.');
  return value.map(normalize);
}

function pack(input) {
  if (!units.has(input.unit)) throw new TypeError('Use ml, g or each to describe a pack.');
  return { productId: text(input.productId), unit: input.unit, size: integer(input.size, 1), count: integer(input.count, 1) };
}

function check(input) {
  const checkedOn = date(input.checkedOn);
  const expiresOn = date(input.expiresOn, true);
  if (expiresOn && expiresOn < checkedOn) throw new TypeError('Expiry cannot precede the checked date.');
  return { checkedOn, expiresOn, evidence: input.evidence == null ? null : text(input.evidence) };
}

function market(input, requiresStore = false) {
  if (input == null) return null;
  if (typeof input !== 'object' || Array.isArray(input) || !channels.has(input.channel) ||
      Object.keys(input).some(key => !['area', 'channel', 'store'].includes(key))) {
    throw new TypeError('Use a shopping area and fulfilment channel for local prices.');
  }
  const store = requiresStore || Object.hasOwn(input, 'store') ? { store: text(input.store) } : {};
  return { area: text(input.area), channel: input.channel, ...store };
}

function listingUrl(input) {
  if (input == null) return null;
  if (typeof input !== 'string' || input.length > 2048) throw new TypeError('Use an HTTPS link to the listing.');
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.username || url.password) throw new TypeError('Use an HTTPS link to the listing.');
  return url.href;
}

function multibuy(input, cents) {
  if (input == null) return null;
  if (cents === null) throw new TypeError('A multi-buy requires the regular pack price.');
  const packCount = integer(input.packCount, 2);
  const totalCents = integer(input.totalCents);
  const maxBundles = input.maxBundles === null ? null : integer(input.maxBundles, 1);
  if (totalCents / packCount >= cents) throw new TypeError('The multi-buy total must be lower than the regular price for those packs.');
  return { packCount, totalCents, maxBundles };
}

function deal(input, allowMultibuy = false) {
  if (![true, false, null].includes(input.available)) throw new TypeError('Availability must be true, false or null.');
  const cents = input.cents === null ? null : integer(input.cents);
  const offerMarket = market(input.market, true);
  const deliveryFeeCents = input.deliveryFeeCents == null ? null : integer(input.deliveryFeeCents);
  if (deliveryFeeCents !== null && offerMarket?.channel !== 'delivery') {
    throw new TypeError('A delivery fee requires a delivery market.');
  }
  return { ...pack(input), ...check(input), provider: text(input.provider), cents, available: input.available,
    market: offerMarket, deliveryFeeCents, listingUrl: listingUrl(input.listingUrl), multibuy: allowMultibuy ? multibuy(input.multibuy, cents) : null };
}

function policy(input) {
  const startsOn = date(input.startsOn, true);
  const endsOn = date(input.endsOn, true);
  if (startsOn && endsOn && endsOn < startsOn) throw new TypeError('Policy end cannot precede its start.');
  return { provider: text(input.provider), premiumCents: integer(input.premiumCents), excessCents: input.excessCents == null ? null : integer(input.excessCents),
    cover: input.cover == null ? null : entries(input.cover, text), exclusions: input.exclusions == null ? null : entries(input.exclusions, text), startsOn, endsOn };
}

function refreshEvidence(input) {
  if (input == null) return null;
  if (typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 2 ||
      typeof input.replacesSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(input.replacesSha256)) {
    throw new TypeError('A Savings Review update requires the exact previous attachment digest and an observation date.');
  }
  return { replacesSha256: input.replacesSha256, observedOn: date(input.observedOn) };
}

export function parseSavingsComparisons(raw) {
  const input = JSON.parse(raw);
  if (input?.schemaVersion !== 1) throw new TypeError('Choose a version 1 savings comparison attachment.');
  const products = entries(input.products ?? [], item => ({ ...pack(item), name: text(item.name), quantity: integer(item.quantity, 1), market: market(item.market),
    usual: deal(item.usual), offers: entries(item.offers, offer => deal(offer, true)) }));
  const policies = entries(input.policies ?? [], item => ({ name: text(item.name), renewalOn: date(item.renewalOn),
    current: { ...policy(item.current), evidence: item.current.evidence == null ? null : text(item.current.evidence) },
    quotes: entries(item.quotes, quote => ({ ...policy(quote), ...check(quote) })) }));
  if (!products.length && !policies.length) throw new TypeError('Add a watched product or policy to the savings comparison.');
  const nextReview = input.review == null ? null
    : new Date(parseFinanceDate(input.review.lastOn).getTime() + integer(input.review.everyDays, 1) * dayMillis);
  const dueOn = nextReview?.toISOString().slice(0, 10) ?? null;
  return { products, policies, dueOn, refresh: refreshEvidence(input.refresh) };
}

function timing(offer, on) {
  if (offer.checkedOn > on) return 'future';
  if (!offer.expiresOn && offer.checkedOn !== on) return 'unverified';
  if (offer.expiresOn && offer.expiresOn < on) return 'expired';
  return 'current';
}

function samePack(item, offer) {
  return offer.productId === item.productId && offer.unit === item.unit && offer.size === item.size && offer.count === item.count;
}

function sameMarket(left, right, selectedStore) {
  if (!left || !right) return false;
  return left.channel === right.channel && left.area.toLowerCase() === right.area.toLowerCase() &&
    (!selectedStore || right.store?.toLowerCase() === selectedStore.toLowerCase());
}

export function retailerCollectionTargets(data) {
  const options = new Map();
  for (const product of data?.products ?? []) {
    const market = product.market;
    if (!market?.store) continue;
    const { productId, unit, size, count } = product;
    const { area, store, channel } = market;
    for (const offer of product.offers) {
      if (!offer.listingUrl || !samePack(product, offer) || !sameMarket(market, offer.market, store)) continue;
      const target = { productId, unit, size, count, listingUrl: offer.listingUrl, area, store, channel };
      const key = JSON.stringify(Object.values(target));
      options.set(key, options.has(key) ? null : { target, name: product.name });
    }
  }
  return [...options.values()].filter(Boolean);
}

export function compareWatchedProduct(item, on, quantity = item.quantity) {
  const expectedMarket = item.market ?? item.usual.market ?? null;
  const selectedStore = item.market?.store;
  const baseline = item.usual.cents !== null && samePack(item, item.usual) && sameMarket(expectedMarket, item.usual.market, selectedStore) &&
    timing(item.usual, on) === 'current' && item.usual.available === true;
  return item.offers.map((offer, offerIndex) => {
    const match = samePack(item, offer);
    const marketMatch = sameMarket(expectedMarket, offer.market, selectedStore);
    const status = timing(offer, on);
    const valid = match && marketMatch && status === 'current' && offer.available === true && offer.cents !== null;
    const planned = Number.isSafeInteger(quantity) && quantity > 0;
    const promotion = offer.multibuy;
    const bundles = valid && planned && promotion
      ? Math.min(Math.floor(quantity / promotion.packCount), promotion.maxBundles ?? Infinity) : 0;
    const eligiblePacks = promotion ? bundles * promotion.packCount : 0;
    const unitFactor = (offer.unit === 'each' ? 1 : 1000) / offer.size / offer.count;
    const totalCents = valid && planned ? (quantity - eligiblePacks) * offer.cents + bundles * (promotion?.totalCents ?? 0) : null;
    const usualTotal = item.usual.cents * quantity;
    const savingCents = baseline && Number.isSafeInteger(usualTotal) && Number.isSafeInteger(totalCents) ? usualTotal - totalCents : null;
    return { ...offer, offerIndex, match, marketMatch, status, savingCents: Number.isSafeInteger(savingCents) ? savingCents : null,
      totalCents: Number.isSafeInteger(totalCents) ? totalCents : null, eligiblePacks,
      unitCents: offer.cents === null ? null : offer.cents * unitFactor,
      promotionUnitCents: promotion ? promotion.totalCents * unitFactor / promotion.packCount : null };
  }).sort((left, right) => (right.savingCents ?? -Infinity) - (left.savingCents ?? -Infinity));
}

export function policyCostWithOneExcess({ premiumCents, excessCents }) {
  const total = excessCents === null ? null : premiumCents + excessCents;
  return Number.isSafeInteger(total) ? total : null;
}

export function comparePolicyOptions(item, on) {
  return item.quotes.map(quote => {
    const end = item.current.endsOn;
    const start = quote.startsOn;
    const gapDays = end && start ? Math.max(0, (parseFinanceDate(start) - parseFinanceDate(end)) / dayMillis - 1) : null;
    const missingCover = item.current.cover && quote.cover ? item.current.cover.filter(term => !quote.cover.includes(term)) : null;
    const newExclusions = item.current.exclusions && quote.exclusions ? quote.exclusions.filter(term => !item.current.exclusions.includes(term)) : null;
    return { ...quote, status: timing(quote, on), premiumDifference: item.current.premiumCents - quote.premiumCents, gapDays, missingCover, newExclusions };
  });
}

export function savingsReviewTiming({ dueOn, products, policies }, on) {
  const today = parseFinanceDate(on);
  const soon = (value, days) => value && value >= on && parseFinanceDate(value) - today <= days * dayMillis;
  const offers = products.flatMap((item, index) => compareWatchedProduct(item, on)
    .filter(offer => offer.savingCents > 0 && soon(offer.expiresOn, 7)).map(offer => ({
      name: `${item.name} · ${offer.provider}`, date: offer.expiresOn,
      target: { kind: 'product', index, offerIndex: offer.offerIndex }
    })));
  const renewals = policies.flatMap((policy, index) => soon(policy.renewalOn, 30)
    ? [{ name: `${policy.name} renewal`, date: policy.renewalOn, target: { kind: 'policy', index } }] : []);
  const quoteDeadlines = policies.flatMap((policy, index) => policy.quotes.flatMap((quote, quoteIndex) => {
    if (!quote.evidence || !soon(quote.expiresOn, 7) || quote.expiresOn > policy.renewalOn || timing(quote, on) !== 'current') return [];
    return [{ name: `${policy.name} · ${quote.provider} quote expires`, date: quote.expiresOn, target: { kind: 'policy', index, quoteIndex } }];
  }));
  return { dueOn, due: Boolean(dueOn && dueOn <= on), timely: [...offers, ...renewals, ...quoteDeadlines].sort((left, right) => left.date.localeCompare(right.date)) };
}

export function savedSavingsReviewDue(cadence) {
  if (!cadence) return null;
  if (!cadence.reviewedOn) return cadence.anchorOn;
  return new Date(parseFinanceDate(cadence.reviewedOn).getTime() + cadence.everyDays * dayMillis).toISOString().slice(0, 10);
}
