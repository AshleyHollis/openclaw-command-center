const reasons = [
  ['', 'All reasons'],
  ['unresolved-topic', 'Unresolved Topic'],
  ['failed', 'Failed'],
  ['unknown', 'Uncertain']
];
const sourceLabels = { email: 'Email', chat: 'Chat', note: 'Note' };
const unwrap = response => response?.result ?? response;

export function createIntakeReview({ document, host, signal, current, formatInstant }) {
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
  details.append(element('summary', 'Needs review'), label, status, list, controls);
  let generation = 0;
  let cursors = [null];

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

  function receiptRow(row, pending) {
    const entry = element('li');
    entry.className = 'cc-coverage-source';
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
              host.navigation.openPage({ id: 'topic', params: {
                topicId: source.topicId, sourceReferenceId: source.sourceReferenceId,
                sourcePath: source.sourcePath, evidenceSourceVersion: source.sourceVersion
              } });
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
      } catch {
        if (active(pending)) detail.replaceChildren(element('p', 'This receipt is no longer available for review. Refresh the list.'));
      } finally {
        if (active(pending)) inspect.disabled = false;
      }
    });
    const reason = reasons.find(([value]) => value === row.status)?.[1];
    inspect.setAttribute('aria-label', `Inspect receipt for ${row.summary}`);
    entry.append(element('strong', row.summary), element('p', `${sourceLabels[row.sourceKind]} · ${reason} · ${formatInstant(row.recordedAt)}`), element('p', row.reason), inspect, detail);
    return entry;
  }

  async function load({ moveFocus = false } = {}) {
    const pending = ++generation;
    if (!active(pending)) return;
    list.replaceChildren();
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
      for (const row of response.rows) list.append(receiptRow(row, pending));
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
      list.replaceChildren();
      controls.replaceChildren();
      status.textContent = '';
    }
  }, { signal });
  return details;
}
