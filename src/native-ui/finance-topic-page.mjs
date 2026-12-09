import { projectFinanceSpending, readFinanceKnowledgeSource } from './finance-knowledge-source.mjs';
import { mountFinanceDashboard } from './finance-dashboard.mjs';

/** Resolve the linked Topic under the current caller before offering its private analysis view. */
export function mountLinkedFinanceTopicPage(container, context) {
  const status = container.ownerDocument.createElement('p');
  status.setAttribute('role', 'status');
  let activation;
  let view;
  const retire = () => { activation?.abort(); view?.dispose(); view = undefined; };
  async function open(next) {
    retire();
    const host = next.host;
    const topicId = next.props?.topicId;
    activation = new AbortController();
    const signal = AbortSignal.any([next.signal, activation.signal]);
    if (next.presented === false) { container.replaceChildren(); return; }
    status.textContent = 'Opening Finances…';
    container.replaceChildren(status);
    try {
      if (typeof topicId !== 'string' || !topicId || !host.connection.connected || !host.connection.canRead) throw new Error('Open Finances from an accessible Topic.');
      const response = await host.request('command-center.v1.topics.get', { schemaVersion: 1, topicId });
      signal.throwIfAborted();
      const topic = (response?.result ?? response)?.topic;
      if (topic?.topicId !== topicId || topic.lifecycle !== 'active') throw new Error('The linked Topic is unavailable.');
      view = mountFinanceTopicPage(container, { ...next, signal }, { topicName: topic.name,
        returnToTopic: () => host.navigation.openPage({ id: 'topic', params: { topicId } }) });
    } catch (error) {
      if (!signal.aborted) status.textContent = host.redact(error.message);
    }
  }
  void open(context);
  return {
    update(next) {
      const changed = next.props?.topicId !== context.props?.topicId || next.presented !== context.presented || next.signal !== context.signal;
      context = next;
      if (changed) void open(next);
    },
    dispose() { retire(); status.remove(); }
  };
}

function recordSelection(value, pageUrl) {
  const text = value.trim();
  if (/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,95}$/u.test(text)) return { id: text };
  const url = new URL(text, pageUrl);
  const current = new URL(pageUrl);
  const id = url.searchParams.get('p.record');
  if (url.origin !== current.origin || url.pathname !== current.pathname || url.searchParams.get('plugin') !== 'knowledge' ||
      url.searchParams.get('id') !== 'overview' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,95}$/u.test(id ?? '')) {
    throw new Error('Paste a Knowledge record ID or a record link from this OpenClaw instance.');
  }
  return { id, agent: url.searchParams.get('p.agent'), vault: url.searchParams.get('p.vault') };
}

