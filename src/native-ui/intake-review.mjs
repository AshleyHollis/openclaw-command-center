import { exactTopicSourcePage } from './topic-source-navigation.mjs';

const reasons = [
  ['', 'All reasons'],
  ['unresolved-topic', 'Unresolved Topic'],
  ['failed', 'Failed'],
  ['unknown', 'Uncertain']
];
const sourceLabels = { email: 'Email', chat: 'Chat', note: 'Note' };
const unwrap = response => response?.result ?? response;

const recoveryStorageKey = 'command-center.intake-resume.v1';
const recoveryKey = /^intake-resume:[a-f0-9]{64}$/u;
const recoveryFields = ['schemaVersion', 'sourceExternalId', 'sourceVersion', 'outcomeId', 'expectedOutcomeRevision',
  'topicId', 'expectedTopicRevision', 'logicalOperationId'];

function isRecoveryOperation(params) {
  return params?.schemaVersion === 1 && Object.keys(params).length === recoveryFields.length
    && recoveryFields.every(field => Object.hasOwn(params, field))
    && ['sourceExternalId', 'sourceVersion', 'outcomeId', 'topicId'].every(field => typeof params[field] === 'string' && params[field].length > 0)
    && /^sha256:[a-f0-9]{64}$/u.test(params.expectedOutcomeRevision)
    && Number.isSafeInteger(params.expectedTopicRevision) && params.expectedTopicRevision >= 0
    && /^[a-f0-9-]{36}$/u.test(params.logicalOperationId);
}

export function createIntakeResumeOperations() {
  const entries = new Map();
  const explicitWrites = new Set();
  try {
    const stored = JSON.parse(globalThis.sessionStorage.getItem(recoveryStorageKey) ?? '[]');
    for (const [key, params] of stored) {
      if (recoveryKey.test(key) && isRecoveryOperation(params)) entries.set(key, Object.freeze(params));
    }
  } catch { /* Browsers can deny storage. The current activation still retains the intent. */ }

  function save() {
    try {
      const safeEntries = [...entries].filter(([key, params]) => recoveryKey.test(key) && isRecoveryOperation(params));
      if (safeEntries.length) globalThis.sessionStorage.setItem(recoveryStorageKey, JSON.stringify(safeEntries));
      else globalThis.sessionStorage.removeItem(recoveryStorageKey);
    } catch { /* The current activation still retains the intent. */ }
  }

  return {
    get: key => entries.get(key),
    has: key => entries.has(key),
    keys: () => entries.keys(),
    mayRetry: key => explicitWrites.has(key),
    set(key, params) {
      entries.set(key, Object.freeze(params));
      explicitWrites.add(key);
      save();
    },
    delete(key) {
      entries.delete(key);
      explicitWrites.delete(key);
      save();
    },
    retire() {
      // Reloaded operations can only be reconciled by the authenticated owner.
      entries.clear();
      explicitWrites.clear();
    }
  };
}

