const reviewMethod = 'command-center.v1.entity-identity.contact.review';
const confirmMethod = 'command-center.v1.entity-identity.confirm';

export function createEntityContactReview({ document, signal, request, isCurrent, entity, evidence }) {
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
  panel.setAttribute('aria-label', 'Reusable contact assignment');
  panel.style.overflowWrap = 'anywhere';
  const notice = element('p');
  notice.setAttribute('role', 'status');
  const open = button('Review reusable contact');
  const detail = element('div');
  panel.append(open, notice, detail);
  let generation = 0;
  const current = () => !signal.aborted && isCurrent();
  open.addEventListener('click', async () => {
    if (!current() || open.disabled) return;
    const epoch = ++generation;
    const reviewing = () => current() && epoch === generation;
    detail.replaceChildren();
    notice.textContent = 'Checking the contact on this original…';
    open.disabled = true;
    try {
      const result = await request(reviewMethod, { entityId: entity.entityId, evidence });
      if (!reviewing()) return;
      const { contact, assignments, entityRevision } = result;
      if (entityRevision !== entity.entityRevision) throw new Error('Entity changed.');
      const existing = element('select');
      const option = (text, value) => {
        const node = element('option', text);
        node.value = value;
        existing.append(node);
      };
      option('New effective period', '');
      for (const assignment of assignments) {
        option(assignment.from + (assignment.until ? ' through before ' + assignment.until : ' onward'), assignment.assignmentId);
      }
      const from = element('input');
      const until = element('input');
      from.type = until.type = 'date';
      const confirm = button('Confirm reusable contact');
      const withdraw = button('Withdraw selected confirmation');
      const retry = button('Retry the same contact operation');
      retry.hidden = true;
      const controls = element('fieldset');
      controls.append(element('legend', 'Effective period'), field('Assignment', existing),
        field('Effective from', from), field('Ends before (optional)', until), confirm, withdraw);
      const selected = () => assignments.find(item => item.assignmentId === existing.value);
      const refreshPeriod = () => {
        const assignment = selected();
        from.value = assignment?.from ?? '';
        until.value = assignment?.until ?? '';
        withdraw.hidden = !assignment;
      };
      existing.addEventListener('change', refreshPeriod, { signal });
      refreshPeriod();
      const who = entity.label;
      detail.append(element('p', 'Confirm ' + contact.value + ' for ' + who + ' as ' + contact.role
        + (contact.kind === 'email-address' ? ' in this Outlook mailbox.' : ' on this retained SMS source.')),
      element('p', 'The selected original is dated ' + contact.occurredOn + '.'), controls, retry);
      notice.textContent = result.truncated ? 'Showing the 20 most recent confirmations for this contact.' : '';
      let pending;
      let sending = false;
      async function submit() {
        if (!pending || sending || !reviewing()) return;
        sending = true;
        retry.disabled = true;
        controls.disabled = true;
        open.disabled = true;
        notice.textContent = 'Saving contact confirmation…';
        try {
          const receipt = await request(confirmMethod, pending);
          if (!reviewing()) return;
          if (!receipt?.assignmentId || receipt.entityId !== entity.entityId
              || !Number.isSafeInteger(receipt.assignmentRevision)) throw Error('Contact receipt is unavailable.');
          notice.textContent = receipt.withdrawn ? 'Contact confirmation withdrawn.' : 'Reusable contact confirmed.';
          detail.replaceChildren();
        } catch (error) {
          if (!reviewing()) return;
          if (['conflict', 'not-found', 'invalid-request', 'unauthenticated', 'capability-unavailable'].includes(error?.code)) {
            notice.textContent = 'The source or confirmation changed. Reopen the review.';
            detail.replaceChildren();
          } else {
            notice.textContent = 'The outcome is unknown. Retry the same contact operation.';
            retry.hidden = false;
            retry.disabled = false;
            retry.focus();
            return;
          }
        } finally { sending = false; }
        if (reviewing()) { open.disabled = false; open.focus(); }
      }
      function choose(withdrawing) {
        if (!reviewing() || pending) return;
        const assignment = selected();
        if (withdrawing && !assignment) return;
        if (!withdrawing && (!from.value || from.value > contact.occurredOn
          || until.value && until.value <= contact.occurredOn)) {
          notice.textContent = 'Enter an effective period that includes the selected original.';
          return;
        }
        pending = { action: withdrawing ? 'contact-assignment-withdraw' : 'contact-assignment',
          logicalOperationId: crypto.randomUUID(), entityId: entity.entityId, entityRevision,
          assignmentId: assignment?.assignmentId ?? null, expectedRevision: assignment?.revision ?? null,
          ...(withdrawing ? {} : { evidence: contact.evidence, evidenceRevision: contact.evidenceRevision, from: from.value, until: until.value || null }) };
        void submit();
      }
      confirm.addEventListener('click', () => choose(false), { signal });
      withdraw.addEventListener('click', () => choose(true), { signal });
      retry.addEventListener('click', () => void submit(), { signal });
      open.disabled = false;
      existing.focus();
    } catch {
      if (reviewing()) {
        notice.textContent = 'The exact contact or Entity is unavailable.';
        open.disabled = false;
      }
    }
  }, { signal });
  return panel;
}
