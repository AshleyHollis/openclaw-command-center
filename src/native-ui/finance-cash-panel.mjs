import { projectFinanceCash, cashProjectionMonths, financeMonthFrom } from './finance-cash-projection.mjs';
import { createFinanceCashChart } from './finance-cash-chart.mjs';
import { createFinanceSubscriptionImpact } from './finance-subscription-impact.mjs';
import { formatFinanceMoney as money } from './finance-dashboard.mjs';
import { parseFinanceDate } from './finance-csv.mjs';
import { validatedOutlookWebLink } from './outlook-web-link.mjs';

const dayMillis = 86_400_000;
const count = (value, unit) => `${value} ${unit}${value === 1 ? '' : 's'}`;

function fundingWait(start, fundedOn) {
  const startDate = parseFinanceDate(start);
  const fundedDate = parseFinanceDate(fundedOn);
  const calendarMonths = (fundedDate.getUTCFullYear() - startDate.getUTCFullYear()) * 12
    + fundedDate.getUTCMonth() - startDate.getUTCMonth();
  const fullMonths = calendarMonths - Number(financeMonthFrom(startDate, calendarMonths) > fundedOn);
  const days = (fundedDate - parseFinanceDate(financeMonthFrom(startDate, fullMonths))) / dayMillis;
  return [fullMonths ? count(fullMonths, 'month') : '', days || !fullMonths ? count(days, 'day') : ''].filter(Boolean).join(' and ');
}

function fundingChange(expected, alternative) {
  if (!expected && !alternative) return '';
  if (!expected) return 'Funds the goal within five years.';
  if (!alternative) return 'Pushes funding beyond the five-year projection.';
  const days = (parseFinanceDate(alternative) - parseFinanceDate(expected)) / dayMillis;
  return days === 0 ? 'Same funding date as the expected plan.'
    : `${count(Math.abs(days), 'day')} ${days < 0 ? 'sooner' : 'later'} than the expected plan`;
}

