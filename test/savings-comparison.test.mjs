import assert from 'node:assert/strict';
import test from 'node:test';
import { comparePolicyOptions, compareWatchedProduct, parseSavingsComparisons, policyCostWithOneExcess, savingsRefreshLabel, savingsReviewTiming } from '../src/native-ui/savings-comparison.mjs';

const product = { productId: 'example-soda', unit: 'ml', size: 250, count: 4 };
const defaultMarket = { area: 'Fictional North', channel: 'pickup', store: 'Fictional store' };
const deal = (provider, cents, overrides = {}) => ({ ...product, provider, cents, market: defaultMarket, checkedOn: '2026-10-18', expiresOn: '2026-10-22', available: true, ...overrides });
const current = { provider: 'Example Mutual', premiumCents: 120_000, excessCents: 50_000, cover: ['Storm', 'Flood'], exclusions: [], endsOn: '2026-11-05' };
const quote = { provider: 'Example Cover', premiumCents: 98_000, excessCents: 80_000, cover: ['Storm'], exclusions: ['Flood'],
  checkedOn: '2026-10-18', expiresOn: '2026-10-22', startsOn: '2026-11-08' };
const input = { schemaVersion: 1, review: { lastOn: '2026-10-06', everyDays: 14 },
  products: [{ ...product, name: 'Example soda', quantity: 3, usual: deal('Usual shop', 800), offers: [
    deal('Exact pack', 650), deal('Wrong size', 250, { size: 200 }), deal('Out of stock', 550, { available: false }),
    deal('Unverified', 500, { expiresOn: null }), deal('Stale', 500, { checkedOn: '2026-10-13', expiresOn: '2026-10-17' })
  ] }],
  policies: [{ name: 'Fictional policy', renewalOn: '2026-11-06', current, quotes: [quote, { ...quote, startsOn: null, cover: null, exclusions: null }] }]
};

test('prices an exact available pack at the planned quantity and excludes mismatched or stale claims', () => {
  const [item] = parseSavingsComparisons(JSON.stringify(input)).products;
  const [exact, wrong, out, unverified, stale] = compareWatchedProduct(item, '2026-10-20');
  assert.equal(exact.savingCents, 450);
  assert.equal(exact.unitCents, 650);
  assert.equal(wrong.match, false);
  assert.equal(out.savingCents, null);
  assert.equal(unverified.status, 'unverified');
  assert.equal(stale.status, 'expired');
  assert.equal(compareWatchedProduct(item, '2026-10-20', 5)[0].savingCents, 750);
});

test('compares coverage gaps and exclusions and surfaces upcoming renewals and exact-pack deals', () => {
  const comparisons = parseSavingsComparisons(JSON.stringify(input));
  const [option, uncertain] = comparePolicyOptions(comparisons.policies[0], '2026-10-20');
  assert.equal(option.premiumDifference, 22_000);
  assert.equal(option.gapDays, 2);
  assert.deepEqual(option.missingCover, ['Flood']);
  assert.deepEqual(option.newExclusions, ['Flood']);
  assert.equal(uncertain.gapDays, null);
  assert.equal(uncertain.missingCover, null);
  assert.equal(uncertain.newExclusions, null);
  assert.deepEqual(savingsReviewTiming(comparisons, '2026-10-20'), { dueOn: '2026-10-20', due: true, timely: [
    { name: 'Example soda · Exact pack', date: '2026-10-22', target: { kind: 'product', index: 0, offerIndex: 0 } },
    { name: 'Fictional policy renewal', date: '2026-11-06', target: { kind: 'policy', index: 0 } }
  ] });
});

test('adds one recorded excess to the premium and preserves missing or unsafe totals', () => {
  assert.equal(policyCostWithOneExcess(current), 170_000);
  assert.equal(policyCostWithOneExcess(quote), 178_000);
  assert.equal(policyCostWithOneExcess({ ...quote, excessCents: 0 }), 98_000);
  assert.equal(policyCostWithOneExcess({ ...quote, excessCents: null }), null);
  assert.equal(policyCostWithOneExcess({ ...quote, excessCents: Number.MAX_SAFE_INTEGER }), null);
});

test('only surfaces sourced quote deadlines active in the next seven days and on or before renewal', () => {
  const sourced = { ...quote, evidence: 'fictional-quote-record' };
  const comparisons = parseSavingsComparisons(JSON.stringify({ schemaVersion: 1, policies: [
    { name: 'Fictional home', renewalOn: '2026-10-27', current, quotes: [
      quote,
      { ...sourced, expiresOn: '2026-10-27' },
      { ...sourced, checkedOn: '2026-10-21' },
      { ...sourced, expiresOn: '2026-10-19' },
      { ...sourced, expiresOn: null },
      { ...sourced, expiresOn: '2026-10-28' }
    ] },
    { name: 'Fictional car', renewalOn: '2026-11-02', current, quotes: [{ ...sourced, expiresOn: '2026-10-28' }] }
  ] }));
  assert.deepEqual(savingsReviewTiming(comparisons, '2026-10-20').timely.filter(row => row.target.quoteIndex !== undefined), [
    { name: 'Fictional home · Example Cover quote expires', date: '2026-10-27', target: { kind: 'policy', index: 0, quoteIndex: 1 } }
  ]);
});

