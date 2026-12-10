import { mountLinkedTopicView } from './linked-topic-view.mjs';
import { createTopicKnowledgeReader, knowledgeRecordUrl } from './topic-knowledge.mjs';
import { mountTopicAttachmentPicker } from './topic-attachment-picker.mjs';
import { compareCurrentResearchQuotes, parseResearchOptions, researchQuoteStatus, verifyEquipmentEvidence } from './research-options.mjs';
import { formatFinanceMoney as money } from './finance-dashboard.mjs';

export function mountLinkedResearchTopicPage(container, context, purchases) {
  return mountLinkedTopicView(container, context, { label: 'Research and Purchases',
    mount: (surface, current, topic) => mountResearchTopicPage(surface, current, topic, purchases) });
}

const compatibilityLabel = { verified: 'Verified compatibility', uncertain: 'Compatibility needs checking', incompatible: 'Incompatible' };

function mountResearchTopicPage(container, context, { topicName, topicRevision, returnToTopic }, purchases) {
  const doc = container.ownerDocument;
  const pageUrl = doc.defaultView.location.href;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([lifetime.signal, context.signal]);
  const { host } = context;
  const reader = createTopicKnowledgeReader(host, signal);
  const returning = purchases?.takeResearch(context.props.topicId);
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
  const quoteComparison = node('div');
  const comparison = node('div');
  comparison.className = 'cc-research-comparison';
  const equipment = node('div');
  const shortlist = node('fieldset');
  shortlist.hidden = true;
  const sourceHeading = node('p');

  function source(id, label) {
    const link = node('a', label);
    link.href = knowledgeRecordUrl(pageUrl, selected.scope, id);
    link.target = '_blank';
    link.rel = 'noopener';
    return link;
  }

  function evidenceRow(reference, label) {
    const row = node('li');
    if (typeof reference === 'string') {
      row.append(source(reference, label));
      return row;
    }
    const detail = node('details');
    const status = node('p');
    const expected = selected;
    let opening = 0;
    status.setAttribute('role', 'status');
    detail.append(node('summary', label), status);
    detail.addEventListener('toggle', async () => {
      const request = ++opening;
      const active = () => request === opening && !signal.aborted && selected === expected && detail.open &&
        host.connection.connected && host.connection.canRead;
      status.replaceChildren();
      if (!active()) return;
      status.textContent = 'Checking the recorded attachment version…';
      try {
        const id = await verifyEquipmentEvidence(reader, expected.scope, reference);
        if (active()) status.replaceChildren(source(id, 'Open Knowledge evidence'));
      } catch {
        if (active()) status.textContent = 'The recorded evidence version is unavailable.';
      }
    }, { signal });
    row.append(detail);
    return row;
  }

  async function showAcceptedQuotes(loaded, entries) {
    const active = () => selected === loaded && !signal.aborted && host.connection.connected && host.connection.canRead;
    const topicId = context.props.topicId;
    const attachment = { ...loaded.scope, id: loaded.locator.id, path: loaded.locator.path, sha256: loaded.locator.sha256 };
    try {
      const [response, annotations] = await Promise.all([
        host.request('command-center.v1.supplier-outbound.purchases', { schemaVersion: 1, topicId, view: 'source' }),
        host.request('command-center.v1.research.equipment-links', { schemaVersion: 1, topicId, attachment })
      ]);
      if (!active()) return;
      const quotes = new Map((response.result ?? response).purchases.map(quote => [quote.id, quote]));
      const saved = new Map((annotations.result ?? annotations).links.map(link => [link.assetIndex, link]));
      for (const [assetIndex, asset, line] of entries) {
        let link = saved.get(assetIndex);
        const currentQuote = () => link ? link : asset.acceptedQuote;
        const matchedQuote = () => {
          const target = currentQuote();
          const quote = quotes.get(target?.purchaseId);
          return quote?.quoteRevision === target?.quoteRevision && quote?.confirmedAt && quote.financeTopicId ? quote : null;
        };
        const summary = node('div');
        const renderQuote = () => {
          const quote = matchedQuote();
          summary.replaceChildren();
          if (quote) {
            summary.append(`Quote confirmed ${quote.confirmedAt.slice(0, 10)} · ${money(quote.cents)} planned for ${quote.paymentOn} · `,
              button('Open planned payment in Finances', () => {
                if (active()) host.navigation.openPage({ id: 'finances',
                  params: { topicId: quote.financeTopicId, purchaseReceipt: quote.receiptId } });
              }));
          } else if (currentQuote()?.purchaseId) summary.textContent = 'The linked quote confirmation is unavailable.';
        };
        line.replaceChildren(summary);
        renderQuote();
        if (!host.connection.canWrite || (!quotes.size && !currentQuote()?.purchaseId) || assetIndex >= 500 || !Number.isSafeInteger(topicRevision)) {
          line.hidden = !summary.textContent;
          continue;
        }
        const pick = node('select');
        const none = node('option', 'No linked quote');
        none.value = '';
        pick.append(none);
        for (const quote of quotes.values()) {
          const option = node('option', `${quote.title} · ${money(quote.cents)}`);
          option.value = quote.id;
          pick.append(option);
        }
        pick.value = matchedQuote()?.id ?? '';
        const status = node('p');
        status.setAttribute('role', 'status');
        let attempt;
        let busy = false;
        let changed = false;
        const sync = () => {
          save.disabled = busy || !active() || !host.connection.canWrite || changed || (!attempt && pick.value === (currentQuote()?.purchaseId ?? ''));
          pick.disabled = busy || Boolean(attempt) || changed;
          save.textContent = attempt ? 'Retry quote link save' : 'Save quote link';
        };
        const save = button('Save quote link', async () => {
          if (save.disabled) return;
          if (!attempt) {
            const quote = quotes.get(pick.value);
            attempt = { schemaVersion: 1, topicId, attachment, assetIndex, expectedRevision: link?.revision ?? 0,
              expectedTopicRevision: topicRevision, purchaseId: quote?.id ?? null, quoteRevision: quote?.quoteRevision ?? null,
              logicalOperationId: crypto.randomUUID() };
          }
          busy = true;
          status.textContent = 'Checking the equipment attachment…';
          sync();
          try {
            await verifyEquipmentEvidence(reader, loaded.scope, loaded.locator);
            if (!active() || !host.connection.canWrite) return;
            const response = await host.request('command-center.v1.research.equipment-link-save', attempt);
            if (!active()) return;
            link = response.result ?? response;
            status.textContent = link.purchaseId ? 'Quote linked to equipment.' : 'Quote link removed.';
            attempt = undefined;
            renderQuote();
          } catch (error) {
            if (!active()) return;
            if (['conflict', 'not-applied', 'not-found', 'invalid-request', 'unauthenticated'].includes(error.code)) {
              changed = true;
              attempt = undefined;
            }
            status.textContent = host.redact(error.message);
          } finally { busy = false; if (active()) sync(); }
        });
        pick.addEventListener('change', sync, { signal });
        const controls = node('details');
        controls.append(node('summary', link?.purchaseId || asset.acceptedQuote ? 'Change linked quote' : 'Link a confirmed quote'),
          field(`Confirmed quote for ${asset.name}`, pick), save, status);
        line.append(controls);
        sync();
      }
    } catch {
      if (active()) for (const [, asset, line] of entries) {
        if (asset.acceptedQuote) line.textContent = 'The linked quote confirmation is unavailable.';
        else line.hidden = true;
      }
    }
  }

  function renderComparison(focusOptionId) {
    const options = (selected?.data.options ?? []).filter(option => comparing.has(option.id));
    const quotes = compareCurrentResearchQuotes(options, date.value);
    const headings = new Map();
    quoteComparison.replaceChildren();
    comparison.replaceChildren();
    if (quotes.length > 1) {
      const table = node('table');
      table.className = 'cc-research-quote-table';
      const columns = table.createTHead().insertRow();
      for (const label of ['Option', 'Quote', 'Above lowest', 'Quoted delivery']) {
        const column = node('th', label);
        column.scope = 'col';
        columns.append(column);
      }
      table.createCaption().textContent = 'Current compatible quotes';
      const rows = table.createTBody();
      for (const { id, name, quote } of quotes) {
        const row = rows.insertRow();
        const option = node('th');
        option.scope = 'row';
        const details = button(name, () => headings.get(id).focus());
        details.setAttribute('aria-label', 'View ' + name + ' details');
        option.append(details);
        row.append(option, node('td', money(quote.cents)), node('td', money(quote.cents - quotes[0].quote.cents)),
          node('td', quote.deliveryOn ?? 'Unverified'));
      }
      quoteComparison.append(table);
    }
    for (const option of options) {
      const card = node('section');
      card.setAttribute('aria-label', option.name);
      const quote = option.quote;
      const quoteStatus = researchQuoteStatus(quote, date.value);
      const heading = node('h3', option.name);
      heading.tabIndex = -1;
      headings.set(option.id, heading);
      card.append(heading, node('p', compatibilityLabel[option.compatibility]), node('p', option.finding),
        source(option.evidence ?? selected.locator.id, 'Open option evidence'));
      if (quote) {
        card.append(node('p', `${money(quote.cents)} · ${quoteStatus} · Quote ${quote.version}`),
          node('p', `Checked ${quote.checkedOn}${quote.expiresOn ? ` · Expires ${quote.expiresOn}` : ''}`),
          node('p', quote.deliveryOn ? `Quoted delivery ${quote.deliveryOn}` : 'Delivery date unverified'),
          source(quote.evidence ?? selected.locator.id, 'Open quote evidence'));
      } else card.append(node('p', quoteStatus));
      if (purchases && quote && (quoteStatus === 'Current quote' || quoteStatus === 'Expiry unverified') && option.compatibility !== 'incompatible') {
        const preview = button(`Preview ${option.name} in Finances`, () => purchases.open(context.props.topicId, {
          title: option.name, cents: quote.cents, locator: selected.locator, scope: selected.scope,
          optionId: option.id, comparisonIds: [...comparing], reviewOn: date.value,
          note: `${compatibilityLabel[option.compatibility]} · ${quoteStatus} · Quote ${quote.version}`
        }));
        const actions = node('p');
        actions.append(preview);
        card.append(actions);
      }
      comparison.append(card);
    }
    headings.get(focusOptionId)?.focus();
  }

  function render(focusOptionId) {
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
      const quoteLinks = [];
      for (const [assetIndex, asset] of selected.data.equipment.entries()) {
        equipment.append(node('h3', asset.name));
        const list = node('ul');
        for (const { type, date, evidence } of asset.history) {
          list.append(evidenceRow(evidence, `${type.charAt(0).toUpperCase()}${type.slice(1)} ${date}`));
        }
        for (const [label, id] of [['Manual', asset.manual], ['Warranty', asset.warranty]]) {
          if (!id) continue;
          list.append(evidenceRow(id, label));
        }
        const line = node('li', asset.acceptedQuote ? 'Checking the linked quote confirmation…' : undefined);
        list.append(line);
        quoteLinks.push([assetIndex, asset, line]);
        equipment.append(list);
      }
      if (quoteLinks.length) void showAcceptedQuotes(selected, quoteLinks);
    }
    renderComparison(focusOptionId);
  }

  const picker = mountTopicAttachmentPicker(doc, { host, signal, kind: 'research', clearOnSelectionChange: true, initialSelection: returning,
    onLoad({ text, locator, scope, restored }) {
      selected = { locator, scope, data: parseResearchOptions(text) };
      comparing.clear();
      if (restored) {
        date.value = returning.reviewOn;
        for (const id of returning.comparisonIds) comparing.add(id);
      } else {
        for (const option of selected.data.options.slice(0, 2)) comparing.add(option.id);
      }
      render(restored ? returning.optionId : undefined);
    },
    onClear() { selected = undefined; comparing.clear(); render(); }
  });
  date.addEventListener('change', () => renderComparison(), { signal });

  const page = node('section');
  page.className = 'cc-cooking cc-research';
  const styles = node('link');
  styles.rel = 'stylesheet';
  styles.href = new URL('./cooking.css', import.meta.url).href;
  page.append(styles, button('Back to Topic', returnToTopic), node('h1', `Research and Purchases · ${topicName}`),
    picker, sourceHeading, field('Review date', date), shortlist, quoteComparison, comparison, equipment);
  container.replaceChildren(page);
  return { dispose() { lifetime.abort(); page.remove(); } };
}
