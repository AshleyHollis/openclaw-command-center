const confirmMethod = 'command-center.v1.entity-identity.confirm';

export function createSmsRecipientEstablishment({ document, signal, request, current, page, item, onSaved }) {
  const element = (tag, text) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const button = text => {
    const node = element('button', text);
    node.type = 'button';
    return node;
  };
  const field = (text, control) => {
    const label = element('label', text + ' ');
    label.style.display = 'block';
    label.append(control);
    return label;
  };
  const panel = element('section');
  panel.setAttribute('aria-label', 'Confirm new SMS recipient');
  const fields = element('fieldset');
  const status = element('p');
  status.setAttribute('role', 'status');
  const query = element('input');
  query.type = 'search';
  const search = button('Find recipient in Knowledge');
  const recipient = element('select');
  const from = element('input');
  const until = element('input');
  from.type = until.type = 'date';
  const date = new Date(item.timestamp).toISOString().slice(0, 10);
  from.value = date;
  const save = button('Confirm recipient and match sent SMS');
  const prepare = button('Confirm for future matching');
  const retry = button('Retry the same recipient confirmation');
  retry.hidden = true;
  const option = (value, text) => {
    const node = element('option', text);
    node.value = value;
    return node;
  };
  fields.append(element('legend', 'Recipient for ' + item.address), field('Recipient name', query), search,
    field('Knowledge recipient', recipient), field('Effective from', from), field('Ends before (optional)', until),
    element('p', 'Leaving the end blank confirms that the number is still assigned to this recipient.'), save, prepare);
  panel.append(element('p', 'Sent ' + date), fields, status, retry);
  let candidates = [];
  let intent;
  let busy = false;
  const live = () => !signal.aborted && current();
  recipient.append(option('', 'Choose a person or company'));
  recipient.value = '';
  search.addEventListener('click', async () => {
    const value = query.value.trim();
    if (!live() || !value || busy || intent) return;
    busy = true;
    search.disabled = true;
    try {
      const found = await request('command-center.v1.entity-identity.lookup', { query: value });
      if (!live()) return;
      candidates = found.candidates.filter(item => !item.entityId && !item.previouslyLinked);
      recipient.replaceChildren(option('', 'Choose a person or company'), ...candidates.map(({ label, knowledge, summary }, index) =>
        option(String(index), [label, knowledge.kind, summary, 'Record ' + knowledge.recordId.slice(-12)].filter(Boolean).join(' · '))));
      recipient.value = '';
      status.textContent = candidates.length ? '' : 'No new person or company records match.';
    } catch { if (live()) status.textContent = 'Knowledge lookup is unavailable.'; }
    finally { busy = false; search.disabled = false; }
  }, { signal });
  async function submit() {
    if (!live() || !intent || busy) return;
    busy = true;
    fields.disabled = retry.disabled = true;
    status.textContent = intent.action === 'sms-authorize-recipient'
      ? 'Saving the recipient for future matching…' : 'Confirming the recipient and matching sent SMS…';
    try {
      const receipt = await request(confirmMethod, intent);
      if (!live()) return;
      if (intent.action === 'sms-authorize-recipient' ? !receipt?.authorizationId || receipt.state !== 'pending'
        : receipt?.snapshotRevision !== page.snapshotRevision || !receipt.entityId || !Number.isSafeInteger(receipt.linked)) throw new Error();
      onSaved(receipt);
    } catch (error) {
      if (!live()) return;
      if (['conflict', 'not-found', 'invalid-request', 'unauthenticated', 'capability-unavailable'].includes(error?.code)) {
        status.textContent = 'The number, recipient, or retained SMS changed. Reopen the review.';
      } else {
        status.textContent = 'The confirmation outcome is unknown.';
        retry.hidden = retry.disabled = false;
      }
    } finally { busy = false; }
  }
  const confirm = action => {
    const candidate = recipient.value === '' ? undefined : candidates[Number(recipient.value)];
    if (!live() || busy || intent) return;
    if (!candidate || !from.value || from.value > date || until.value && until.value <= date) {
      status.textContent = 'Choose the recipient and enter a period that includes this SMS.';
      return;
    }
    intent = { action, logicalOperationId: crypto.randomUUID(),
      sourceId: page.sourceId, snapshotRevision: page.snapshotRevision, messageId: item.messageId, messageRevision: item.messageRevision,
      knowledge: candidate.knowledge, from: from.value, until: until.value || null };
    void submit();
  };
  save.addEventListener('click', () => confirm('sms-establish-recipient'), { signal });
  prepare.addEventListener('click', () => confirm('sms-authorize-recipient'), { signal });
  retry.addEventListener('click', () => void submit(), { signal });
  return panel;
}
