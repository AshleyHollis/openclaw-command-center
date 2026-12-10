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