test('prices only whole qualifying multi-buy groups and respects the verified cap', () => {
  const [item] = input.products;
  const multibuy = { packCount: 2, totalCents: 1300, maxBundles: 2 };
  const offer = deal('Fictional multi-buy', 850, { multibuy });
  const raw = { schemaVersion: 1, products: [{ ...item, offers: [offer] }] };
  const comparison = parseSavingsComparisons(JSON.stringify(raw));
  const price = (quantity, on = '2026-10-20') => compareWatchedProduct(comparison.products[0], on, quantity)[0];
  assert.deepEqual([price(1).eligiblePacks, price(1).totalCents, price(1).savingCents], [0, 850, -50]);
  assert.deepEqual([price(3).eligiblePacks, price(3).totalCents, price(3).savingCents], [2, 2150, 250]);
  assert.deepEqual([price(7).eligiblePacks, price(7).totalCents, price(7).savingCents], [4, 5150, 450]);
  assert.deepEqual([price(7, '2026-10-26').eligiblePacks, price(7, '2026-10-26').totalCents], [0, null]);
  assert.equal(price(1.5).totalCents, null);
  assert.equal(price(4).promotionUnitCents, 650);
  assert.deepEqual(savingsReviewTiming(comparison, '2026-10-20').timely.map(row => row.name), ['Example soda · Fictional multi-buy']);
  assert.throws(() => parseSavingsComparisons(JSON.stringify({ ...raw, products: [{ ...item,
    offers: [{ ...offer, multibuy: { ...multibuy, totalCents: 1800 } }]
  }] })), /multi-buy total must be lower/);
});

test('keeps a retailer price tied to its checked shopping area and channel', () => {
  const area = { area: 'Fictional North', channel: 'pickup' };
  const [item] = input.products;
  const fixture = { schemaVersion: 1, products: [{ ...item, market: area,
    usual: deal('Usual shop', 800, { market: { ...area, store: 'Example North' } }),
    offers: [deal('Local offer', 700, { market: { ...area, area: 'fictional north', store: 'Fictional store' },
      listingUrl: 'https://grocer.example.test/products/example-soda' }),
    deal('Different area', 300, { market: { ...area, area: 'Fictional South', store: 'Example South' } }),
    deal('Different channel', 200, { market: { ...area, channel: 'delivery', store: 'Example online' } }),
    deal('Public price', 100, { market: null })] }] };
  const parsed = parseSavingsComparisons(JSON.stringify(fixture));
  const offers = compareWatchedProduct(parsed.products[0], '2026-10-20');
  assert.deepEqual(offers.map(offer => [offer.provider, offer.savingCents]), [
    ['Local offer', 300], ['Different area', null], ['Different channel', null], ['Public price', null]
  ]);
  assert.equal(offers[0].listingUrl, 'https://grocer.example.test/products/example-soda');
  assert.deepEqual(savingsReviewTiming(parsed, '2026-10-20').timely.map(row => row.name), ['Example soda · Local offer']);
  fixture.products[0].offers[0].listingUrl = 'javascript:alert(0)';
  assert.throws(() => parseSavingsComparisons(JSON.stringify(fixture)), /HTTPS link/);
});

test('keeps unscoped and unavailable baseline prices visible without recommending the saving', () => {
  const [item] = input.products;
  const scenarios = [
    { usual: { ...item.usual, market: null }, offer: deal('Unscoped offer', 400, { market: null }), expectedTotal: null },
    { usual: { ...item.usual, available: false }, offer: deal('Available offer', 400), expectedTotal: 1200 },
    { usual: { ...item.usual, available: null }, offer: deal('Available offer', 400), expectedTotal: 1200 }
  ];
  for (const { usual, offer, expectedTotal } of scenarios) {
    const comparison = parseSavingsComparisons(JSON.stringify({ schemaVersion: 1, products: [{ ...item, usual, offers: [offer] }] }));
    const [price] = compareWatchedProduct(comparison.products[0], '2026-10-20');
    assert.equal(price.cents, 400);
    assert.equal(price.totalCents, expectedTotal);
    assert.equal(price.savingCents, null);
    assert.deepEqual(savingsReviewTiming(comparison, '2026-10-20').timely, []);
  }
});

