const dollars = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD', maximumFractionDigits: 2 });
export const formatFinanceMoney = cents => dollars.format(cents / 100);
const money = formatFinanceMoney;

/** Mount a Finance view from an already authorized report. Scenario controls are local. */
export function mountFinanceDashboard(container, report, { openSource, embedded = false, cancellations = new Map(), onCancellationChange,
  openProjection, openSubscriptionImpact, previewSpendingReduction }) {
  const document = container.ownerDocument;
  const events = new AbortController();
  const listen = (node, type, callback) => node.addEventListener(type, callback, { signal: events.signal });
  const element = (tag, text) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const page = element('div');
  page.className = 'cc-finance';
  const heading = element('h1', 'Finances');
  const coverage = element('p', report.coverage);
  const grid = element('div');
  grid.className = 'cc-finance-grid';

  const spending = element('section');
  const spendingHeading = element('h2', 'Spending changes');
  const comparedPeriods = report.spending.comparedPeriods ?? report.spending.periods;
  const lastMonthOnly = comparedPeriods?.length === 2;
  const baselineLabel = lastMonthOnly ? 'last month' : 'three-month average';
  const comparisonDay = Number(report.spending.periods?.[0]?.through.slice(-2));
  const comparisonRange = lastMonthOnly ? 'last month' : 'in the previous three months';
  const comparisonDescription = comparisonDay ? `Days 1–${comparisonDay}, compared with the same days ${comparisonRange}.` : `Compared with the same days ${comparisonRange}.`;
  const spendingDescription = element('p', comparisonDescription);
  const categoryList = element('ul');
  categoryList.className = 'cc-finance-categories';
  const categories = [...report.spending.categories].sort((a, b) => (b.currentCents - b.baselineCents) - (a.currentCents - a.baselineCents));
  const largest = Math.max(1, ...categories.map(row => Math.abs(row.currentCents - row.baselineCents)));
  const sourceList = element('div');
  sourceList.setAttribute('aria-live', 'polite');
  const categoryButtons = new Map();
  function chargeList(charges) {
    const list = element('ul');
    list.className = 'cc-finance-charges';
    for (const charge of charges) {
      const entry = element('li');
      const date = element('time', charge.date);
      date.dateTime = charge.date;
      const source = element('button', `Open source for ${charge.description}`);
      source.type = 'button';
      listen(source, 'click', () => openSource(charge.sourceReference, {
        origin: source,
        comparisonFallback: () => categoryList.querySelector('button[aria-pressed="true"]')
      }));
      const details = element('div');
      details.append(date, element('strong', money(charge.amountCents)));
      entry.append(details, source);
      list.append(entry);
    }
    return list;
  }
  const differenceFor = row => row.currentCents - row.baselineCents;
  const signed = difference => `${difference > 0 ? '+' : ''}${money(difference)}`;
  function payeeBreakdown(charges) {
    const periods = comparedPeriods.map(({ from, through }) => ({
      from, through, count: 0, cents: 0, refunds: 0
    }));
    for (const charge of charges) {
      const period = periods.find(({ from, through }) => charge.date >= from && charge.date <= through);
      if (!period) continue;
      if (charge.amountCents < 0) period.refunds -= charge.amountCents;
      else if (charge.amountCents > 0) {
        period.count += 1;
        period.cents += charge.amountCents;
      }
    }
    const table = element('table');
    table.className = 'cc-finance-payee-periods';
    table.append(element('caption', 'Charges and refunds in the compared periods'));
    const head = table.createTHead().insertRow();
    for (const label of ['Month', 'Charges', 'Avg. charge', 'Refunds']) {
      const column = element('th', label);
      column.scope = 'col';
      head.append(column);
    }
    const body = table.createTBody();
    for (const period of periods) {
      const row = body.insertRow();
      const month = element('th', period.from.slice(0, 7));
      month.scope = 'row';
      row.append(month, element('td', String(period.count)),
        element('td', period.count ? money(Math.round(period.cents / period.count)) : '—'),
        element('td', money(period.refunds)));
    }
    const [current, ...previous] = periods;
    if (current.count && previous.every(period => period.count === 0)) {
      return [element('p', 'Charges appear only in the current comparison period.'), table];
    }
    if (periods.every(period => period.count === 1)) {
      return [element('p', 'One charge appears in each comparison period.'), table];
    }
    return [table];
  }
  function showCategory(category) {
    for (const [id, button] of categoryButtons) button.setAttribute('aria-pressed', String(id === category.id));
    const summary = element('p', `${money(category.currentCents)} this month · ${money(category.previousCents)} last month`);
    if (!lastMonthOnly) summary.append(` · ${money(category.baselineCents)} ${baselineLabel}`);
    sourceList.replaceChildren(element('h3', `${category.name} transactions`), summary);
    if (previewSpendingReduction && category.currentCents > 0) {
      const preview = element('button', 'Preview a spending cut');
      preview.type = 'button';
      preview.setAttribute('aria-label', `Preview a spending cut for ${category.name}`);
      listen(preview, 'click', () => previewSpendingReduction(category));
      sourceList.append(preview);
    }
    const payees = (category.payees ?? []).filter(row => differenceFor(row) !== 0);
    if (payees.length) {
      sourceList.append(element('h4', 'Changes by payee'));
      for (const payee of payees.sort((a, b) => Math.abs(differenceFor(b)) - Math.abs(differenceFor(a)) || a.name.localeCompare(b.name))) {
        const detail = element('details');
        detail.append(element('summary', `${payee.name} · ${signed(differenceFor(payee))}`));
        listen(detail, 'toggle', () => {
          if (detail.open && detail.children.length === 1) {
            detail.append(element('p', `${money(payee.currentCents)} this month · ${money(payee.baselineCents)} ${baselineLabel}`),
              ...payeeBreakdown(payee.charges), chargeList(payee.charges));
          }
        });
        sourceList.append(detail);
      }
    }
    sourceList.append(element('h4', 'Current period charges'), category.charges.length ? chargeList(category.charges) : element('p', 'No charges in the current period.'));
  }
  for (const category of categories) {
    const difference = differenceFor(category);
    const row = element('li');
    const button = element('button');
    button.type = 'button';
    const change = element('span', signed(difference));
    const bar = element('span');
    bar.className = 'cc-finance-bar';
    bar.setAttribute('aria-hidden', 'true');
    bar.style.setProperty('--cc-finance-width', `${Math.abs(difference) / largest * 100}%`);
    button.append(element('span', category.name), change, bar);
    listen(button, 'click', () => showCategory(category));
    categoryButtons.set(category.id, button);
    row.append(button);
    categoryList.append(row);
  }
  spending.append(spendingHeading, spendingDescription);
  const unclassified = report.spending.unclassifiedCount;
  if (unclassified > 0) {
    spending.append(element('p', unclassified === 1 ? '1 unclassified transaction is excluded from this comparison.'
      : `${unclassified} unclassified transactions are excluded from this comparison.`));
  }
  if (report.spending.status === 'partial') {
    const missing = report.spending.periods.filter(period => period.covered === false).map(period => `${period.from} to ${period.through}`);
    spending.append(element('p', `Statement coverage is incomplete for ${missing.join(', ')}.`));
  }
  if (report.spending.status === 'conflict') spending.append(element('p', 'The exports disagree about a transaction. Review the sources before comparing spending.'));
  spending.append(categoryList, sourceList);
  if (categories.length) showCategory(categories[0]);
  else sourceList.append(element('p', 'No category comparison is available.'));

  const forecast = element('section');
  const forecastHeading = element('h2', 'Savings Review');
  const goal = element('p', report.goal ? `${report.goal.name} · ${money(report.goal.savedCents)} of ${money(report.goal.targetCents)} saved` : 'Enter a savings goal to estimate a funding date.');
  const scenario = element('p');
  scenario.setAttribute('role', 'status');
  const showProjection = element('button', 'Show cash projection');
  showProjection.type = 'button';
  if (openProjection) listen(showProjection, 'click', openProjection);
  const showImpact = element('button', 'Compare all subscription impacts');
  showImpact.type = 'button';
  if (openSubscriptionImpact) listen(showImpact, 'click', openSubscriptionImpact);
  const opportunities = element('fieldset');
  opportunities.append(element('legend', 'Preview cancellations'));
  const controls = [];
  function updateScenario() {
    const candidates = controls.map(({ date, opportunity }) => ({
      id: opportunity.id, name: opportunity.name, date: date.value > (opportunity.lastSeen ?? '') ? date.value : '',
      cents: opportunity.cents, annual: opportunity.annual,
      ...(opportunity.blocked ? { blocked: opportunity.blocked } : {}),
      ...(opportunity.monthEnd && date.value === opportunity.nextAvoidableOn ? { monthEnd: true } : {})
    }));
    const selected = candidates.filter((_, index) => controls[index].input.checked && !controls[index].input.disabled);
    onCancellationChange(selected, candidates);
    const yearly = selected.reduce((sum, item) => sum + item.cents * (item.annual ? 1 : 12), 0);
    scenario.textContent = selected.length ? `${money(yearly)} estimated per year.` : '';
    showProjection.hidden = !selected.length;
  }
  for (const opportunity of report.opportunities) {
    const label = element('label');
    const input = element('input');
    input.type = 'checkbox';
    input.disabled = Boolean(opportunity.blocked);
    const selected = cancellations.get(opportunity.id);
    input.checked = Boolean(selected && !input.disabled);
    const date = element('input');
    date.type = 'date';
    date.min = opportunity.lastSeen ?? '';
    date.value = selected?.date ?? opportunity.nextAvoidableOn ?? '';
    controls.push({ input, date, opportunity });
    listen(input, 'change', updateScenario);
    const rate = opportunity.annual ? `${money(opportunity.cents)} / year` : `${money(opportunity.monthlyCents)} / month`;
    label.append(input, element('span', opportunity.name), element('strong', rate));
    opportunities.append(label);
    if (opportunity.blocked) opportunities.append(element('p', opportunity.blocked));
    if (!opportunity.blocked) {
      const first = element('label', `First avoidable charge for ${opportunity.name}`);
      first.append(date);
      listen(date, 'input', updateScenario);
      opportunities.append(first);
    }
    if (opportunity.lastSeen) {
      const note = element('p', `Possible recurring charge · last seen ${opportunity.lastSeen}`);
      opportunities.append(note);
      if (opportunity.evidence?.length) {
        const details = element('details');
        details.append(element('summary', 'Source charges'));
        const list = element('ul');
        for (const item of opportunity.evidence) {
          const row = element('li');
          const source = element('button', `Open charge from ${item.date}`);
          source.type = 'button';
          listen(source, 'click', () => openSource(item.sourceReference));
          row.append(source);
          list.append(row);
        }
        details.append(list);
        opportunities.append(details);
      }
    }
  }
  if (!controls.length) opportunities.append(element('p', report.spending.recurring?.length
    ? 'Saved reviews cover the matching charges.'
    : 'No recurring charges match the selected statement coverage and classifications.'));
  forecast.append(forecastHeading, goal);
  if (openSubscriptionImpact && controls.length) forecast.append(showImpact);
  forecast.append(opportunities, scenario);
  if (openProjection) forecast.append(showProjection);
  updateScenario();
  grid.append(spending, forecast);
  if (!embedded) page.append(heading);
  page.append(coverage, grid);
  container.replaceChildren(page);

  return { dispose() { events.abort(); page.remove(); } };
}
