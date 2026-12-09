import { parseFinanceDate } from './finance-csv.mjs';

export const cashProjectionMonths = 60;

function monthFrom(date, offset) {
  const month = new Date(date.getTime());
  const day = month.getUTCDate();
  month.setUTCDate(1);
  month.setUTCMonth(month.getUTCMonth() + offset + 1, 0);
  month.setUTCDate(Math.min(day, month.getUTCDate()));
  return month.toISOString().slice(0, 10);
}

/** Project end-of-day available cash and transfers to a single savings goal in whole cents. */
export function projectFinanceCash({ asOf, cashCents, monthlyCashCents, goal, bills = [], purchase }) {
  const start = parseFinanceDate(asOf);
  const horizon = monthFrom(start, cashProjectionMonths);
  const firstYear = monthFrom(start, 12);
  const changes = new Map();
  const onDate = date => {
    if (!changes.has(date)) changes.set(date, { cash: 0, monthly: false });
    return changes.get(date);
  };
  onDate(asOf);
  for (let month = 1; month <= cashProjectionMonths; month += 1) onDate(monthFrom(start, month)).monthly = true;
  for (const bill of purchase ? [...bills, purchase] : bills) {
    if (!bill.date) continue;
    const first = parseFinanceDate(bill.date);
    for (let occurrence = 0; ; occurrence += 1) {
      const date = monthFrom(first, 12 * occurrence);
      if (date > horizon) break;
      if (date >= asOf) onDate(date).cash -= bill.cents;
      if (!bill.annual) break;
    }
  }

  let availableCents = cashCents;
  let goalCents = goal?.savedCents ?? 0;
  let fundedOn = goal && goalCents >= goal.targetCents ? asOf : null;
  let low = { date: asOf, cashCents };
  const timeline = [];
  for (const [date, change] of [...changes].sort(([left], [right]) => left.localeCompare(right))) {
    availableCents += change.cash + (change.monthly ? monthlyCashCents : 0);
    if (change.monthly && goal && !fundedOn) {
      const contribution = Math.min(Math.max(availableCents, 0), goal.monthlyCents, goal.targetCents - goalCents);
      availableCents -= contribution;
      goalCents += contribution;
      if (goalCents >= goal.targetCents) fundedOn = date;
    }
    if (date <= firstYear && availableCents < low.cashCents) low = { date, cashCents: availableCents };
    timeline.push({ date, cashCents: availableCents, goalCents, monthly: change.monthly });
  }
  return { fundedOn, low, timeline, firstYear, horizon, undatedBills: bills.filter(bill => !bill.date).length };
}
