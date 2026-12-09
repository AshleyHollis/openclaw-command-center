const monthNumber = date => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;
const dayOfMonth = date => Number(date.slice(8));

/** Suggest stable recurring charges without inferring what the merchant sold. */
export function inferFinanceRecurringCharges(transactions, { through }) {
  const groups = new Map();
  for (const row of transactions) {
    if (row.kind !== 'expense' || row.date > through || !row.description) continue;
    const merchant = row.description.trim().replace(/\s+/gu, ' ');
    if (!merchant) continue;
    const key = JSON.stringify([row.accountId, merchant.toLowerCase()]);
    if (!groups.has(key)) groups.set(key, new Map());
    groups.get(key).set(row.id, { ...row, merchant });
  }

  const result = [];
  for (const charges of groups.values()) {
    const ordered = [...charges.values()].sort((a, b) => a.date.localeCompare(b.date));
    const latest = ordered.at(-1);
    const recent = ordered.slice(-3);
    if (recent.length < 3 || !recent.every(row => Math.abs(row.amountCents) === Math.abs(latest.amountCents))) continue;
    const daySpread = Math.max(...recent.map(row => dayOfMonth(row.date))) - Math.min(...recent.map(row => dayOfMonth(row.date)));
    const consecutive = recent.every((row, index) => monthNumber(row.date) === monthNumber(latest.date) - (2 - index));
    const coveredMonths = monthNumber(through) - monthNumber(latest.date);
    const possibleMissedCharge = coveredMonths === 1 && dayOfMonth(through) > Math.max(...recent.map(row => dayOfMonth(row.date))) + 5;
    if (daySpread > 5 || !consecutive || coveredMonths > 1 || possibleMissedCharge || latest.amountCents === 0) continue;

    result.push({ name: latest.merchant, monthlyCents: Math.abs(latest.amountCents), lastSeen: latest.date,
      evidence: recent.map(({ date, sourceReference }) => ({ date, sourceReference })) });
  }
  return result.sort((a, b) => b.monthlyCents - a.monthlyCents || a.name.localeCompare(b.name));
}
