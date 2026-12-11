import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { loadFinanceSpending, projectFinanceSpending, readFinanceKnowledgeSource,
  readSelectedFinanceStatement, verifyFinanceCancellationEvidence } from '../src/native-ui/finance-knowledge-source.mjs';
import { parseFinanceCsv } from '../src/native-ui/finance-csv.mjs';
import { inferFinanceRecurringCharges } from '../src/native-ui/finance-recurring.mjs';
import { createTopicKnowledgeReader } from '../src/native-ui/topic-knowledge.mjs';

const amountLine = (index) => `example-${index},2026-09-03,fictional-account,-12.34,Café Example,expense\n`;
const exportBytes = Buffer.from('transaction_id,date,account,amount,description,kind\n' + Array.from({ length: 1800 }, (_, index) => amountLine(index)).join(''));
const locator = { id: 'fictional-record', path: 'fictional-export.csv', sha256: createHash('sha256').update(exportBytes).digest('hex') };
const utf8Boundary = exportBytes.indexOf(Buffer.from('é')) + 1;

function attachment(call) {
  assert.deepEqual({ id: call.id, path: call.path, sha256: call.sha256 }, locator);
  const end = Math.min(exportBytes.length, call.offset === 0 ? utf8Boundary : call.offset + 49_152);
  return { sha256: locator.sha256, size: exportBytes.length, offset: call.offset, data: exportBytes.subarray(call.offset, end).toString('base64'), nextOffset: end === exportBytes.length ? null : end };
}

test('reads the exact Knowledge original across chunk and UTF-8 boundaries', async () => {
  const offsets = [];
  const records = await readFinanceKnowledgeSource({ locator, readAttachment: async call => { offsets.push(call.offset); return attachment(call); } });
  assert.ok(offsets.length > 3);
  assert.equal(records.length, 1800);
  assert.equal(records[0].description, 'Café Example');
  assert.equal(records.at(-1).amountCents, -1234);
  assert.deepEqual(records.at(-1).sourceReference, { export: locator, record: 1800 });
});

test('checks a shared statement once and discards an original replaced during another cancellation check', async () => {
  const scope = { agent: 'fictional-agent', vault: 'fictional-vault' };
  const second = { ...locator, id: 'fictional-other-record' };
  const confirmed = (recordId, row) => ({ evidence: { recordId, sha256: locator.sha256, row } });
  const firstReviews = Array.from({ length: 299 }, (_, index) => confirmed(locator.id, index + 1));
  const otherReview = confirmed(second.id, 1800);
  const reads = [];
  let firstAvailable = true;
  const reader = {
    scope: async () => scope,
    attachments: async id => id === second.id ? [second] : firstAvailable ? [locator] : [],
    attachment: async input => {
      if (input.offset === 0) reads.push(input.id);
      if (input.id === second.id) firstAvailable = false;
      return attachment({ ...input, id: locator.id });
    }
  };
  const result = await verifyFinanceCancellationEvidence({ reader, cancellations: [...firstReviews, otherReview] });
  assert.deepEqual(reads, [locator.id, second.id]);
  assert.deepEqual(result, [otherReview]);
});

test('restores only the exact saved statement and only its confirmed account coverage', async () => {
  const store = { agent: 'fictional-agent', vault: 'fictional-vault' };
  const selection = { ...store, ...locator, coverage: [
    { accountId: 'fictional-account', from: '2026-07-01', through: '2026-09-05' }
  ] };
  let activeStore = store;
  let activeLocator = locator;
  const reader = {
    scope: async () => activeStore, attachments: async () => [activeLocator],
    attachment: async input => attachment(input)
  };
  const result = await readSelectedFinanceStatement(reader, selection);
  assert.equal(result.records.length, 1800);
  assert.deepEqual(result.accounts, [{ accountId: 'fictional-account', lastPosting: '2026-09-03',
    coverage: [{ from: '2026-07-01', through: '2026-09-05' }] }]);
  await assert.rejects(readSelectedFinanceStatement(reader, { ...selection,
    coverage: [{ ...selection.coverage[0], accountId: 'fictional-other' }]
  }), /does not match/);
  activeLocator = { ...locator, sha256: 'b'.repeat(64) };
  await assert.rejects(readSelectedFinanceStatement(reader, selection), /version is unavailable/);
  activeLocator = locator;
  await assert.rejects(readSelectedFinanceStatement({ ...reader, attachment: async input => {
    activeStore = { ...store, vault: 'fictional-replacement-vault' };
    return attachment(input);
  } }, selection), /another Knowledge store/);
});

