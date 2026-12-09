function parseRows(text) {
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

function amountInCents(value) {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/u.exec(value);
  if (!match) throw new TypeError('Expected an amount with at most two decimal places');
  const cents = Number(match[2]) * 100 + Number((match[3] ?? '').padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) throw new TypeError('Amount exceeds exact cent representation');
  return match[1] === '-' ? -cents : cents;
}

const requiredFields = ['transaction_id', 'date', 'account', 'amount', 'description'];

/** Parse a normalized ledger while retaining rows that still need a spending classification. */
export function parseFinanceCsv(text, sourceReference) {
  const [header, ...rows] = parseRows(text);
  const names = header?.map(value => value.trim().toLowerCase());
  if (!names || new Set(names).size !== names.length || requiredFields.some(name => !names.includes(name))) {
    throw new TypeError('CSV must contain transaction_id, date, account, amount and description columns');
  }
  const columns = new Map(names.map((name, index) => [name, index]));
  return rows.map((row, index) => {
    if (row.length !== names.length) throw new TypeError(`Unexpected number of columns in transaction record ${index + 1}`);
    const get = name => row[columns.get(name)]?.trim();
    const id = get('transaction_id');
    const accountId = get('account');
    const kind = get('kind') || 'unclassified';
    if (!id || !accountId || !['expense', 'refund', 'other', 'unclassified'].includes(kind)) throw new TypeError(`Invalid identity or kind in transaction record ${index + 1}`);
    return {
      id, accountId, kind,
      date: get('date'), amountCents: amountInCents(get('amount')),
      description: get('description'), category: get('category') || undefined, direction: get('direction') || undefined,
      sourceReference: { export: sourceReference, record: index + 1 }
    };
  });
}
