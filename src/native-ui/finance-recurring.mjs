import { parseFinanceDate } from './finance-csv.mjs';
import { financeMonthFrom } from './finance-cash-projection.mjs';
import { coversFinanceWindow } from './finance-spending.mjs';

const monthNumber = date => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;
const dayOfMonth = date => Number(date.slice(8));
const processor = /^(?:paypal|stripe|square|apple\.com\/bill|google pay)(?:[\s*.-]*\d+)?$/iu;
const payeeName = row => (row.recurringPayee || row.description || '').trim().replace(/\s+/gu, ' ');
const payeeId = (row, merchant) => JSON.stringify([row.accountId, merchant.toLowerCase()]);

/** Retain the latest exact debit even if its new price or timing broke the cadence. */
export function latestFinanceDebits(transactions) {
  const debits = new Map();
  for (const row of transactions) {
    if (row.kind !== 'expense' && !(row.kind === 'unclassified' && row.amountCents < 0)) continue;
    const merchant = payeeName(row);
    if (!merchant) continue;
    const id = payeeId(row, merchant);
    if (!debits.has(id) || debits.get(id).date < row.date) {
      debits.set(id, { date: row.date, cents: Math.abs(row.amountCents), sourceReference: row.sourceReference });
    }
  }
  return debits;
}

/** Suggest stable recurring charges without inferring what the merchant sold. */
export function inferFinanceRecurringCharges(transactions, { through, accounts }) {
  const groups = new Map();
  const coverage = accounts && new Map(accounts.map(({ accountId, coverage }) => [accountId, [...coverage].sort((left, right) => left.from.localeCompare(right.from))]));
  for (const row of transactions) {
    if (row.kind !== 'expense' || row.date > through || !row.description) continue;
    const merchant = payeeName(row);
    if (!merchant) continue;
    const key = payeeId(row, merchant);
    if (!groups.has(key)) groups.set(key, new Map());
    groups.get(key).set(row.id, { ...row, merchant });
  }

  const result = [];
  for (const [id, charges] of groups) {
    const ordered = [...charges.values()].sort((a, b) => a.date.localeCompare(b.date));
    const latest = ordered.at(-1);
    const cents = Math.abs(latest.amountCents);
    if (!cents) continue;
    for (const interval of [1, 12]) {
      const count = interval === 1 ? 3 : 2;
      const recent = ordered.slice(-count);
      if (recent.length < count || recent.some(row => Math.abs(row.amountCents) !== cents)) continue;
      const spread = Math.max(...recent.map(row => dayOfMonth(row.date))) - Math.min(...recent.map(row => dayOfMonth(row.date)));
      const consecutive = recent.every((row, index) => monthNumber(row.date) === monthNumber(latest.date) - (count - 1 - index) * interval);
      if (!consecutive || spread > 5 || (coverage && !coversFinanceWindow(coverage.get(latest.accountId) ?? [], { from: recent[0].date, through }))) continue;
      const monthEnd = interval === 1 && recent.every(row => financeMonthFrom(parseFinanceDate(row.date), 0, 31) === row.date);
      const next = financeMonthFrom(parseFinanceDate(latest.date), interval, monthEnd ? 31 : undefined);
      const grace = parseFinanceDate(next);
      grace.setUTCDate(grace.getUTCDate() + 5);
      if (through > grace.toISOString().slice(0, 10)) continue;
      const blocked = processor.test(latest.merchant) ? 'Identify the subscription behind this payment processor before previewing cancellation.' : undefined;
      result.push({ id, name: latest.merchant, accountId: latest.accountId, cents, annual: interval === 12, yearlyCents: cents * (12 / interval),
        monthlyCents: Math.round(cents / interval), nextAvoidableOn: next > through ? next : null, lastSeen: latest.date, blocked,
        ...(monthEnd ? { monthEnd } : {}),
        evidence: recent.map(({ date, sourceReference }) => ({ date, sourceReference })) });
      break;
    }
  }
  const probableCopies = new Map();
  for (const resultRow of result) {
    const key = JSON.stringify([resultRow.name.toLowerCase(), resultRow.cents, resultRow.annual, resultRow.lastSeen]);
    if (!probableCopies.has(key)) probableCopies.set(key, []);
    probableCopies.get(key).push(resultRow);
  }
  for (const copies of probableCopies.values()) {
    if (copies.length < 2) continue;
    for (const copy of copies) copy.blocked = 'A matching charge appears in another account. Check whether the sources describe one payment.';
  }
  return result.sort((a, b) => Number(Boolean(a.blocked)) - Number(Boolean(b.blocked)) || b.yearlyCents - a.yearlyCents || a.name.localeCompare(b.name));
}
