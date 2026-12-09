import { mountLinkedTopicView } from './linked-topic-view.mjs';
import { createTopicKnowledgeReader, knowledgeRecordUrl } from './topic-knowledge.mjs';
import { mountTopicAttachmentPicker } from './topic-attachment-picker.mjs';
import { parseResearchOptions, researchQuoteStatus, verifyEquipmentEvidence } from './research-options.mjs';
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

  async function showAcceptedQuotes(loaded, links) {
    const active = () => selected === loaded && !signal.aborted && host.connection.connected && host.connection.canRead;
    try {
      const response = await host.request('command-center.v1.supplier-outbound.purchases', {
        schemaVersion: 1, topicId: context.props.topicId, view: 'source'
      });
      if (!active()) return;
      const quotes = new Map((response.result ?? response).purchases.map(quote => [quote.id, quote]));
      for (const [asset, line] of links) {
        const quote = quotes.get(asset.acceptedQuote.purchaseId);
        if (quote?.quoteRevision !== asset.acceptedQuote.quoteRevision || !quote?.confirmedAt || !quote.financeTopicId) {
          line.textContent = 'The linked quote confirmation is unavailable.';
          continue;
        }
        line.replaceChildren(`Quote confirmed ${quote.confirmedAt.slice(0, 10)} · ${money(quote.cents)} planned for ${quote.paymentOn} · `,
          button('Open planned payment in Finances', () => {
            if (active()) host.navigation.openPage({ id: 'finances', params: { topicId: quote.financeTopicId } });
          }));
      }
    } catch {
      if (active()) for (const [, line] of links) line.textContent = 'The linked quote confirmation is unavailable.';
    }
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
          title: option.name, cents: quote.cents, locator: selected.locator, scope: selected.scope,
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
      const quoteLinks = [];
      for (const asset of selected.data.equipment) {
        equipment.append(node('h3', asset.name));
        const list = node('ul');
        for (const { type, date, evidence } of asset.history) {
          list.append(evidenceRow(evidence, `${type.charAt(0).toUpperCase()}${type.slice(1)} ${date}`));
        }
        for (const [label, id] of [['Manual', asset.manual], ['Warranty', asset.warranty]]) {
          if (!id) continue;
          list.append(evidenceRow(id, label));
        }
        if (asset.acceptedQuote) {
          const line = node('li', 'Checking the linked quote confirmation…');
          line.setAttribute('aria-live', 'polite');
          list.append(line);
          quoteLinks.push([asset, line]);
        }
        equipment.append(list);
      }
      if (quoteLinks.length) void showAcceptedQuotes(selected, quoteLinks);
    }
    renderComparison();
  }

  const picker = mountTopicAttachmentPicker(doc, { host, signal, kind: 'research', clearOnSelectionChange: true,
    onLoad({ text, locator, scope }) {
      selected = { locator, scope, data: parseResearchOptions(text) };
      comparing.clear();
      for (const option of selected.data.options.slice(0, 2)) comparing.add(option.id);
      render();
    },
    onClear() { selected = undefined; comparing.clear(); render(); }
  });
  date.addEventListener('change', renderComparison, { signal });

  const page = node('section');
  page.className = 'cc-cooking cc-research';
  const styles = node('link');
  styles.rel = 'stylesheet';
  styles.href = new URL('./cooking.css', import.meta.url).href;
  page.append(styles, button('Back to Topic', returnToTopic), node('h1', `Research and Purchases · ${topicName}`),
    picker, sourceHeading, field('Review date', date), shortlist, comparison, equipment);
  container.replaceChildren(page);
  return { dispose() { lifetime.abort(); page.remove(); } };
}
