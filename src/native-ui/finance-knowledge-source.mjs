import { parseFinanceCsv } from './finance-csv.mjs';
import { compareFinanceSpending } from './finance-spending.mjs';
import { inferFinanceRecurringCharges } from './finance-recurring.mjs';

/** Read the exact original from a caller-scoped Knowledge attachment action. */
export async function readFinanceKnowledgeSource({ locator, readAttachment, signal }) {
  const { id, path, sha256 } = locator;
  if (!id || !path || !/^[0-9a-f]{64}$/u.test(sha256)) throw new TypeError('Select an exact Knowledge attachment');

  const parts = [];
  let size;
  let offset = 0;
  for (;;) {
    signal?.throwIfAborted();
    const chunk = await readAttachment({ id, path, sha256, offset });
    signal?.throwIfAborted();
    if (chunk?.sha256 !== sha256 || chunk.offset !== offset || !Number.isSafeInteger(chunk.size) || chunk.size < 0 ||
        (size !== undefined && size !== chunk.size) || typeof chunk.data !== 'string' || chunk.data.length > 65_536) {
      throw new Error('The selected Knowledge attachment could not be verified');
    }
    size = chunk.size;
    const decoded = atob(chunk.data);
    const end = offset + decoded.length;
    const expectedNext = end === chunk.size ? null : end;
    if (btoa(decoded) !== chunk.data || end > chunk.size || chunk.nextOffset !== expectedNext || (expectedNext !== null && end === offset)) {
      throw new Error('The Knowledge attachment returned incomplete bytes');
    }
    parts.push(Uint8Array.from(decoded, character => character.charCodeAt(0)));
    if (expectedNext === null) break;
    offset = expectedNext;
  }
  const original = new Uint8Array(size);
  let position = 0;
  for (const part of parts) {
    original.set(part, position);
    position += part.length;
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', original));
  signal?.throwIfAborted();
  const hex = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  if (hex !== sha256) throw new Error('The selected Knowledge attachment changed');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(original);
  return parseFinanceCsv(text, { id, path, sha256 });
}

/** Combine declared statement windows for the selected exports. File rows never establish coverage. */
export async function loadFinanceSpending({ month, through, sources, readAttachment, signal }) {
  const loaded = [];
  for (const { locator, accounts } of sources) {
    const records = await readFinanceKnowledgeSource({ locator, readAttachment, signal });
    loaded.push({ accounts, records });
  }
  signal?.throwIfAborted();
  return projectFinanceSpending({ month, through, sources: loaded });
}

/** Recalculate a report from selected, verified originals without fetching again. */
export function projectFinanceSpending({ month, through, sources }) {
  const accountWindows = new Map();
  const transactions = [];
  for (const { accounts, records } of sources) {
    const selectedAccounts = new Set(accounts.map(entry => entry.accountId));
    if (records.some(record => !selectedAccounts.has(record.accountId))) {
      throw new Error('A transaction belongs to an account outside the selected statement coverage');
    }
    for (const record of records) transactions.push(record);
    for (const { accountId, coverage } of accounts) {
      let intervals = accountWindows.get(accountId);
      if (!intervals) accountWindows.set(accountId, intervals = []);
      for (const interval of coverage) intervals.push(interval);
    }
  }
  const accounts = Array.from(accountWindows, ([accountId, coverage]) => ({ accountId, coverage }));
  const spending = compareFinanceSpending({ month, through, accounts, transactions });
  const usableCoverage = spending.status === 'ready' || spending.status === 'needs-classification';
  return { ...spending, recurring: usableCoverage ? inferFinanceRecurringCharges(transactions, { through: spending.periods[0].through }) : [] };
}
