import { readTopicPages } from './topic-source-navigation.mjs';
import { validatedOutlookWebLink } from './outlook-web-link.mjs';

const method = action => `command-center.v1.mailbox.${action}`;
const result = response => response.result ?? response;
const utcDay = time => new Date(time).toISOString().slice(0, 10);
const aud = cents => new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' }).format(cents / 100);

export function mountTopicMailboxPanel(doc, { host, signal, topicId, onPrepareQuote }) {
  const node = (tag, text) => {
    const element = doc.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const option = (value, text) => {
    const element = node('option', text);
    element.value = value;
    return element;
  };
  const field = (label, input) => {
    const element = node('label', label);
    input.setAttribute('aria-label', label);
    element.append(input);
    return element;
  };
  const input = (type, required = false) => {
    const element = node('input');
    element.type = type;
    element.required = required;
    return element;
  };
  const listen = (control, event, handler) => control.addEventListener(event, handler, { signal });
  const button = (name, handler) => {
    const element = node('button', name);
    element.type = 'button';
    listen(element, 'click', handler);
    return element;
  };
  const root = node('details');
  const status = node('p');
  status.setAttribute('role', 'status');
  const mailbox = node('select');
  const folder = node('select');
  const from = input('date', true);
  const through = input('date', true);
  from.value = utcDay(Date.now() - 6 * 86_400_000);
  through.value = utcDay(Date.now());
  const messages = node('select');
  const preview = node('div');
  const excerpt = node('pre');
  const original = node('a', 'Open reviewed message in Outlook');
  original.target = '_blank';
  original.rel = 'noopener noreferrer';
  const heading = node('h3');
  heading.tabIndex = -1;
  const details = node('p');
  const outcome = node('select');
  const confirmQuote = option('quote-confirmed', 'Record a supplier-confirmed quote');
  outcome.append(option('activity', 'Record as reference'), option('support-waiting', 'Track in Waiting'), option('quote', 'Review a quote'),
    option('appointment-confirmed', 'Record a confirmed appointment'));
  const caseId = input('text', true);
  caseId.maxLength = 300;
  const caseField = field('Supplier case reference from the message', caseId);
  const linkRequest = input('checkbox');
  const linkRequestField = field('Link to the matched sent request', linkRequest);
  const matchedSubject = node('p');
  const amount = input('number');
  amount.min = '0';
  amount.step = '0.01';
  const quoteFields = node('div');
  const deadline = input('datetime-local');
  const quoteReference = input('text', true);
  quoteReference.maxLength = 300;
  quoteFields.append(field('Quoted amount (AUD, optional)', amount), field('Original quote deadline (optional)', deadline));
  const prepare = button('Prepare Outlook acceptance email', () => {
    if (!reviewed || !reviewedOriginal || !searchScope || !quoteReference.reportValidity() || !amount.reportValidity()) return;
    const time = new Date(deadline.value).getTime();
    if (!Number.isFinite(time) || time <= Date.now()) {
      status.textContent = 'Enter the future expiry from the original quote before preparing an acceptance.';
      deadline.focus();
      return;
    }
    onPrepareQuote({ scope: searchScope, ...reviewed.message, reference: quoteReference.value.trim(), expiresAt: new Date(time).toISOString() },
      { ...reviewedOriginal, amountCents: amount.value ? Math.round(amount.valueAsNumber * 100) : null });
  });
  if (onPrepareQuote) quoteFields.append(field('Quote number for the acceptance email', quoteReference), prepare);
  const confirmedAmount = input('number', true);
  confirmedAmount.min = '0.01';
  confirmedAmount.max = '9000000000';
  confirmedAmount.step = '0.01';
  const paymentOn = input('date', true);
  const financeTarget = node('select');
  const matchedQuote = node('p');
  const confirmedQuoteFields = node('div');
  confirmedQuoteFields.append(matchedQuote, field('Confirmed amount (AUD)', confirmedAmount),
    field('Planned payment date for this quote', paymentOn), field('Finances Topic for this payment', financeTarget));
  const confirmation = input('text', true);
  confirmation.maxLength = 300;
  const startsAt = input('datetime-local', true);
  const endsAt = input('datetime-local');
  const appointmentTarget = node('select');
  appointmentTarget.required = true;
  const appointmentTargetField = field('Planner appointment', appointmentTarget);
  const appointmentContext = node('p');
  const verifiedProvider = input('checkbox');
  const verifiedProviderField = field('I verified that this email is from the provider that booked the call', verifiedProvider);
  const selectedAppointment = () => appointmentTargets[Number.parseInt(appointmentTarget.value, 10)];
  const appointmentFields = node('div');
  appointmentFields.append(appointmentTargetField, appointmentContext, verifiedProviderField, field('Booking confirmation reference', confirmation), field('Confirmed start (local time)', startsAt),
    field('Confirmed end (local time, optional)', endsAt));
  let appointmentLoopId;
  const planner = button('Open appointment in Planner', () => {
    if (readable() && appointmentLoopId) host.navigation.openPage({ id: 'planner', params: { topicId, appointment: appointmentLoopId } });
  });
  planner.hidden = true;
  let plannedPayment;
  const finances = button('Open planned payment in Finances', () => {
    if (readable() && plannedPayment) host.navigation.openPage({ id: 'finances', params: plannedPayment });
  });
  finances.hidden = true;

  const searchFields = node('fieldset');
  let bindingRows = [];
  let messageRows = [];
  let searchScope;
  let reviewed;
  let reviewedOriginal;
  let availableTargets = [];
  let appointmentTargets = [];
  let pending;
  let busy = false;
  let generation = 0;
  let initialized = false;
  const readable = () => !signal.aborted && host.connection.connected && host.connection.canRead;
  const writable = () => readable() && host.connection.canWrite;
  const current = value => readable() && value === generation;

  const search = button('Find messages', () => {
    if (!from.reportValidity() || !through.reportValidity() || from.value > through.value) {
      status.textContent = 'Enter a valid mailbox date range.';
      return;
    }
    const scope = { accountBinding: mailbox.value, folders: [folder.value], sinceUtc: `${from.value}T00:00:00.000Z`,
      beforeUtc: new Date(Date.parse(`${through.value}T00:00:00Z`) + 86_400_000).toISOString(), maxMessages: 25, batchKind: 'bounded' };
    clearSelection();
    void run('list', { scope }, listed => {
      searchScope = scope;
      messageRows = listed.messages;
      messages.replaceChildren(option('', 'Choose a message'), ...listed.messages.map((row, index) =>
        option(String(index), `${row.subject} · ${row.sender || 'Sender unavailable'} · ${row.receivedAt.slice(0, 10)}`)));
      status.textContent = listed.messages.length ? (listed.hasMore ? 'More messages match. Narrow the dates to see a specific message.' : 'Choose a message to review.')
        : 'No messages were found in this scope.';
    });
  });
  const review = button('Review selected message', () => {
    const row = messages.value === '' ? null : messageRows[Number(messages.value)];
    if (!row || !searchScope) return;
    clearPreview();
    const message = { externalId: row.externalId, version: row.version };
    void run('review', { scope: searchScope, message }, value => {
      reviewed = { message, reviewDigest: value.reviewDigest, topicRevision: value.topicRevision };
      reviewedOriginal = { sender: value.sender, subject: value.subject };
      appointmentTargets = value.appointments ?? [];
      appointmentTarget.replaceChildren(option('', 'Choose how to record this booking'), option('new', 'Create a new appointment'),
        ...appointmentTargets.map((target, index) => {
          const choice = option(String(index), `Link ${target.recipient} · ${target.title} · ${target.confirmationId} · ${target.provider} · ${new Date(target.startsAt).toLocaleString()}${target.senderStatus === 'differs' ? ' · Sender differs' : target.senderStatus === 'unverified' ? ' · Verify sender' : ''}`);
          choice.disabled = target.senderStatus === 'differs';
          return choice;
        }));
      linkRequest.checked = Boolean(value.matchedRequest);
      matchedSubject.textContent = value.matchedRequest?.subject ?? '';
      if (value.matchedRequest?.quote) {
        availableTargets = value.financeTargets ?? [];
        financeTarget.replaceChildren(option('', 'This Topic'), ...availableTargets.map((target, index) => option(String(index), target.name)));
        const { reference, cents } = value.matchedRequest.quote;
        matchedQuote.textContent = `The sent acceptance approved ${aud(cents)} for quote ${reference}. Enter the amount the supplier confirmed.`;
        outcome.append(confirmQuote);
      }
      heading.textContent = value.subject;
      details.textContent = [value.sender, value.receivedAt].filter(Boolean).join(' · ');
      excerpt.textContent = value.excerpt || 'No text preview is available. Open Outlook to read the original.';
      original.removeAttribute('href');
      try { original.href = validatedOutlookWebLink(value.webLink); } catch { /* No usable Outlook link. */ }
      original.hidden = !original.hasAttribute('href');
      queueMicrotask(() => { if (readable() && reviewed) heading.focus(); });
    });
  });
  const record = button('Record reviewed outcome', () => {
    if (record.disabled) return;
    if (!pending) {
      const kind = outcome.value;
      const hasCase = kind === 'quote' || kind === 'support-waiting';
      if (hasCase && !linkRequest.checked && !caseId.reportValidity() || kind === 'quote' && !amount.reportValidity()) return;
      const decision = { kind, ...(hasCase ? { caseId: linkRequest.checked ? null : caseId.value } : {}) };
      if (kind === 'quote') Object.assign(decision, {
        amount: amount.value ? Math.round(amount.valueAsNumber * 100) : null,
        deadlineAt: deadline.value ? new Date(deadline.value).toISOString() : null
      });
      if (kind === 'appointment-confirmed') {
        if (appointmentTargets.length && !appointmentTarget.reportValidity()) return;
        if (!confirmation.reportValidity() || !startsAt.reportValidity() || !endsAt.reportValidity()) return;
        if (endsAt.value && new Date(endsAt.value) <= new Date(startsAt.value)) {
          status.textContent = 'Enter a confirmed end after the appointment start.';
          endsAt.focus();
          return;
        }
        const target = selectedAppointment();
        if (target?.senderStatus === 'unverified' && !verifiedProvider.reportValidity()) return;
        Object.assign(decision, { confirmationId: confirmation.value, startsAt: new Date(startsAt.value).toISOString(),
          endsAt: endsAt.value ? new Date(endsAt.value).toISOString() : null,
          ...(target ? { existingAppointment: { loopId: target.loopId, revision: target.revision,
            ...(target.senderStatus === 'unverified' && verifiedProvider.checked ? { verifiedProvider: true } : {}) } } : {}) });
      }
      if (kind === 'quote-confirmed') {
        if (!confirmedAmount.reportValidity() || !paymentOn.reportValidity()) return;
        const target = financeTarget.value === '' ? undefined : availableTargets[Number(financeTarget.value)];
        Object.assign(decision, { amount: Math.round(confirmedAmount.valueAsNumber * 100), paymentOn: paymentOn.value,
          ...(target ? { financeTarget: { topicId: target.topicId, revision: target.revision } } : {}) });
      }
      pending = { scope: searchScope, ...reviewed, outcome: decision, logicalOperationId: crypto.randomUUID() };
    }
    const { logicalOperationId, ...payload } = pending;
    void run('record', payload, saved => {
      pending = undefined;
      status.textContent = saved.disposition === 'duplicate' ? 'This exact message outcome was already recorded.'
        : saved.state === 'waiting' ? 'Support update recorded in Waiting.'
          : saved.state === 'decision-needed' ? 'Quote recorded for review in Attention.' : 'Message recorded as evidence.';
      appointmentLoopId = saved.appointment ? saved.loopId : undefined;
      planner.hidden = !appointmentLoopId;
      if (saved.appointment) {
        status.textContent = saved.appointment.hasConflict ? 'Appointment time differs. The saved time is still in Planner.'
          : `Confirmed appointment in Planner · ${new Date(saved.appointment.startsAt).toLocaleString()}`;
      }
      plannedPayment = undefined;
      finances.hidden = true;
      if (saved.confirmedQuote) {
        const { cents, paymentOn, financeTopicId } = saved.confirmedQuote;
        const plannedTopicId = financeTopicId ?? topicId;
        plannedPayment = { topicId: plannedTopicId, purchaseReceipt: saved.observationId };
        const name = availableTargets.find(target => target.topicId === plannedTopicId)?.name;
        status.textContent = `Supplier confirmation recorded · ${aud(cents)} planned for ${paymentOn} in ${name ? `Finances · ${name}` : 'this Topic’s Finances'}.`;
        finances.hidden = false;
      }
      clearPreview();
      queueMicrotask(() => { if (readable()) review.focus(); });
    }, logicalOperationId);
  });
  const reload = button('Reload mailbox grants', () => load());

  function clearPreview() {
    reviewed = undefined;
    reviewedOriginal = undefined;
    heading.textContent = details.textContent = excerpt.textContent = '';
    original.removeAttribute('href');
    matchedSubject.textContent = '';
    linkRequest.checked = false;
    outcome.value = 'activity';
    confirmQuote.remove();
    availableTargets = [];
    appointmentTargets = [];
    appointmentTarget.replaceChildren();
    verifiedProvider.checked = false;
    financeTarget.replaceChildren();
    matchedQuote.textContent = confirmedAmount.value = paymentOn.value = '';
    caseId.value = amount.value = deadline.value = quoteReference.value = confirmation.value = startsAt.value = endsAt.value = '';
    sync();
  }
  function clearSelection() {
    searchScope = undefined;
    messageRows = [];
    messages.replaceChildren(option('', 'Choose a message'));
    clearPreview();
  }
  function showFolders() {
    const target = bindingRows.find(row => row.id === mailbox.value);
    folder.replaceChildren(option('', 'Choose an Outlook folder'),
      ...(target?.folders ?? []).map(row => option(row.id, row.name)));
    clearSelection();
  }
  function sync() {
    searchFields.disabled = busy || Boolean(pending) || !readable();
    searchFields.hidden = !bindingRows.length;
    search.disabled = !mailbox.value || !folder.value;
    review.disabled = !messages.value || !searchScope;
    preview.hidden = !reviewed && !pending;
    for (const control of [outcome, caseId, linkRequest, amount, deadline, quoteReference, prepare, confirmation, startsAt, endsAt,
      confirmedAmount, paymentOn, financeTarget, appointmentTarget, verifiedProvider]) control.disabled = busy || Boolean(pending) || !writable();
    const hasCase = ['support-waiting', 'quote'].includes(outcome.value);
    matchedSubject.hidden = linkRequestField.hidden = !hasCase || !matchedSubject.textContent;
    caseField.hidden = !hasCase || linkRequest.checked;
    quoteFields.hidden = outcome.value !== 'quote';
    confirmedQuoteFields.hidden = outcome.value !== 'quote-confirmed';
    appointmentFields.hidden = outcome.value !== 'appointment-confirmed';
    appointmentTargetField.hidden = !appointmentTargets.length;
    const target = selectedAppointment();
    appointmentContext.hidden = !target;
    appointmentContext.textContent = target ? `Call to ${target.recipient} · ${target.provider} · ${new Date(target.startsAt).toLocaleString()}` : '';
    verifiedProviderField.hidden = target?.senderStatus !== 'unverified';
    verifiedProvider.required = !verifiedProviderField.hidden;
    record.disabled = busy || (!reviewed && !pending) || !writable();
    record.textContent = pending ? 'Retry recording outcome' : 'Record reviewed outcome';
    reload.disabled = !readable() || busy || Boolean(pending);
  }
  async function run(action, payload, apply, logicalOperationId) {
    if (!readable() || busy) return;
    const request = ++generation;
    busy = true;
    status.textContent = action === 'record' ? 'Recording reviewed email…' : 'Reading Outlook…';
    sync();
    try {
      let data = result(await host.request(method(action), { schemaVersion: 1, topicId,
        ...(payload ? { input: payload } : {}), ...(logicalOperationId ? { logicalOperationId } : {}) }));
      if (action === 'review' && data.matchedRequest?.quote && current(request)) {
        let activeGroups;
        try {
          ({ activeGroups } = result(await readTopicPages(host, () => current(request))));
        } catch { /* The current Topic can still retain its own purchase. */ }
        data = { ...data, financeTargets: Object.values(activeGroups ?? {}).flat().filter(topic => topic.topicId !== topicId && topic.usable) };
      }
      if (current(request)) { status.textContent = ''; apply(data); }
    } catch (error) {
      if (!current(request)) return;
      if (action === 'bindings') initialized = false;
      if (action === 'record' && ['conflict', 'invalid-request', 'unauthenticated', 'not-found', 'not-applied'].includes(error.code)) {
        pending = undefined;
        clearPreview();
      }
      status.textContent = host.redact(error.message || 'Mailbox request is unavailable.');
    } finally {
      if (current(request)) { busy = false; sync(); }
    }
  }
  function load() {
    initialized = true;
    clearSelection();
    void run('bindings', null, saved => {
      bindingRows = saved.bindings;
      mailbox.replaceChildren(option('', 'Choose an Outlook mailbox'), ...bindingRows.map(row => option(row.id, row.name)));
      showFolders();
      if (!bindingRows.length) status.textContent = 'No Outlook mailbox is authorized for this Topic.';
    });
  }

  searchFields.append(node('legend', 'Outlook scope'), field('Mailbox', mailbox), field('Folder', folder),
    field('From date (UTC)', from), field('Through date (UTC)', through), search, field('Message', messages), review);
  preview.append(heading, details, original, excerpt, field('Outcome for this email', outcome), matchedSubject, linkRequestField, caseField,
    quoteFields, confirmedQuoteFields, appointmentFields, record);
  root.append(node('summary', 'Incoming email'), status, planner, finances, reload, searchFields, preview);
  listen(root, 'toggle', () => { if (root.open && !initialized && readable()) load(); });
  listen(mailbox, 'change', showFolders);
  for (const field of [folder, from, through]) listen(field, 'change', clearSelection);
  listen(messages, 'change', clearPreview);
  listen(outcome, 'change', sync);
  listen(appointmentTarget, 'change', () => {
    const target = selectedAppointment();
    verifiedProvider.checked = false;
    if (target && !confirmation.value) confirmation.value = target.confirmationId;
    sync();
  });
  listen(linkRequest, 'change', sync);
  const unsubscribe = host.subscribe(() => {
    if (!readable()) {
      generation += 1;
      busy = initialized = false;
      bindingRows = [];
      pending = undefined;
      appointmentLoopId = undefined;
      planner.hidden = finances.hidden = true;
      plannedPayment = undefined;
      mailbox.replaceChildren();
      folder.replaceChildren();
      clearSelection();
      status.textContent = 'Connect with read access to open Outlook.';
    } else if (root.open && !initialized && !busy) load();
    sync();
  });
  signal.addEventListener('abort', unsubscribe, { once: true });
  sync();
  return root;
}
