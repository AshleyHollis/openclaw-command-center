import { parseFinanceDate } from './finance-csv.mjs';

const units = new Map([['g', ['g', 1]], ['kg', ['g', 1000]], ['ml', ['ml', 1]], ['l', ['ml', 1000]], ['each', ['each', 1]]]);
const ingredientKey = name => name.trim().toLowerCase().replace(/\s+/gu, ' ');

function text(value) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('Use a name for each recipe and ingredient.');
  return value.trim();
}

function ingredient(value) {
  const name = text(value?.ingredient);
  const measure = units.get(value.unit);
  if (!measure) throw new TypeError('Use g, kg, ml, l or each for ingredient units.');
  const [unit, factor] = measure;
  if (value.quantity === null) return { name, key: ingredientKey(name), unit, quantity: null };
  const scaled = value.quantity * factor * 1000;
  if (typeof value.quantity !== 'number' || value.quantity < 0 || !Number.isSafeInteger(Math.round(scaled)) || Math.abs(scaled - Math.round(scaled)) > 0.001) {
    throw new TypeError('Ingredient quantities must be nonnegative with supported precision or null.');
  }
  return { name, key: ingredientKey(name), unit, quantity: Math.round(scaled) };
}

const rows = (value, convert) => {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new TypeError('Recipes, pantry and prices must be arrays.');
  return value.map(convert);
};

/** Parse a user-selected Kitchen attachment. Source references remain attached to every entry. */
export function parseCookingSource(content, source) {
  const data = JSON.parse(content);
  if (data?.schemaVersion !== 1) throw new TypeError('Choose a version 1 Cooking and Pantry attachment.');
  const recipes = rows(data.recipes, value => {
    const name = text(value?.name);
    const ingredients = rows(value.ingredients, ingredient);
    if (!ingredients.length) throw new TypeError('A recipe needs at least one ingredient.');
    return { name, ingredients, source };
  });
  const pantry = rows(data.pantry, value => ({ ...ingredient(value), source }));
  const prices = rows(data.prices, value => {
    const pack = ingredient(value);
    parseFinanceDate(value.checkedOn);
    const validThrough = value.validThrough ?? value.checkedOn;
    parseFinanceDate(validThrough);
    if (!pack.quantity || validThrough < value.checkedOn ||
        (value.cents !== null && (!Number.isSafeInteger(value.cents) || value.cents < 0)) || ![true, false, null].includes(value.available)) {
      throw new TypeError('Price checks need a pack size, checked date, cents or null, and true, false or null availability.');
    }
    return { ...pack, checkedOn: value.checkedOn, validThrough, cents: value.cents, available: value.available, source };
  });
  if (!recipes.length && !pantry.length && !prices.length) throw new TypeError('This attachment contains no kitchen records.');
  return { recipes, pantry, prices };
}

export function planGroceries({ meals, pantry, prices, shopOn }) {
  const needs = new Map();
  for (const meal of meals) {
    for (const item of meal.ingredients) {
      const need = needs.get(item.key) ?? { name: item.name, unit: item.unit, quantity: 0, conflict: false };
      if (need.unit !== item.unit) need.conflict = true;
      need.quantity = need.quantity === null || item.quantity === null ? null : need.quantity + item.quantity;
      needs.set(item.key, need);
    }
  }
  const result = [];
  let knownCents = 0;
  for (const [key, need] of needs) {
    const have = pantry.filter(item => item.key === key);
    const matches = have.filter(item => item.unit === need.unit);
    const quantities = new Set(matches.map(item => item.quantity));
    let stock = 'known';
    if (need.conflict || have.length !== matches.length || quantities.size > 1) stock = 'conflict';
    else if (need.quantity === null || !matches.length || matches[0].quantity === null) stock = 'unknown';
    const missing = stock === 'known' ? Math.max(0, need.quantity - matches[0].quantity) : null;
    const remaining = stock === 'known' ? Math.max(0, matches[0].quantity - need.quantity) : null;
    const options = prices.filter(item => item.key === key && item.unit === need.unit);
    const current = options.filter(item => item.checkedOn <= shopOn && item.validThrough >= shopOn);
    const offer = missing > 0 ? current.filter(item => item.available === true && item.cents !== null)
      .map(item => ({ ...item, packs: Math.ceil(missing / item.quantity), total: Math.ceil(missing / item.quantity) * item.cents }))
      .filter(item => Number.isSafeInteger(item.total)).sort((left, right) => left.total - right.total || right.checkedOn.localeCompare(left.checkedOn))[0] : undefined;
    const priceStatus = offer ? 'priced' : current.length && current.every(item => item.available === false) ? 'unavailable'
      : options.length && !current.length ? 'stale' : 'unknown';
    knownCents += offer?.total ?? 0;
    result.push({ key, name: need.name, unit: need.unit, stock, missing, remaining, priceStatus, offer, sources: have.map(item => item.source) });
  }
  return { items: result, knownCents, complete: result.every(item => item.missing === 0 || item.offer) };
}
