export function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let quoteClosed = false;
  const finishField = () => {
    row.push(field);
    field = '';
    quoteClosed = false;
  };
  const finishRow = () => {
    finishField();
    if (row.some(value => value !== '')) rows.push(row);
    row = [];
  };
  for (let index = text.charCodeAt(0) === 0xfeff ? 1 : 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character !== '"') field += character;
      else if (text[index + 1] === '"') { field += '"'; index += 1; }
      else { quoted = false; quoteClosed = true; }
      continue;
    }
    if (character === ',') { finishField(); continue; }
    if (character === '\r' || character === '\n') {
      finishRow();
      if (character === '\r' && text[index + 1] === '\n') index += 1;
      continue;
    }
    if (quoteClosed || (character === '"' && field !== '')) throw new TypeError('Invalid CSV quoting');
    if (character === '"') quoted = true;
    else field += character;
  }
  if (quoted) throw new TypeError('Unterminated CSV field');
  if (row.length || field || quoteClosed) finishRow();
  return rows;
}

export function amountInCents(value) {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/u.exec(value);
  if (!match) throw new TypeError('Expected an amount with at most two decimal places');
  const cents = Number(match[2]) * 100 + Number((match[3] ?? '').padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) throw new TypeError('Amount exceeds exact cent representation');
  return match[1] === '-' ? -cents : cents;
}

export function parseFinanceDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) throw new TypeError('Expected a calendar date');
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new TypeError('Expected a calendar date');
  return date;
}

const anzDate = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u;

function anzRecords(rows, sourceReference) {
  const occurrences = new Map();
  return rows.map((row, index) => {
    const [dateText, amountText, rawDescription, ...extra] = row;
    const parts = anzDate.exec(dateText.trim());
    // The eight-column export may populate ancillary fields. Date, signed amount and narrative keep their original positions.
    const unexpectedFields = row.length !== 8 && extra.some(field => field.trim());
    if (!parts || !amountText?.trim() || !rawDescription?.trim() || unexpectedFields) {
      throw new TypeError(`Invalid ANZ transaction record ${index + 1}`);
    }
    const date = `${parts[3]}-${parts[2].padStart(2, '0')}-${parts[1].padStart(2, '0')}`;
    parseFinanceDate(date);
    const amountCents = amountInCents(amountText.trim());
    const identity = JSON.stringify([date, amountCents, rawDescription]);
    const occurrence = (occurrences.get(identity) ?? 0) + 1;
    occurrences.set(identity, occurrence);
    return { id: `anz:${identity}:${occurrence}`, format: 'anz', accountId: null, kind: 'unclassified', date,
      amountCents, description: rawDescription.trim(), direction: amountCents < 0 ? 'debit' : 'credit',
      sourceReference: { export: sourceReference, record: index + 1 } };
  });
}

const requiredFields = ['transaction_id', 'date', 'account', 'amount', 'description'];

/** Parse an ANZ export or normalized ledger with references to the original rows. */
export function parseFinanceCsv(text, sourceReference) {
  const [header, ...rows] = parseCsvRows(text);
  if (header && anzDate.test(header[0].trim())) return anzRecords([header, ...rows], sourceReference);
  const names = header?.map(value => value.trim().toLowerCase());
  if (!names || new Set(names).size !== names.length || requiredFields.some(name => !names.includes(name))) {
    throw new TypeError('Select a headerless ANZ export or a ledger with transaction_id, date, account, amount and description columns');
  }
  const columns = new Map(names.map((name, index) => [name, index]));
  return rows.map((row, index) => {
    if (row.length !== names.length) throw new TypeError(`Unexpected number of columns in transaction record ${index + 1}`);
    const get = name => row[columns.get(name)]?.trim();
    const id = get('transaction_id');
    const accountId = get('account');
    const kind = get('kind') || 'unclassified';
    if (!id || !accountId || !['expense', 'refund', 'other', 'unclassified'].includes(kind)) throw new TypeError(`Invalid identity or kind in transaction record ${index + 1}`);
    const date = get('date');
    parseFinanceDate(date);
    return {
      id, accountId, kind,
      date, amountCents: amountInCents(get('amount')),
      description: get('description'), category: get('category') || undefined, direction: get('direction') || undefined,
      recurringPayee: get('payee') || undefined,
      sourceReference: { export: sourceReference, record: index + 1 }
    };
  });
}
