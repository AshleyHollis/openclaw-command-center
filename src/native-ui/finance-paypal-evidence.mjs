import { amountInCents, parseCsvRows, parseFinanceDate } from './finance-csv.mjs';

const commonFields = ['date', 'name', 'type', 'status', 'currency', 'transaction id'];
const amountFields = [
  { amount: 'amount', fee: 'fees', total: 'total' },
  { amount: 'gross', fee: 'fee', total: 'net' }
];

function paymentDate(value, dateOrder, rowNumber) {
  const parts = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(value);
  let day = value;
  if (parts) {
    const [first, second, year] = parts.slice(1);
    const [d, m] = dateOrder === 'dmy' ? [first, second] : [second, first];
    day = year + '-' + m.padStart(2, '0') + '-' + d.padStart(2, '0');
  }
  try { parseFinanceDate(day); }
  catch { throw new TypeError('Invalid PayPal date on CSV row ' + rowNumber + '. Check the selected date order.'); }
  return day;
}

function netCents(value) {
  // Known Australian decimal formats only. Keep other amounts as source text.
  if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/u.test(value)) return null;
  try { return amountInCents(value.replace(/^\+/u, '').replaceAll(',', '')); }
  catch { return null; }
}

export function parsePayPalEvidence(text, dateOrder) {
  if (dateOrder !== 'dmy' && dateOrder !== 'mdy') throw new TypeError('Choose the date order used in the PayPal export.');
  const [first, ...rows] = parseCsvRows(text);
  const header = first?.map(cell => cell.trim().toLowerCase()) ?? [];
  const columns = new Map(header.map((name, index) => [name, index]));
  const supportedBases = amountFields.filter(fields => Object.values(fields).every(name => columns.has(name)));
  if (supportedBases.length > 1) throw new TypeError('The PayPal CSV contains two amount bases. Select a report with one amount basis.');
  const [amounts] = supportedBases;
  if (header.length !== columns.size || commonFields.some(name => !columns.has(name)) || !amounts) {
    throw new TypeError('Choose a PayPal activity CSV with transaction ID, date, status, currency and Amount/Fees/Total or Gross/Fee/Net.');
  }
  return rows.map((row, index) => {
    const rowNumber = index + 2;
    if (row.length !== header.length) throw new TypeError('Unexpected columns on PayPal CSV row ' + rowNumber + '.');
    const value = name => row[columns.get(name)].trim();
    const currency = value('currency');
    if (!/^[A-Z]{3}$/u.test(currency)) throw new TypeError('Invalid currency on PayPal CSV row ' + rowNumber + '.');
    return {
      date: paymentDate(value('date'), dateOrder, rowNumber), rowNumber,
      id: value('transaction id'), name: value('name'), type: value('type'), status: value('status'), currency,
      amounts: Object.values(amounts).map(label => ({ label, value: value(label) })),
      netCents: netCents(value(amounts.total))
    };
  });
}

/** Group verified rows by provider ID while keeping each conflicting observation and its evidence. */
export function projectPayPalReports(reports) {
  const groups = new Map();
  for (const { locator, scope, entries, label } of reports) {
    for (const entry of entries) {
      // Missing IDs cannot establish that two rows are the same payment.
      const key = entry.id || Symbol();
      if (!groups.has(key)) groups.set(key, new Map());
      const versions = groups.get(key);
      const amounts = entry.amounts.map(({ label, value }) => [label, netCents(value) ?? value]);
      const signature = JSON.stringify([entry.date, entry.name, entry.type, entry.status, entry.currency, amounts]);
      if (!versions.has(signature)) versions.set(signature, { entry, originals: [] });
      versions.get(signature).originals.push({ locator, scope, label, rowNumber: entry.rowNumber });
    }
  }
  return [...groups.values()].map(versions => [...versions.values()]);
}

const matchKey = (date, cents) => JSON.stringify([date, cents]);

/** Index only covered bank rows that explicitly identify PayPal. */
export function indexPayPalBankEvidence(sources) {
  const index = new Map();
  for (const { accounts, records } of sources) {
    const windows = new Map(accounts.map(account => [account.accountId, account.coverage]));
    for (const row of records) {
      if (row.amountCents >= 0 || !row.sourceReference?.export || !/\bpaypal\b/iu.test(row.description) ||
          !windows.get(row.accountId)?.some(({ from, through }) => from <= row.date && row.date <= through)) continue;
      const key = matchKey(row.date, row.amountCents);
      if (!index.has(key)) index.set(key, new Map());
      const candidates = index.get(key);
      const identity = JSON.stringify([row.accountId, row.id]);
      if (!candidates.has(identity)) candidates.set(identity, row);
    }
  }
  return index;
}

export function matchingPayPalBankEvidence(entry, index) {
  const type = entry.type.toLowerCase();
  if (!entry.id || entry.status.toLowerCase() !== 'completed' || entry.currency !== 'AUD' ||
      !/\b(?:payment|purchase)\b/u.test(type) || /\b(?:conversion|transfer|deposit|funding|refund|reversal|authorization|authorisation)\b/u.test(type) ||
      entry.netCents === null || entry.netCents >= 0) return [];
  return [...(index.get(matchKey(entry.date, entry.netCents))?.values() ?? [])];
}