/** Mount the source selection and session-local Finances dashboard for the current Topic. */
export function mountFinanceTopicPage(container, context, { topicName, returnToTopic }) {
  const doc = container.ownerDocument;
  const pageUrl = doc.defaultView.location.href;
  const host = context.host;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([context.signal, lifetime.signal]);
  const sources = [];
  let candidates = [];
  let statement;
  let view;
  let knowledgeScope;
  let selectionVersion = 0;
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
          add.disabled = !statement;
        }
      }
    });
    return button;
  };
  const query = async (actionId, payload) => {
    signal.throwIfAborted();
    if (!host.connection.connected || !host.connection.canRead) throw new Error('Connect with read access to open the selected Knowledge source.');
    const response = await host.request('plugins.sessionAction', { pluginId: 'knowledge', actionId, payload });
    signal.throwIfAborted();
    if (response?.ok !== true) throw new Error(response?.error ?? 'Knowledge is unavailable.');
    return response.result;
  };
  const scope = async () => {
    const state = await query('status', {});
    if (state?.store !== 'ready' || !state.agent || !state.vault) throw new Error('The current Knowledge store is unavailable.');
    return { agent: state.agent, vault: state.vault };
  };
  const sameScope = (left, right) => left.agent === right.agent && left.vault === right.vault;
  const status = element('p');
  status.setAttribute('role', 'status');
  status.dataset.financeSourceStatus = '';
  const record = field('text', 'Knowledge record ID or link');
  const attachments = element('select');
  const attachmentLabel = element('label', 'Verified CSV attachment');
  attachmentLabel.append(attachments);
  const imported = element('ul');
  const coverages = element('fieldset');
  coverages.hidden = true;
  const result = element('div');
  const goal = field('text', 'Savings goal');
  const target = field('number', 'Target amount (AUD)');
  const saved = field('number', 'Saved so far (AUD)');
  const monthly = field('number', 'Expected monthly saving (AUD)');
  const through = field('date', 'Compare spending through');
  const sourceLink = element('a', 'Open Knowledge source record');
  sourceLink.target = '_blank';
  sourceLink.rel = 'noopener';
  sourceLink.hidden = true;
  for (const amount of [target, saved, monthly]) { amount.input.min = '0'; amount.input.step = '0.01'; }

  function clearReport() {
    view?.dispose();
    view = undefined;
    sourceLink.hidden = true;
  }
  function discardSources() {
    sources.length = 0;
    imported.replaceChildren();
    clearReport();
  }
  async function requireCurrentStore() {
    if (sameScope(knowledgeScope, await scope())) return;
    candidates = [];
    attachments.replaceChildren();
    discardSources();
    throw new Error('The Knowledge store changed. Select the source again.');
  }
  function render() {
    clearReport();
    if (!through.input.value || !sources.length) return;
    const cut = through.input.value;
    const spending = projectFinanceSpending({ month: cut.slice(0, 7), through: cut, sources });
    const amounts = [target, saved, monthly].map(({ input }) => input.value && input.validity.valid ? Math.round(input.valueAsNumber * 100) : NaN);
    const goalReport = goal.input.value.trim() && amounts.every(Number.isSafeInteger) && amounts[0] > 0
      ? { name: goal.input.value.trim(), targetCents: amounts[0], savedCents: amounts[1], monthlyCents: amounts[2] } : null;
    view = mountFinanceDashboard(result, { coverage: `Statement comparison through ${cut}`, goal: goalReport, spending, opportunities: spending.recurring }, {
      embedded: true,
      openSource(reference) {
        const url = new URL(pageUrl);
        url.search = new URLSearchParams({ plugin: 'knowledge', id: 'overview', 'p.agent': knowledgeScope.agent, 'p.vault': knowledgeScope.vault, 'p.record': reference.export.id }).toString();
        url.hash = '';
        sourceLink.href = url.href;
        sourceLink.textContent = `Open Knowledge source record for CSV row ${reference.record}`;
        sourceLink.hidden = false;
        sourceLink.focus();
      }
    });
  }
  const inspect = action('Find CSV attachments', async () => {
    const version = selectionVersion;
    candidates = [];
    attachments.replaceChildren();
    statement = undefined;
    coverages.hidden = true;
    const selection = recordSelection(record.input.value, pageUrl);
    const selectedScope = await scope();
    if ((selection.agent && selection.agent !== selectedScope.agent) || (selection.vault && selection.vault !== selectedScope.vault)) {
      throw new Error('That record link belongs to a different Knowledge store.');
    }
    if (knowledgeScope && !sameScope(knowledgeScope, selectedScope)) discardSources();
    knowledgeScope = selectedScope;
    const detail = await query('record_detail', { id: selection.id, view: 'summary', metadataView: 'none', includeEvidence: true, maxEvidenceChars: 0 });
    if (version !== selectionVersion) return;
    if (detail.record?.id !== selection.id) throw new Error('The selected Knowledge record is unavailable.');
    candidates = (detail.sourceFiles ?? []).map(entry => entry.evidence)
      .filter(entry => entry.verified && /\.csv$/iu.test(entry.filename ?? '') && /^[a-f0-9]{64}$/u.test(entry.sha256))
      .map(entry => ({ id: selection.id, path: entry.path, sha256: entry.sha256, name: entry.filename }));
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
    const records = await readFinanceKnowledgeSource({ locator, signal, readAttachment: input => query('attachment', input) });
    await requireCurrentStore();
    if (version !== selectionVersion) return;
    if (!records.length) throw new Error('The export contains no transactions.');
    const windows = [...new Set(records.map(row => row.accountId))].map(accountId => {
      const from = field('date', `${accountId} statement from`);
      const end = field('date', `${accountId} statement through`);
      return { accountId, from, end };
    });
    coverages.replaceChildren(element('legend', 'Statement coverage'), ...windows.flatMap(({ from, end }) => [from.label, end.label]), add);
    statement = { locator, records, windows };
    coverages.hidden = false;
    status.textContent = 'Enter the coverage printed on the statement for each account.';
  });
  const add = action('Add statement', () => {
    const { locator, records, windows } = statement;
    const accounts = windows.map(({ accountId, from, end }) => {
      if (!from.input.value || !end.input.value || end.input.value < from.input.value) throw new Error('Enter a valid statement date range for each account.');
      return { accountId, coverage: [{ from: from.input.value, through: end.input.value }] };
    });
    const index = sources.findIndex(source => source.locator.id === locator.id && source.locator.path === locator.path);
    if (index < 0) sources.push({ locator, records, accounts });
    else sources[index] = { locator, records, accounts };
    const latest = accounts.map(account => account.coverage[0].through).sort().at(-1);
    if (!through.input.value) through.input.value = latest;
    imported.replaceChildren(...sources.map(source => element('li', source.locator.name + ' · ' + source.accounts.map(account => `${account.accountId} ${account.coverage[0].from} to ${account.coverage[0].through}`).join(', '))));
    coverages.hidden = true;
    statement = undefined;
    render();
  });
  const commands = [inspect, read, add];
  read.disabled = true;
  add.disabled = true;
  const back = element('button', 'Back to Topic');
  back.type = 'button';
  listen(back, 'click', returnToTopic);
  for (const control of [goal, target, saved, monthly, through]) listen(control.input, 'change', render);
  const clearStatement = () => { selectionVersion += 1; statement = undefined; coverages.hidden = true; add.disabled = true; };
  listen(attachments, 'change', clearStatement);
  listen(record.input, 'input', () => { clearStatement(); candidates = []; attachments.replaceChildren(); read.disabled = true; });
  const unsubscribe = host.subscribe(() => {
    if (host.connection.connected && host.connection.canRead) return;
    clearStatement();
    candidates = [];
    attachments.replaceChildren();
    discardSources();
    read.disabled = true;
    status.textContent = 'Connect with read access to open the selected Knowledge source.';
  });
  const page = element('section');
  page.className = 'cc-finance-topic';
  const styles = element('link');
  styles.rel = 'stylesheet';
  styles.href = new URL('./finance-dashboard.css', import.meta.url).href;
  page.append(styles, back, element('h1', `Finances · ${topicName}`), element('h2', 'Transaction sources'), record.label, inspect, attachmentLabel, read, coverages, status, imported,
    element('h2', 'Planning assumptions'), through.label, goal.label, target.label, saved.label, monthly.label, result, sourceLink);
  container.replaceChildren(page);
  return { dispose() { lifetime.abort(); unsubscribe(); clearReport(); page.remove(); } };
}
