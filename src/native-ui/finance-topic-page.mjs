import { projectFinanceSpending, readFinanceKnowledgeSource, verifyFinanceCancellationEvidence } from './finance-knowledge-source.mjs';
import { mountFinanceDashboard } from './finance-dashboard.mjs';
import { mountFinanceCashPanel } from './finance-cash-panel.mjs';
import { mountLinkedTopicView } from './linked-topic-view.mjs';
import { createNativeTopicNavigation } from './topic-navigation.mjs';
import { createTopicKnowledgeReader, knowledgeRecordUrl, parseKnowledgeSelection, requireSelectionScope, sameKnowledgeScope } from './topic-knowledge.mjs';
import { verifyTopicPurchasePreview } from './topic-purchase-preview.mjs';
import { mountSavingsComparisonPanel } from './savings-comparison-panel.mjs';
import { mountFinanceStatementEvidence } from './finance-statement-evidence.mjs';
import { mountFinanceStatementSelectionControls } from './finance-statement-selection-controls.mjs';
import { mountPayPalEvidence } from './finance-paypal-panel.mjs';
import { mountFinancePlanControls } from './finance-plan-controls.mjs';
import { mountFinanceBillControls } from './finance-bill-controls.mjs';
import { mountSubscriptionReview } from './subscription-review-controls.mjs';

/** Keep entered assumptions for each Topic during the current authorized UI activation. */
export function createFinancePlanDrafts(host) {
  const drafts = new Map();
  const canRead = () => host.connection.connected && host.connection.canRead && !host.signal.aborted;
  const unsubscribe = host.subscribe(() => { if (!canRead()) drafts.clear(); });
  return {
    read: topicId => canRead() ? drafts.get(topicId) : undefined,
    update(topicId, draft) { if (canRead()) drafts.set(topicId, draft); },
    dispose() { drafts.clear(); unsubscribe(); }
  };
}

const pinKey = host => `command-center.finances.pinnedTopic:${host.basePath ?? ''}`;
function pinnedTopic(host) {
  try { return host.ui.isNavigationPinned('finances') ? localStorage.getItem(pinKey(host)) : null; }
  catch { return null; }
}

export function mountLinkedFinanceTopicPage(container, context, purchases, plans, lastConversations) {
  // Native pins retain only the navigation ID. Reauthorize the saved Topic like any direct link.
  const destination = next => next.props?.topicId !== undefined ? next :
    { ...next, props: { ...next.props, topicId: pinnedTopic(next.host) } };
  const view = mountLinkedTopicView(container, destination(context), { label: 'Finances',
    selected: ({ props }) => JSON.stringify([props?.section, props?.purchaseReceipt]),
    mount(surface, current, topic) {
      const { topicId } = current.props;
      return mountFinanceTopicPage(surface, current, { ...topic, lastConversations }, purchases?.take(topicId), {
        draft: plans?.read(topicId), update: draft => plans?.update(topicId, draft),
        returnToResearch: preview => purchases.openResearch(topicId, preview)
      });
    } });
  return { update: next => view.update(destination(next)), dispose: () => view.dispose() };
}

