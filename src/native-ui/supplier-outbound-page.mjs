import { mountLinkedTopicView } from './linked-topic-view.mjs';
import { formatFinanceMoney as money } from './finance-dashboard.mjs';
import { mountTopicMailboxPanel } from './topic-mailbox-panel.mjs';

const methods = { inspect: 'command-center.v1.supplier-outbound.inspect', review: 'command-center.v1.supplier-outbound.review', act: 'command-center.v1.supplier-outbound.act' };

export function mountLinkedSupplierOutbound(container, context) {
  return mountLinkedTopicView(container, context, { label: 'Supplier Requests', mount: mountSupplierOutbound });
}

function localDate(value) {
  return new Date(value.getTime() - value.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function mountSupplierOutbound(container, { host, props, signal }, { topicName, topicRevision, returnToTopic }) {
  const doc = container.ownerDocument;
  const activity = new AbortController();
  const lifetime = AbortSignal.any([signal, activity.signal]);
  const node = (tag, value) => {
    const element = doc.createElement(tag);
    if (value !== undefined) element.textContent = value;
    return element;
  };
  const listen = (element, type, handler) => element.addEventListener(type, handler, { signal: lifetime });
  const button = (text, action) => {
    const control = node('button', text);
    control.type = 'button';
    listen(control, 'click', action);
    return control;
  };
  const label = (text, input) => {
    const wrapper = node('label', text);
    input.setAttribute('aria-label', text);
    wrapper.append(input);
    return wrapper;
  };
  const field = (text, type = 'text') => {
    const input = node('input');
    input.type = type;
    input.required = true;
    return { wrapper: label(text, input), input };
  };
  const kind = node('select');
  const requestLabels = { 'supplier-email': 'Supplier email', 'support-request': 'Support ticket', 'quote-acceptance': 'Accept quote', 'appointment-call': 'Appointment call' };
  for (const [id, name] of Object.entries(requestLabels)) {
    const option = node('option', name);
    option.value = id;
    kind.append(option);
  }
  const provider = field('Provider');
  const account = field('Provider account');
  let quoteEmail;
  const accountChoices = node('datalist');
  accountChoices.id = 'cc-outlook-sending-accounts';
  account.input.setAttribute('list', accountChoices.id);
  let emailAccounts = [];
  const recipient = field('Recipient');
  const subject = field('Subject');
  const body = node('textarea');
  body.rows = 6;
  body.required = true;
  const after = field('Earliest send', 'datetime-local');
  const before = field('Latest send', 'datetime-local');
  const followUp = field('Follow-up time (optional)', 'datetime-local');
  followUp.input.required = false;
  const quote = node('fieldset');
  const quoteId = field('Quote identifier');
  const quoteRevision = field('Quote revision');
  const quoteScope = field('Quoted work');
  const terms = node('textarea');
  terms.required = true;
  const quoteAmount = field('Quote amount (AUD)', 'number');
  quoteAmount.input.step = '0.01';
  quoteAmount.input.min = '0.01';
  const expiry = field('Quote expiry', 'datetime-local');
  const payment = field('Planned payment date', 'date');
  const decision = field('Linked decision ID (optional)');
  const decisionRevision = field('Linked decision revision (optional)', 'number');
  decision.input.required = decisionRevision.input.required = false;
  decisionRevision.input.min = '1';
  quote.append(node('legend', 'Quote terms'), quoteId.wrapper, quoteRevision.wrapper, quoteScope.wrapper, label('Quote terms', terms),
    quoteAmount.wrapper, expiry.wrapper, payment.wrapper, decision.wrapper, decisionRevision.wrapper);
  const quoteFields = [quoteId.input, quoteRevision.input, quoteScope.input, terms, quoteAmount.input, expiry.input, payment.input, decision.input, decisionRevision.input];
  const appointment = node('fieldset');
  const bookingRequest = field('Booking request ID');
  const appointmentType = field('Appointment type');
  const slotFrom = field('Earliest appointment', 'datetime-local');
  const slotTo = field('Latest appointment end', 'datetime-local');
  const maximum = field('Maximum appointment fee (AUD)', 'number');
  maximum.input.min = '0';
  maximum.input.step = '0.01';
  const disclosure = node('textarea');
  appointment.append(node('legend', 'Appointment limits'), bookingRequest.wrapper, appointmentType.wrapper, slotFrom.wrapper, slotTo.wrapper, maximum.wrapper,
    label('Permitted disclosures, one per line', disclosure));
  const appointmentFields = [bookingRequest.input, appointmentType.input, slotFrom.input, slotTo.input, maximum.input, disclosure];
  function selectKind() {
    quote.hidden = kind.value !== 'quote-acceptance';
    appointment.hidden = kind.value !== 'appointment-call';
    for (const input of quoteFields) input.disabled = quote.hidden;
    for (const input of appointmentFields) input.disabled = appointment.hidden;
    if (!quote.hidden) decisionRevision.input.required = !!decision.input.value;
  }
  selectKind();
  listen(kind, 'change', () => {
    if (kind.value !== 'supplier-email' && quoteEmail) clearQuoteEmail();
    selectKind();
    sync();
  });
  listen(decision.input, 'input', selectKind);
  const now = Date.now();
  after.input.value = localDate(new Date(now));
  before.input.value = localDate(new Date(now + 86_400_000));
  const attachments = node('div');
  const entryFields = [];
  const form = node('form');
  const quoteEmailDetails = node('p');
  const quoteEmailPanel = node('div');
  quoteEmailPanel.append(quoteEmailDetails, button('Remove quote from email draft', () => { clearQuoteEmail(); sync(); }));
  const preview = node('section');
  preview.setAttribute('aria-label', 'Reviewed supplier request');
  const status = node('p');
  status.setAttribute('role', 'status');
  status.tabIndex = -1;
  let approval;
  let providerAvailable = false;
  let state = 'editing';
  let plannerParams;
  let busy = false;
  const readable = () => !lifetime.aborted && host.connection.connected && host.connection.canRead;
  const writable = () => readable() && host.connection.canWrite;

  function sync() {
    const editing = state === 'editing';
    form.hidden = !editing || !readable();
    form.inert = busy || !readable();
    quoteEmailPanel.hidden = !quoteEmail;
    provider.input.readOnly = account.input.readOnly = recipient.input.readOnly = Boolean(quoteEmail);
    preview.hidden = !approval || editing || !readable();
    approve.textContent = approval?.draft.appointment ? 'Approve and call' : 'Approve and send';
    approve.disabled = busy || !writable() || !providerAvailable || state !== 'reviewed';
    approve.hidden = state !== 'reviewed';
    reconcile.disabled = busy || !writable() || !providerAvailable || state !== 'unknown';
    reconcile.hidden = state !== 'unknown';
    revise.disabled = busy || !readable();
    revise.hidden = state === 'unknown';
    planner.hidden = !plannerParams || !readable();
    planner.textContent = plannerParams?.supplierRequest ? 'View request in Planner' : 'View in Planner';
  }

  function renderApproval(next) {
    approval = next;
    summary.replaceChildren();
    if (!next) return;
    const draft = next.draft;
    const list = node('dl');
    for (const [name, value] of [
      ['Request', requestLabels[draft.kind]], ['Provider', draft.provider === 'microsoft-graph' ? 'Outlook' : draft.provider],
      ['Provider account', emailAccounts.find(account => account.id === draft.mailboxBinding)?.name ?? draft.mailboxBinding], ['Recipient', draft.recipient], ['Subject', draft.subject],
      ['Earliest send', new Date(draft.sendAfter).toLocaleString('en-AU')], ['Latest send', new Date(draft.sendBefore).toLocaleString('en-AU')],
      ['Follow-up', draft.reviewAt ? new Date(draft.reviewAt).toLocaleString('en-AU') : 'None scheduled'],
      ['Allowed outcome', { sent: 'Send one email', 'ticket-created': 'Create one support ticket', 'quote-accepted': 'Accept the exact supplier quote',
        'appointment-booked': 'Book one appointment within the reviewed limits' }[draft.allowedOutcome]]
    ]) list.append(node('dt', name), node('dd', value));
    summary.append(node('h2', 'Review exact supplier request'), list, node('h3', 'Message body'), node('pre', draft.body), node('h3', 'Attachments'));
    const files = node('ul');
    for (const item of draft.attachments) files.append(node('li', `${item.name} · ${item.referenceId} · ${item.revision}`));
    summary.append(draft.attachments.length ? files : node('p', 'No attachments selected.'));
    if (draft.quoteEmail) {
      summary.append(node('h3', `Outlook quote ${draft.quoteEmail.reference}`),
        ...(draft.quoteEmail.cents ? [node('p', `Approved quote amount ${money(draft.quoteEmail.cents)} AUD`)] : []),
        node('p', `Expires ${new Date(draft.quoteEmail.expiresAt).toLocaleString('en-AU')}. The sent email opens a Waiting item for the supplier’s confirmation.`));
    }
    if (draft.quote) {
      const approved = draft.quote;
      summary.append(node('h3', `Quote ${approved.id} · revision ${approved.revision}`), node('p', approved.scope), node('pre', approved.terms),
        node('p', `${money(approved.cents)} · Expires ${new Date(approved.expiresAt).toLocaleString('en-AU')}`),
        node('p', `Planned payment ${approved.paymentOn} · ${money(approved.cents)}`));
      if (approved.decisionId) summary.append(node('p', `Linked decision ${approved.decisionId} · revision ${approved.decisionRevision}`));
    }
    if (draft.appointment) {
      const approved = draft.appointment;
      const disclosures = node('ul');
      for (const item of approved.disclosures) disclosures.append(node('li', item));
      summary.append(node('h3', 'Appointment limits'), node('p', 'Life identifies itself as calling on your behalf.'),
        node('p', `${approved.type} · Maximum fee ${money(approved.maxFeeCents)}`),
        node('p', `${new Date(approved.slotFrom).toLocaleString('en-AU')} to ${new Date(approved.slotTo).toLocaleString('en-AU')}`),
        node('h4', 'Permitted disclosures'), approved.disclosures.length ? disclosures : node('p', 'None authorized.'));
    }
  }

  async function run(method, payload, accept, onError) {
    if (busy || !readable()) return;
    busy = true;
    sync();
    try {
      const response = await host.request(method, { schemaVersion: 1, ...payload });
      if (readable()) accept(response?.result ?? response);
    } catch (error) {
      if (readable()) {
        onError?.(error);
        status.textContent = host.redact(error.message);
      }
    } finally { busy = false; if (!lifetime.aborted) sync(); }
  }

  function send(action) {
    if (!approval || !writable() || !providerAvailable) return;
    status.textContent = action === 'reconcile' ? 'Checking the original provider result…' : 'Submitting the approved request…';
    void run(methods.act, { action, input: approval.draft, logicalOperationId: approval.operationId, previewDigest: approval.intentDigest }, result => {
      state = result.status;
      status.textContent = state === 'applied' ? `${{ sent: approval.draft.quoteEmail ? 'Acceptance email sent · Waiting for supplier confirmation' : 'Email sent', 'ticket-created': 'Support ticket created', 'quote-accepted': 'Quote accepted',
        'appointment-booked': 'Appointment confirmed' }[result.receipt.outcome]} · ${result.receipt.id}`
        : state === 'not-applied' ? 'The provider confirmed that the request was not applied.' : 'Outcome uncertain. Check the provider result before sending again.';
      if (result.purchase) status.textContent += ` · ${money(result.purchase.cents)} planned for ${result.purchase.paymentOn} in Finances.`;
      if (result.decisionStatus === 'changed') status.textContent += ' The linked decision changed and needs review.';
      const booking = result.receipt?.booking;
      plannerParams = undefined;
      if (state === 'applied' && result.loopId) {
        if (booking) plannerParams = { topicId: props.topicId, appointment: result.loopId };
        else if (['sent', 'ticket-created'].includes(result.receipt?.outcome)) {
          plannerParams = { topicId: props.topicId, supplierRequest: result.loopId };
        }
      }
      if (booking) status.textContent += ` · ${new Date(booking.startsAt).toLocaleString('en-AU')} · Confirmation ${booking.id} in Planner.`;
      if (result.review) {
        const reason = { voicemail: 'The call reached voicemail.', 'different-slot': 'The provider offered a different time.', 'higher-fee': 'The provider requested a higher fee.',
          'additional-disclosure': 'The provider requested information outside the approved disclosure.', 'different-type': 'The provider offered a different appointment type.' }[result.review.reason];
        status.textContent = `${reason} No appointment was booked.`;
        if (result.review.alternativeAt) status.textContent += ` Offered ${new Date(result.review.alternativeAt).toLocaleString('en-AU')}.`;
        if (result.review.feeCents !== undefined) status.textContent += ` Quoted fee ${money(result.review.feeCents)}.`;
      }
      status.focus();
    }, error => {
      if (error.code !== 'not-applied') state = 'unknown';
    });
  }

  function addAttachment(selection) {
    const group = node('fieldset');
    group.append(node('legend', 'Attachment'));
    const name = field('Attachment name');
    const reference = field('Attachment reference');
    const revision = field('Attachment revision');
    const row = { name: name.input, reference: reference.input, revision: revision.input };
    if (selection?.sourceReference) {
      row.name.value = selection.path.split('/').at(-1);
      row.reference.value = selection.sourceReference.referenceId;
      row.revision.value = selection.revision;
    }
    entryFields.push(row);
    group.append(name.wrapper, reference.wrapper, revision.wrapper, button('Remove attachment', () => {
      entryFields.splice(entryFields.indexOf(row), 1);
      group.remove();
      add.disabled = entryFields.length >= 8;
      syncTopicFiles();
      add.focus();
    }));
    attachments.append(group);
    add.disabled = entryFields.length >= 8;
    syncTopicFiles();
    name.input.focus();
  }

  const summary = node('div');
  const approve = button('Approve and send', () => send('send'));
  const reconcile = button('Reconcile provider result', () => send('reconcile'));
  const revise = button('Return to draft', () => { state = 'editing'; plannerParams = undefined; status.textContent = ''; renderApproval(null); sync(); subject.input.focus(); });
  const planner = button('View in Planner', () => {
    if (readable() && plannerParams) host.navigation.openPage({ id: 'planner', params: plannerParams });
  });
  preview.append(summary, approve, reconcile, revise);
  const add = button('Add attachment', addAttachment);
  const filePicker = node('details');
  const topicFiles = node('select');
  const fileStatus = node('p');
  fileStatus.setAttribute('role', 'status');
  let fileRows = [];
  let fileCursor;
  let nextFileOffset = null;
  const filePage = button('Load Topic files', () => loadTopicFiles(0));
  const moreFiles = button('Next file page', () => loadTopicFiles(nextFileOffset));
  const selectFile = button('Add selected Topic file', () => {
    if (topicFiles.value === '' || entryFields.length >= 8) return;
    const file = fileRows[Number(topicFiles.value)];
    if (entryFields.some(row => row.reference.value === file.sourceReference.referenceId)) {
      fileStatus.textContent = 'This Topic file is already selected.';
      return;
    }
    fileStatus.textContent = '';
    addAttachment(file);
  });
  function syncTopicFiles() {
    moreFiles.disabled = nextFileOffset === null;
    selectFile.disabled = topicFiles.value === '' || !fileRows.length || entryFields.length >= 8;
  }
  function loadTopicFiles(offset) {
    if (!readable() || !Number.isSafeInteger(offset)) return;
    void run('command-center.v1.notes.browse', { topicId: props.topicId, includeDocuments: true, offset, limit: 50,
      ...(offset ? { cursor: fileCursor } : {}) }, result => {
      fileRows = result.notes.filter(file => typeof file.sourceReference?.referenceId === 'string' && /^sha256:[a-f0-9]{64}$/u.test(file.revision));
      fileCursor = result.cursor;
      nextFileOffset = result.hasMore ? result.nextOffset : null;
      const prompt = node('option', 'Choose a Topic file'); prompt.value = '';
      topicFiles.replaceChildren(prompt, ...fileRows.map((file, index) => {
        const item = node('option', file.path); item.value = String(index); return item;
      }));
      fileStatus.textContent = fileRows.length ? '' : 'No verified Topic file is available on this page.';
      syncTopicFiles();
    });
  }
  filePicker.append(node('summary', 'Choose Topic files'), filePage, label('Verified Topic file', topicFiles), selectFile, moreFiles, fileStatus);
  listen(topicFiles, 'change', syncTopicFiles);
  syncTopicFiles();
  const review = node('button', 'Review exact request');
  review.type = 'submit';
  listen(form, 'submit', event => {
    event.preventDefault();
    const input = { topicId: props.topicId, expectedTopicRevision: topicRevision, kind: kind.value, provider: provider.input.value,
      mailboxBinding: account.input.value, recipient: recipient.input.value, subject: subject.input.value, body: body.value,
      sendAfter: new Date(after.input.value).toISOString(), sendBefore: new Date(before.input.value).toISOString(),
      ...(followUp.input.value ? { reviewAt: new Date(followUp.input.value).toISOString() } : {}),
      attachments: entryFields.map(row => ({ referenceId: row.reference.value, name: row.name.value, revision: row.revision.value })) };
    if (kind.value === 'quote-acceptance') input.quote = { id: quoteId.input.value, revision: quoteRevision.input.value, scope: quoteScope.input.value,
      terms: terms.value, cents: Math.round(quoteAmount.input.valueAsNumber * 100), currency: 'AUD', expiresAt: new Date(expiry.input.value).toISOString(),
      paymentOn: payment.input.value, ...(decision.input.value ? { decisionId: decision.input.value, decisionRevision: decisionRevision.input.valueAsNumber } : {}) };
    if (quoteEmail) input.quoteEmail = quoteEmail;
    if (kind.value === 'appointment-call') input.appointment = { requestId: bookingRequest.input.value, type: appointmentType.input.value,
      slotFrom: new Date(slotFrom.input.value).toISOString(), slotTo: new Date(slotTo.input.value).toISOString(),
      maxFeeCents: Math.round(maximum.input.valueAsNumber * 100), disclosures: disclosure.value.split(/\r?\n/u).map(line => line.trim()).filter(Boolean) };
    void run(methods.review, { logicalOperationId: crypto.randomUUID(), input }, result => {
      providerAvailable = result.providerAvailable;
      renderApproval(result.approval);
      state = 'reviewed';
      status.textContent = providerAvailable ? 'Review the exact request before approving it.' : 'This exact request has no authorized supplier provider.';
      queueMicrotask(() => { if (readable()) (approve.disabled ? revise : approve).focus(); });
    });
  });
  function clearQuoteEmail() {
    quoteEmail = undefined;
    subject.input.value = body.value = '';
  }
  function prepareQuoteEmail(original, message) {
    if (!writable() || busy || state !== 'editing') return;
    if (!/^[^\s@,;<>]+@[^\s@,;<>]+$/u.test(message.sender ?? '') || !original.reference) {
      status.textContent = 'The reviewed quote needs a supplier email address and a quote number.';
      return;
    }
    quoteEmail = { ...original, ...(message.amountCents > 0 ? { cents: message.amountCents } : {}) };
    kind.value = 'supplier-email';
    selectKind();
    provider.input.value = 'microsoft-graph';
    account.input.value = original.scope.accountBinding;
    recipient.input.value = message.sender;
    subject.input.value = `Acceptance of quote ${original.reference}`.slice(0, 300);
    body.value = `I accept quote ${original.reference}${message.amountCents !== null ? ` for ${money(message.amountCents)} AUD` : ''}. Please confirm the accepted quote and next steps.`;
    after.input.value = localDate(new Date());
    before.input.value = localDate(new Date(Math.min(Date.now() + 86_400_000, Date.parse(original.expiresAt))));
    quoteEmailDetails.textContent = `Acceptance email for quote ${original.reference}. Edit the message to include the exact terms before approving it.`;
    status.textContent = 'Acceptance email prepared. Review the message and send window.';
    sync();
    body.focus();
  }
  form.append(label('Request type', kind), quoteEmailPanel, provider.wrapper, account.wrapper, accountChoices, recipient.wrapper, subject.wrapper, label('Message body', body),
    after.wrapper, before.wrapper, followUp.wrapper, quote, appointment, attachments, filePicker, add, review);
  const page = node('section');
  page.className = 'cc-cooking cc-outbound';
  const stylesheet = node('link');
  stylesheet.rel = 'stylesheet';
  stylesheet.href = new URL('./cooking.css', import.meta.url).href;
  page.append(stylesheet, button('Back to Topic', returnToTopic), node('h1', `Supplier Requests · ${topicName}`),
    mountTopicMailboxPanel(doc, { host, signal: lifetime, topicId: props.topicId, onPrepareQuote: prepareQuoteEmail }), status, planner, form, preview);
  container.replaceChildren(page);
  sync();
  const unsubscribe = host.subscribe(() => {
    if (!readable()) {
      form.reset();
      quoteEmail = undefined;
      selectKind();
      entryFields.length = 0;
      attachments.replaceChildren();
      add.disabled = false;
      fileRows = [];
      nextFileOffset = null;
      fileCursor = undefined;
      topicFiles.replaceChildren();
      fileStatus.textContent = '';
      syncTopicFiles();
      renderApproval(null);
      state = 'editing';
      plannerParams = undefined;
      providerAvailable = false;
      emailAccounts = [];
      accountChoices.replaceChildren();
      status.textContent = 'Open Supplier Requests again when read access is restored.';
    }
    sync();
  });
  void run(methods.inspect, { topicId: props.topicId }, result => {
    providerAvailable = result.providerAvailable;
    emailAccounts = result.emailAccounts ?? [];
    accountChoices.replaceChildren(...emailAccounts.map(item => {
      const option = node('option', item.name);
      option.value = item.id;
      return option;
    }));
    if (emailAccounts.length && !provider.input.value) provider.input.value = 'microsoft-graph';
    if (emailAccounts.length === 1 && !account.input.value) account.input.value = emailAccounts[0].id;
    if (result.approval) {
      renderApproval(result.approval);
      state = 'unknown';
      status.textContent = 'An earlier request needs reconciliation.';
    }
  });
  return { dispose() { activity.abort(); unsubscribe(); page.remove(); } };
}