test('uses the explicitly selected store in a shopping area for savings and upcoming offers', () => {
  const [item] = input.products;
  const fixture = { schemaVersion: 1, products: [{ ...item, market: defaultMarket, offers: [
    deal('Selected store', 650, { market: { ...defaultMarket, store: 'fictional store' } }),
    deal('Nearby store', 400, { market: { ...defaultMarket, store: 'Fictional branch' } })
  ] }] };
  const parsed = parseSavingsComparisons(JSON.stringify(fixture));
  const [selected, nearby] = compareWatchedProduct(parsed.products[0], '2026-10-20');
  assert.deepEqual([selected.marketMatch, selected.totalCents, selected.savingCents], [true, 1950, 450]);
  assert.deepEqual([nearby.marketMatch, nearby.totalCents, nearby.savingCents], [false, null, null]);
  assert.deepEqual(savingsReviewTiming(parsed, '2026-10-20').timely.map(row => row.name), ['Example soda · Selected store']);

  fixture.products[0].usual = deal('Other usual store', 950, { market: { ...defaultMarket, store: 'Fictional branch' } });
  const differentBaseline = parseSavingsComparisons(JSON.stringify(fixture));
  assert.equal(compareWatchedProduct(differentBaseline.products[0], '2026-10-20')[0].savingCents, null);
  assert.deepEqual(savingsReviewTiming(differentBaseline, '2026-10-20').timely, []);
});

test('retains unpriced observations and keeps them out of savings and upcoming offers', () => {
  const [item] = input.products;
  const noPrice = deal('Fictional unavailable shop', null, { available: false, evidence: 'fictional-stock-check' });
  const fixture = { schemaVersion: 1, products: [{ ...item, offers: [noPrice] }] };
  const on = '2026-10-20';
  const comparison = parseSavingsComparisons(JSON.stringify(fixture));
  const [offer] = compareWatchedProduct(comparison.products[0], on);
  assert.equal(offer.available, false);
  assert.equal(offer.evidence, 'fictional-stock-check');
  assert.deepEqual([offer.cents, offer.unitCents, offer.totalCents, offer.savingCents], [null, null, null, null]);
  assert.deepEqual(savingsReviewTiming(comparison, on).timely, []);

  fixture.products[0].usual = { ...item.usual, cents: null };
  fixture.products[0].offers = [deal('Fictional free sample', 0)];
  const [sample] = compareWatchedProduct(parseSavingsComparisons(JSON.stringify(fixture)).products[0], on);
  assert.equal(sample.totalCents, 0);
  assert.equal(sample.savingCents, null);

  fixture.products[0].offers = [{ ...noPrice, multibuy: { packCount: 2, totalCents: 1300, maxBundles: 1 } }];
  assert.throws(() => parseSavingsComparisons(JSON.stringify(fixture)), /requires the regular pack price/);
});

test('keeps an observed order fee separate from item totals and multi-buy savings', () => {
  const [item] = input.products;
  const delivery = { ...defaultMarket, channel: 'delivery' };
  const usual = deal('Fictional usual delivery', 800, { market: delivery, deliveryFeeCents: 600 });
  const offers = [
    deal('Fictional delivery offer', 700, { market: delivery, deliveryFeeCents: 950,
      multibuy: { packCount: 2, totalCents: 1000, maxBundles: 1 } }),
    deal('Fictional included delivery', 800, { market: delivery, deliveryFeeCents: 0 }),
    deal('Fictional unknown delivery', 800, { market: delivery })
  ];
  const fixture = { schemaVersion: 1, products: [{ ...item, market: { area: delivery.area, channel: delivery.channel }, usual, offers }] };
  const [watched] = parseSavingsComparisons(JSON.stringify(fixture)).products;
  const [offer, included, unknown] = compareWatchedProduct(watched, '2026-10-20', 3);
  assert.equal(watched.usual.deliveryFeeCents, 600);
  assert.deepEqual([offer.deliveryFeeCents, offer.totalCents, offer.savingCents, offer.eligiblePacks], [950, 1700, 700, 2]);
  assert.deepEqual([included.deliveryFeeCents, unknown.deliveryFeeCents], [0, null]);
  offers[0].market = defaultMarket;
  assert.throws(() => parseSavingsComparisons(JSON.stringify(fixture)), /delivery fee requires a delivery market/);
});

test('parses a published update with an exact predecessor and supports older comparison records', () => {
  const digest = 'a'.repeat(64);
  const refresh = { replacesSha256: digest, observedOn: '2026-10-18' };
  assert.equal(parseSavingsComparisons(JSON.stringify(input)).refresh, null);
  assert.deepEqual(parseSavingsComparisons(JSON.stringify({ ...input, refresh })).refresh, refresh);
  assert.equal(savingsRefreshLabel(`Fictional update.${digest}.savings-refresh.json`), 'Fictional update');
  assert.throws(() => parseSavingsComparisons(JSON.stringify({ ...input, refresh: { ...refresh, replacesSha256: 'latest' } })),
    /exact previous attachment digest/);
});
