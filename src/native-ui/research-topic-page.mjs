import { mountLinkedTopicView } from './linked-topic-view.mjs';
import { createTopicKnowledgeReader, knowledgeRecordUrl, parseKnowledgeSelection, readVerifiedKnowledgeText, requireSelectionScope, sameKnowledgeScope } from './topic-knowledge.mjs';
import { parseResearchOptions, researchQuoteStatus } from './research-options.mjs';
import { formatFinanceMoney as money } from './finance-dashboard.mjs';

export function mountLinkedResearchTopicPage(container, context, purchases) {
  return mountLinkedTopicView(container, context, { label: 'Research and Purchases',
    mount: (surface, current, topic) => mountResearchTopicPage(surface, current, topic, purchases) });
}

const compatibilityLabel = { verified: 'Verified compatibility', uncertain: 'Compatibility needs checking', incompatible: 'Incompatible' };

function mountResearchTopicPage(container, context, { topicName, returnToTopic }, purchases) {
  const doc = container.ownerDocument;
  const pageUrl = doc.defaultView.location.href;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([lifetime.signal, context.signal]);
  const { host } = context;
  const reader = createTopicKnowledgeReader(host, signal);
  let generation = 0;
  let scope;
  let files = [];
  let selected;
  const comparing = new Set();
  const node = (tag, text) => {
    const element = doc.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const button = (text, run) => {
    const control = node('button', text);
    control.type = 'button';
    control.addEventListener('click', run, { signal });
    return control;
  };
  const field = (label, input) => {
    const wrapper = node('label', label);
    input.setAttribute('aria-label', label);
    wrapper.append(input);
    return wrapper;
  };
  const date = node('input');
  date.type = 'date';
  const now = new Date();
  date.value = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  const record = node('input');
  const attachments = node('select');
  const status = node('p');
  status.setAttribute('role', 'status');
  const comparison = node('div');
  comparison.className = 'cc-research-comparison';
  const equipment = node('div');
  const shortlist = node('fieldset');
  shortlist.hidden = true;
  const sourceHeading = node('p');

  function source(id, label) {
    const link = node('a', label);
    link.href = knowledgeRecordUrl(pageUrl, scope, id);
    link.target = '_blank';
    link.rel = 'noopener';
    return link;
  }

  function renderComparison() {
    comparison.replaceChildren();
    for (const option of selected?.data.options ?? []) {
      if (!comparing.has(option.id)) continue;
      const card = node('section');
      card.setAttribute('aria-label', option.name);
      const quote = option.quote;
      const quoteStatus = researchQuoteStatus(quote, date.value);
      card.append(node('h3', option.name), node('p', compatibilityLabel[option.compatibility]), node('p', option.finding),
        source(option.evidence ?? selected.locator.id, 'Open option evidence'));
      if (quote) {
        card.append(node('p', `${money(quote.cents)} · ${quoteStatus} · Quote ${quote.version}`),
          node('p', `Checked ${quote.checkedOn}${quote.expiresOn ? ` · Expires ${quote.expiresOn}` : ''}`),
          node('p', quote.deliveryOn ? `Quoted delivery ${quote.deliveryOn}` : 'Delivery date unverified'),
          source(quote.evidence ?? selected.locator.id, 'Open quote evidence'));
      } else card.append(node('p', quoteStatus));
      if (quote && (quoteStatus === 'Current quote' || quoteStatus === 'Expiry unverified') && option.compatibility !== 'incompatible') {
        const preview = button(`Preview ${option.name} in Finances`, () => purchases.open(context.props.topicId, {
          title: option.name, cents: quote.cents, locator: selected.locator, scope,
          note: `${compatibilityLabel[option.compatibility]} · ${quoteStatus} · Quote ${quote.version}`
        }));
        const actions = node('p');
        actions.append(preview);
        card.append(actions);
      }
      comparison.append(card);
    }
  }

  function render() {
    shortlist.replaceChildren(node('legend', 'Options to compare'));
    shortlist.hidden = !selected;
    equipment.replaceChildren();
    sourceHeading.replaceChildren();
    if (selected) {
      sourceHeading.append(source(selected.locator.id, selected.locator.name));
      for (const option of selected.data.options) {
        const check = node('input');
        check.type = 'checkbox';
        check.checked = comparing.has(option.id);
        check.onchange = () => {
          if (check.checked) comparing.add(option.id);
          else comparing.delete(option.id);
          renderComparison();
        };
        shortlist.append(field(option.name, check));
      }
      if (selected.data.equipment.length) equipment.append(node('h2', 'Equipment history'));
      for (const asset of selected.data.equipment) {
        equipment.append(node('h3', asset.name));
        const list = node('ul');
        for (const { type, date, evidence } of asset.history) {
          const row = node('li');
          row.append(source(evidence, `${type.charAt(0).toUpperCase()}${type.slice(1)} ${date}`));
          list.append(row);
        }
        for (const [label, id] of [['Manual', asset.manual], ['Warranty', asset.warranty]]) {
          if (!id) continue;
          const row = node('li');
          row.append(source(id, label));
          list.append(row);
        }
        equipment.append(list);
      }
    }
    renderComparison();
  }

  function clearFiles() {
    generation += 1;
    files = [];
    attachments.replaceChildren();
    read.disabled = true;
  }

  function ensureScope(before, after) {
    if (sameKnowledgeScope(before, after)) return;
    files = [];
    attachments.replaceChildren();
    selected = undefined;
    comparing.clear();
    render();
    throw new Error('The Knowledge store changed. Select the source again.');
  }

  async function run(action) {
    const request = ++generation;
    const current = () => request === generation && !signal.aborted;
    find.disabled = read.disabled = true;
    status.textContent = '';
    try { await action(current); }
    catch (error) { if (current()) status.textContent = host.redact(error.message); }
    finally {
      if (!signal.aborted) {
        find.disabled = false;
        read.disabled = !files.length;
      }
    }
  }

  const find = button('Find research attachments', () => {
    clearFiles();
    void run(async current => {
      const selection = parseKnowledgeSelection(record.value, pageUrl);
      const actual = await reader.scope();
      requireSelectionScope(selection, actual);
      if (!current()) return;
      if (scope && !sameKnowledgeScope(scope, actual)) {
        selected = undefined;
        comparing.clear();
        render();
      }
      scope = actual;
      const candidates = await reader.attachments(selection.id, '.json');
      if (!current()) return;
      files = candidates;
      attachments.replaceChildren(...files.map((file, index) => {
        const option = node('option', file.name);
        option.value = String(index);
        return option;
      }));
      status.textContent = files.length ? 'Select a verified research attachment.' : 'This record has no verified JSON attachment.';
    });
  });
  const read = button('Load research options', () => void run(async current => {
    const locator = files[Number(attachments.value)];
    const before = await reader.scope();
    if (!current()) return;
    ensureScope(scope, before);
    const text = await readVerifiedKnowledgeText({ locator, readAttachment: reader.attachment, signal });
    const after = await reader.scope();
    if (!current()) return;
    ensureScope(before, after);
    selected = { locator, data: parseResearchOptions(text) };
    comparing.clear();
    for (const option of selected.data.options.slice(0, 2)) comparing.add(option.id);
    render();
    status.textContent = `Loaded ${locator.name}.`;
  }));
  read.disabled = true;
  record.addEventListener('input', clearFiles, { signal });
  attachments.addEventListener('change', () => { generation += 1; }, { signal });
  date.addEventListener('change', renderComparison, { signal });
  const unsubscribe = host.subscribe(() => {
    if (host.connection.connected && host.connection.canRead) return;
    clearFiles();
    selected = undefined;
    comparing.clear();
    render();
    status.textContent = 'Connect with read access to open the selected Knowledge source.';
  });

  const page = node('section');
  page.className = 'cc-cooking cc-research';
  const styles = node('link');
  styles.rel = 'stylesheet';
  styles.href = new URL('./cooking.css', import.meta.url).href;
  page.append(styles, button('Back to Topic', returnToTopic), node('h1', `Research and Purchases · ${topicName}`),
    field('Knowledge record ID or link', record), find, field('Verified research attachment', attachments), read, status, sourceHeading,
    field('Review date', date), shortlist, comparison, equipment);
  container.replaceChildren(page);
  return { dispose() { lifetime.abort(); unsubscribe(); page.remove(); } };
}
