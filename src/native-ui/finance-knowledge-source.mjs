import { parseFinanceCsv } from './finance-csv.mjs';
import { compareFinanceSpending } from './finance-spending.mjs';
import { inferFinanceRecurringCharges, latestFinanceDebits } from './finance-recurring.mjs';
import { readVerifiedKnowledgeText } from './topic-knowledge.mjs';

export async function readFinanceKnowledgeSource({ locator, readAttachment, signal }) {
  const text = await readVerifiedKnowledgeText({ locator, readAttachment, signal });
  const { id, path, sha256 } = locator;
  return parseFinanceCsv(text, { id, path, sha256 });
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
  if ([...statementsByAccount.values()].some(disagreeOnOverlap)) {
    return { ...spending, status: 'conflict', categories: [], recurring: [] };
  }
  const usableCoverage = spending.status === 'ready' || spending.status === 'needs-classification';
  return { ...spending, recurring: usableCoverage ? inferFinanceRecurringCharges(transactions, { through, accounts }) : [],
    latestDebits: spending.status === 'conflict' ? new Map() : latestFinanceDebits(transactions) };
}