export function mountFinanceCashPanel(doc, { host, readGoal, readCancellations, signal, draft, updateDraft }) {
  const node = (tag, text) => {
    const element = doc.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const field = (type, text) => {
    const input = node('input');
    input.type = type;
    if (type === 'number') input.step = '0.01';
    const label = node('label', text);
    label.append(input);
    return { input, label };
  };
  const amount = input => input.value && input.validity.valid ? Math.round(input.valueAsNumber * 100) : NaN;
  const asOf = field('date', 'Projection start');
  const available = field('number', 'Available cash (AUD)');
  const monthly = field('number', 'Monthly cash after regular income and costs (AUD)');
  const purchase = field('number', 'Optional purchase (AUD)');
  purchase.input.min = '0';
  const later = field('date', 'Later purchase date');
  const cutAmount = field('number', 'Monthly spending reduction (AUD)');
  cutAmount.input.min = '0.01';
  const spendingPreview = node('fieldset');
  spendingPreview.hidden = true;
  const spendingLegend = node('legend');
  const clearSpending = node('button', 'Clear spending preview');
  clearSpending.type = 'button';
  spendingPreview.append(spendingLegend, cutAmount.label,
    node('p', 'Enter a monthly reduction beyond savings already in your plan. It starts at the next monthly update and helps fund the goal when cash is available.'),
    clearSpending);
  let spendingCategory;
  const purchaseSource = node('p');
  purchaseSource.hidden = true;
  const researchComparison = node('button', 'Return to research comparison');
  researchComparison.type = 'button';
  researchComparison.hidden = true;
  let restoreResearch;
  researchComparison.addEventListener('click', () => restoreResearch?.(), { signal });
  const purchaseStatus = node('p');
  purchaseStatus.setAttribute('role', 'status');
  purchaseStatus.hidden = true;
  const entries = node('div');
  const confirmed = node('ul');
  confirmed.hidden = true;
  const confirmedStatus = node('p');
  confirmedStatus.hidden = true;
  confirmedStatus.setAttribute('role', 'status');
  confirmedStatus.tabIndex = -1;
  let focusedPurchaseReceipt;
  const shopping = node('ul');
  shopping.hidden = true;
  const shoppingStatus = node('p');
  shoppingStatus.hidden = true;
  let purchases = [];
  let shoppingPlans = [];
  let sourceBills = { included: [], unavailable: [], preview: null };
  let confirmedCancellations = [];
  const add = node('button', 'Add a bill or commitment');
  add.type = 'button';
  const bills = [];
  const goalSummary = node('section');
  goalSummary.className = 'cc-finance-goal-summary';
  const result = node('div');
  const summary = node('div');
  summary.setAttribute('role', 'status');
  const timeline = node('details');
  const timelineLabel = node('summary', 'First-year cash and savings timeline');
  const chart = createFinanceCashChart(doc, signal);
  const subscriptionImpact = createFinanceSubscriptionImpact(doc, signal);
  timeline.append(timelineLabel);
  result.append(summary, subscriptionImpact.details, chart.element, timeline);

  function addBill(values = {}) {
    const name = field('text', 'Name');
    const cost = field('number', 'Amount (AUD)');
    const ceiling = field('number', 'Upper estimate (AUD, optional)');
    const date = field('date', 'Due date');
    const annual = field('checkbox', 'Repeats yearly');
    cost.input.min = ceiling.input.min = '0';
    name.input.value = values.name ?? '';
    cost.input.value = values.cost ?? '';
    ceiling.input.value = values.ceiling ?? '';
    date.input.value = values.date ?? '';
    annual.input.checked = values.annual === true;
    const entry = node('fieldset');
    const remove = node('button', 'Remove commitment');
    remove.type = 'button';
    const bill = { name, cost, ceiling, date, annual };
    bills.push(bill);
    remove.addEventListener('click', () => {
      bills.splice(bills.indexOf(bill), 1);
      entry.remove();
      update();
      add.focus();
    }, { signal });
    entry.append(node('legend', 'Commitment'), name.label, cost.label, ceiling.label, date.label, annual.label, remove);
    entries.append(entry);
    return name.input;
  }

  function readDraft() {
    return { start: asOf.input.value, available: available.input.value, monthly: monthly.input.value,
      bills: bills.map(({ name, cost, ceiling, date, annual }) => ({
        name: name.input.value, cost: cost.input.value, ceiling: ceiling.input.value, date: date.input.value, annual: annual.input.checked
      })) };
  }

  function update() {
    updateDraft?.(readDraft());
    render();
  }

  function renderGoal(goal, start, projection) {
    goalSummary.hidden = !goal;
    goalSummary.replaceChildren();
    if (!goal) return;
    const remaining = Math.max(0, goal.targetCents - goal.savedCents);
    const progress = node('progress');
    progress.max = goal.targetCents;
    progress.value = Math.min(goal.savedCents, goal.targetCents);
    progress.setAttribute('aria-label', `Saved toward ${goal.name}`);
    progress.setAttribute('aria-valuetext', `${money(goal.savedCents)} of ${money(goal.targetCents)} saved`);
    const timing = remaining === 0 ? 'Goal already funded.'
      : !projection ? 'Enter your cash assumptions to estimate the wait.'
        : projection.fundedOn ? `Estimated wait from the projection start · ${fundingWait(start, projection.fundedOn)}`
          : `Still ${money(goal.targetCents - projection.timeline.at(-1).goalCents)} short after five years at the expected amounts.`;
    goalSummary.append(node('h3', goal.name), progress,
      node('p', `${money(goal.savedCents)} saved of ${money(goal.targetCents)} · ${money(remaining)} to go`), node('p', timing));
  }

  function describe(label, projection, upper, goal) {
    const row = node('section');
    row.setAttribute('aria-label', label);
    const date = projection.fundedOn;
    const upperDate = upper.fundedOn;
    const funding = date ? (upperDate === date ? date : upperDate ? `${date} to ${upperDate}` : `${date} at the entered amount. No funding date at the upper estimate.`)
      : `No funding date in the ${cashProjectionMonths / 12}-year projection`;
    row.append(node('h3', label), node('p', `Lowest first-year cash ${money(projection.low.cashCents)} on ${projection.low.date}`));
    if (upper.low.cashCents !== projection.low.cashCents || upper.low.date !== projection.low.date) {
      row.append(node('p', `At upper estimates ${money(upper.low.cashCents)} on ${upper.low.date}`));
    }
    if (goal) row.append(node('p', `Goal funding · ${funding}`));
    return row;
  }

  function render() {
    const start = asOf.input.value;
    later.input.min = start;
    const cashCents = amount(available.input);
    const monthlyCashCents = amount(monthly.input);
    timeline.replaceChildren(timelineLabel);
    timeline.hidden = true;
    const goal = readGoal();
    if (!start || ![cashCents, monthlyCashCents].every(Number.isSafeInteger)) {
      renderGoal(goal);
      summary.textContent = 'Enter a start date, available cash and monthly cash after regular costs to see your projection.';
      chart.update(null);
      subscriptionImpact.update(null);
      return;
    }
    const expectedBills = [];
    const upperBills = [];
    const unresolved = [];
    const entered = new Set();
    const billKey = (title, payment) => JSON.stringify([title.trim().replace(/\s+/gu, ' ').toLowerCase(), payment.date, payment.cents]);
    for (const { name, cost, ceiling, date, annual } of bills) {
      const label = name.input.value.trim() || 'Unnamed commitment';
      const cents = amount(cost.input);
      const upper = ceiling.input.value ? amount(ceiling.input) : cents;
      const due = date.input.value;
      if (!Number.isSafeInteger(cents) || !Number.isSafeInteger(upper) || upper < cents || !due || (due < start && !annual.input.checked)) {
        unresolved.push(label);
        continue;
      }
      expectedBills.push({ name: label, cents, date: due, annual: annual.input.checked });
      upperBills.push({ name: label, cents: upper, date: due, annual: annual.input.checked });
      entered.add(billKey(label, { cents, date: due }));
    }
    for (const { title, cents, paymentOn } of purchases) {
      if (paymentOn < start) { unresolved.push(`${title} · planned date is before the projection start`); continue; }
      const commitment = { name: title, cents, date: paymentOn };
      expectedBills.push(commitment);
      upperBills.push(commitment);
      entered.add(billKey(title, commitment));
    }
    for (const plan of shoppingPlans) {
      if (plan.actual && plan.actual.paidOn <= start) continue;
      const commitment = plan.actual ? { name: plan.name, cents: plan.actual.cents, date: plan.actual.paidOn }
        : { name: plan.name, cents: plan.estimateCents, date: plan.shopOn < start ? start : plan.shopOn };
      expectedBills.push(commitment);
      upperBills.push(commitment);
      entered.add(billKey(plan.name, commitment));
    }
    const billPayment = bill => ({ name: bill.title, cents: bill.cents, date: bill.dueOn < start ? start : bill.dueOn });
    const overlapping = [];
    for (const bill of sourceBills.included) {
      const payment = billPayment(bill);
      if (entered.has(billKey(bill.title, payment))) { overlapping.push(bill.title); continue; }
      expectedBills.push(payment);
      upperBills.push(payment);
    }
    const inputs = { asOf: start, cashCents, monthlyCashCents, goal, confirmedCancellations };
    const expected = projectFinanceCash({ ...inputs, bills: expectedBills });
    const upper = projectFinanceCash({ ...inputs, bills: upperBills });
    renderGoal(goal, start, expected);
    const rows = [describe('Expected plan', expected, upper, goal)];
    const scenarios = [];
    const describeScenario = (id, label, projection, upperProjection) => {
      scenarios.push({ id, label, projection });
      const row = describe(label, projection, upperProjection, goal);
      const change = fundingChange(expected.fundedOn, projection.fundedOn);
      if (goal && change) row.append(node('p', change));
      return row;
    };
    const reductionCents = amount(cutAmount.input);
    if (spendingCategory && Number.isSafeInteger(reductionCents) && reductionCents > 0) {
      const spendingReduction = { name: spendingCategory.name, cents: reductionCents };
      rows.push(describeScenario('reduce-spending', `Reduce ${spendingCategory.name} spending`,
        projectFinanceCash({ ...inputs, bills: expectedBills, spendingReduction }),
        projectFinanceCash({ ...inputs, bills: upperBills, spendingReduction })));
    }
    if (shoppingPlans.some(plan => plan.actual?.paidOn <= start)) {
      rows.push(node('p', 'Use starting cash after actual shopping spend paid on or before the start date.'));
    }
    if (shoppingPlans.some(plan => !plan.actual && plan.shopOn < start)) {
      rows.push(node('p', 'Overdue shopping estimates are projected on the start date.'));
    }
    if (confirmedCancellations.length) rows.push(node('p', `Expected plan includes confirmed cancellations for ${confirmedCancellations.map(item => item.name).join(', ')}. The old charges are still in your monthly costs.`));
    if (sourceBills.preview && sourceBills.preview.dueOn <= expected.horizon) {
      const bill = sourceBills.preview;
      const payment = billPayment(bill);
      if (entered.has(billKey(bill.title, payment))) overlapping.push(bill.title);
      else rows.push(describeScenario('include-bill', `Include ${bill.title}`,
        projectFinanceCash({ ...inputs, bills: [...expectedBills, payment] }),
        projectFinanceCash({ ...inputs, bills: [...upperBills, payment] })));
    }
    if (overlapping.length) rows.push(node('p', `These bills match commitments already counted by title, amount and date · ${overlapping.join(', ')}`));
    if ([...sourceBills.included, sourceBills.preview].some(bill => bill && bill.dueOn < start)) {
      rows.push(node('p', 'Overdue linked bills are projected on the start date.'));
    }
    const afterHorizon = expectedBills.filter(bill => bill.date > expected.horizon);
    if (sourceBills.preview?.dueOn > expected.horizon) {
      afterHorizon.push(billPayment(sourceBills.preview));
    }
    if (afterHorizon.length) {
      const list = node('ul');
      list.append(...afterHorizon.map(({ name, date }) => node('li', `${name} · ${date}`)));
      rows.push(node('p', `Commitments after ${expected.horizon} are outside this forecast.`), list);
    }
    if (sourceBills.unavailable.length) {
      const list = node('ul');
      list.append(...sourceBills.unavailable.map(label => node('li', label)));
      rows.push(node('p', 'Linked bills excluded from the projection'), list);
    }
    const selected = readCancellations();
    const dated = selected.filter(charge => charge.date && charge.date >= start && charge.date <= expected.horizon);
    const cost = amount(purchase.input);
    if (Number.isSafeInteger(cost) && cost > 0) {
      for (const [id, label, date] of [['buy-now', 'Buy now', start], ['buy-later', 'Buy later', later.input.value]]) {
        if (!date || date < start || date > expected.horizon) continue;
        const option = { cents: cost, date };
        rows.push(describeScenario(id, label, projectFinanceCash({ ...inputs, bills: expectedBills, purchase: option }),
          projectFinanceCash({ ...inputs, bills: upperBills, purchase: option })));
        if (dated.length && dated.length === selected.length) {
          const combined = { ...inputs, purchase: option, cancellations: dated };
          rows.push(describeScenario(id + '-with-cancellations', label + ' and cancel selected subscriptions',
            projectFinanceCash({ ...combined, bills: expectedBills }), projectFinanceCash({ ...combined, bills: upperBills })));
        }
      }
    }
    const previews = dated.map(charge => [`cancel:${charge.id}`, `Cancel ${charge.name}`, [charge]]);
    if (dated.length > 1) previews.push(['cancel-selected', 'Cancel selected subscriptions', dated]);
    for (const [id, label, cancellations] of previews) {
      const projection = projectFinanceCash({ ...inputs, bills: expectedBills, cancellations });
      rows.push(describeScenario(id, label, projection, projectFinanceCash({ ...inputs, bills: upperBills, cancellations })));
    }
    if (dated.length < selected.length) rows.push(node('p', 'Enter a first avoidable charge within the projection for each selected subscription.'));
    if (unresolved.length) rows.push(node('p', `Projection excludes commitments with a missing or invalid date or amount · ${unresolved.join(', ')}`));
    if (later.input.value > expected.horizon) rows.push(node('p', `The later purchase falls after ${expected.horizon}.`));
    summary.replaceChildren(...rows);
    subscriptionImpact.update({ goal, expected, start, project: charge =>
      projectFinanceCash({ ...inputs, bills: expectedBills, cancellations: [charge] }).fundedOn });
    chart.update(expected, goal, scenarios);
    const table = node('table');
    const head = node('thead');
    const heading = node('tr');
    const columns = goal ? ['Date', 'Available cash', 'Saved toward goal'] : ['Date', 'Available cash'];
    for (const column of columns) {
      const cell = node('th', column);
      cell.scope = 'col';
      heading.append(cell);
    }
    head.append(heading);
    const body = node('tbody');
    for (const point of expected.timeline.filter(point => point.date <= expected.firstYear)) {
      const row = node('tr');
      row.append(node('td', point.date), node('td', money(point.cashCents)));
      if (goal) row.append(node('td', money(point.goalCents)));
      body.append(row);
    }
    table.append(head, body);
    timeline.append(table);
    timeline.hidden = false;
  }

  const panel = node('section');
  panel.className = 'cc-finance-cash';
  const heading = node('h2', 'Cash projection');
  heading.tabIndex = -1;
  const compareHeading = node('h3', 'Compare an optional purchase');
  panel.append(heading, goalSummary, node('p', 'Enter available cash separately from money already set aside. Use monthly cash after regular income and bills, then list additional commitments once. Cash and goal contributions update monthly on the start day, with dated commitments applied before contributions. Preview subscriptions already included in those costs. Their savings start on the first avoidable charge and go toward the goal when cash is available.'),
    asOf.label, available.label, monthly.label, entries, confirmed, confirmedStatus, shopping, shoppingStatus, add, compareHeading,
    purchaseStatus, purchaseSource, researchComparison, purchase.label, later.label, spendingPreview, result);
  panel.addEventListener('input', event => {
    if ([purchase.input, later.input, cutAmount.input].includes(event.target)) render();
    else update();
  }, { signal });
  add.addEventListener('click', () => { addBill().focus(); update(); }, { signal });
  function setSpendingPreview(category) {
    if (category?.id !== spendingCategory?.id) cutAmount.input.value = '';
    spendingCategory = category;
    spendingPreview.hidden = !category;
    spendingLegend.textContent = category ? `Preview a spending cut for ${category.name}` : '';
    render();
  }
  clearSpending.addEventListener('click', () => {
    setSpendingPreview();
    heading.focus();
  }, { signal });
  purchase.input.addEventListener('input', () => { purchaseSource.hidden = true; purchaseSource.replaceChildren(); }, { signal });
  function setDraft(next) {
    asOf.input.value = next?.start ?? '';
    available.input.value = next?.available ?? '';
    monthly.input.value = next?.monthly ?? '';
    bills.length = 0;
    entries.replaceChildren();
    for (const bill of next?.bills ?? []) addBill(bill);
    render();
  }
  setDraft(draft);
  function purchaseRow(purchase) {
    const item = node('li', `${purchase.title} · Planned payment ${money(purchase.cents)} on ${purchase.paymentOn}`);
    if (!purchase.sourceLoopId) {
      item.append(` · Quote receipt ${purchase.receiptId}`);
      return item;
    }
    const disclosure = node('details');
    const evidence = node('p');
    evidence.setAttribute('role', 'status');
    disclosure.append(node('summary', 'Review supplier confirmation'), evidence);
    let generation = 0;
    disclosure.addEventListener('toggle', async () => {
      const opening = ++generation;
      const active = () => opening === generation && !signal.aborted && disclosure.isConnected && disclosure.open &&
        host.connection.connected && host.connection.canRead;
      evidence.replaceChildren();
      if (!active()) return;
      evidence.textContent = 'Checking the reviewed Outlook reply…';
      try {
        const response = await host.request('command-center.v1.open-loops.get', { schemaVersion: 1, loopId: purchase.sourceLoopId });
        if (!active()) return;
        const detail = response.result ?? response;
        const verified = detail.loop?.loopId === purchase.sourceLoopId && detail.loop.topicId === purchase.sourceTopicId
          && detail.evidence?.find(row => row.observationId === purchase.receiptId && row.topicId === purchase.sourceTopicId);
        if (verified?.originalEmailStatus !== 'available') throw new Error('No authorized original reply');
        const link = node('a', 'Open supplier confirmation in Outlook');
        link.href = validatedOutlookWebLink(verified.originalEmailUrl);
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        evidence.replaceChildren(link);
      } catch {
        if (active()) evidence.textContent = 'The original Outlook reply is unavailable.';
      }
    }, { signal });
    item.append(disclosure);
    return item;
  }
  return {
    panel, render, readDraft, setDraft, focus: () => heading.focus(), focusSubscriptionImpact: subscriptionImpact.focus,
    previewSpendingReduction(category) { setSpendingPreview(category); cutAmount.input.focus(); },
    keepSpendingPreview(categories) {
      if (spendingCategory && !categories.some(item => item.id === spendingCategory.id && item.currentCents > 0)) setSpendingPreview();
    },
    placePlanActions(...actions) { compareHeading.before(...actions); },
    setBillProjection(next) { sourceBills = next; render(); },
    setConfirmedCancellations(next) { confirmedCancellations = next; render(); },
    setCancellationCandidates(next) { subscriptionImpact.setCandidates(next); render(); },
    clearDraft() {
      purchase.input.value = later.input.value = '';
      setDraft();
    },
    setShoppingPlans(next, openKitchen, note = '') {
      shoppingPlans = next.filter(plan => plan.status !== 'withdrawn');
      shopping.replaceChildren(...shoppingPlans.map(plan => {
        const label = plan.actual
          ? `${plan.name} · Actual spend ${money(plan.actual.cents)} on ${plan.actual.paidOn} · Original estimate ${money(plan.estimateCents)}`
          : `${plan.name} · Shopping estimate ${money(plan.estimateCents)} on ${plan.shopOn}`;
        const item = node('li', label);
        if (openKitchen) {
          const open = node('button', 'Open in Cooking and Pantry');
          open.type = 'button';
          open.setAttribute('aria-label', `Open ${plan.name} in Cooking and Pantry`);
          open.addEventListener('click', () => openKitchen(plan.kitchenTopicId, plan.id), { signal });
          item.append(' ', open);
        }
        return item;
      }));
      shopping.hidden = !shoppingPlans.length;
      shoppingStatus.textContent = note;
      shoppingStatus.hidden = !note;
      render();
    },
    setConfirmedPurchases(next, note = '', receiptId) {
      purchases = next;
      const rows = purchases.map(purchaseRow);
      const index = receiptId ? purchases.findIndex(purchase => purchase.receiptId === receiptId) : -1;
      const target = rows[index];
      if (target) {
        target.tabIndex = -1;
        target.setAttribute('aria-current', 'true');
      }
      const message = note || (receiptId && !target ? 'This planned payment is unavailable in the selected Topic.' : '');
      confirmedStatus.textContent = message;
      confirmedStatus.hidden = !message;
      confirmed.replaceChildren(...rows);
      confirmed.hidden = !purchases.length;
      render();
      if (receiptId && focusedPurchaseReceipt !== receiptId) {
        focusedPurchaseReceipt = receiptId;
        (target ?? confirmedStatus).focus();
      }
    },
    checkPreview(message, pending = false) {
      purchase.input.disabled = pending;
      purchaseStatus.hidden = !message;
      purchaseStatus.textContent = message;
    },
    setPreview(preview, href, returnToResearch) {
      purchase.input.value = (preview.cents / 100).toFixed(2);
      const link = node('a', 'Open purchase evidence');
      link.target = '_blank';
      link.rel = 'noopener';
      link.href = href;
      purchaseSource.replaceChildren(`${preview.title} · ${preview.note} · `, link);
      restoreResearch = returnToResearch;
      researchComparison.hidden = !restoreResearch;
      purchaseSource.hidden = false;
      render();
      heading.focus();
    },
    clearPreview() {
      restoreResearch = undefined;
      researchComparison.hidden = true;
      if (purchaseSource.hidden) return;
      purchase.input.value = '';
      purchaseSource.hidden = true;
      purchaseSource.replaceChildren();
      render();
    }
  };
}
