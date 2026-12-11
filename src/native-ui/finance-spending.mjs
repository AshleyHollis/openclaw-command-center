import { parseFinanceDate as parseDate } from './finance-csv.mjs';

const isoMonth = /^\d{4}-\d{2}$/u;
const dateStamp = date => date.toISOString().slice(0, 10);

function comparablePeriod(month, offset, day) {
  const start = new Date(month.getTime());
  start.setUTCMonth(start.getUTCMonth() - offset);
  const end = new Date(start.getTime());
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  end.setUTCDate(Math.min(day, end.getUTCDate()));
  return { from: dateStamp(start), through: dateStamp(end) };
}

export function coversFinanceWindow(intervals, { from, through }) {
  let next = from;
  for (const interval of intervals) {
    if (interval.from > next) return false;
    if (interval.through >= through) return true;
    if (interval.through < next) continue;
    const following = parseDate(interval.through);
    following.setUTCDate(following.getUTCDate() + 1);
    next = dateStamp(following);
  }
  return false;
}

/** Compare selected accounts using declared statement coverage, rather than the dates of their latest charges. */
export function compareFinanceSpending({ month, through, accounts, transactions }) {
  if (!isoMonth.test(month) || !through.startsWith(`${month}-`)) throw new TypeError('Coverage date must belong to the comparison month');
  const start = parseDate(`${month}-01`);
  const day = parseDate(through).getUTCDate();
  const calendarPeriods = Array.from({ length: 4 }, (_, index) => comparablePeriod(start, index, day));
  const sameDay = Math.min(...calendarPeriods.map(period => Number(period.through.slice(-2))));
  const periods = calendarPeriods.map(period => ({ ...period, through: `${period.from.slice(0, 8)}${String(sameDay).padStart(2, '0')}` }));
  const intervals = new Map();
  for (const { accountId, coverage } of accounts) {
    if (!accountId || intervals.has(accountId)) throw new TypeError('Expected distinct account identities');
    for (const interval of coverage) {
      if (parseDate(interval.from) > parseDate(interval.through)) throw new TypeError('Invalid statement coverage');
    }
    intervals.set(accountId, [...coverage].sort((a, b) => a.from.localeCompare(b.from)));
  }
  const allCovered = periods.map(period => intervals.size > 0 && [...intervals.values()].every(coverage => coversFinanceWindow(coverage, period)));
  const previousMonths = allCovered.every(Boolean) ? 3 : allCovered[0] && allCovered[1] ? 1 : 0;
  const comparedPeriods = previousMonths ? periods.slice(0, previousMonths + 1) : [];

  // Partial history can still supply subscription evidence, so check identities before aggregating.
  const seen = new Map();
  const byCategory = new Map();
  let unclassifiedCount = 0;
  for (const row of transactions) {
    if (!intervals.has(row.accountId)) continue;
    parseDate(row.date);
    if (!row.id || !Number.isSafeInteger(row.amountCents) || !['expense', 'refund', 'other', 'unclassified'].includes(row.kind)) throw new TypeError('Invalid transaction');
    const key = JSON.stringify([row.accountId, row.id]);
    const signature = JSON.stringify([row.date, row.kind, row.amountCents, row.category ?? null, row.description, row.recurringPayee ?? null]);
    if (seen.has(key)) {
      if (seen.get(key) !== signature) return { status: 'conflict', periods, categories: [] };
      continue;
    }
    seen.set(key, signature);
    if (!previousMonths || row.kind === 'other') continue;
    const index = comparedPeriods.findIndex(period => row.date >= period.from && row.date <= period.through);
    if (index === -1) continue;
    if (row.kind === 'unclassified') { unclassifiedCount += 1; continue; }
    const category = row.category || 'Uncategorised';
    if (!byCategory.has(category)) byCategory.set(category, { totals: [0, 0, 0, 0], charges: [], payees: new Map() });
    const aggregate = byCategory.get(category);
    const amount = Math.abs(row.amountCents) * (row.kind === 'refund' ? -1 : 1);
    aggregate.totals[index] += amount;
    const charge = { date: row.date, description: row.description, amountCents: amount, sourceReference: row.sourceReference };
    if (index === 0) aggregate.charges.push(charge);
    const payee = (row.recurringPayee || row.description || '').trim().replace(/\s+/gu, ' ') || 'Unidentified payee';
    const payeeKey = payee.toLowerCase();
    if (!aggregate.payees.has(payeeKey)) aggregate.payees.set(payeeKey, { name: payee, current: 0, prior: 0, charges: [] });
    const payeeTotal = aggregate.payees.get(payeeKey);
    if (index === 0) payeeTotal.current += amount;
    else payeeTotal.prior += amount;
    payeeTotal.charges.push(charge);
  }
  const newestFirst = (a, b) => b.date.localeCompare(a.date);
  const categories = Array.from(byCategory, ([name, { totals, charges, payees }]) => ({
    id: name, name, currentCents: totals[0], previousCents: totals[1],
    baselineCents: Math.round((totals[1] + totals[2] + totals[3]) / previousMonths),
    charges: charges.sort(newestFirst),
    payees: Array.from(payees.values(), payee => ({ name: payee.name, currentCents: payee.current, baselineCents: Math.round(payee.prior / previousMonths),
      charges: payee.charges.sort(newestFirst) }))
  }));
  if (previousMonths !== 3) return { status: 'partial', periods: periods.map((period, i) => ({ ...period, covered: allCovered[i] })),
    comparedPeriods, categories, unclassifiedCount };
  return { status: unclassifiedCount ? 'needs-classification' : 'ready', periods, comparedPeriods, categories, unclassifiedCount };
}
