const dollars = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD', maximumFractionDigits: 2 });
export const formatFinanceMoney = cents => dollars.format(cents / 100);
const money = formatFinanceMoney;

export function savingsDuration({ targetCents, savedCents, monthlyCents }, changesCents = 0) {
  const remaining = targetCents - savedCents;
  const contribution = monthlyCents + changesCents;
  if (remaining <= 0) return 0;
  return contribution > 0 ? remaining / contribution : null;
}

function describeDuration(months) {
  if (months === null) return 'No projected funding date';
  if (months === 0) return 'Goal funded';
  return `${new Intl.NumberFormat('en-AU', { maximumFractionDigits: 1 }).format(months)} months`;
}

function forecastDifference(expected, scenario) {
  if (expected === null || scenario === null || scenario === expected) return '';
  const days = Math.round(Math.abs(expected - scenario) * 30.436875);
  if (days === 0) return 'Less than a day of difference';
  return `About ${days} ${days === 1 ? 'day' : 'days'} ${scenario < expected ? 'sooner' : 'later'}`;
}

/** Mount a Finance view from an already authorized report. Scenario controls are local. */
export function mountFinanceDashboard(container, report, { openSource, embedded = false }) {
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
  const comparisonDay = Number(report.spending.periods?.[0]?.through.slice(-2));
  const comparisonDescription = comparisonDay ? `Days 1–${comparisonDay}, compared with the same days in the previous three months.` : 'Compared with the same days in the previous three months.';
  const spendingDescription = element('p', comparisonDescription);
  const categoryList = element('ul');
  categoryList.className = 'cc-finance-categories';
  const categories = [...report.spending.categories].sort((a, b) => (b.currentCents - b.baselineCents) - (a.currentCents - a.baselineCents));
  const largest = Math.max(1, ...categories.map(row => Math.abs(row.currentCents - row.baselineCents)));
  const sourceList = element('div');
  sourceList.setAttribute('aria-live', 'polite');
  const categoryButtons = new Map();
  function showCategory(category) {
    for (const [id, button] of categoryButtons) button.setAttribute('aria-pressed', String(id === category.id));
    const list = element('ul');
    list.className = 'cc-finance-charges';
    for (const charge of category.charges) {
      const entry = element('li');
      const date = element('time', charge.date);
      date.dateTime = charge.date;
      const source = element('button', `Open source for ${charge.description}`);
      source.type = 'button';
      source.onclick = () => { if (!events.signal.aborted) openSource(charge.sourceReference); };
      const details = element('div');
      details.append(date, element('strong', money(charge.amountCents)));
      entry.append(details, source);
      list.append(entry);
    }
    const summary = element('p', `${money(category.currentCents)} this month · ${money(category.previousCents)} last month · ${money(category.baselineCents)} three-month average`);
    sourceList.replaceChildren(element('h3', `${category.name} transactions`), summary, category.charges.length ? list : element('p', 'No charges in the current period.'));
  }
  for (const category of categories) {
    const difference = category.currentCents - category.baselineCents;
    const row = element('li');
    const button = element('button');
    button.type = 'button';
    const change = element('span', `${difference > 0 ? '+' : ''}${money(difference)}`);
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
  if (report.spending.status === 'needs-classification') {
    spending.append(element('p', `${report.spending.unclassifiedCount} unclassified transactions are excluded from this comparison.`));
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
  const forecastHeading = element('h2', 'Savings forecast');
  const goal = element('p', report.goal ? `${report.goal.name} · ${money(report.goal.savedCents)} of ${money(report.goal.targetCents)} saved` : 'Enter a savings goal to estimate a funding date.');
  const expected = report.goal ? savingsDuration(report.goal) : null;
  const baseline = report.goal ? element('p', `Expected: ${describeDuration(expected)}`) : null;
  const scenario = element('p');
  scenario.setAttribute('role', 'status');
  const opportunities = element('fieldset');
  opportunities.append(element('legend', 'Preview cancellations'));
  const controls = [];
  function updateScenario() {
    const savings = controls.reduce((sum, { input, monthlyCents }) => sum + (input.checked ? monthlyCents : 0), 0);
    if (!report.goal) { scenario.textContent = `${money(savings)} freed up per month`; return; }
    const duration = savingsDuration(report.goal, savings);
    const difference = forecastDifference(expected, duration);
    scenario.textContent = [`What-if: ${describeDuration(duration)}`, difference, `${money(savings)} freed up per month`].filter(Boolean).join(' · ');
  }
  for (const opportunity of report.opportunities) {
    const label = element('label');
    const input = element('input');
    input.type = 'checkbox';
    controls.push({ input, monthlyCents: opportunity.monthlyCents });
    listen(input, 'change', updateScenario);
    label.append(input, element('span', opportunity.name), element('strong', `${money(opportunity.monthlyCents)} / month`));
    opportunities.append(label);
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
  forecast.append(forecastHeading, goal);
  if (baseline) forecast.append(baseline);
  forecast.append(opportunities, scenario);
  updateScenario();
  grid.append(spending, forecast);
  if (!embedded) page.append(heading);
  page.append(coverage, grid);
  container.replaceChildren(page);

  return { dispose() { events.abort(); page.remove(); } };
}
