import assert from 'node:assert/strict';
import test from 'node:test';
import { indexPayPalBankEvidence, matchingPayPalBankEvidence, parsePayPalEvidence, projectPayPalReports } from '../src/native-ui/finance-paypal-evidence.mjs';

const headers = 'Date,Name,Type,Status,Currency,Amount,Fees,Total,Transaction ID';
const entry = '"8/10/2026","Example counterparty, Inc.",Payment,Completed,AUD,"-1,202.50",0.00,"-1,202.50",fictional-paypal-1';

test('reads the two supported PayPal amount bases and requires the date order', () => {
  const raw = headers + '\n' + entry;
  assert.throws(() => parsePayPalEvidence(raw), /Choose the date order/);
  const [payment] = parsePayPalEvidence(raw, 'dmy');
  assert.equal(payment.date, '2026-10-08');
  assert.equal(payment.rowNumber, 2);
  assert.equal(payment.id, 'fictional-paypal-1');
  assert.equal(payment.name, 'Example counterparty, Inc.');
  assert.equal(payment.netCents, -120250);
  assert.deepEqual(payment.amounts, [{ label: 'amount', value: '-1,202.50' },
    { label: 'fees', value: '0.00' }, { label: 'total', value: '-1,202.50' }]);
  const [merchant] = parsePayPalEvidence(raw.replace('Amount,Fees,Total', 'Gross,Fee,Net'), 'mdy');
  assert.equal(merchant.date, '2026-08-10');
  assert.equal(merchant.amounts[2].label, 'net');
  assert.equal(parsePayPalEvidence(raw.replaceAll('1,202.50', '1.202,50'), 'dmy')[0].netCents, null);
  assert.throws(() => parsePayPalEvidence(raw.replace('8/10/2026', '31/2/2026'), 'dmy'), /Invalid PayPal date on CSV row 2/);
  assert.throws(() => parsePayPalEvidence(raw.replace('Transaction ID', 'Balance'), 'dmy'), /Choose a PayPal activity CSV/);
  assert.throws(() => parsePayPalEvidence(headers + ',Gross,Fee,Net\n' + entry + ',-25,0,-25', 'dmy'), /two amount bases/);
});

test('shows only same-day same-amount AUD bank candidates with exact evidence', () => {
  const accounts = [{ accountId: 'fictional-bank', coverage: [{ from: '2026-10-01', through: '2026-10-31' }] }];
  const row = { id: 'bank-1', description: 'PAYPAL *EXAMPLE', date: '2026-10-08', accountId: 'fictional-bank',
    amountCents: -120250, sourceReference: { export: { id: 'fictional-record' }, record: 5 } };
  const distinct = { ...row, id: 'bank-2' };
  const outside = { ...row, id: 'bank-3', date: '2026-11-01' };
  const index = indexPayPalBankEvidence([{ accounts, records: [row, outside, { ...row, id: 'bank-4', description: 'Different source' }] },
    { accounts, records: [{ ...row }, distinct] }]);
  const [payment] = parsePayPalEvidence(headers + '\n' + entry, 'dmy');
  assert.deepEqual(matchingPayPalBankEvidence(payment, index), [row, distinct]);
  for (const change of [{ id: '' }, { currency: 'USD' }, { status: 'Pending' }, { status: 'Reversed' },
    { type: 'Payment Refund' }, { type: 'Currency Conversion' }, { netCents: null }, { date: '2026-11-01' }]) {
    assert.deepEqual(matchingPayPalBankEvidence({ ...payment, ...change }, index), []);
  }
});


test('groups agreeing PayPal reports by provider identity while retaining conflicting and unidentified rows', () => {
  const [base] = parsePayPalEvidence(headers + '\n' + entry, 'dmy');
  const first = { locator: { id: 'fictional-original' }, scope: {}, entries: [base, { ...base, id: '', rowNumber: 3 }] };
  const second = { locator: { id: 'fictional-update' }, scope: {}, entries: [
    { ...base, rowNumber: 6, amounts: base.amounts.map(amount => ({ ...amount, value: amount.value.replace(',', '') })) },
    { ...base, rowNumber: 7, status: 'Reversed' },
    { ...base, rowNumber: 8, id: 'another-transaction' },
    { ...base, rowNumber: 9, id: '' }
  ] };
  const [sameId, firstMissing, distinctId, secondMissing] = projectPayPalReports([first, second]);
  assert.deepEqual(sameId.map(version => [version.entry.status, version.originals.map(item => [item.locator.id, item.rowNumber])]), [
    ['Completed', [['fictional-original', 2], ['fictional-update', 6]]],
    ['Reversed', [['fictional-update', 7]]]
  ]);
  assert.equal(distinctId[0].entry.id, 'another-transaction');
  assert.equal(firstMissing[0].originals.length, 1);
  assert.equal(secondMissing[0].originals.length, 1);
});
