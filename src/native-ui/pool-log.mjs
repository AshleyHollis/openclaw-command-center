import { readPoolLog } from './pool-log-format.mjs';

export function renderPoolLog(container, text, { saveEntry, fromRoutine = false, focusEntryId, createFollowUp } = {}) {
  let log;
  try { log = readPoolLog(text); }
  catch (error) { container.textContent = `${error.message} Open Source to inspect the Note.`; return { markdown: '' }; }
  if (!log) return null;
  const document = container.ownerDocument;
  const make = (tag, label) => {
    const node = document.createElement(tag);
    node.textContent = label;
    return node;
  };
  const history = document.createElement('section');
  history.className = 'pool-log';
  history.setAttribute('aria-label', 'Pool treatment history');
  history.append(make('h3', 'Pool treatment history'));
  if (!log.entries.length) history.append(make('p', 'No pool checks or treatments recorded.'));
  const list = document.createElement('ol');
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const amount = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 21 });
  let openEntry;
  if (saveEntry) {
    const { form, open } = createEntryForm(document, saveEntry, fromRoutine);
    openEntry = open;
    const add = make('button', 'Log pool check or treatment');
    add.type = 'button';
    add.className = 'btn btn--primary';
    add.addEventListener('click', () => open(undefined, add));
    history.append(add, form);
  }
  function rowFor(entry) {
    const row = document.createElement('li');
    const time = make('time', date.format(new Date(entry.at)));
    time.dateTime = entry.at;
    row.append(time, make('p', entry.kind === 'check' ? entry.additions.length ? 'Check and treatment' : 'Check — no treatment' : 'Treatment'));
    if (entry.readings) row.append(make('p', entry.readings));
    if (entry.additions.length) {
      const additions = document.createElement('ul');
      for (const item of entry.additions) additions.append(make('li', `${item.product} · ${amount.format(item.amount)} ${item.unit}`));
      row.append(additions);
    }
    if (openEntry) {
      const correct = make('button', 'Correct entry');
      correct.type = 'button';
      correct.className = 'btn btn--sm';
      correct.setAttribute('aria-label', `Correct entry from ${time.textContent}`);
      correct.addEventListener('click', () => openEntry(entry, correct));
      row.append(correct);
    }
    if (createFollowUp && entry.additions.length) {
      const followUp = make('button', 'Create restock to-do');
      followUp.type = 'button';
      followUp.className = 'btn btn--sm';
      const status = make('p', '');
      status.setAttribute('role', 'status');
      followUp.addEventListener('click', async () => {
        followUp.disabled = true;
        status.textContent = 'Checking Workboard…';
        try {
          await createFollowUp(entry);
          status.textContent = 'Linked restock to-do is in Workboard.';
        } catch {
          status.textContent = 'Workboard did not confirm the to-do. You can retry this same entry.';
          followUp.disabled = false;
        }
      });
      row.append(followUp, status);
    }
    return row;
  }
  const requested = log.entries.findIndex(entry => entry.id === focusEntryId);
  if (focusEntryId !== undefined && requested < 0) history.append(make('p', 'The linked pool log entry is unavailable.'));
  if (requested >= 25) {
    const linked = document.createElement('ul');
    linked.append(rowFor(log.entries[requested]));
    history.append(make('h4', 'Linked entry'), linked, make('h4', 'Recent entries'));
  }
  if (log.entries.length) {
    const timeline = requested >= 25 ? log.entries.filter((_, index) => index !== requested) : log.entries;
    let shown = 0;
    const more = make('button', 'Show older entries');
    more.type = 'button';
    more.className = 'btn btn--sm';
    const next = () => {
      const rows = timeline.slice(shown, shown + 25).map(rowFor);
      if (requested >= shown && requested < shown + rows.length && requested < 25) {
        rows[requested - shown].prepend(make('strong', 'Linked entry'));
      }
      list.append(...rows);
      shown += rows.length;
      more.hidden = shown >= timeline.length;
      return rows[0];
    };
    next();
    more.addEventListener('click', () => { const row = next(); row.tabIndex = -1; row.focus(); });
    history.append(list, more);
  }
  container.replaceChildren(history);
  return { markdown: text.slice(0, log.lines.fenceStart) + text.slice(log.lines.fenceEnd) };
}