test('rejects a changed original, a truncated chunk and access revoked mid-read', async () => {
  await assert.rejects(readFinanceKnowledgeSource({ locator, readAttachment: async call => ({ ...attachment(call), sha256: '0'.repeat(64) }) }), /could not be verified/);
  await assert.rejects(readFinanceKnowledgeSource({ locator, readAttachment: async call => ({ ...attachment(call), nextOffset: null }) }), /incomplete bytes/);
  await assert.rejects(readFinanceKnowledgeSource({ locator, readAttachment: async call => {
    const chunk = attachment(call);
    if (call.offset > 0) return chunk;
    const data = Buffer.from(chunk.data, 'base64');
    data[0] = 0x78;
    return { ...chunk, data: data.toString('base64') };
  } }), /attachment changed/);
  const controller = new AbortController();
  let requests = 0;
  await assert.rejects(readFinanceKnowledgeSource({ locator, signal: controller.signal, readAttachment: async call => {
    if (++requests === 2) controller.abort();
    return attachment(call);
  } }), { name: 'AbortError' });
  assert.equal(requests, 2);
});

test('checks the cited record in the current Knowledge store and rejects a replacement identity or scope', async () => {
  const scope = { agent: 'fictional-agent', vault: 'fictional-vault' };
  const cited = 'fictional-insurance-record';
  const calls = [];
  let detailId = cited;
  let activeScope = scope;
  let switchScope = false;
  const reader = createTopicKnowledgeReader({
    connection: { connected: true, canRead: true },
    async request(method, input) {
      assert.equal(method, 'plugins.sessionAction');
      assert.equal(input.pluginId, 'knowledge');
      calls.push(input.actionId);
      if (input.actionId === 'status') return { ok: true, result: { store: 'ready', ...activeScope } };
      assert.deepEqual(input.payload, { id: cited, view: 'summary', metadataView: 'none', includeEvidence: false, maxEvidenceChars: 0 });
      if (switchScope) activeScope = { ...scope, vault: 'fictional-other-vault' };
      return { ok: true, result: { record: { id: detailId } } };
    }
  }, new AbortController().signal);
  await reader.checkRecord(cited, scope);
  assert.deepEqual(calls.splice(0), ['status', 'record_detail', 'status']);
  await assert.rejects(reader.checkRecord(undefined, scope), /unavailable/);
  assert.deepEqual(calls, []);
  detailId = 'fictional-replacement-record';
  await assert.rejects(reader.checkRecord(cited, scope), /unavailable/);
  detailId = cited;
  switchScope = true;
  await assert.rejects(reader.checkRecord(cited, scope), /store changed/);
  calls.length = 0;
  await assert.rejects(reader.checkRecord(cited, scope), /unavailable/);
  assert.deepEqual(calls, ['status']);
});

test('combines selected statement coverage without treating export rows as coverage or counting overlap twice', async () => {
  const first = { locator, accounts: [{ accountId: 'fictional-account', coverage: [{ from: '2026-06-01', through: '2026-07-31' }] }] };
  const second = { locator, accounts: [{ accountId: 'fictional-account', coverage: [{ from: '2026-07-25', through: '2026-09-03' }] }] };
  const options = { month: '2026-09', through: '2026-09-03', readAttachment: async call => attachment(call) };
  const incomplete = await loadFinanceSpending({ ...options, sources: [first] });
  assert.equal(incomplete.status, 'partial');
  assert.deepEqual(incomplete.categories, []);
  const combined = await loadFinanceSpending({ ...options, sources: [first, second] });
  assert.equal(combined.status, 'ready');
  assert.equal(combined.categories[0].currentCents, 1800 * 1234);
  await assert.rejects(loadFinanceSpending({ ...options, sources: [{ ...first, accounts: [] }] }), /outside the selected statement coverage/);
});

