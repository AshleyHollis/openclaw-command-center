import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { retailerObservationToolFactory } from '../src/open-loops/retailer-observation-tool.mjs';
import { compareWatchedProduct, parseSavingsComparisons, savingsReviewTiming } from '../src/native-ui/savings-comparison.mjs';

const pack = { productId: 'fictional-blue-soda', unit: 'ml', size: 250, count: 4 };
const market = { area: 'Fictional North', store: 'Fictional Market', channel: 'delivery' };
const listingUrl = 'https://grocer.example.test/products/fictional-blue-soda';
const offer = { ...pack, market, listingUrl, provider: 'Fictional Grocer', checkedOn: '2026-10-24',
  expiresOn: '2026-10-25', cents: 800, available: true };
const product = { ...pack, market, name: 'Fictional soda', quantity: 2, usual: { ...offer, expiresOn: '2026-11-01' },
  offers: [offer, { ...offer, market: { ...market, store: 'Fictional South branch' }, cents: 400 }] };
const baseline = { schemaVersion: 1, products: [product],
  review: { lastOn: '2026-10-18', everyDays: 14 }, policies: [{ name: 'Fictional home cover', renewalOn: '2026-11-01',
    current: { provider: 'Fictional Mutual', premiumCents: 98000 }, quotes: [] }] };
const observation = { ...pack, ...market, listingUrl, observedAt: '2026-10-24T15:00:00.000Z', evidence: 'fictional-observation',
  evidenceSha256: '1'.repeat(64), expiresOn: '2026-10-29', available: true, cents: 650, deliveryFeeCents: 700,
  multibuy: { packCount: 2, totalCents: 1000, maxBundles: 1 } };
const digest = text => createHash('sha256').update(text).digest('hex');
const clock = () => new Date('2026-10-24T17:00:00.000Z');
const tool = retailerObservationToolFactory({ now: clock })();
const input = (observed = observation, parent = baseline) => {
  const watchedText = JSON.stringify(parent, null, 2);
  return { observation: observed, watchedText, watchedSha256: digest(watchedText), timeZone: 'Australia/Brisbane' };
};
const run = async request => (await tool.execute('fixture-call', request)).details;

test('prepares deterministic bytes for the exact store, pack and parent comparison', async () => {
  const request = input();
  const result = await run(request);
  assert.deepEqual(await run(request), result);
  assert.equal(result.outcome, 'candidate');
  assert.equal(result.checkedOn, '2026-10-25');
  assert.equal(result.sha256, digest(result.candidateText));
  assert.ok(result.filename.endsWith(`.${request.watchedSha256}.savings-refresh.json`));
  const candidate = JSON.parse(result.candidateText);
  assert.deepEqual(candidate.refresh, { replacesSha256: request.watchedSha256, observedOn: '2026-10-25' });
  assert.deepEqual(candidate.policies, baseline.policies);
  assert.deepEqual(candidate.review, baseline.review);
  assert.deepEqual(candidate.products[0].usual, product.usual);
  assert.deepEqual(candidate.products[0].offers[1], product.offers[1]);
  assert.equal(candidate.products[0].offers[0].evidenceSha256, observation.evidenceSha256);
  const [deal] = compareWatchedProduct(parseSavingsComparisons(result.candidateText).products[0], result.checkedOn);
  assert.deepEqual([deal.savingCents, deal.deliveryFeeCents, deal.eligiblePacks], [600, 700, 2]);
  assert.equal((await run(input(observation, candidate))).outcome, 'observation-already-recorded');
  const late = { ...observation, observedAt: '2026-10-24T14:05:00.000Z', evidenceSha256: '6'.repeat(64) };
  assert.equal((await run(input(late, candidate))).outcome, 'observation-older-than-watch');
});

test('keeps checked listings with unavailable stock or missing prices out of savings', async () => {
  for (const overrides of [{ cents: null, multibuy: null }, { available: false }]) {
    const checked = { ...observation, ...overrides };
    const result = await run(input(checked));
    assert.equal(result.outcome, 'candidate');
    assert.equal(result.sha256, digest(result.candidateText));
    const candidate = JSON.parse(result.candidateText);
    const recorded = candidate.products[0].offers[0];
    assert.equal(recorded.evidenceSha256, checked.evidenceSha256);
    assert.equal(recorded.available, checked.available);
    assert.equal(recorded.cents, checked.cents);
    const comparison = parseSavingsComparisons(result.candidateText);
    const [offer] = compareWatchedProduct(comparison.products[0], result.checkedOn);
    assert.equal(offer.savingCents, null);
    assert.equal(offer.totalCents, null);
    assert.ok(!savingsReviewTiming(comparison, result.checkedOn).timely.some(item => item.target.kind === 'product'));
    assert.equal((await run(input(checked, candidate))).outcome, 'observation-already-recorded');
  }
});

test('withholds candidates for moved, ambiguous, stale and unverified observations', async () => {
  for (const overrides of [{ store: 'Fictional South branch' }, { count: 1 }, { channel: 'pickup' },
    { listingUrl: 'https://grocer.example.test/products/something-else' }]) {
    assert.equal((await run(input({ ...observation, ...overrides }))).outcome, 'watch-scope-unverified');
  }
  const ambiguous = { ...baseline, products: [{ ...product, offers: [offer, offer] }] };
  assert.equal((await run(input(observation, ambiguous))).outcome, 'watch-scope-unverified');
  for (const observedAt of ['2026-10-24T13:59:59.000Z', '2026-10-24T17:00:01.000Z']) {
    assert.equal((await run(input({ ...observation, observedAt }))).outcome, 'observation-outside-current-day');
  }
  assert.equal((await run(input({ ...observation, expiresOn: '2026-10-24' }))).outcome, 'observation-expired');
  const unverified = await run(input({ ...observation, available: null }));
  assert.equal(unverified.outcome, 'price-or-stock-unverified');
  assert.equal(unverified.candidateText, undefined);
  await assert.rejects(run({ ...input(), watchedSha256: '0'.repeat(64) }), { code: 'conflict' });
  await assert.rejects(run(input({ ...observation, cents: -1 })), { code: 'invalid-request' });
});
