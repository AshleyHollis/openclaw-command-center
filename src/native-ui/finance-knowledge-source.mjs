import { parseFinanceCsv } from './finance-csv.mjs';
import { compareFinanceSpending } from './finance-spending.mjs';
import { inferFinanceRecurringCharges, latestFinanceDebits } from './finance-recurring.mjs';
import { readVerifiedKnowledgeText, sameKnowledgeScope } from './topic-knowledge.mjs';

export async function readFinanceKnowledgeSource({ locator, readAttachment, signal }) {
  const text = await readVerifiedKnowledgeText({ locator, readAttachment, signal });
  const { id, path, sha256 } = locator;
  return parseFinanceCsv(text, { id, path, sha256 });
}

export async function findSelectedFinanceStatement(reader, selection) {
  if (!sameKnowledgeScope(selection, await reader.scope())) throw new Error('The saved statement belongs to another Knowledge store.');
  const matches = (await reader.attachments(selection.id, '.csv')).filter(file =>
    file.path === selection.path && file.sha256 === selection.sha256);
  if (matches.length !== 1) throw new Error('The saved statement version is unavailable.');
  return matches[0];
}

export async function readSelectedFinanceStatement(reader, selection, signal) {
  const locator = await findSelectedFinanceStatement(reader, selection);
  const original = await readFinanceKnowledgeSource({ locator, readAttachment: reader.attachment, signal });
  const headerless = original[0]?.format === 'anz';
  const records = headerless && selection.coverage.length === 1
    ? original.map(row => ({ ...row, accountId: selection.coverage[0].accountId })) : original;
  const lastPosting = new Map();
  for (const { accountId, date } of records) {
    if (!lastPosting.has(accountId) || date > lastPosting.get(accountId)) lastPosting.set(accountId, date);
  }
  if (!records.length || lastPosting.size !== selection.coverage.length ||
      selection.coverage.some(({ accountId }) => !lastPosting.has(accountId))) {
    throw new Error('Saved coverage does not match the accounts in the statement.');
  }
  await findSelectedFinanceStatement(reader, selection);
  if (!sameKnowledgeScope(selection, await reader.scope())) throw new Error('The saved statement belongs to another Knowledge store.');
  signal?.throwIfAborted();
  return { locator, selection, records, accounts: selection.coverage.map(({ accountId, from, through }) =>
    ({ accountId, coverage: [{ from, through }], lastPosting: lastPosting.get(accountId) })) };
}

async function readFinanceEvidenceExport({ reader, reference, scope, signal }) {
  const unavailable = () => new Error('The original statement row is unavailable.');
  const { recordId, path, sha256 } = reference;
  signal?.throwIfAborted();
  const selectedScope = await reader.scope();
  signal?.throwIfAborted();
  if (scope && !sameKnowledgeScope(scope, selectedScope)) throw unavailable();
  const matches = (await reader.attachments(recordId, '.csv')).filter(file => file.sha256 === sha256 && (!path || file.path === path));
  if (matches.length !== 1) throw unavailable();
  signal?.throwIfAborted();
  const [locator] = matches;
  const postings = await readFinanceKnowledgeSource({ locator, readAttachment: reader.attachment, signal });
  const originals = await reader.attachments(recordId, '.csv');
  if (!originals.some(file => file.path === locator.path && file.sha256 === locator.sha256) ||
      !sameKnowledgeScope(selectedScope, await reader.scope())) throw unavailable();
  signal?.throwIfAborted();
  return { locator, postings, scope: selectedScope };
}

export async function readFinancePostingEvidence({ reader, reference, scope, signal }) {
  const { locator, postings, scope: originalScope } = await readFinanceEvidenceExport({ reader, reference, scope, signal });
  const posting = postings[reference.row - 1];
  if (!posting) throw new Error('The original statement row is unavailable.');
  return { locator, posting, scope: originalScope };
}