test('retains verified recurring charges when spending needs a longer comparison window', () => {
  const through = '2026-10-20';
  const ledger = (accountId, coverage) => ({
    accounts: [{ accountId, coverage }],
    records: ['2026-08-02', '2026-09-02', '2026-10-02'].map((date, index) => ({
      id: date, accountId, date, description: 'Example Music', amountCents: -1500, kind: 'expense',
      sourceReference: { export: locator, record: index + 1 }
    }))
  });
  const sources = [
    ledger('fictional-covered-account', [{ from: '2026-08-01', through }]),
    ledger('fictional-gapped-account', [
      { from: '2026-08-01', through: '2026-08-20' }, { from: '2026-09-01', through }
    ])
  ];
  const report = projectFinanceSpending({ month: '2026-10', through, sources });
  assert.equal(report.status, 'partial');
  assert.deepEqual(report.comparedPeriods.map(period => period.from), ['2026-10-01', '2026-09-01']);
  assert.deepEqual(report.categories.map(row => [row.currentCents, row.baselineCents]), [[3000, 3000]]);
  assert.deepEqual(report.recurring.map(candidate => [candidate.accountId, candidate.nextAvoidableOn, candidate.monthlyCents]),
    [['fictional-covered-account', '2026-11-02', 1500]]);
  assert.deepEqual(report.recurring[0].evidence.map(item => item.sourceReference), sources[0].records.map(row => row.sourceReference));
});

test('rejects conflicting statement identities before using partial coverage as later-charge evidence', () => {
  const accounts = [{ accountId: 'fictional-account', coverage: [{ from: '2026-10-01', through: '2026-11-30' }] }];
  const initial = { id: 'fictional-posting', accountId: 'fictional-account', date: '2026-10-12', kind: 'expense',
    description: 'Example Music', amountCents: -900, sourceReference: { export: locator, record: 2 } };
  const later = { ...initial, date: '2026-11-10', amountCents: -1900 };
  const project = (...entries) => projectFinanceSpending({
    month: '2026-10', through: '2026-10-18', sources: entries.map(row => ({ accounts, records: [row] }))
  });
  const agreeing = project(later, later);
  assert.equal(agreeing.status, 'partial');
  assert.equal(agreeing.latestDebits.size, 1);
  assert.equal([...agreeing.latestDebits.values()][0].date, '2026-11-10');
  for (const conflict of [project(initial, later), project(later, initial)]) {
    assert.equal(conflict.status, 'conflict');
    assert.equal(conflict.latestDebits.size, 0);
    assert.deepEqual(conflict.recurring, []);
  }
});

test('suggests recent fixed monthly charges and keeps their original evidence', () => {
  const row = (id, date, cents = 1100, accountId = 'fictional-account') => ({ id, accountId, date, description: 'Example Music', kind: 'expense', amountCents: -cents, sourceReference: id });
  const recurring = [row('july', '2026-07-08'), row('aug', '2026-08-11'), row('sept', '2026-09-08')];
  const report = inferFinanceRecurringCharges([...recurring, recurring[0], row('other', '2026-07-08', 1100, 'another-account')], { through: '2026-10-10' });
  assert.deepEqual(report.map(candidate => [candidate.name, candidate.monthlyCents, candidate.lastSeen]), [['Example Music', 1100, '2026-09-08']]);
  assert.deepEqual(report[0].evidence.map(item => item.sourceReference), ['july', 'aug', 'sept']);
  assert.deepEqual(inferFinanceRecurringCharges(recurring, { through: '2026-10-25' }), []);
  assert.deepEqual(inferFinanceRecurringCharges([...recurring, row('oct', '2026-10-09', 1800)], { through: '2026-10-20' }), []);
});

test('distinguishes annual timing, missing coverage, processor ambiguity and duplicate statement sources', () => {
  const row = (date, description, accountId = 'bank') => ({ id: `${date}:${description}`, date, description, accountId, amountCents: -12_000, kind: 'expense' });
  const annual = ['2025-10-08', '2026-10-09'].map(date => row(date, 'Example annual'));
  const monthly = ['2026-08-05', '2026-09-06', '2026-10-05'];
  const duplicates = ['bank', 'processor'].flatMap(account => monthly.map(date => row(date, 'Example duplicate', account)));
  const processor = monthly.map(date => row(date, 'PAYPAL *123'));
  const coverage = [{ from: '2025-10-01', through: '2026-10-20' }];
  const accounts = ['bank', 'processor'].map(accountId => ({ accountId, coverage }));
  const report = inferFinanceRecurringCharges([...annual, ...duplicates, ...processor], { accounts, through: '2026-10-20' });
  assert.deepEqual(report.filter(item => !item.blocked).map(item => [item.name, item.annual, item.nextAvoidableOn, item.yearlyCents]),
    [['Example annual', true, '2027-10-09', 12_000]]);
  assert.equal(report.filter(item => item.name === 'Example duplicate' && item.blocked).length, 2);
  assert.match(report.find(item => item.name === 'PAYPAL *123').blocked, /processor/);
  assert.deepEqual(inferFinanceRecurringCharges(annual, { accounts: [{ accountId: 'bank', coverage: [{ from: '2026-07-01', through: '2026-10-20' }] }], through: '2026-10-20' }), []);
  const renamed = monthly.map((date, index) => row(date, index ? 'Example new name' : 'Example old name'));
  assert.deepEqual(inferFinanceRecurringCharges(renamed, { accounts, through: '2026-10-20' }), []);
  const reviewed = renamed.map(entry => ({ ...entry, recurringPayee: 'Example service', sourceReference: entry.id }));
  const [suggestion] = inferFinanceRecurringCharges(reviewed, { accounts, through: '2026-10-20' });
  assert.equal(suggestion.name, 'Example service');
  assert.deepEqual(suggestion.evidence.map(item => item.sourceReference), renamed.map(entry => entry.id));
});

