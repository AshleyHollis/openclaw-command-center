import { parseFinanceDate } from './finance-csv.mjs';

export const cashProjectionMonths = 60;

export function financeMonthFrom(date, offset, day = date.getUTCDate()) {
  const month = new Date(date.getTime());
  month.setUTCDate(1);
  month.setUTCMonth(month.getUTCMonth() + offset + 1, 0);
  month.setUTCDate(Math.min(day, month.getUTCDate()));
  return month.toISOString().slice(0, 10);
}

/** Project end-of-day available cash and transfers to a single savings goal in whole cents. */
export function projectFinanceCash({ asOf, cashCents, monthlyCashCents, goal, bills = [], purchase, cancellations = [],
  confirmedCancellations = [], spendingReduction }) {
  const start = parseFinanceDate(asOf);
  const horizon = financeMonthFrom(start, cashProjectionMonths);
  const firstYear = financeMonthFrom(start, 12);
  const changes = new Map();
  const onDate = date => {
    if (!changes.has(date)) changes.set(date, { cash: 0, avoided: 0, monthly: false, activity: [] });
    return changes.get(date);
  };
  onDate(asOf);
  for (let month = 1; month <= cashProjectionMonths; month += 1) onDate(financeMonthFrom(start, month)).monthly = true;
  for (const bill of purchase ? [...bills, { ...purchase, name: 'Optional purchase' }] : bills) {
    if (!bill.date) continue;
    const first = parseFinanceDate(bill.date);
    for (let occurrence = 0; ; occurrence += 1) {
      const date = financeMonthFrom(first, 12 * occurrence);
      if (date > horizon) break;
      if (date >= asOf) {
        const change = onDate(date);
        change.cash -= bill.cents;
        if (bill.cents) change.activity.push({ label: bill.name ?? 'Bill or commitment', cents: -bill.cents });
      }
      if (!bill.annual) break;
    }
  }
  function avoid(cancellation, rollForward) {
    if (!cancellation.date || (!rollForward && cancellation.date < asOf)) return;
    const first = parseFinanceDate(cancellation.date);
    const frequency = cancellation.annual ? 12 : 1;
    const elapsedMonths = (start.getUTCFullYear() - first.getUTCFullYear()) * 12 + start.getUTCMonth() - first.getUTCMonth();
    const initialOffset = rollForward ? Math.max(0, Math.floor(elapsedMonths / frequency) * frequency) : 0;
    for (let offset = initialOffset; ; offset += frequency) {
      const date = financeMonthFrom(first, offset, cancellation.monthEnd ? 31 : undefined);
      if (date > horizon) break;
      if (date >= asOf) {
        const change = onDate(date);
        change.avoided += cancellation.cents;
        if (cancellation.cents) change.activity.push({
          label: cancellation.name ? `Avoided charge · ${cancellation.name}` : 'Avoided subscription charge', cents: cancellation.cents
        });
      }
    }
  }
  for (const cancellation of cancellations) avoid(cancellation, false);
  for (const cancellation of confirmedCancellations) avoid(cancellation, true);

  let availableCents = cashCents;
  let goalCents = goal?.savedCents ?? 0;
  let fundedOn = goal && goalCents >= goal.targetCents ? asOf : null;
  let low = { date: asOf, cashCents };
  const timeline = [];
  for (const [date, change] of [...changes].sort(([left], [right]) => left.localeCompare(right))) {
    const cut = change.monthly ? spendingReduction?.cents ?? 0 : 0;
    availableCents += change.cash + change.avoided + cut + (change.monthly ? monthlyCashCents : 0);
    if (change.monthly && monthlyCashCents) change.activity.push({ label: 'Monthly cash after regular costs', cents: monthlyCashCents });
    if (cut) change.activity.push({ label: `Reduced spending · ${spendingReduction.name}`, cents: cut });
    if ((change.monthly || change.avoided) && goal && !fundedOn) {
      const planned = (change.monthly ? goal.monthlyCents : 0) + change.avoided + cut;
      const contribution = Math.min(Math.max(availableCents, 0), planned, goal.targetCents - goalCents);
      availableCents -= contribution;
      goalCents += contribution;
      if (contribution) change.activity.push({ label: 'Contribution to savings goal', cents: -contribution });
      if (goalCents >= goal.targetCents) fundedOn = date;
    }
    if (date <= firstYear && availableCents < low.cashCents) low = { date, cashCents: availableCents };
    timeline.push({ date, cashCents: availableCents, goalCents, monthly: change.monthly, activity: change.activity });
  }
  return { fundedOn, low, timeline, firstYear, horizon, undatedBills: bills.filter(bill => !bill.date).length };
}