export async function verifyFinanceCancellationEvidence({ reader, cancellations, scope, signal }) {
  const activeScope = scope ?? await reader.scope();
  const byExport = new Map();
  for (const item of cancellations) {
    const { recordId, sha256 } = item.evidence;
    const key = JSON.stringify([recordId, sha256]);
    if (!byExport.has(key)) byExport.set(key, []);
    byExport.get(key).push(item);
  }
  const verified = [];
  for (const items of byExport.values()) {
    signal?.throwIfAborted();
    const reference = items[0].evidence;
    const original = await readFinanceEvidenceExport({ reader, reference, scope: activeScope, signal }).catch(() => null);
    if (original) {
      const { path, sha256 } = original.locator;
      verified.push({
        selection: { ...activeScope, id: reference.recordId, path, sha256 },
        items: items.filter(({ evidence }) => original.postings[evidence.row - 1])
      });
    }
  }
  signal?.throwIfAborted();
  const matches = byExport.size > 1 ? await Promise.all(verified.map(({ selection }) =>
    findSelectedFinanceStatement(reader, selection).catch(() => null))) : verified;
  if (!sameKnowledgeScope(activeScope, await reader.scope())) return [];
  signal?.throwIfAborted();
  const verifiedItems = new Set(verified.flatMap(({ items }, index) => matches[index] ? items : []));
  return cancellations.filter(item => verifiedItems.has(item));
}

/** Combine declared statement windows for the selected exports. File rows never establish coverage. */
export async function loadFinanceSpending({ month, through, sources, readAttachment, signal }) {
  const loaded = [];
  for (const { locator, accounts } of sources) {
    const records = await readFinanceKnowledgeSource({ locator, readAttachment, signal });
    const account = accounts.length === 1 ? accounts[0].accountId : null;
    loaded.push({ accounts, records: records.map(row => row.format === 'anz' ? { ...row, accountId: account } : row) });
  }
  signal?.throwIfAborted();
  return projectFinanceSpending({ month, through, sources: loaded });
}

const covered = (date, intervals) => intervals.some(({ from, through }) => date >= from && date <= through);

function disagreeOnOverlap(statements) {
  if (!statements.some(statement => statement.raw)) return false;
  const postingDays = new Set(statements.flatMap(statement => [...statement.days.keys()]));
  for (const day of postingDays) {
    const overlapping = statements.filter(statement => covered(day, statement.coverage));
    if (overlapping.length < 2 || !overlapping.some(statement => statement.raw)) continue;
    if (overlapping.some(statement => !statement.raw)) return true;
    const signatures = overlapping.map(statement => JSON.stringify([...(statement.days.get(day) ?? [])].sort()));
    if (new Set(signatures).size > 1) return true;
  }
  return false;
}

/** Recalculate a report from selected, verified originals without fetching again. */
export function projectFinanceSpending({ month, through, sources }) {
  const accountWindows = new Map();
  const statementsByAccount = new Map();
  const transactions = [];
  for (const { accounts, records } of sources) {
    const accountStatements = new Map(accounts.map(({ accountId, coverage }) => [accountId, { coverage, days: new Map(), raw: false }]));
    if (accountStatements.size !== accounts.length || records.some(record => !accountStatements.has(record.accountId))) {
      throw new Error('A transaction belongs to an account outside the selected statement coverage');
    }
    for (const record of records) {
      const statement = accountStatements.get(record.accountId);
      if (record.format === 'anz') statement.raw = true;
      if (!covered(record.date, statement.coverage)) continue;
      transactions.push(record);
      const sameDay = statement.days.get(record.date) ?? [];
      sameDay.push(record.id);
      statement.days.set(record.date, sameDay);
    }
    for (const { accountId, coverage } of accounts) {
      let intervals = accountWindows.get(accountId);
      if (!intervals) accountWindows.set(accountId, intervals = []);
      for (const interval of coverage) intervals.push(interval);
      const statements = statementsByAccount.get(accountId) ?? [];
      statements.push(accountStatements.get(accountId));
      statementsByAccount.set(accountId, statements);
    }
  }
  const accounts = Array.from(accountWindows, ([accountId, coverage]) => ({ accountId, coverage }));
  const spending = compareFinanceSpending({ month, through, accounts, transactions });
  if (spending.status === 'conflict' || [...statementsByAccount.values()].some(disagreeOnOverlap)) {
    return { ...spending, status: 'conflict', categories: [], recurring: [], latestDebits: new Map() };
  }
  return { ...spending, recurring: inferFinanceRecurringCharges(transactions, { through, accounts }),
    latestDebits: latestFinanceDebits(transactions) };
}
