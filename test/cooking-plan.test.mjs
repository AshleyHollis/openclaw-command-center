import { compareGroceryOffers } from '../src/native-ui/cooking-offer-comparison.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCookingSource, planGroceries } from '../src/native-ui/cooking-plan.mjs';

const source = { id: 'fictional-kitchen-record', path: 'fictional-kitchen.json' };
const item = (ingredient, quantity, unit = 'g') => ({ ingredient, quantity, unit });
const offer = (ingredient, quantity, cents, available = true, validThrough = '2026-10-22') => ({
  ...item(ingredient, quantity), checkedOn: '2026-10-18', validThrough, cents, available
});

test('combines quantities across meals, uses pantry once, and prices whole available packs', () => {
  const { recipes, pantry, prices } = parseCookingSource(JSON.stringify({ schemaVersion: 1,
    recipes: [{ name: 'Example rice salad', ingredients: [item('Rice', 0.7, 'kg')] }, { name: 'Example soup', ingredients: [item('rice', 100)] }],
    pantry: [item('Rice', 200)],
    prices: [offer('Rice', 500, 300), offer('Rice', 1_000, 520), offer('Rice', 1_000, 150, false)]
  }), source);
  const one = planGroceries({ meals: recipes.slice(0, 1), pantry, prices, shopOn: '2026-10-20' });
  const two = planGroceries({ meals: recipes, pantry, prices, shopOn: '2026-10-20' });
  assert.equal(one.knownCents, 300);
  assert.equal(two.items[0].missing, 600_000);
  assert.equal(two.knownCents, 520);
  assert.equal(two.complete, true);
  assert.equal(two.items[0].offer.source, source);
  assert.equal(two.items[0].remaining, 0);
  const plenty = planGroceries({ meals: recipes, pantry: [{ ...pantry[0], quantity: 1_000_000 }], prices, shopOn: '2026-10-20' });
  assert.equal(plenty.items[0].missing, 0);
  assert.equal(plenty.items[0].remaining, 200_000);
});

test('keeps unknown or conflicting stock and stale or unavailable price checks out of the known subtotal', () => {
  const { recipes, pantry, prices } = parseCookingSource(JSON.stringify({ schemaVersion: 1,
    recipes: [{ name: 'Example soup', ingredients: [item('Rice', 100), item('Oil', 20, 'ml'), item('Potato', 400), item('Herbs', null)] }],
    pantry: [item('Rice', 0), item('Oil', 25, 'ml'), item('Oil', 10, 'ml'), item('Potato', 0), item('Herbs', 25)],
    prices: [offer('Rice', 500, 300, true, '2026-10-19'), offer('Potato', 500, 300, false), offer('Herbs', 50, 200)]
  }), source);
  const result = planGroceries({ meals: recipes, pantry, prices, shopOn: '2026-10-20' });
  assert.equal(result.complete, false);
  assert.equal(result.knownCents, 0);
  assert.deepEqual(result.items.map(item => item.remaining), [0, null, 0, null]);
  assert.deepEqual(result.items.map(({ stock, priceStatus }) => [stock, priceStatus]), [
    ['known', 'stale'], ['conflict', 'unknown'], ['known', 'unavailable'], ['unknown', 'unknown']
  ]);
  assert.throws(() => parseCookingSource('{"schemaVersion":2}', source), /version 1/);
});

test('compares explicitly selected grocery packs at the shopping date and respects multi-buy limits', () => {
  const market = { area: 'Fictional North', store: 'Fictional store', channel: 'pickup' };
  const pack = { productId: 'fictional-rice', size: 125, count: 2, unit: 'g' };
  const offer = { ...pack, checkedOn: '2026-10-18', expiresOn: '2026-10-21', market, available: true, cents: 320 };
  const product = { ...pack, market, usual: { ...offer, cents: 375 }, offers: [
    { ...offer, multibuy: { packCount: 2, totalCents: 500, maxBundles: 1 } },
    { ...offer, cents: 100, market: { ...market, area: 'Other area' } }
  ] };
  const needed = { unit: 'g', missing: 810_000 };
  const result = compareGroceryOffers(needed, product, '2026-10-20');
  assert.equal(result.quantity, 4);
  assert.equal(result.offers.length, 1);
  assert.equal(result.offers[0].totalCents, 1140);
  assert.equal(result.offers[0].savingCents, 360);
  assert.equal(result.offers[0].eligiblePacks, 2);
  assert.deepEqual(compareGroceryOffers(needed, product, '2026-10-22'), { quantity: 4, offers: [] });
  assert.equal(compareGroceryOffers({ ...needed, unit: 'ml' }, product, '2026-10-20'), null);
  assert.equal(compareGroceryOffers({ ...needed, missing: null }, product, '2026-10-20'), null);
});
