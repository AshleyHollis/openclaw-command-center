import { mountTopicAttachmentPicker } from './topic-attachment-picker.mjs';
import { knowledgeRecordUrl, sameKnowledgeScope } from './topic-knowledge.mjs';
import { indexPayPalBankEvidence, matchingPayPalBankEvidence, parsePayPalEvidence } from './finance-paypal-evidence.mjs';

const pageSize = 25;
const capitalize = text => text[0].toUpperCase() + text.slice(1);

export function mountPayPalEvidence(doc, { host, signal }) {
  const pageUrl = doc.defaultView.location.href;
  const node = (tag, text) => {
    const element = doc.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const field = (text, input) => {
    const label = node('label', text);
    label.append(input);
    return label;
  };
  const button = (text, use) => {
    const control = node('button', text);
    control.type = 'button';
    control.addEventListener('click', use, { signal });
    return control;
  };
  const root = node('details');
  root.className = 'cc-paypal-evidence';
  const order = node('select');
  for (const [value, label] of [['', 'Choose date order'], ['dmy', 'Day / month / year'], ['mdy', 'Month / day / year']]) {
    const option = node('option', label);
    option.value = value;
    order.append(option);
  }
  const output = node('section');
  const search = node('input');
  search.type = 'search';
  const searchLabel = field('Filter PayPal activity', search);
  const rows = node('ul');
  const status = node('p');
  status.setAttribute('role', 'status');
  const previous = button('Previous PayPal entries', () => { page -= 1; render(); });
  const next = button('Next PayPal entries', () => { page += 1; render(); });
  const pager = node('div');
  pager.append(previous, next);
  const conflict = node('p', 'Review the conflicting bank exports before comparing payments.');
  let report;
  let page = 0;
  let bankSources = [];
  let bankScope;
  let bankConflict = false;
  let bankEvidence = new Map();
  const origin = node('p');
  output.append(origin, searchLabel, status, conflict, rows, pager);

  function sourceLink(locator, scope, label) {
    const link = node('a', label);
    link.href = knowledgeRecordUrl(pageUrl, scope, locator.id);
    link.target = '_blank';
    link.rel = 'noopener';
    return link;
  }

  function render() {
    output.hidden = !report;
    if (!report) {
      origin.replaceChildren();
      rows.replaceChildren();
      return;
    }
    const query = search.value.trim().toLowerCase();
    const matched = report.entries.filter(entry =>
      [entry.name, entry.type, entry.status, entry.currency, entry.id, entry.date].some(value => value.toLowerCase().includes(query)));
    const start = page * pageSize;
    const end = Math.min(start + pageSize, matched.length);
    status.textContent = matched.length ? 'Showing ' + (start + 1) + ' to ' + end + ' of ' + matched.length + ' entries'
      : query ? 'No PayPal entries match this filter.' : 'This export has no PayPal entries.';
    pager.hidden = matched.length <= pageSize;
    previous.disabled = page === 0;
    next.disabled = end === matched.length;
    conflict.hidden = !bankConflict;
    rows.replaceChildren(...matched.slice(start, end).map(entry => {
      const row = node('li');
      const title = [entry.name, entry.type, entry.status].filter(Boolean).join(' \u00b7 ');
      row.append(node('strong', title || 'PayPal activity'), node('p', entry.date + ' \u00b7 ' + entry.currency),
        node('p', entry.amounts.map(({ label, value }) => capitalize(label) + ' ' + (value || 'unavailable')).join(' \u00b7 ')),
        node('p', entry.id ? 'Transaction ID ' + entry.id : 'Transaction ID unavailable'),
        sourceLink(report.locator, report.scope, 'Open PayPal CSV row ' + entry.rowNumber));
      const repeatedId = entry.id && report.idCounts.get(entry.id) > 1;
      if (repeatedId) row.append(node('p', 'This transaction ID appears on multiple rows in the export.'));
      const candidates = repeatedId ? [] : matchingPayPalBankEvidence(entry, bankEvidence);
      if (candidates.length) {
        const group = node('ul');
        row.append(node('p', 'Possible bank matches for the same day and AUD amount'), group);
        for (const { accountId, description, sourceReference } of candidates) {
          const item = node('li');
          item.append(accountId + ' \u00b7 ' + description + ' \u00b7 ',
            sourceLink(sourceReference.export, bankScope, 'Open bank CSV row ' + sourceReference.record));
          group.append(item);
        }
      }
      return row;
    }));
  }

  function refreshBankEvidence() {
    bankEvidence = report && !bankConflict && sameKnowledgeScope(report.scope, bankScope)
      ? indexPayPalBankEvidence(bankSources) : new Map();
    render();
  }

  function clear() {
    report = undefined;
    bankEvidence.clear();
    search.value = '';
    page = 0;
    render();
  }

  const picker = mountTopicAttachmentPicker(doc, {
    host, signal, kind: 'PayPal', extension: '.csv', loadLabel: 'Load PayPal activity',
    recordLabel: 'Knowledge record for PayPal activity', maxBytes: 4 * 1024 * 1024, clearOnSelectionChange: true,
    onLoad({ text, locator, scope }) {
      const entries = parsePayPalEvidence(text, order.value);
      const idCounts = new Map();
      for (const { id } of entries) idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
      report = { entries, idCounts, locator, scope };
      origin.replaceChildren(sourceLink(locator, scope, locator.name));
      refreshBankEvidence();
    },
    onClear: clear
  });
  root.append(node('summary', 'PayPal activity evidence'), field('PayPal export date order', order), picker, output);
  order.addEventListener('change', clear, { signal });
  search.addEventListener('input', () => { page = 0; render(); }, { signal });
  render();
  return {
    root,
    setBankSources(sources, scope, hasConflict = false) {
      bankSources = sources;
      bankScope = scope;
      bankConflict = hasConflict;
      refreshBankEvidence();
    }
  };
}
