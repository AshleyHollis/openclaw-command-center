const actions = [
  ['plan', 'Plan work time'], ['set-priority', 'Set priority'], ['start', 'Start'],
  ['wait', 'Mark waiting or blocked'], ['review-later', 'Review later'], ['someday', 'Move to Someday'],
  ['keep', 'Keep available'], ['complete', 'Complete general cards'], ['drop', 'Cancel cards'], ['reopen', 'Reopen']
];
const cardStatus = {
  applied: 'Card saved', conflict: 'Card changed. Review it again.', unavailable: 'Card unavailable',
  blocked: 'Earlier work needs review', 'unsupported-action': 'Action unavailable for this card'
};
const retryableReminder = new Set(['unknown', 'partial', 'unavailable', 'not-applied']);

export function mountAttentionOrganization(container, { host, signal, topicId, conversation, current, resolveConversation, attempts }) {
  const lifetime = new AbortController();
  const active = AbortSignal.any([signal, lifetime.signal]);
  const document = container.ownerDocument;
  const el = (tag, text) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; return node; };
  const button = text => { const node = el('button', text); node.type = 'button'; node.className = 'btn btn--sm'; return node; };
  const options = (select, choices) => {
    for (const [value, label] of choices) { const option = el('option', label); option.value = value; select.append(option); }
  };
  const section = el('section'); section.setAttribute('aria-label', 'Organize Attention cards');
  section.style.overflowWrap = 'anywhere';
  const heading = el('h3', 'Organize Attention cards'); heading.tabIndex = -1;
  const status = el('p'); status.setAttribute('role', 'status');
  const action = el('select'); action.setAttribute('aria-label', 'Batch action'); options(action, actions); action.value = 'set-priority';
  const priority = el('select'); priority.setAttribute('aria-label', 'Priority');
  options(priority, [['critical', 'Critical'], ['high', 'High'], ['normal', 'Normal'], ['low', 'Low']]);
  priority.value = 'high';
  const priorityLabel = el('label', 'Priority '); priorityLabel.append(priority);
  const time = el('input'); time.type = 'text'; time.placeholder = '2032-11-07T01:30:00-05:00';
  const timeLabel = el('label', 'Date and time with UTC offset '); timeLabel.append(time);
  const fields = el('fieldset'); fields.append(el('legend', 'Batch action'), action, priorityLabel, timeLabel);
  const cards = el('fieldset'); cards.append(el('legend', 'Cards'));
  fields.style.minInlineSize = cards.style.minInlineSize = '0';
  const list = el('ul'); cards.append(list);
  const more = button('Next cards'), first = button('First cards'), preview = button('Preview selected cards');
  const loadChat = button('Load batch from Chat');
  const checked = el('p'); checked.setAttribute('role', 'status');
  const reviewAction = el('p');
  const reviewRows = el('ol'), receiptRows = el('ul');
  const confirm = button('Confirm selected changes'), reset = button('Start another batch');
  section.append(heading, el('p', conversation.displayName), status, loadChat, fields, cards, first, more, checked,
    preview, reviewAction, reviewRows, confirm, receiptRows, reset);
  container.append(section);

  const scope = JSON.stringify([topicId, conversation.referenceId, conversation.sessionId]);
  const selected = new Map();
  const saved = attempts.get(scope);
  let attempt = saved?.input, review = saved?.review, basis, busy = false, complete = false, nextCursor, offset = 0;
  if (attempt) {
    action.value = attempt.organization.action;
    priority.value = attempt.organization.importance ?? 'high';
    time.value = attempt.organization.plannedAt ?? attempt.organization.reviewAt ?? '';
    for (const item of attempt.selection) selected.set(item.loopId, item);
  }
  const readable = () => !active.aborted && current() && host.connection.connected && host.connection.canRead;
  const writable = () => readable() && host.connection.canWrite;
  const canEdit = () => readable() && !busy && !attempt;
  function sync() {
    const editing = canEdit();
    const timed = ['plan', 'review-later'].includes(action.value);
    timeLabel.hidden = !timed; priorityLabel.hidden = action.value !== 'set-priority';
    fields.hidden = cards.hidden = checked.hidden = preview.hidden = loadChat.hidden = Boolean(attempt);
    fields.disabled = cards.disabled = !editing;
    loadChat.disabled = !editing;
    first.hidden = Boolean(attempt) || offset === 0; first.disabled = !editing;
    more.hidden = Boolean(attempt) || !nextCursor; more.disabled = !editing;
    checked.textContent = `${selected.size} selected · Up to 20 cards per batch`;
    preview.disabled = !editing || !basis || selected.size === 0;
    reviewRows.hidden = complete;
    confirm.hidden = !review?.digest || complete;
    confirm.disabled = busy || !writable();
    confirm.textContent = attempt ? 'Retry same batch' : 'Confirm selected changes';
    reset.hidden = !complete;
    reset.disabled = busy || !readable();
  }
  function invalidateReview() {
    review = undefined;
    reviewAction.textContent = '';
    reviewRows.replaceChildren();
    status.textContent = '';
    sync();
  }
  for (const field of [action, priority, time]) field.addEventListener('input', invalidateReview, { signal: active });
  const unsubscribe = host.subscribe(sync);
  active.addEventListener('abort', () => { unsubscribe(); section.remove(); }, { once: true });

  async function loadPage(cursor, start = 0) {
    if (!canEdit()) return;
    busy = true; sync();
    try {
      const { sessionKey } = await resolveConversation();
      if (!readable()) return;
      const identity = { schemaVersion: 1, sessionKey, sessionId: conversation.sessionId };
      const { result } = await host.request('command-center.v1.open-loops.list', { ...identity, limit: 20, offset: start, ...(cursor ? { cursor } : {}) });
      if (!readable()) return;
      if (result?.topic?.topicId !== topicId || !Number.isSafeInteger(result.topic.revision) || !Array.isArray(result.loops)) {
        throw new Error('The exact Conversation card list is unavailable.');
      }
      if (basis && (basis.sessionKey !== sessionKey || basis.expectedTopicRevision !== result.topic.revision)) {
        selected.clear();
        invalidateReview();
        if (cursor) throw new Error('The Topic changed. Reload the first cards before reviewing.');
      }
      basis = { ...identity, expectedTopicRevision: result.topic.revision };
      nextCursor = result.nextCursor;
      offset = start;
      const names = new Map();
      for (const card of result.loops) names.set(card.title, (names.get(card.title) ?? 0) + 1);
      list.replaceChildren(...result.loops.map(card => {
        const item = el('li'), label = el('label'), box = el('input');
        box.type = 'checkbox';
        box.value = card.loopId;
        const itemSelection = { loopId: card.loopId, expectedRevision: card.revision };
        box.checked = selected.has(card.loopId);
        label.append(box, document.createTextNode(` ${card.title} · ${card.state}`));
        if (names.get(card.title) > 1) label.append(el('code', card.loopId));
        box.addEventListener('change', () => {
          if (box.checked && selected.size >= 20) { box.checked = false; status.textContent = 'Select up to 20 cards.'; return; }
          if (box.checked) selected.set(card.loopId, itemSelection);
          else selected.delete(card.loopId);
          invalidateReview();
        }, { signal: active });
        item.append(label);
        return item;
      }));
      status.textContent = result.loops.length ? '' : 'No cards are available in this Conversation.';
    } catch (error) {
      if (!readable()) return;
      basis = undefined; nextCursor = undefined; selected.clear(); invalidateReview(); list.replaceChildren();
      status.textContent = host.redact(error?.message || 'The card list is unavailable.');
    } finally { busy = false; sync(); }
  }
  first.onclick = () => void loadPage(undefined);
  more.onclick = () => void loadPage(nextCursor, offset + 20);
  function renderReview() {
    const reminderLabel = { stop: 'Stop linked reminders', unchanged: 'Keep linked reminders', reconcile: 'Check linked reminders' };
    const action = review.input.organization;
    reviewAction.textContent = [actions.find(([value]) => value === action.action)?.[1], action.importance, action.plannedAt ?? action.reviewAt]
      .filter(Boolean).join(' · ');
    reviewRows.replaceChildren(...review.items.map(item => el('li', [
      item.title ?? item.loopId,
      item.status === 'ready' ? `${item.currentState} → ${item.nextState}` : cardStatus[item.status],
      reminderLabel[item.reminderEffect]
    ].filter(Boolean).join(' · '))));
  }
  function showPreview(input, result) {
    if (result?.schemaVersion !== 1 || !matchesSelection(input, result.items)) throw new Error('The batch preview is unavailable.');
    review = { input, digest: result.previewDigest, items: result.items };
    renderReview();
    status.textContent = review.digest ? 'Review the selected changes before confirming.' : 'Refresh the cards and review the items that could not be selected.';
  }
  loadChat.onclick = async () => {
    if (!canEdit()) return;
    busy = true; invalidateReview();
    try {
      const { sessionKey } = await resolveConversation();
      if (!readable()) return;
      const identity = { schemaVersion: 1, sessionKey, sessionId: conversation.sessionId };
      const { result } = await host.request('command-center.v1.attention.organization-preview', identity);
      if (!readable()) return;
      if (!Number.isSafeInteger(result?.expectedTopicRevision) || !Array.isArray(result.selection) || !result.organization) {
        throw new Error('The Chat batch preview is unavailable.');
      }
      const nextBasis = { ...identity, expectedTopicRevision: result.expectedTopicRevision };
      showPreview({ ...nextBasis, selection: result.selection, organization: result.organization }, result);
      if (basis && (basis.sessionKey !== sessionKey || basis.expectedTopicRevision !== result.expectedTopicRevision)) {
        list.replaceChildren(); nextCursor = undefined; offset = 1;
      }
      basis = nextBasis;
      selected.clear();
      for (const item of result.selection) selected.set(item.loopId, item);
      for (const box of list.querySelectorAll('input[type=checkbox]')) box.checked = selected.has(box.value);
      action.value = result.organization.action;
      priority.value = result.organization.importance ?? 'high';
      time.value = result.organization.plannedAt ?? result.organization.reviewAt ?? '';
    } catch (error) { if (readable()) status.textContent = host.redact(error?.message || 'The Chat batch is unavailable.'); }
    finally { busy = false; sync(); }
  };
  preview.onclick = async () => {
    if (!canEdit() || !basis || selected.size === 0) return;
    const organization = { action: action.value };
    if (action.value === 'set-priority') organization.importance = priority.value;
    if (['plan', 'review-later'].includes(action.value)) {
      const value = time.value.trim();
      const day = value.slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{3})?)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value) || !Number.isFinite(Date.parse(value)) ||
          !new Date(`${day}T00:00:00Z`).toISOString().startsWith(day)) {
        status.textContent = 'Enter a valid date and time with an explicit UTC offset.';
        return;
      }
      organization[action.value === 'plan' ? 'plannedAt' : 'reviewAt'] = new Date(value).toISOString();
    }
    busy = true; invalidateReview();
    try {
      const input = { ...basis, selection: [...selected.values()], organization };
      const { result } = await host.request('command-center.v1.attention.organization-preview', input);
      if (!readable()) return;
      showPreview(input, result);
    } catch (error) { if (readable()) status.textContent = host.redact(error?.message || 'The batch preview is unavailable.'); }
    finally { busy = false; sync(); }
  };

  function matchesSelection(input, items) {
    return Array.isArray(items) && items.length === input.selection.length &&
      input.selection.every(({ loopId }, index) => items[index]?.loopId === loopId);
  }
  confirm.onclick = async () => {
    if (!writable() || busy || !review?.digest || complete) return;
    attempt ??= { ...review.input, previewDigest: review.digest, logicalOperationId: crypto.randomUUID() };
    attempts.set(scope, { input: attempt, review });
    busy = true; sync();
    try {
      const { result } = await host.request('command-center.v1.attention.organization-confirm', attempt);
      if (!readable()) return;
      if (result?.schemaVersion !== 1 || typeof result.confirmedAt !== 'string' || !matchesSelection(attempt, result.items)) {
        throw new Error('The exact batch receipt is unavailable.');
      }
      receiptRows.replaceChildren(...result.items.map((item, index) => {
        const row = el('li', [review.items[index].title ?? item.loopId, cardStatus[item.status],
          item.reminderStatus && `Reminder ${item.reminderStatus.replaceAll('-', ' ')}`].filter(Boolean).join(' · '));
        row.append(el('br'), el('code', item.loopId));
        if (item.revision !== undefined) row.append(document.createTextNode(` · Revision ${item.revision}`));
        return row;
      }));
      complete = !result.items.some(item => retryableReminder.has(item.reminderStatus));
      if (complete) attempts.delete(scope);
      status.textContent = complete ? `Batch receipt recorded at ${result.confirmedAt}.` : 'Cards have a receipt. Retry the same batch to check pending reminders.';
    } catch (error) {
      if (!readable()) return;
      if (['conflict', 'invalid-request'].includes(error?.code)) {
        attempts.delete(scope);
        complete = true;
        status.textContent = host.redact(error.message || 'The Conversation changed. Review the cards again.');
      } else status.textContent = 'The batch receipt could not be verified. Retry the same batch.';
    } finally { busy = false; sync(); }
  };
  reset.onclick = () => {
    if (!complete || !readable()) return;
    attempt = undefined; complete = false; selected.clear(); receiptRows.replaceChildren(); invalidateReview();
    void loadPage(undefined);
  };
  sync();
  heading.focus();
  if (saved) { renderReview(); status.textContent = 'Retry the same batch to recover its receipt.'; }
  else void loadPage(undefined);
  return { dispose: () => lifetime.abort() };
}
