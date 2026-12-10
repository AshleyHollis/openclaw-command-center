import { mountLinkedTopicView } from './linked-topic-view.mjs';
import { createTopicKnowledgeReader, knowledgeRecordUrl, parseKnowledgeSelection, readVerifiedKnowledgeText, requireSelectionScope, sameKnowledgeScope } from './topic-knowledge.mjs';
import { parseCookingSource, planGroceries } from './cooking-plan.mjs';
import { mountCookingOfferComparison } from './cooking-offer-comparison.mjs';
import { mountShoppingPlanControls } from './shopping-plan-controls.mjs';

export function mountLinkedCookingTopicPage(container, context) {
  return mountLinkedTopicView(container, context, { label: 'Cooking and Pantry', mount: mountCookingTopicPage });
}

function mountCookingTopicPage(container, context, { topicName, topicRevision, returnToTopic }) {
  const doc = container.ownerDocument;
  const url = doc.defaultView.location.href;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([lifetime.signal, context.signal]);
  const { host } = context;
  const reader = createTopicKnowledgeReader(host, signal);
  const selected = new Map();
  const meals = [];
  let knowledgeScope;
  let candidates = [];
  let requestVersion = 0;
  const money = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' });
  const amount = new Intl.NumberFormat('en-AU', { maximumFractionDigits: 3 });
  const node = (tag, text) => {
    const element = doc.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const listen = (element, event, action) => element.addEventListener(event, action, { signal });
  const button = (text, action) => {
    const control = node('button', text);
    control.type = 'button';
    control.onclick = action;
    return control;
  };
  const option = (value, text) => {
    const entry = node('option', text);
    entry.value = value;
    return entry;
  };
  const field = (name, input) => {
    const label = node('label', name);
    input.setAttribute('aria-label', name);
    label.append(input);
    return label;
  };
  const record = node('input');
  const files = node('select');
  const shop = node('input');
  shop.type = 'date';
  const now = new Date();
  shop.value = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  const shopping = Number.isSafeInteger(topicRevision) ? mountShoppingPlanControls(doc, {
    host, signal, topicId: context.props.topicId, topicName, topicRevision, today: shop.value, selectedPlan: context.props.shoppingPlanId
  }) : null;
  const offerComparison = mountCookingOfferComparison(doc, { host, signal });
  const sources = node('ul');
  const mealList = node('div');
  const inventory = node('details');
  const inventorySearch = node('input');
  inventorySearch.type = 'search';
  const inventoryList = node('ul');
  const inventoryEmpty = node('p', 'No pantry items match this search.');
  inventoryEmpty.setAttribute('role', 'status');
  inventory.append(node('summary', 'Pantry stock'), field('Search pantry stock', inventorySearch), inventoryList, inventoryEmpty);
  const choices = node('ul');
  choices.className = 'cc-cooking-recipes';
  const recipeSearch = node('input');
  recipeSearch.type = 'search';
  const recipeSearchField = field('Search recipes by name or ingredient', recipeSearch);
  const readiness = node('select');
  const readinessLabels = { ready: 'Ready to cook', groceries: 'Needs groceries', check: 'Check pantry quantities' };
  readiness.append(option('', 'All recipes'), ...Object.entries(readinessLabels).map(([value, label]) => option(value, label)));
  const readinessPicker = field('Recipe availability', readiness);
  const pantryContext = node('p', 'Recipe availability uses the pantry stock left after the meals in this plan.');
  const noRecipes = node('p');
  noRecipes.setAttribute('role', 'status');
  const summary = node('p');
  summary.setAttribute('role', 'status');
  const status = node('p');
  status.setAttribute('role', 'status');
  const report = node('ul');
  const getEntries = name => [...selected.values()].flatMap(source => source[name]);
  const attachmentKey = locator => JSON.stringify([locator.id, locator.path]);
  const formatQuantity = (quantity, unit) => amount.format(quantity / 1000) + ' ' + unit;
  const sourceLink = (locator, label) => {
    const link = node('a', label);
    link.href = knowledgeRecordUrl(url, knowledgeScope, locator.id);
    link.target = '_blank';
    link.rel = 'noopener';
    return link;
  };

  function filterInventory() {
    const query = inventorySearch.value.trim().toLowerCase();
    let hasMatch = false;
    for (const row of inventoryList.children) {
      row.hidden = !row.dataset.ingredient.includes(query);
      if (!row.hidden) hasMatch = true;
    }
    inventoryEmpty.hidden = hasMatch || inventory.hidden;
  }

  function renderInventory(pantry, stockLeft) {
    const entries = new Map();
    for (const item of pantry) {
      if (!entries.has(item.key)) entries.set(item.key, []);
      entries.get(item.key).push(item);
    }
    inventory.hidden = !entries.size;
    if (inventory.hidden) {
      inventory.open = false;
      inventorySearch.value = '';
    }
    inventoryList.replaceChildren(...[...entries.values()].sort(([a], [b]) => a.name.localeCompare(b.name)).map(items => {
      const [first] = items;
      const row = node('li');
      row.dataset.ingredient = first.key;
      row.append(node('strong', first.name));
      const readings = new Set(items.map(item => JSON.stringify([item.quantity, item.unit])));
      if (readings.size > 1) row.append(node('p', 'Selected sources disagree about this stock.'));
      if (stockLeft.has(first.key)) {
        const remaining = stockLeft.get(first.key);
        row.append(node('p', remaining === null ? 'Stock after planned meals is unknown'
          : 'Left after planned meals: ' + formatQuantity(remaining, first.unit)));
      }
      const observations = node('ul');
      const distinct = new Map(items.map(item =>
        [JSON.stringify([attachmentKey(item.source), item.quantity, item.unit]), item]));
      for (const { quantity, unit, source } of distinct.values()) {
        const reading = node('li');
        reading.append(quantity === null ? 'Quantity unknown' : 'On hand: ' + formatQuantity(quantity, unit),
          ' ', sourceLink(source, 'Open ' + source.name));
        observations.append(reading);
      }
      row.append(observations);
      return row;
    }));
    filterInventory();
  }

  function filterRecipes() {
    const query = recipeSearch.value.trim().toLowerCase();
    let hasMatch = false;
    for (const row of choices.children) {
      row.hidden = (readiness.value !== '' && row.dataset.availability !== readiness.value) ||
        !row.dataset.recipeSearch.includes(query);
      if (!row.hidden) hasMatch = true;
    }
    noRecipes.hidden = hasMatch || recipeSearchField.hidden;
    noRecipes.textContent = noRecipes.hidden ? '' : query
      ? 'No recipes match this search and availability.' : 'No recipes match this availability.';
  }

  function renderGroceries() {
    const recipes = getEntries('recipes');
    const pantry = getEntries('pantry');
    const prices = getEntries('prices');
    const selectedMeals = meals.map(id => recipes.find(recipe => recipe.id === id)).filter(Boolean);
    const list = planGroceries({ meals: selectedMeals, pantry, prices, shopOn: shop.value });
    offerComparison.update(list.items, shop.value, knowledgeScope);
    const stockLeft = new Map(list.items.map(item => [item.key, item.remaining]));
    renderInventory(pantry, stockLeft);
    const remainingPantry = pantry.map(item => stockLeft.has(item.key) ? { ...item, quantity: stockLeft.get(item.key) } : item);
    const recipeRows = recipes.map(recipe => {
      const result = planGroceries({ meals: [recipe], pantry: remainingPantry, prices: [], shopOn: shop.value });
      const availability = result.items.some(item => item.missing === null) ? 'check'
        : result.items.some(item => item.missing > 0) ? 'groceries' : 'ready';
      const item = node('li');
      item.dataset.availability = availability;
      item.dataset.recipeSearch = [recipe.name, ...recipe.ingredients.map(ingredient => ingredient.name)].join('\n').toLowerCase();
      const label = node('span');
      label.append(sourceLink(recipe.source, recipe.name), ` · ${readinessLabels[availability]}`);
      const add = button('Add to meal plan', () => appendMeal(recipe.id));
      add.setAttribute('aria-label', `Add to meal plan (${recipe.name})`);
      item.append(label, add);
      return item;
    });
    recipeSearchField.hidden = readinessPicker.hidden = recipes.length === 0;
    if (!recipes.length) recipeSearch.value = '';
    pantryContext.hidden = selectedMeals.length === 0;
    choices.replaceChildren(...recipeRows);
    filterRecipes();
    if (!selectedMeals.length) {
      summary.textContent = recipes.length ? 'Add a meal to plan your shop.' : 'Load a recipe attachment to start planning.';
      report.replaceChildren();
      shopping?.update();
      return;
    }
    shopping?.update(shop.value, list);
    const pending = list.items.filter(item => item.missing !== 0 && !item.offer).length;
    summary.textContent = list.complete ? `Estimated shop total ${money.format(list.knownCents / 100)}`
      : `Priced groceries ${money.format(list.knownCents / 100)} · ${pending} ${pending === 1 ? 'item needs' : 'items need'} checking`;
    report.replaceChildren(...list.items.map(item => {
      const line = node('li');
      line.append(node('strong', item.name), ' · ');
      if (item.missing === null) line.append(item.stock === 'conflict' ? 'Conflicting quantities or units' : 'Quantity or pantry stock unknown');
      else if (item.missing === 0) line.append('In pantry');
      else {
        line.append(`Need ${amount.format(item.missing / 1000)} ${item.unit}`);
        if (item.offer) {
          line.append(` · ${item.offer.packs} ${item.offer.packs === 1 ? 'pack' : 'packs'} · ${money.format(item.offer.total / 100)} · `,
            sourceLink(item.offer.source, `Price checked ${item.offer.checkedOn}`));
        } else line.append(` · ${ { unavailable: 'Unavailable at checked sources', stale: 'Price check is out of date for this shop', unknown: 'Price or availability unknown' }[item.priceStatus]}`);
      }
      if (item.stock === 'conflict') {
        for (const locator of new Map(item.sources.map(source => [attachmentKey(source), source])).values()) line.append(' · ', sourceLink(locator, locator.name));
      }
      return line;
    }));
  }

  function renderMeals() {
    const recipes = getEntries('recipes');
    const options = new Set(recipes.map(recipe => recipe.id));
    addMeal.disabled = !recipes.length;
    mealList.replaceChildren(...meals.map((recipeId, index) => {
      const select = node('select');
      select.replaceChildren(option('', 'Choose a recipe'), ...recipes.map(recipe => option(recipe.id, recipe.name)));
      select.value = options.has(recipeId) ? recipeId : '';
      select.onchange = () => { meals[index] = select.value; renderGroceries(); };
      const row = node('div');
      row.append(field(`Meal ${index + 1}`, select), button(`Remove meal ${index + 1}`, () => {
        meals.splice(index, 1);
        renderMeals();
        addMeal.focus();
      }));
      return row;
    }));
    renderGroceries();
  }

  function renderSources() {
    sources.replaceChildren(...[...selected].map(([key, { locator }]) => {
      const item = node('li');
      item.append(sourceLink(locator, locator.name), ' ', button(`Remove ${locator.name}`, () => {
        selected.delete(key);
        renderSources();
        record.focus();
      }));
      return item;
    }));
    renderMeals();
  }

  function clearCandidates() {
    requestVersion += 1;
    candidates = [];
    files.replaceChildren();
    load.disabled = true;
  }

  function clearSources() {
    selected.clear();
    meals.length = 0;
    renderSources();
  }

  async function run(action) {
    const version = ++requestVersion;
    find.disabled = load.disabled = true;
    status.textContent = '';
    try { await action(() => !signal.aborted && version === requestVersion); }
    catch (error) { if (!signal.aborted && version === requestVersion) status.textContent = host.redact(error.message); }
    finally {
      if (!signal.aborted) {
        find.disabled = false;
        load.disabled = candidates.length === 0;
      }
    }
  }

  const find = button('Find kitchen attachments', () => {
    clearCandidates();
    void run(async current => {
      const selection = parseKnowledgeSelection(record.value, url);
      const scope = await reader.scope();
      requireSelectionScope(selection, scope);
      if (!current()) return;
      if (knowledgeScope && !sameKnowledgeScope(knowledgeScope, scope)) clearSources();
      knowledgeScope = scope;
      const attachments = await reader.attachments(selection.id, '.json');
      if (!current()) return;
      candidates = attachments;
      files.replaceChildren(...attachments.map((file, index) => option(String(index), file.name)));
      status.textContent = attachments.length ? 'Select a verified kitchen attachment.' : 'This record has no verified JSON attachment.';
    });
  });
  const load = button('Load selected attachment', () => void run(async current => {
    const locator = candidates[Number(files.value)];
    const before = await reader.scope();
    if (!current()) return;
    if (!sameKnowledgeScope(knowledgeScope, before)) {
      clearSources();
      candidates = [];
      files.replaceChildren();
      throw new Error('The Knowledge store changed. Select the source again.');
    }
    const content = await readVerifiedKnowledgeText({ locator, readAttachment: reader.attachment, signal });
    const after = await reader.scope();
    if (!current()) return;
    if (!sameKnowledgeScope(before, after)) {
      clearSources();
      candidates = [];
      files.replaceChildren();
      throw new Error('The Knowledge store changed. Select the source again.');
    }
    const parsed = parseCookingSource(content, locator);
    const key = attachmentKey(locator);
    const recipes = parsed.recipes.map((recipe, index) => ({ ...recipe, id: JSON.stringify([locator.sha256, key, index]) }));
    selected.set(key, { ...parsed, recipes, locator });
    renderSources();
    status.textContent = `Loaded ${locator.name}.`;
  }));
  load.disabled = true;
  function appendMeal(id) {
    meals.push(id);
    renderMeals();
    mealList.lastElementChild?.querySelector('select')?.focus();
  }
  const addMeal = button('Add meal', () => appendMeal(getEntries('recipes')[0].id));
  listen(record, 'input', clearCandidates);
  listen(files, 'change', () => { requestVersion += 1; });
  listen(shop, 'change', renderGroceries);
  listen(readiness, 'change', filterRecipes);
  listen(recipeSearch, 'input', filterRecipes);
  listen(inventorySearch, 'input', filterInventory);
  const unsubscribe = host.subscribe(() => {
    if (host.connection.connected && host.connection.canRead) return;
    clearCandidates();
    clearSources();
    status.textContent = 'Connect with read access to open the selected Knowledge source.';
  });

  const page = node('section');
  page.className = 'cc-cooking';
  const styles = node('link');
  styles.rel = 'stylesheet';
  styles.href = new URL('./cooking.css', import.meta.url).href;
  page.append(styles, button('Back to Topic', returnToTopic), node('h1', `Cooking and Pantry · ${topicName}`), node('h2', 'Kitchen sources'),
    field('Knowledge record ID or link', record), find, field('Verified kitchen attachment', files), load, status, sources,
    node('h2', 'Recipes and pantry'), recipeSearchField, readinessPicker, pantryContext, choices, noRecipes, inventory,
    node('h2', 'Meal plan'), mealList, addMeal, node('h2', 'Grocery list'), field('Shopping date', shop), summary, report, offerComparison.panel);
  if (shopping) page.append(shopping.area);
  container.replaceChildren(page);
  renderMeals();
  return { dispose() { lifetime.abort(); unsubscribe(); page.remove(); } };
}