export function createIntakeReview({ document, host, signal, current, formatInstant, operations = new Map(), requestMutation = (method, params) => host.request(method, params), mountRows }) {
  function element(tag, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  }
  const details = element('details');
  details.dataset.intakeReview = 'true';
  const label = element('label', 'Reason ');
  const filter = element('select');
  for (const [reason, name] of reasons) {
    const option = element('option', name);
    option.value = reason;
    filter.append(option);
  }
  label.append(filter);
  const status = element('p');
  status.setAttribute('role', 'status');
  status.tabIndex = -1;
  const list = element('ul');
  const controls = element('div');
  controls.className = 'cc-widget-actions';
  const prior = element('div');
  details.append(element('summary', 'Needs review'), label, status, prior, list, controls);
  let generation = 0;
  let cursors = [null];
  let disposeRows;

  const active = pending => !signal.aborted && details.open && current() && pending === generation;

  function button(text, action) {
    const control = element('button', text);
    control.type = 'button';
    control.addEventListener('click', action, { signal });
    return control;
  }

  async function getReceipt(row) {
    const result = unwrap(await host.request('command-center.v1.intake-review.get', { schemaVersion: 1, receiptId: row.receiptId }));
    if (result?.receipt?.receiptId !== row.receiptId) throw new Error('Intake receipt unavailable.');
    return result;
  }

  function assignmentControls(key, selection, pending, allowRetry = true, requiredTopicId) {
    const box = element('div');
    const notice = element('p');
    notice.setAttribute('role', 'status');
    let busy = false;
    const canWrite = () => allowRetry && active(pending) && host.connection.canWrite;
    const canRetry = () => canWrite() && (operations.mayRetry?.(key) ?? true);
    const showRetry = () => allowRetry && (operations.mayRetry?.(key) ?? true);
    const choose = button('Choose Topic', async () => {
      if (!canWrite() || busy) return;
      busy = true;
      choose.disabled = true;
      notice.textContent = 'Loading Topics…';
      try {
        const topics = unwrap(await host.request('command-center.v1.topics.list', { schemaVersion: 1 }));
        if (!canWrite()) return;
        const candidates = Object.values(topics?.activeGroups ?? {}).flat().filter(topic =>
          (!requiredTopicId || requiredTopicId === topic.topicId) &&
          topic.lifecycle === 'active' && topic.paraCategory !== 'archive' && topic.usable !== false && Number.isInteger(topic.revision));
        const chooser = element('select');
        const placeholder = element('option', 'Choose a Topic');
        placeholder.value = '';
        chooser.append(placeholder);
        for (const topic of candidates) {
          const option = element('option', topic.name + ' (' + topic.paraCategory + ')');
          option.value = topic.topicId;
          chooser.append(option);
        }
        const field = element('label', 'Destination Topic ');
        field.append(chooser);
        const confirm = button('Assign and resume', async () => {
          if (!canWrite() || busy || operations.has(key)) return;
          const topic = candidates.find(candidate => candidate.topicId === chooser.value);
          if (!topic) return;
          const { title: _title, ...source } = selection;
          operations.set(key, {
            schemaVersion: 1, ...source, topicId: topic.topicId, expectedTopicRevision: topic.revision,
            logicalOperationId: crypto.randomUUID()
          });
          chooser.disabled = true;
          confirm.disabled = true;
          await submit('apply', { firstAttempt: true });
        });
        confirm.disabled = true;
        chooser.addEventListener('change', () => { confirm.disabled = !chooser.value; }, { signal });
        notice.textContent = candidates.length ? '' : 'No eligible Topic is available.';
        box.replaceChildren(element('p', 'Resume: ' + selection.title), field, confirm, notice);
      } catch {
        if (active(pending)) notice.textContent = 'Eligible Topics are unavailable.';
      } finally {
        busy = false;
        if (active(pending)) choose.disabled = false;
      }
    });
    const check = button('Check assignment status', () => submit('reconcile'));
    const retry = button('Retry the same assignment', () => submit('apply'));

    async function submit(action, { firstAttempt = false } = {}) {
      const operation = operations.get(key);
      if (!active(pending) || busy || !operation || (action === 'apply' && !canRetry())) return;
      busy = true;
      check.disabled = true;
      retry.disabled = true;
      notice.textContent = action === 'apply' ? 'Assigning and resuming…' : 'Checking the recorded assignment…';
      try {
        const response = await requestMutation('command-center.v1.intake-resume.' + action, operation);
        if (!active(pending)) return;
        const result = response?.result;
        const exactResponse = response?.schemaVersion === 1 && response.logicalOperationId === operation.logicalOperationId && result?.schemaVersion === 1;
        if (exactResponse && result.status === 'applied' && result.outcomeId === operation.outcomeId && result.topicId === operation.topicId) {
          operations.delete(key);
          const open = button('Open assigned Topic', () => {
            if (active(pending)) host.navigation.openPage({ id: 'topic', params: { topicId: result.topicId } });
          });
          box.replaceChildren(notice, open);
          notice.textContent = 'Assignment recorded and outcome resumed.';
          return;
        }
        if (firstAttempt && exactResponse && result.status === 'not-applied'
          && ['source-unavailable', 'selection-changed'].includes(result.reason)) {
          operations.delete(key);
          box.replaceChildren(choose, notice);
          notice.textContent = result.reason === 'source-unavailable'
            ? requiredTopicId
              ? 'Restore the original Note in this Topic and inspect the receipt again.'
              : 'The exact retained Note is unavailable in that Topic. Choose another Topic.'
            : 'The selected outcome, Topic, or Note changed. Inspect the receipt again before choosing a Topic.';
          choose.focus();
          return;
        }
        notice.textContent = 'The assignment result is still unknown.';
      } catch (error) {
        if (!active(pending)) return;
        const code = String(error?.gatewayCode ?? error?.code ?? '').toLowerCase().replaceAll('_', '-');
        notice.textContent = code === 'source-recovery' || code === 'not-found'
          ? 'The exact retained Note is unavailable in the selected Topic.'
          : code === 'conflict' ? 'The selected outcome, Topic, or retained Note changed. Check the recorded assignment before choosing again.'
            : 'The assignment could not be confirmed. Check its status or retry the same assignment.';
      } finally {
        busy = false;
        if (active(pending) && operations.has(key)) {
          check.disabled = false;
          retry.disabled = !canRetry();
          box.replaceChildren(notice, check, ...(showRetry() ? [retry] : []));
        }
      }
    }

    if (operations.has(key)) {
      notice.textContent = 'The recorded assignment result is unconfirmed.';
      retry.disabled = !canRetry();
      box.append(notice, check, ...(showRetry() ? [retry] : []));
    } else if (selection && canWrite()) {
      box.append(choose, notice);
    }
    return box;
  }

  function receiptRow(row, pending) {
    const detail = element('div');
    detail.setAttribute('aria-live', 'polite');
    const inspect = button('Inspect receipt', async () => {
      if (!active(pending) || inspect.disabled) return;
      inspect.disabled = true;
      detail.replaceChildren(element('p', 'Loading receipt…'));
      try {
        const receipt = await getReceipt(row);
        if (!active(pending)) return;
        detail.replaceChildren(element('p', `${receipt.receipt.summary} · ${receipt.receipt.reason}`));
        if (receipt.source?.availability === 'available') {
          const open = button('Open exact source', async () => {
            if (!active(pending) || open.disabled) return;
            open.disabled = true;
            try {
              const { source } = await getReceipt(row);
              if (!active(pending)) return;
              if (source?.availability !== 'available') throw new Error('Intake source unavailable.');
              const target = exactTopicSourcePage({ ...source, evidenceSourceVersion: source.sourceVersion });
              if (!target) throw new Error('Intake source unavailable.');
              host.navigation.openPage(target);
            } catch {
              if (active(pending)) {
                detail.replaceChildren(element('p', 'The exact source is no longer available.'));
                inspect.focus();
              }
            } finally {
              if (active(pending)) open.disabled = false;
            }
          });
          detail.append(open);
        } else {
          detail.append(element('p', 'The exact source is unavailable.'));
        }
        if (receipt.selection || operations.has('intake-resume:' + row.receiptId)) {
          detail.append(assignmentControls('intake-resume:' + row.receiptId, receipt.selection, pending, true,
            row.status === 'failed' ? receipt.source?.topicId : undefined));
        }
      } catch {
        if (active(pending)) detail.replaceChildren(element('p', 'This receipt is no longer available for review. Refresh the list.'));
      } finally {
        if (active(pending)) inspect.disabled = false;
      }
    });
    const reason = reasons.find(([value]) => value === row.status)?.[1];
    inspect.setAttribute('aria-label', `Inspect receipt for ${row.summary}`);
    return { summary: row.summary, metadata: [sourceLabels[row.sourceKind], reason, formatInstant(row.recordedAt)].join(' \u00b7 '),
      reason: row.reason, inspect, detail };
  }

  function clearRows() {
    disposeRows?.();
    disposeRows = undefined;
    list.replaceChildren();
  }

  function renderRows(rows) {
    if (mountRows) {
      disposeRows = mountRows(list, rows);
      return;
    }
    for (const row of rows) {
      const entry = element('li');
      entry.className = 'cc-coverage-source';
      entry.append(element('strong', row.summary), element('p', row.metadata), element('p', row.reason), row.inspect, row.detail);
      list.append(entry);
    }
  }

  async function load({ moveFocus = false } = {}) {
    const pending = ++generation;
    if (!active(pending)) return;
    clearRows();
    prior.replaceChildren();
    controls.replaceChildren();
    status.textContent = 'Loading Intake review…';
    try {
      const params = { schemaVersion: 1, limit: 20 };
      if (filter.value) params.reason = filter.value;
      if (cursors.at(-1)) params.cursor = cursors.at(-1);
      const response = unwrap(await host.request('command-center.v1.intake-review.list', params));
      if (!active(pending)) return;
      if (!Array.isArray(response?.rows) || !Number.isInteger(response.total)) throw new Error('Intake review unavailable.');
      status.textContent = response.rows.length
        ? `Showing ${response.rows.length} of ${response.total} matching outcomes, oldest first.`
        : response.total
          ? 'No matching outcomes on this page. Return to the first page to review the latest list.'
          : 'No admitted outcomes match this filter. Intake coverage is shown above.';
      renderRows(response.rows.map(row => receiptRow(row, pending)));
      const visibleKeys = new Set(response.rows.map(row => 'intake-resume:' + row.receiptId));
      for (const key of operations.keys()) {
        if (!visibleKeys.has(key)) prior.append(assignmentControls(key, undefined, pending, false));
      }
      if (cursors.length > 1) controls.append(button('Previous page', () => {
        if (!active(pending)) return;
        cursors.pop();
        void load({ moveFocus: true });
      }));
      if (response.nextCursor) controls.append(button('Next page', () => {
        if (!active(pending)) return;
        cursors.push(response.nextCursor);
        void load({ moveFocus: true });
      }));
    } catch {
      if (!active(pending)) return;
      status.textContent = 'Intake review is unavailable.';
      controls.append(button('Retry', () => void load({ moveFocus: true })));
    }
    if (active(pending) && moveFocus) status.focus();
  }

  filter.addEventListener('change', () => {
    cursors = [null];
    void load();
  }, { signal });
  details.addEventListener('toggle', () => {
    cursors = [null];
    if (details.open) void load();
    else {
      generation++;
      clearRows();
      prior.replaceChildren();
      controls.replaceChildren();
      status.textContent = '';
    }
  }, { signal });
  return { details, dispose() { generation++; clearRows(); } };
}