function createEntryForm(document, saveEntry, fromRoutine) {
  const make = (tag, text) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  };
  const button = (text, type = 'button') => {
    const control = make('button', text);
    control.type = type;
    control.className = type === 'submit' ? 'btn btn--primary' : 'btn';
    return control;
  };
  const field = (parent, text, control) => {
    const label = make('label', text);
    label.append(control);
    parent.append(label);
    return control;
  };
  const form = make('form');
  form.className = 'pool-log-form';
  form.hidden = true;
  const fields = make('fieldset');
  const title = make('legend', 'Log a pool check or treatment');
  fields.append(title);
  const at = field(fields, 'Date and time', make('input')); at.type = 'datetime-local'; at.required = true;
  const checked = field(fields, 'Water was checked', make('input')); checked.type = 'checkbox';
  const readings = field(fields, 'Readings (optional)', make('input')); readings.maxLength = 240;
  const additions = make('div');
  const add = button('Add a product');
  const status = make('p'); status.setAttribute('role', 'status');
  const submit = button('Save log entry', 'submit');
  const cancel = button('Cancel');
  const rows = [];
  let original;
  let originalLocalTime;
  let entryId;
  let trigger;
  function addRow(value) {
    const group = make('fieldset'); group.append(make('legend', 'Product added'));
    const product = field(group, 'Product name', make('input')); product.required = true; product.maxLength = 100;
    const amount = field(group, 'Amount', make('input')); amount.type = 'number'; amount.inputMode = 'decimal'; amount.step = 'any'; amount.required = true;
    const unit = field(group, 'Unit', make('input')); unit.required = true; unit.maxLength = 24;
    if (value) {
      product.value = value.product;
      amount.value = value.amount;
      unit.value = value.unit;
    }
    const row = { product, amount, unit };
    const remove = button('Remove product');
    remove.addEventListener('click', () => {
      rows.splice(rows.indexOf(row), 1);
      group.remove();
      add.disabled = false;
      add.focus();
    });
    group.append(remove);
    additions.append(group);
    rows.push(row);
    add.disabled = rows.length >= 12;
    return product;
  }
  add.addEventListener('click', () => addRow().focus());
  function open(entry, opener) {
    if (!form.hidden) { if (!fields.disabled) at.focus(); return; }
    trigger = opener;
    original = entry;
    entryId = entry?.id ?? crypto.randomUUID();
    const date = entry ? new Date(entry.at) : new Date();
    originalLocalTime = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    title.textContent = entry ? 'Correct pool log entry' : 'Log a pool check or treatment';
    at.value = originalLocalTime;
    checked.checked = entry ? entry.kind === 'check' : fromRoutine;
    readings.value = entry?.readings ?? '';
    status.textContent = '';
    rows.length = 0;
    additions.replaceChildren();
    add.disabled = false;
    for (const item of entry?.additions ?? []) addRow(item);
    form.hidden = false;
    at.focus();
  }
  cancel.addEventListener('click', () => { form.hidden = true; trigger?.focus(); });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    status.textContent = '';
    fields.disabled = true;
    try {
      const date = new Date(at.value);
      if (!Number.isFinite(date.getTime())) throw new Error('Enter a valid date and time.');
      const observedAt = original && originalLocalTime === at.value ? original.at : date.toISOString();
      const entry = {
        id: entryId,
        at: observedAt,
        kind: checked.checked ? 'check' : 'treatment',
        additions: rows.map(row => ({ product: row.product.value.trim(), amount: row.amount.valueAsNumber, unit: row.unit.value.trim() }))
      };
      if (readings.value.trim()) entry.readings = readings.value.trim();
      await saveEntry(entry);
    } catch (error) { status.textContent = error.message; }
    finally { fields.disabled = false; }
  });
  const actions = make('div');
  actions.className = 'pool-log-actions';
  actions.append(add, submit, cancel);
  fields.append(additions, actions);
  form.append(fields, status);
  return { form, open };
}