/** Mount the source selection and session-local Finances dashboard for the current Topic. */
export function mountFinanceTopicPage(container, context, { topicName, topicRevision, returnToTopic, lastConversations }, purchasePreview, plan) {
  const doc = container.ownerDocument;
  const pageUrl = doc.defaultView.location.href;
  const host = context.host;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([context.signal, lifetime.signal]);
  const sources = [];
  const classifications = new Map();
  const cancellations = new Map();
  let candidates = [];
  let statement;
  let view;
  let knowledgeScope;
  let statementSelections;
  let statementSelectionsVerified = !Number.isSafeInteger(topicRevision);
  let cancellationVerification;
  let selectionVersion = 0;
  let shoppingGeneration = 0;
  let purchaseGeneration = 0;
  const element = (tag, value) => {
    const result = doc.createElement(tag);
    if (value !== undefined) result.textContent = value;
    return result;
  };
  const listen = (target, event, action) => target.addEventListener(event, action, { signal });
  const field = (type, labelText) => {
    const input = element('input');
    input.type = type;
    const label = element('label', labelText);
    label.append(input);
    return { label, input };
  };
  const action = (text, run) => {
    const button = element('button', text);
    button.type = 'button';
    listen(button, 'click', async () => {
      for (const control of commands) control.disabled = true;
      status.textContent = '';
      try { await run(); }
      catch (error) { if (!signal.aborted) status.textContent = host.redact(error.message); }
      finally {
        if (!signal.aborted) {
          inspect.disabled = false;
          read.disabled = candidates.length === 0;
          add.disabled = !statement || statementSelections?.editable() === false;
        }
      }
    });
    return button;
  };
  const knowledge = createTopicKnowledgeReader(host, signal);
  const status = element('p');
  status.setAttribute('role', 'status');
  status.dataset.financeSourceStatus = '';
  const record = field('text', 'Knowledge record ID or link');
  const attachments = element('select');
  const attachmentLabel = element('label', 'Verified CSV attachment');
  attachments.setAttribute('aria-label', attachmentLabel.textContent);
  attachmentLabel.append(attachments);
  const imported = element('ul');
  const sourceSavingsStatus = element('p');
  sourceSavingsStatus.setAttribute('role', 'status');
  const review = element('fieldset');
  review.hidden = true;
  const groups = element('select');
  const groupLabel = element('label', 'Transaction group');
  groups.setAttribute('aria-label', 'Transaction group');
  groupLabel.append(groups);
  const kinds = element('select');
  const kindLabel = element('label', 'Classification');
  kinds.setAttribute('aria-label', 'Classification');
  kindLabel.append(kinds);
  const category = field('text', 'Spending category');
  const payee = field('text', 'Recurring payee (optional)');
  const reviewStatus = element('p');
  reviewStatus.setAttribute('role', 'status');
  const groupKey = row => JSON.stringify([row.accountId, row.description, row.direction ?? (row.amountCents < 0 ? 'debit' : 'credit')]);
  const option = (value, label) => {
    const entry = element('option', label);
    entry.value = value;
    return entry;
  };
  function updateClassificationFields() {
    const [, , direction] = JSON.parse(groups.value);
    const kind = direction === 'debit' ? 'expense' : 'refund';
    kinds.replaceChildren(option('unclassified', 'Needs review'), option(kind, direction === 'debit' ? 'Expense' : 'Refund'), option('other', 'Exclude'));
    const saved = classifications.get(groups.value);
    kinds.value = saved?.kind ?? 'unclassified';
    category.input.value = saved?.category ?? '';
    payee.input.value = saved?.recurringPayee ?? '';
    updateClassificationControls();
  }
  function updateClassificationControls() {
    category.input.disabled = ['other', 'unclassified'].includes(kinds.value);
    payee.input.disabled = kinds.value !== 'expense';
  }
  function refreshGroups() {
    const selected = groups.value;
    const keys = new Set(sources.flatMap(source => source.records?.filter(row => row.kind === 'unclassified').map(groupKey) ?? []));
    for (const key of classifications.keys()) if (!keys.has(key)) classifications.delete(key);
    groups.replaceChildren(...[...keys].sort().map(key => {
      const [account, description, direction] = JSON.parse(key);
      return option(key, `${description} · ${account} · ${direction}${classifications.has(key) ? ' · reviewed' : ''}`);
    }));
    review.hidden = keys.size === 0;
    if (!keys.size) return;
    if (keys.has(selected)) groups.value = selected;
    updateClassificationFields();
  }
  const classify = element('button', 'Apply classification');
  classify.type = 'button';
  listen(groups, 'change', updateClassificationFields);
  listen(kinds, 'change', updateClassificationControls);
  listen(classify, 'click', () => {
    if (kinds.value === 'unclassified') classifications.delete(groups.value);
    else classifications.set(groups.value, { kind: kinds.value, category: category.input.disabled ? '' : category.input.value.trim(),
      recurringPayee: payee.input.disabled ? '' : payee.input.value.trim() });
    reviewStatus.textContent = 'Classification updated.';
    refreshGroups();
    render();
  });
  review.append(element('legend', 'Review transactions'), groupLabel, kindLabel, category.label, payee.label, classify, reviewStatus);
  const coverages = element('fieldset');
  coverages.hidden = true;
  const result = element('div');
  const goal = field('text', 'Savings goal');
  const target = field('number', 'Target amount (AUD)');
  const saved = field('number', 'Saved so far (AUD)');
  const monthly = field('number', 'Expected monthly saving (AUD)');
  const goalInputs = [goal.input, target.input, saved.input, monthly.input];
  goalInputs.forEach((input, index) => { input.value = plan?.draft?.goal[index] ?? ''; });
  const through = field('date', 'Compare spending through');
  const useLatestCoverage = element('button');
  useLatestCoverage.type = 'button';
  useLatestCoverage.hidden = true;
  let latestCoverage;
  const statementEvidence = mountFinanceStatementEvidence(doc, { host, reader: knowledge, signal,
    comparisonControl: through.input, onUnavailable: retireStatementSource });
  const openStatementSource = (reference, options) => { void statementEvidence.open(reference, knowledgeScope, options); };
  for (const amount of [target, saved, monthly]) { amount.input.min = '0'; amount.input.step = '0.01'; }
  function readGoal() {
    const amounts = [target, saved, monthly].map(({ input }) => input.value && input.validity.valid ? Math.round(input.valueAsNumber * 100) : NaN);
    const name = goal.input.value.trim();
    return name && amounts.every(Number.isSafeInteger) && amounts[0] > 0
      ? { name, targetCents: amounts[0], savedCents: amounts[1], monthlyCents: amounts[2] } : null;
  }
  const capture = cash => ({ goal: goalInputs.map(input => input.value), cash, linkedBills: billControls?.links() ?? [] });
  let planControls;
  let billControls;
  let subscriptionControls;
  let currentSpending;
  const updatePlan = cash => {
    if (planControls) planControls.edited();
    else plan?.update(capture(cash));
  };
  const cashPanel = mountFinanceCashPanel(doc, { host, readGoal, readCancellations: () => [...cancellations.values()], signal,
    draft: plan?.draft?.cash, updateDraft: updatePlan });
  if (Number.isSafeInteger(topicRevision)) {
    billControls = mountFinanceBillControls(doc, { host, signal, topicId: context.props.topicId, draft: plan?.draft,
      onChange: () => updatePlan(cashPanel.readDraft()), project: cashPanel.setBillProjection });
    planControls = mountFinancePlanControls(doc, { host, signal, topicId: context.props.topicId, topicRevision, draft: plan?.draft,
      capture: () => capture(cashPanel.readDraft()),
      apply(draft) {
        goalInputs.forEach((input, index) => { input.value = draft.goal[index]; });
        cashPanel.setDraft(draft.cash);
        billControls.apply(draft.linkedBills);
        render();
      },
      remember: draft => plan?.update(draft)
    });
    cashPanel.placePlanActions(billControls.area, planControls.area);
    subscriptionControls = mountSubscriptionReview(doc, { host, signal, topicId: context.props.topicId, topicRevision,
      openSource: openStatementSource,
      openSavedSource: statementEvidence.openSaved, clearReviewSource: statementEvidence.clearReview,
      project({ opportunities, confirmed }) {
        verifyCancellationForecast(confirmed);
        renderSpending(opportunities);
      }
    });
  }
  const paypal = mountPayPalEvidence(doc, { host, signal, openBankSource: openStatementSource });
  const savings = mountSavingsComparisonPanel(doc, { host, signal, topicId: context.props.topicId, topicRevision });

  function verifyCancellationForecast(confirmed) {
    const sourceUnavailable = sources.some(source => source.unavailable);
    const scope = knowledgeScope;
    if (!statementSelectionsVerified || sourceUnavailable || !confirmed.length) {
      cancellationVerification?.abort.abort();
      cancellationVerification = undefined;
      sourceSavingsStatus.textContent = sourceUnavailable
        ? 'Subscription savings are withheld while an original statement is unavailable.' : '';
      cashPanel.setConfirmedCancellations([]);
      return;
    }
    const key = JSON.stringify([scope?.agent, scope?.vault, confirmed]);
    if (cancellationVerification?.key === key) return;
    cancellationVerification?.abort.abort();
    const run = { key, abort: new AbortController(), confirmed };
    cancellationVerification = run;
    cashPanel.setConfirmedCancellations([]);
    sourceSavingsStatus.textContent = 'Checking statement evidence for confirmed subscription savings…';
    void (async () => {
      const readSignal = AbortSignal.any([signal, run.abort.signal]);
      const verified = await verifyFinanceCancellationEvidence({
        reader: knowledge, cancellations: confirmed, scope, signal: readSignal
      }).catch(() => []);
      if (readSignal.aborted || !canRead()) return;
      sourceSavingsStatus.textContent = verified.length < confirmed.length
        ? 'Subscription savings are withheld while an original statement is unavailable.' : '';
      cashPanel.setConfirmedCancellations(verified);
    })();
  }

  function clearReport() {
    view?.dispose();
    view = undefined;
  }
  function discardSources() {
    sources.length = 0;
    classifications.clear();
    cancellations.clear();
    reviewStatus.textContent = '';
    refreshGroups();
    renderSources();
    render();
  }
  function retireKnowledgeSources() {
    sources.splice(0, sources.length, ...sources.map(({ selection }) => ({ selection, unavailable: true })));
    classifications.clear();
    cancellations.clear();
    reviewStatus.textContent = '';
    refreshGroups();
    renderSources();
    render();
  }
  function retireStatementSource({ id, path, sha256 }, scope) {
    const index = sources.findIndex(({ selection, unavailable }) => !unavailable && sameKnowledgeScope(selection, scope) &&
      selection.id === id && selection.sha256 === sha256 && (!path || selection.path === path));
    if (index === -1) {
      const confirmed = cancellationVerification?.confirmed;
      if (confirmed?.some(({ evidence }) => evidence.recordId === id && evidence.sha256 === sha256)) {
        cancellationVerification.abort.abort();
        cancellationVerification = undefined;
        verifyCancellationForecast(confirmed);
      }
      return;
    }
    sources[index] = { selection: sources[index].selection, unavailable: true };
    classifications.clear();
    refreshGroups();
    renderSources();
    render(true);
  }
  function renderSources() {
    latestCoverage = sources.flatMap(source => source.accounts?.map(account => account.coverage[0].through) ?? []).sort().at(-1);
    useLatestCoverage.hidden = !latestCoverage;
    useLatestCoverage.textContent = latestCoverage ? `Use newest statement end · ${latestCoverage}` : '';
    imported.replaceChildren(...sources.map(source => {
      const summary = source.unavailable
        ? `${source.selection.path.split('/').at(-1)} · Original unavailable · ${source.selection.coverage
          .map(({ accountId, from, through }) => `${accountId} ${from} to ${through}`).join(', ')}`
        : source.locator.name + ' · ' + source.accounts.map(({ accountId, coverage: [period], lastPosting }) =>
          `${accountId} ${period.from} to ${period.through} · Latest CSV posting ${lastPosting}`).join(', ');
      const item = element('li', summary);
      const remove = element('button', 'Remove statement');
      remove.type = 'button';
      remove.disabled = statementSelections?.editable() === false;
      remove.dataset.removeStatement = '';
      remove.setAttribute('aria-label', `Remove statement ${summary}`);
      remove.addEventListener('click', () => {
        if (!canRead() || statementSelections?.editable() === false) return;
        sources.splice(sources.indexOf(source), 1);
        statementSelections?.edited();
        renderSources();
        refreshGroups();
        render();
        (imported.querySelector('button') ?? record.input).focus();
      });
      item.append(' ', remove);
      return item;
    }));
  }
  async function requireCurrentStore() {
    const active = await knowledge.scope();
    if (sameKnowledgeScope(knowledgeScope, active)) return;
    knowledgeScope = active;
    statement = undefined;
    coverages.hidden = true;
    candidates = [];
    attachments.replaceChildren();
    retireKnowledgeSources();
    throw new Error('The Knowledge store changed. Select the source again.');
  }
  function renderSpending(opportunities) {
    if (currentSpending) statementEvidence.clearComparison();
    clearReport();
    const spendingCategories = currentSpending?.status === 'conflict' ? [] : currentSpending?.categories ?? [];
    cashPanel.keepSpendingPreview(spendingCategories);
    if (!currentSpending) {
      cancellations.clear();
      cashPanel.setCancellationCandidates([]);
      return;
    }
    view = mountFinanceDashboard(result, { coverage: `Statement comparison through ${through.input.value}`, goal: readGoal(), spending: currentSpending, opportunities }, {
      embedded: true,
      cancellations,
      openProjection: cashPanel.focus,
      openSubscriptionImpact: cashPanel.focusSubscriptionImpact,
      previewSpendingReduction: spendingCategories.length ? cashPanel.previewSpendingReduction : undefined,
      onCancellationChange(selected, candidates) {
        cancellations.clear();
        for (const entry of selected) cancellations.set(entry.id, entry);
        cashPanel.setCancellationCandidates(candidates);
      },
      openSource: openStatementSource
    });
  }
  function render(keepEvidence = false) {
    if (!keepEvidence) {
      statementEvidence.clearComparison();
      statementEvidence.clear();
    }
    if (!through.input.value || !sources.length || sources.some(source => source.unavailable)) {
      currentSpending = undefined;
      paypal.setBankSources([], knowledgeScope);
      if (subscriptionControls) subscriptionControls.setStatement(undefined, knowledgeScope, sources.some(source => source.unavailable));
      else renderSpending([]);
      return;
    }
    const cut = through.input.value;
    const reviewed = sources.map(source => ({ ...source, records: source.records.map(row => {
      const classification = row.kind === 'unclassified' && classifications.get(groupKey(row));
      return classification ? { ...row, ...classification } : row;
    }) }));
    currentSpending = projectFinanceSpending({ month: cut.slice(0, 7), through: cut, sources: reviewed });
    paypal.setBankSources(sources, knowledgeScope, currentSpending.status === 'conflict');
    if (subscriptionControls) subscriptionControls.setStatement(currentSpending, knowledgeScope);
    else renderSpending(currentSpending.recurring);
  }
  const inspect = action('Find CSV attachments', async () => {
    const version = selectionVersion;
    candidates = [];
    attachments.replaceChildren();
    statement = undefined;
    coverages.hidden = true;
    const selection = parseKnowledgeSelection(record.input.value, pageUrl);
    const selectedScope = await knowledge.scope();
    if (version !== selectionVersion) return;
    requireSelectionScope(selection, selectedScope);
    const previousScope = knowledgeScope;
    knowledgeScope = selectedScope;
    if (previousScope && !sameKnowledgeScope(previousScope, selectedScope)) retireKnowledgeSources();
    const found = await knowledge.attachments(selection.id, '.csv');
    if (version !== selectionVersion) return;
    await requireCurrentStore();
    if (version !== selectionVersion) return;
    candidates = found;
    for (const [index, candidate] of candidates.entries()) {
      const option = element('option', candidate.name);
      option.value = String(index);
      attachments.append(option);
    }
    status.textContent = candidates.length ? `${candidates.length} verified CSV ${candidates.length === 1 ? 'attachment' : 'attachments'} found.` : 'No verified CSV attachment was found on this record.';
  });
  const read = action('Read selected CSV', async () => {
    const version = selectionVersion;
    statement = undefined;
    coverages.hidden = true;
    const locator = candidates[Number(attachments.value)];
    await requireCurrentStore();
    const records = await readFinanceKnowledgeSource({ locator, signal, readAttachment: knowledge.attachment });
    await requireCurrentStore();
    if (version !== selectionVersion) return;
    if (!records.length) throw new Error('The export contains no transactions.');
    const postingDates = new Map();
    for (const { accountId, date } of records) {
      const dates = postingDates.get(accountId) ?? { first: date, last: date, count: 0 };
      if (date < dates.first) dates.first = date;
      if (date > dates.last) dates.last = date;
      dates.count += 1;
      postingDates.set(accountId, dates);
    }
    const windows = [...postingDates].map(([accountId, { first, last, count }]) => {
      const account = accountId === null ? field('text', 'ANZ account label') : null;
      const prefix = accountId ? `${accountId} statement` : 'Statement';
      const from = field('date', `${prefix} from`);
      const end = field('date', `${prefix} through`);
      const group = element('fieldset');
      group.append(element('legend', accountId ?? 'ANZ export'),
        element('p', `CSV postings ${first === last ? first : `${first} to ${last}`} · ${count} ${count === 1 ? 'row' : 'rows'}`));
      if (account) group.append(account.label);
      group.append(from.label, end.label);
      return { group, accountId, account, from, end, last };
    });
    coverages.replaceChildren(element('legend', `Statement coverage · ${locator.name}`),
      element('p', 'Posting dates come from the CSV. Enter the full statement period, including days with no transactions.'),
      ...windows.map(window => window.group), add);
    statement = { locator, records, windows };
    coverages.hidden = false;
    status.textContent = records[0].format === 'anz'
      ? 'Use the same account label for exports from the same account. Enter the full date range you exported.'
      : 'Enter the coverage printed on the statement for each account.';
  });
  const add = action('Add statement', async () => {
    const version = selectionVersion;
    const reviewed = statement;
    const active = () => version === selectionVersion && canRead();
    if (!reviewed || !active() || statementSelections?.editable() === false) return;
    const { locator, records, windows } = reviewed;
    status.textContent = `Verifying ${locator.name} before adding it…`;
    searchForm.inert = true;
    record.input.disabled = true;
    attachments.disabled = true;
    coverages.disabled = true;
    let originals;
    try {
      await requireCurrentStore();
      if (!active()) return;
      originals = await knowledge.attachments(locator.id, '.csv');
      if (!active()) return;
      await requireCurrentStore();
    } catch (error) {
      if (active()) throw error;
      return;
    } finally {
      searchForm.inert = false;
      record.input.disabled = false;
      attachments.disabled = false;
      coverages.disabled = false;
    }
    if (!active() || statement !== reviewed || statementSelections?.editable() === false) return;
    if (!originals.some(original => original.path === locator.path && original.sha256 === locator.sha256)) {
      clearStatement();
      candidates = [];
      attachments.replaceChildren();
      throw new Error('The original statement version changed. Find its CSV attachment and read it again.');
    }
    const accounts = windows.map(({ accountId, account, from, end, last }) => {
      const label = accountId ?? account.input.value.trim();
      if (!label) throw new Error('Enter an account label for the ANZ export.');
      if (!from.input.value || !end.input.value || end.input.value < from.input.value) throw new Error('Enter a valid statement date range for each account.');
      return { accountId: label, coverage: [{ from: from.input.value, through: end.input.value }], lastPosting: last };
    });
    const selection = { ...knowledgeScope, id: locator.id, path: locator.path, sha256: locator.sha256,
      coverage: accounts.map(({ accountId, coverage: [period] }) => ({ accountId, ...period })) };
    const index = sources.findIndex(source => sameKnowledgeScope(source.selection, selection) &&
      source.selection.id === selection.id && source.selection.path === selection.path);
    const source = { locator, selection, accounts,
      records: records[0].format === 'anz' ? records.map(row => ({ ...row, accountId: accounts[0].accountId })) : records };
    if (index < 0) sources.push(source);
    else sources[index] = source;
    statementSelections?.edited();
    const latest = accounts.map(account => account.coverage[0].through).sort().at(-1);
    if (!through.input.value) through.input.value = latest;
    renderSources();
    coverages.hidden = true;
    statement = undefined;
    refreshGroups();
    render();
    status.textContent = `Added ${locator.name}.`;
  });
  const commands = [inspect, read, add];
  read.disabled = true;
  add.disabled = true;
  const back = element('button', 'Back to Topic');
  back.type = 'button';
  listen(back, 'click', returnToTopic);
  for (const control of [goal, target, saved, monthly]) {
    listen(control.input, 'input', () => { updatePlan(cashPanel.readDraft()); cashPanel.render(); });
    listen(control.input, 'change', render);
  }
  listen(through.input, 'change', render);
  listen(useLatestCoverage, 'click', () => {
    if (!canRead() || !latestCoverage) return;
    through.input.value = latestCoverage;
    render();
  });
  const clearStatement = () => { selectionVersion += 1; statement = undefined; coverages.hidden = true; add.disabled = true; };
  listen(attachments, 'change', clearStatement);
  listen(record.input, 'input', () => { clearStatement(); candidates = []; attachments.replaceChildren(); read.disabled = true; });
  const searchForm = element('form');
  searchForm.className = 'cc-finance-statement-search';
  searchForm.setAttribute('role', 'search');
  searchForm.setAttribute('aria-label', 'Find statement records');
  const searchTerm = field('search', 'Search Knowledge for statements');
  searchTerm.input.maxLength = 200;
  searchTerm.input.required = true;
  const searchButton = element('button', 'Search Knowledge');
  searchButton.type = 'submit';
  const searchStatus = element('p');
  searchStatus.setAttribute('role', 'status');
  const searchResults = element('ul');
  let searchGeneration = 0;
  const canRead = () => !signal.aborted && host.connection.connected && host.connection.canRead;
  searchButton.disabled = !canRead();
  searchForm.append(searchTerm.label, searchButton, searchStatus, searchResults);
  listen(searchTerm.input, 'input', () => {
    searchGeneration += 1;
    searchResults.replaceChildren();
    searchStatus.textContent = '';
    searchButton.disabled = !canRead();
  });
  listen(searchForm, 'submit', async event => {
    event.preventDefault();
    const query = searchTerm.input.value.trim();
    if (!query || searchButton.disabled) return;
    const generation = ++searchGeneration;
    const current = () => canRead() && generation === searchGeneration;
    searchResults.replaceChildren();
    searchButton.disabled = true;
    searchStatus.textContent = 'Searching Knowledge…';
    try {
      const scope = await knowledge.scope();
      const matches = await knowledge.searchPages(query);
      if (!current()) return;
      if (!sameKnowledgeScope(scope, await knowledge.scope())) throw new Error('The Knowledge store changed. Run the search again.');
      if (!current()) return;
      for (const match of matches) {
        const item = element('li');
        const choose = element('button', match.title);
        choose.type = 'button';
        listen(choose, 'click', () => {
          record.input.value = knowledgeRecordUrl(pageUrl, scope, match.id);
          record.input.dispatchEvent(new Event('input'));
          record.input.focus();
          inspect.click();
        });
        item.append(choose);
        if (/^\d{4}-\d{2}-\d{2}T/u.test(match.updatedAt ?? '')) {
          const updated = element('time', match.updatedAt.slice(0, 10));
          updated.dateTime = match.updatedAt;
          item.append(' · Record updated ', updated);
        }
        searchResults.append(item);
      }
      searchStatus.textContent = matches.length ? 'Choose a record, then read an attachment to check its posting dates.' : 'No matching records. Try another search.';
    } catch (error) {
      if (current()) searchStatus.textContent = host.redact(error.message);
    } finally {
      if (current()) searchButton.disabled = false;
    }
  });
  const shoppingRefresh = element('button', 'Refresh linked shopping plans');
  shoppingRefresh.type = 'button';
  const linkedContext = { schemaVersion: 1, topicId: context.props.topicId };
  const navigation = createNativeTopicNavigation(host);
  signal.addEventListener('abort', navigation.cancel, { once: true });
  const chat = element('button', host.dock?.openSession ? 'Open Topic Chat' : 'Continue Chat');
  chat.type = 'button';
  const pin = element('button');
  pin.type = 'button';
  let opening = false;
  function refreshNavigation() {
    chat.disabled = opening || !canRead() || !host.connection.canWrite;
    pin.hidden = !host.ui?.pinNavigation || !host.ui?.unpinNavigation || !host.ui?.isNavigationPinned;
    pin.disabled = !canRead();
    pin.textContent = pinnedTopic(host) === linkedContext.topicId ? 'Unpin Finances' : 'Pin Finances';
  }
  refreshNavigation();
  listen(pin, 'click', () => {
    if (!canRead()) return;
    try {
      if (pinnedTopic(host) === linkedContext.topicId) {
        host.ui.unpinNavigation('finances');
        localStorage.removeItem(pinKey(host));
      } else {
        localStorage.setItem(pinKey(host), linkedContext.topicId);
        host.ui.pinNavigation('finances');
      }
      refreshNavigation();
    } catch { status.textContent = 'Could not update the Finances pin.'; }
  });
  listen(chat, 'click', async () => {
    if (opening || !canRead() || !host.connection.canWrite) return;
    opening = true;
    refreshNavigation();
    try {
      const opened = await navigation.openPreferred(linkedContext.topicId, lastConversations?.get(linkedContext.topicId), {
        label: topicName, context: { page: 'Finances', detail: { topicId: linkedContext.topicId } }
      });
      if (canRead()) lastConversations?.set(linkedContext.topicId, opened);
    } catch (error) {
      if (canRead() && error.name !== 'AbortError') status.textContent = host.redact(error.message);
    } finally { opening = false; if (!signal.aborted) refreshNavigation(); }
  });
  if (Number.isSafeInteger(topicRevision)) {
    statementSelections = mountFinanceStatementSelectionControls(doc, { host, signal, topicId: linkedContext.topicId, topicRevision,
      reader: knowledge, capture: () => sources.map(source => source.selection),
      apply(restored, verified) {
        statementSelectionsVerified = verified;
        clearStatement();
        candidates = [];
        attachments.replaceChildren();
        read.disabled = true;
        sources.splice(0, sources.length, ...restored);
        classifications.clear();
        cancellations.clear();
        knowledgeScope = restored.find(source => !source.unavailable)?.selection;
        through.input.value = '';
        reviewStatus.textContent = '';
        refreshGroups();
        renderSources();
        through.input.value = latestCoverage ?? '';
        render();
      },
      updateActions(editable) {
        add.disabled = !editable || !statement;
        for (const control of imported.querySelectorAll('[data-remove-statement]')) control.disabled = !editable;
      }
    });
  }
  let hadReadAccess = canRead();
  async function loadShopping() {
    if (!canRead()) return;
    const generation = ++shoppingGeneration;
    const current = () => canRead() && generation === shoppingGeneration;
    shoppingRefresh.disabled = true;
    try {
      const response = await host.request('command-center.v1.finance-plan.shopping-plans', linkedContext);
      if (!current()) return;
      const plans = (response.result ?? response).plans.filter(plan => plan.financeTopicId === linkedContext.topicId);
      cashPanel.setShoppingPlans(plans, (topicId, shoppingPlanId) => {
        if (canRead()) host.navigation.openPage({ id: 'cooking', params: { topicId, shoppingPlanId } });
      });
    } catch {
      if (current()) cashPanel.setShoppingPlans([], null, 'Linked shopping plans are unavailable.');
    } finally {
      if (current()) shoppingRefresh.disabled = false;
    }
  }
  async function loadPurchases() {
    if (!canRead()) return;
    const generation = ++purchaseGeneration;
    const current = () => canRead() && generation === purchaseGeneration;
    cashPanel.setConfirmedPurchases([], 'Checking confirmed purchase plans...');
    try {
      const response = await host.request('command-center.v1.supplier-outbound.purchases', linkedContext);
      if (!current()) return;
      const { purchases } = response?.result ?? response ?? {};
      if (!Array.isArray(purchases)) throw new Error('Confirmed purchase plans are unavailable.');
      cashPanel.setConfirmedPurchases(purchases, '', context.props.purchaseReceipt);
    } catch {
      if (current()) cashPanel.setConfirmedPurchases([], 'Confirmed purchase plans are unavailable.');
    }
  }
  if (Number.isSafeInteger(topicRevision)) {
    listen(shoppingRefresh, 'click', () => void loadShopping());
    cashPanel.placePlanActions(shoppingRefresh);
    void loadShopping();
  }
  const unsubscribe = host.subscribe(() => {
    const readable = canRead();
    if (!readable || !host.connection.canWrite) navigation.cancel();
    refreshNavigation();
    if (hadReadAccess !== readable) {
      hadReadAccess = readable;
      searchButton.disabled = !readable;
      if (readable) {
        if (Number.isSafeInteger(topicRevision)) void loadShopping();
        void loadPurchases();
      } else {
        shoppingGeneration += 1;
        purchaseGeneration += 1;
        shoppingRefresh.disabled = true;
        cashPanel.setShoppingPlans([]);
      }
    }
    planControls?.connectionChanged();
    statementSelections?.connectionChanged();
    subscriptionControls?.connectionChanged();
    if (readable) return;
    searchGeneration += 1;
    searchResults.replaceChildren();
    searchStatus.textContent = '';
    searchButton.disabled = true;
    billControls?.disconnect();
    clearStatement();
    candidates = [];
    attachments.replaceChildren();
    discardSources();
    goalInputs.forEach(input => { input.value = ''; });
    cashPanel.clearDraft();
    cashPanel.clearPreview();
    cashPanel.setConfirmedPurchases([], 'Confirmed purchase plans are unavailable.');
    read.disabled = true;
    status.textContent = 'Connect with read access to open the selected Knowledge source.';
  });
  const page = element('section');
  page.className = 'cc-finance-topic';
  const styles = element('link');
  styles.rel = 'stylesheet';
  styles.href = new URL('./finance-dashboard.css', import.meta.url).href;
  page.append(styles, back, pin, chat, element('h1', `Finances · ${topicName}`), element('h2', 'Transaction sources'), searchForm, record.label, inspect, attachmentLabel, read, coverages, status, imported, sourceSavingsStatus,
    ...(statementSelections ? [statementSelections.area] : []),
    review, paypal.root, element('h2', 'Planning assumptions'), through.label, useLatestCoverage, goal.label, target.label, saved.label, monthly.label, cashPanel.panel, result,
    ...(subscriptionControls ? [subscriptionControls.area] : []), statementEvidence.panel, savings);
  container.replaceChildren(page);
  void statementSelections?.load();
  if (context.props.section === 'savings') {
    savings.open = true;
    savings.querySelector('summary').focus();
  }
  void loadPurchases();
  if (purchasePreview) {
    cashPanel.checkPreview('Checking the selected purchase source…', true);
    void verifyTopicPurchasePreview(host, signal, purchasePreview).then(preview => {
      if (signal.aborted || !host.connection.connected || !host.connection.canRead) return;
      cashPanel.checkPreview('');
      cashPanel.setPreview(preview, knowledgeRecordUrl(pageUrl, preview.scope, preview.locator.id),
        plan?.returnToResearch ? () => plan.returnToResearch(preview) : undefined);
    }).catch(error => { if (!signal.aborted) cashPanel.checkPreview(host.redact(error.message)); });
  }
  return { dispose() { lifetime.abort(); unsubscribe(); clearReport(); page.remove(); } };
}
