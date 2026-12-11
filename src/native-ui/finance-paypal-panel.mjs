import { mountTopicAttachmentPicker } from './topic-attachment-picker.mjs';
import { knowledgeRecordUrl, sameKnowledgeScope } from './topic-knowledge.mjs';
import { indexPayPalBankEvidence, matchingPayPalBankEvidence, parsePayPalEvidence, projectPayPalReports } from './finance-paypal-evidence.mjs';

const pageSize = 25;
const capitalize = text => text[0].toUpperCase() + text.slice(1);
const entryMatches = (entry, query) =>
  [entry.name, entry.type, entry.status, entry.currency, entry.id, entry.date].some(value => value.toLowerCase().includes(query));

function reportLabel(name, entries) {
  if (!entries.length) return name;
  let first = entries[0].date;
  let last = first;
  for (const { date } of entries) {
    if (date < first) first = date;
    if (date > last) last = date;
  }
  return name + ' \u00b7 ' + (first === last ? 'Entries dated ' + first : 'Entries dated ' + first + ' to ' + last);
}

export function mountPayPalEvidence(doc, { host, signal, openBankSource }) {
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
  const reports = new Map();
  let reportScope;
  let groups = [];
  let page = 0;
  let bankSources = [];
  let bankScope;
  let bankConflict = false;
  let bankEvidence = new Map();
  const origin = node('ul');
  origin.setAttribute('aria-label', 'Selected PayPal exports');
  output.append(origin, searchLabel, status, conflict, rows, pager);

  function sourceLink(locator, scope, label) {
    const link = node('a', label);
    link.href = knowledgeRecordUrl(pageUrl, scope, locator.id);
    link.target = '_blank';
    link.rel = 'noopener';
    return link;
  }

  function render() {
    output.hidden = reports.size === 0;
    const query = search.value.trim().toLowerCase();
    const matched = groups.filter(versions => versions.some(({ entry }) => entryMatches(entry, query)));
    const start = page * pageSize;
    const end = Math.min(start + pageSize, matched.length);
    status.textContent = matched.length === 1 ? '1 PayPal entry' : matched.length
      ? 'Showing ' + (start + 1) + ' to ' + end + ' of ' + matched.length + ' entries'
      : query ? 'No PayPal entries match this filter.' : 'These reports have no PayPal entries.';
    pager.hidden = matched.length <= pageSize;
    previous.disabled = page === 0;
    next.disabled = end === matched.length;
    conflict.hidden = !bankConflict;
    rows.replaceChildren(...matched.slice(start, end).map(versions => {
      const row = node('li');
      const disputed = versions.length > 1;
      if (disputed) row.append(node('p', 'The selected PayPal rows disagree for this transaction ID.'));
      for (const { entry, originals } of versions) {
        const observation = node('div');
        const title = [entry.name, entry.type, entry.status].filter(Boolean).join(' \u00b7 ');
        observation.append(node('strong', title || 'PayPal activity'), node('p', entry.date + ' \u00b7 ' + entry.currency),
          node('p', entry.amounts.map(({ label, value }) => capitalize(label) + ' ' + (value || 'unavailable')).join(' \u00b7 ')),
          node('p', entry.id ? 'Transaction ID ' + entry.id : 'Transaction ID unavailable'));
        const evidence = node('ul');
        for (const { locator, scope, label, rowNumber } of originals) {
          const item = node('li', label + ' ');
          item.append(sourceLink(locator, scope, 'Open PayPal CSV row ' + rowNumber));
          evidence.append(item);
        }
        observation.append(evidence);
        row.append(observation);
      }

      const candidates = disputed ? [] : matchingPayPalBankEvidence(versions[0].entry, bankEvidence);
      if (candidates.length) {
        const group = node('ul');
        row.append(node('p', 'Possible bank matches for the same day and AUD amount'), group);
        for (const { accountId, description, sourceReference } of candidates) {
          const item = node('li');
          item.append(accountId + ' \u00b7 ' + description + ' \u00b7 ' + sourceReference.export.path + ' \u00b7 ',
            sourceLink(sourceReference.export, bankScope, 'Open bank CSV row ' + sourceReference.record));
          if (openBankSource) item.append(' ', button('View exact bank row', () => openBankSource(sourceReference)));
          group.append(item);
        }
      }
      return row;
    }));
  }

  function refreshBankEvidence() {
    bankEvidence = reports.size && !bankConflict && sameKnowledgeScope(reportScope, bankScope)
      ? indexPayPalBankEvidence(bankSources) : new Map();
    render();
  }

  function refreshReports() {
    page = 0;
    groups = projectPayPalReports(reports.values());
    origin.replaceChildren(...[...reports].map(([key, { locator, scope, label }]) => {
      const item = node('li');
      const remove = button('Remove', () => {
        reports.delete(key);
        refreshReports();
        (origin.querySelector('button') ?? order).focus();
      });
      remove.setAttribute('aria-label', 'Remove PayPal export ' + label);
      item.append(sourceLink(locator, scope, label), ' ', remove);
      return item;
    }));
    refreshBankEvidence();
  }

  function clear() {
    reports.clear();
    reportScope = undefined;
    search.value = '';
    refreshReports();
  }

  const picker = mountTopicAttachmentPicker(doc, {
    host, signal, kind: 'PayPal', extension: '.csv', loadLabel: 'Load PayPal activity',
    recordLabel: 'Knowledge record for PayPal activity', maxBytes: 4 * 1024 * 1024,
    onLoad({ text, locator, scope }) {
      const entries = parsePayPalEvidence(text, order.value);
      if (reportScope && !sameKnowledgeScope(reportScope, scope)) clear();
      reportScope = scope;
      reports.set(JSON.stringify([locator.id, locator.path, locator.sha256]), { entries, locator, scope, label: reportLabel(locator.name, entries) });
      refreshReports();
    },
    onClear: clear
  });
  root.append(node('summary', 'PayPal activity evidence'), field('PayPal export date order', order), picker, output);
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
