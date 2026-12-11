import { mountTopicAttachmentPicker } from './topic-attachment-picker.mjs';
import { createTopicKnowledgeReader, knowledgeRecordUrl } from './topic-knowledge.mjs';
import { formatFinanceMoney as money } from './finance-dashboard.mjs';
import { comparePolicyOptions, compareWatchedProduct, maxSavingsComparisonBytes, parseSavingsComparisons, policyCostWithOneExcess, savingsRefreshLabel, savingsReviewTiming } from './savings-comparison.mjs';
import { mountSavingsWatch } from './savings-watch-controls.mjs';

const timingLabel = { current: 'Current at review date', expired: 'Expired', future: 'Checked after review date', unverified: 'Current availability or expiry unverified' };
const unitLabel = { ml: 'L', g: 'kg', each: 'item' };

export function mountSavingsComparisonPanel(doc, context) {
  const { host, signal, topicId, topicRevision } = context;
  const knowledge = createTopicKnowledgeReader(host, signal);
  const pageUrl = doc.defaultView.location.href;
  let selected;
  const node = (tag, value) => {
    const element = doc.createElement(tag);
    if (value !== undefined) element.textContent = value;
    return element;
  };
  const date = node('input');
  date.type = 'date';
  const today = new Date();
  date.value = new Date(today.getTime() - today.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  const localDay = date.value;
  const dateLabel = node('label', 'Savings review date');
  dateLabel.append(date);
  const output = node('div');
  const container = node('details');
  container.className = 'cc-savings-comparison';
  const summary = node('summary', 'Watched deals and insurance renewals');
  const reviews = node('div');
  const products = node('div');
  const policies = node('div');
  const source = (id, label) => {
    const link = node('a', label);
    link.href = knowledgeRecordUrl(pageUrl, selected.scope, id ?? selected.locator.id);
    link.target = '_blank';
    link.rel = 'noopener';
    return link;
  };
  function insuranceEvidence(evidence, linkLabel, provider) {
    const group = node('div');
    if (!evidence) {
      group.append(source(null, 'Open comparison source'));
      return group;
    }
    const { scope } = selected;
    const check = node('button', 'Check linked evidence');
    check.type = 'button';
    check.setAttribute('aria-label', `Check linked evidence for ${provider}`);
    const status = node('p');
    status.setAttribute('role', 'status');
    check.addEventListener('click', async () => {
      if (check.getAttribute('aria-disabled') === 'true') return;
      check.setAttribute('aria-disabled', 'true');
      status.textContent = 'Checking Knowledge record…';
      try {
        await knowledge.checkRecord(evidence, scope);
        if (!signal.aborted && group.isConnected) status.textContent = 'Linked Knowledge record is available.';
      } catch {
        if (!signal.aborted && group.isConnected) status.textContent = 'Linked Knowledge record could not be verified.';
      } finally {
        check.removeAttribute('aria-disabled');
      }
    }, { signal });
    group.append(source(evidence, linkLabel), ' ', check, status);
    return group;
  }
  function insuranceSchedule(policyIndex) {
    const panel = node('details');
    const checkOn = node('input');
    checkOn.type = 'date';
    checkOn.required = true;
    const label = node('label', 'Pre-renewal check date');
    label.append(checkOn);
    const review = node('button', 'Review insurance check');
    review.type = 'button';
    const stage = node('button', 'Stage disabled insurance check');
    stage.type = 'button';
    stage.hidden = true;
    const status = node('p');
    status.setAttribute('role', 'status');
    const result = node('div');
    const original = selected;
    let pending;
    let stagedRunId;
    let generation = 0;
    checkOn.addEventListener('input', () => {
      generation += 1;
      pending = stagedRunId = undefined;
      stage.hidden = true;
      stage.textContent = 'Stage disabled insurance check';
      review.removeAttribute('aria-disabled');
      status.textContent = '';
      result.replaceChildren();
    }, { signal });
    review.addEventListener('click', async () => {
      if (review.getAttribute('aria-disabled') === 'true' || !checkOn.reportValidity()) return;
      const expectedRevision = watch?.insuranceReviewRevision(original);
      if (expectedRevision === undefined) {
        status.textContent = 'Watch this comparison before reviewing its pre-renewal check.';
        return;
      }
      const currentGeneration = ++generation;
      const isCurrent = () => !signal.aborted && panel.isConnected && generation === currentGeneration;
      review.setAttribute('aria-disabled', 'true');
      result.replaceChildren();
      pending = stagedRunId = undefined;
      stage.hidden = true;
      stage.textContent = 'Stage disabled insurance check';
      status.textContent = 'Verifying the watched comparison and linked records…';
      try {
        const input = {
          schemaVersion: 1, topicId, expectedTopicRevision: topicRevision, expectedRevision,
          recordId: original.locator.id, sha256: original.locator.sha256, policyIndex, checkOn: checkOn.value
        };
        const response = await host.request('command-center.v1.finance-plan.insurance-schedule-preview', input);
        if (!isCurrent()) return;
        const preview = response.result ?? response;
        const list = node('ul');
        for (const item of preview.sources) {
          const label = `${item.kind === 'policy' ? 'Current policy' : 'Quote'} · ${item.provider}`;
          const record = item.recordId ? source(item.recordId, label) : label;
          const version = item.version ? `Version ${item.version.revision}` : item.recordId ? 'Version unavailable' : 'No linked record';
          const row = node('li');
          row.append(record, ` · ${version}`);
          list.append(row);
        }
        result.replaceChildren(node('p', `${preview.name} · Renewal ${preview.renewalOn}`),
          node('p', `Proposed check ${preview.checkOn} at 9 am (${preview.timeZone}).`), list);
        status.textContent = 'Schedule preview ready.';
        if (preview.canStage === true && preview.sources.some(record => record.version) && host.connection.canWrite) {
          pending = { ...input, reviewDigest: preview.reviewDigest, logicalOperationId: crypto.randomUUID() };
          stage.hidden = false;
        }
      } catch (error) {
        if (isCurrent()) status.textContent = host.redact(error.message || 'The insurance check could not be verified.');
      } finally {
        if (isCurrent()) review.removeAttribute('aria-disabled');
      }
    }, { signal });
    stage.addEventListener('click', async () => {
      if (stage.disabled || !pending) return;
      stage.disabled = review.disabled = checkOn.disabled = true;
      status.textContent = stagedRunId ? 'Checking the native Scheduler…' : 'Staging the disabled insurance check…';
      try {
        const response = stagedRunId
          ? await host.request('command-center.v1.finance-plan.insurance-schedule-status', { schemaVersion: 1, topicId, runId: stagedRunId })
          : await host.request('command-center.v1.finance-plan.insurance-schedule-stage', pending);
        if (signal.aborted || !panel.isConnected) return;
        const receipt = response.result ?? response;
        stagedRunId ??= receipt.runId;
        stage.textContent = 'Check staged insurance job';
        status.textContent = receipt.status === 'staged'
          ? 'The insurance check is staged and disabled in OpenClaw.'
          : 'OpenClaw is staging the insurance check in the Primary Conversation.';
      } catch (error) {
        if (!signal.aborted && panel.isConnected) status.textContent = host.redact(error.message || 'The insurance staging result could not be verified.');
      } finally {
        stage.disabled = review.disabled = checkOn.disabled = false;
      }
    }, { signal });
    panel.append(node('summary', 'Pre-renewal evidence check'), label, review, status, result, stage);
    return panel;
  }
  const checkDate = item => `Checked ${item.checkedOn} · ${item.expiresOn ? `Expires ${item.expiresOn}` : 'Expiry unverified'}`;
  const availability = item => item.available === true ? 'Available at check' : item.available === false ? 'Unavailable at check' : 'Availability unverified';
  const pack = item => `${item.count} × ${item.size} ${item.unit}`;
  const market = item => item.market && [item.market.store, item.market.area, item.market.channel].filter(Boolean).join(' · ');
  const deliveryFee = item => item.market?.channel === 'delivery'
    ? [node('p', item.deliveryFeeCents === null ? 'Delivery fee unverified' : `Delivery fee ${money(item.deliveryFeeCents)} per order`)]
    : [];
  const listText = (values, empty = 'None recorded') => values === null ? 'Unverified' : values.join(', ') || empty;

  function productPanel(item, index) {
    const section = node('section');
    section.setAttribute('aria-label', item.name);
    section.dataset.savingsProduct = String(index);
    const quantity = node('input');
    quantity.type = 'number';
    quantity.min = '1';
    quantity.step = '1';
    quantity.value = String(item.quantity);
    quantity.setAttribute('aria-label', `Planned packs for ${item.name}`);
    const label = node('label', 'Planned packs');
    label.append(quantity);
    const options = node('ul');
    const scopeMessage = item.market?.store ? 'Price scope does not match the selected store and fulfilment'
      : 'Shopping area or fulfilment channel differs or is unverified';
    function refresh() {
      const planned = quantity.validity.valid ? quantity.valueAsNumber : NaN;
      options.replaceChildren(...compareWatchedProduct(item, date.value, planned).map(offer => {
        const row = node('li');
        row.dataset.savingsOffer = String(offer.offerIndex);
        const delivery = offer.market?.channel === 'delivery';
        const saving = offer.savingCents === null ? 'Comparable saving unverified'
          : offer.savingCents >= 0 ? `${money(offer.savingCents)} estimated ${delivery ? 'item ' : ''}saving`
          : `${money(-offer.savingCents)} more at planned quantity${delivery ? ' for items' : ''}`;
        const regular = offer.multibuy ? ' regular price' : '';
        const price = offer.cents === null ? 'Price unverified' : `${money(offer.cents)} per pack${regular} · ${money(offer.unitCents)} per ${unitLabel[offer.unit]}`;
        row.append(node('strong', offer.provider), node('p', `${pack(offer)} · ${price}`),
          node('p', `${checkDate(offer)} · ${availability(offer)} · ${timingLabel[offer.status]}`),
          ...(offer.market ? [node('p', market(offer))] : []),
          ...deliveryFee(offer),
          node('p', !offer.match ? 'Different product or pack size' : !offer.marketMatch ? scopeMessage : saving));
        if (offer.multibuy) {
          const { packCount, totalCents, maxBundles } = offer.multibuy;
          const limit = maxBundles === null ? '' : ` · Limit ${maxBundles} ${maxBundles === 1 ? 'bundle' : 'bundles'}`;
          row.append(node('p', `Multi-buy · ${packCount} packs for ${money(totalCents)} · ${money(offer.promotionUnitCents)} per ${unitLabel[offer.unit]}${limit}`));
          if (offer.totalCents !== null) {
            row.append(node('p', `${offer.eligiblePacks} of ${planned} planned packs qualify · ${money(offer.totalCents)} ${delivery ? 'item ' : ''}total`));
          }
        }
        row.append(source(offer.evidence, 'Open offer evidence'));
        if (offer.listingUrl) {
          const listing = node('a', 'Open retailer listing');
          listing.href = offer.listingUrl;
          listing.target = '_blank';
          listing.rel = 'noopener noreferrer';
          row.append(' · ', listing);
        }
        return row;
      }));
    }
    quantity.addEventListener('input', refresh);
    refresh();
    const usualPrice = item.usual.cents === null ? 'unverified' : money(item.usual.cents);
    section.append(node('h4', item.name), node('p', `Watched pack ${pack(item)} · Usual price ${usualPrice} at ${item.usual.provider}`),
      node('p', `Usual price · ${checkDate(item.usual)} · ${availability(item.usual)}`),
      ...(item.market ? [node('p', `${item.market.store ? 'Selected store' : 'Shopping area'} · ${market(item)}`)] : []),
      ...(item.usual.market ? [node('p', `Usual price checked at ${market(item.usual)}`)] : []),
      ...deliveryFee(item.usual),
      source(item.usual.evidence, 'Open usual price evidence'), label, options);
    return section;
  }

  function policyCostTable(entries) {
    const table = node('table');
    table.className = 'cc-policy-cost-table';
    table.createCaption().textContent = 'Annual premium and excess';
    const headers = table.createTHead().insertRow();
    for (const label of ['Policy', 'Premium', 'Excess', 'With one excess']) {
      const header = node('th', label);
      header.scope = 'col';
      headers.append(header);
    }
    const body = table.createTBody();
    const price = cents => cents === null ? 'Unknown' : money(cents);
    for (const { policy, detail, current } of entries) {
      const row = body.insertRow();
      const provider = node('th');
      provider.scope = 'row';
      const link = node('button', policy.provider);
      link.type = 'button';
      link.setAttribute('aria-label', current ? 'View current policy details' : 'View ' + policy.provider + ' quote details');
      link.addEventListener('click', () => detail.focus(), { signal });
      provider.append(link);
      if (current) provider.append(node('small', 'Current'));
      row.append(provider, node('td', price(policy.premiumCents)), node('td', price(policy.excessCents)),
        node('td', price(policyCostWithOneExcess(policy))));
    }
    return table;
  }

  function policyPanel(item, index) {
    const section = node('section');
    section.setAttribute('aria-label', item.name);
    section.dataset.savingsPolicy = String(index);
    const excess = offer => offer.excessCents === null ? 'excess unverified' : `${money(offer.excessCents)} excess`;
    const current = node('div');
    const currentDetail = node('p', `Current policy · ${item.current.provider} · ${money(item.current.premiumCents)} per year · ${excess(item.current)}`);
    currentDetail.tabIndex = -1;
    const costs = [{ policy: item.current, detail: currentDetail, current: true }];
    current.append(currentDetail,
      node('p', `Cover · ${listText(item.current.cover)}`), node('p', `Exclusions · ${listText(item.current.exclusions)}`),
      insuranceEvidence(item.current.evidence, 'Open current policy evidence', item.current.provider));
    const quotes = node('ul');
    comparePolicyOptions(item, date.value).forEach((quote, quoteIndex) => {
      const row = node('li');
      const difference = quote.premiumDifference >= 0 ? `${money(quote.premiumDifference)} lower annual premium` : `${money(-quote.premiumDifference)} higher annual premium`;
      const gap = quote.gapDays === null ? 'Coverage gap unverified' : quote.gapDays > 0 ? `Potential ${quote.gapDays}-day coverage gap` : 'No date gap in the recorded periods';
      const detail = node('strong', quote.provider);
      detail.dataset.savingsQuote = String(quoteIndex);
      detail.tabIndex = -1;
      if (quote.status === 'current') costs.push({ policy: quote, detail });
      row.append(detail, node('p', `${money(quote.premiumCents)} per year · ${excess(quote)} · ${difference}`),
        node('p', `${checkDate(quote)} · ${timingLabel[quote.status]}`), node('p', `Cover · ${listText(quote.cover)}`),
        node('p', `Exclusions · ${listText(quote.exclusions)}`), node('p', `Current cover missing from quote · ${listText(quote.missingCover)}`),
        node('p', `New exclusions · ${listText(quote.newExclusions)}`),
        node('p', `Proposed start ${quote.startsOn ?? 'unverified'} · ${gap}`), insuranceEvidence(quote.evidence, 'Open insurance quote evidence', quote.provider));
      quotes.append(row);
    });
    section.append(node('h4', item.name), node('p', `Renewal ${item.renewalOn}`));
    if (costs.length > 1) {
      section.append(policyCostTable(costs), node('p', 'With one excess adds one recorded excess to the annual premium. Review cover, exclusions and dates for each quote.'));
    }
    section.append(current, quotes);
    if (Number.isSafeInteger(topicRevision)) section.append(insuranceSchedule(index));
    return section;
  }

  function render() {
    reviews.replaceChildren();
    products.replaceChildren();
    policies.replaceChildren();
    if (!selected || !date.value) return;
    const next = savingsReviewTiming(selected.data, date.value);
    reviews.append(source(selected.locator.id, savingsRefreshLabel(selected.locator.name)));
    if (selected.data.refresh) reviews.append(node('p', `Update observed ${selected.data.refresh.observedOn}`));
    if (next.dueOn) reviews.append(node('p', `${next.due ? 'Source review due' : 'Next source review'} ${next.dueOn}`));
    if (next.timely.length) {
      const notice = node('ul');
      for (const event of next.timely) notice.append(node('li', `${event.name} · ${event.date}`));
      reviews.append(node('h3', 'Coming up'), notice);
    }
    if (selected.data.products.length) products.append(node('h3', 'Watched products'), ...selected.data.products.map(productPanel));
    if (selected.data.policies.length) policies.append(node('h3', 'Insurance renewals'), ...selected.data.policies.map(policyPanel));
  }

  function show(value) {
    selected = value;
    watch?.select(value);
    render();
  }
  const watch = Number.isSafeInteger(topicRevision) ? mountSavingsWatch(doc, { host, signal, topicId, topicRevision, today: localDay,
    onPreview(value, upcoming) {
      if (upcoming) date.value = upcoming.reviewOn;
      show(value);
      const target = upcoming?.target;
      const policyDestination = target?.quoteIndex === undefined ? 'h4' : `[data-savings-quote="${target.quoteIndex}"]`;
      const focus = target?.kind === 'product'
        ? products.querySelector(`[data-savings-product="${target.index}"] [data-savings-offer="${target.offerIndex}"]`)
        : target?.kind === 'policy' ? policies.querySelector(`[data-savings-policy="${target.index}"] ${policyDestination}`) : null;
      const destination = focus ?? reviews;
      destination.tabIndex = -1;
      destination.focus();
    },
    onStatus(due, count, updates) {
      const details = [due ? 'Review due' : '', count ? `${count} coming up` : '', updates ? `${updates} source ${updates === 1 ? 'update' : 'updates'} to review` : ''].filter(Boolean);
      summary.textContent = ['Watched deals and insurance renewals', ...details].join(' · ');
    }
  }) : null;
  const picker = mountTopicAttachmentPicker(doc, { host, signal, kind: 'savings', recordLabel: 'Knowledge record for savings comparisons',
    maxBytes: maxSavingsComparisonBytes, clearOnSelectionChange: true,
    onLoad({ text, locator, scope }) { show({ locator, scope, data: parseSavingsComparisons(text) }); },
    onClear() { show(); }
  });
  date.addEventListener('change', render, { signal });
  output.append(reviews, products, policies);
  container.append(summary, ...(watch ? [watch.root] : []), picker, ...(watch ? [watch.watch, watch.watchNote] : []), dateLabel, output);
  return container;
}
