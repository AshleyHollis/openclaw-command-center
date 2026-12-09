import assert from 'node:assert/strict';
import test from 'node:test';
import { comparePolicyOptions, compareWatchedProduct, parseSavingsComparisons, savingsReviewTiming } from '../src/native-ui/savings-comparison.mjs';

const product = { productId: 'example-soda', unit: 'ml', size: 250, count: 4 };
const deal = (provider, cents, overrides = {}) => ({ ...product, provider, cents, checkedOn: '2026-10-18', expiresOn: '2026-10-22', available: true, ...overrides });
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
    { name: 'Example soda · Exact pack', date: '2026-10-22' }, { name: 'Fictional policy renewal', date: '2026-11-06' }
  ] });
});