test('parses ANZ posting dates and preserves distinct identical transactions and original row references', () => {
  const line = '09/10/2026,-12.34,"Café Example, North",,,,,';
  const rows = parseFinanceCsv(`${line}\r\n${line}\r\n10/10/2026,15.00,Example refund,,,,,`, locator);
  assert.deepEqual(rows.map(row => [row.date, row.amountCents, row.direction]), [
    ['2026-10-09', -1234, 'debit'], ['2026-10-09', -1234, 'debit'], ['2026-10-10', 1500, 'credit']
  ]);
  assert.equal(rows[0].description, 'Café Example, North');
  assert.notEqual(rows[0].id, rows[1].id);
  assert.deepEqual(rows[1].sourceReference, { export: locator, record: 2 });
  assert.ok(rows.every(row => row.accountId === null && row.kind === 'unclassified'));
  assert.throws(() => parseFinanceCsv('31/09/2026,-12.00,Example,,,,,', locator), /Expected a calendar date/);
  assert.throws(() => parseFinanceCsv('01/09/2026,-12.00,Example,unexpected', locator), /Invalid ANZ/);
});

test('accepts populated eight-column ANZ exports without changing posting identity or amounts', () => {
  const text = '3/7/2026,-15.50,"Example merchant, West",Example account,Example payee,12.34,Example note,10.10';
  const [row] = parseFinanceCsv(text, locator);
  const [compact] = parseFinanceCsv('03/07/2026,-15.50,"Example merchant, West"', locator);
  assert.deepEqual(row, compact);
  assert.equal(row.amountCents, -1550);
  assert.equal(row.kind, 'unclassified');
  assert.equal(row.accountId, null);
  assert.deepEqual(row.sourceReference, { export: locator, record: 1 });
  const accounts = [{ accountId: 'fictional-account', coverage: [{ from: '2026-07-01', through: '2026-10-20' }] }];
  const classify = entry => ({ ...entry, accountId: 'fictional-account', kind: 'expense', category: 'Example category' });
  const report = projectFinanceSpending({ month: '2026-10', through: '2026-10-20',
    sources: [{ accounts, records: [classify(row)] }, { accounts, records: [classify(compact)] }] });
  assert.equal(report.status, 'ready');
  assert.equal(report.categories[0].payees[0].charges.length, 1);
  assert.throws(() => parseFinanceCsv('31/2/2026,-15.50,Example,,,,,', locator), /Expected a calendar date/);
  assert.throws(() => parseFinanceCsv('3/7/2026,-15.50,Example,99.99', locator), /Invalid ANZ/);
});

test('deduplicates agreeing ANZ snapshots without collapsing identical postings and rejects incomplete overlap', () => {
  const line = '09/10/2026,-12.34,Example café,,,,,';
  const accounts = [{ accountId: 'fictional-account', coverage: [{ from: '2026-07-01', through: '2026-10-20' }] }];
  const rows = parseFinanceCsv(`${line}\n${line}`, locator).map(row => ({ ...row, accountId: accounts[0].accountId }));
  const options = { month: '2026-10', through: '2026-10-20' };
  const report = records => projectFinanceSpending({ ...options, sources: records.map(entries => ({ accounts, records: entries })) });
  assert.equal(report([rows, rows]).unclassifiedCount, 2);
  const classified = rows.map(row => ({ ...row, kind: 'expense', category: 'Dining' }));
  assert.equal(report([classified, classified]).categories[0].currentCents, 2468);
  assert.equal(report([rows, rows.slice(0, 1)]).status, 'conflict');
  const normalized = [{ ...rows[0], format: undefined, id: 'fictional-ledger-id' }];
  assert.equal(report([rows, normalized]).status, 'conflict');
});
