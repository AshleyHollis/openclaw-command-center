import { mountLinkedTopicView } from './linked-topic-view.mjs';
import { formatFinanceMoney as money } from './finance-dashboard.mjs';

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
  const requestLabels = { 'supplier-email': 'Supplier email', 'support-request': 'Support ticket', 'quote-acceptance': 'Accept quote' };
  for (const [id, name] of Object.entries(requestLabels)) {
    const option = node('option', name);
    option.value = id;
    kind.append(option);
  }
  const provider = field('Provider');
  const account = field('Provider account');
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
  function selectKind() {
    quote.hidden = kind.value !== 'quote-acceptance';
    for (const input of quoteFields) input.disabled = quote.hidden;
    if (!quote.hidden) decisionRevision.input.required = !!decision.input.value;
  }
  selectKind();
  listen(kind, 'change', selectKind);
  listen(decision.input, 'input', selectKind);
  const now = Date.now();
  after.input.value = localDate(new Date(now));
  before.input.value = localDate(new Date(now + 86_400_000));
  const attachments = node('div');
  const entryFields = [];
  const form = node('form');
  const preview = node('section');
  preview.setAttribute('aria-label', 'Reviewed supplier request');
  const status = node('p');
  status.setAttribute('role', 'status');
  status.tabIndex = -1;
  let approval;
  let providerAvailable = false;
  let state = 'editing';
  let busy = false;
  const readable = () => !lifetime.aborted && host.connection.connected && host.connection.canRead;
  const writable = () => readable() && host.connection.canWrite;

  function sync() {
    const editing = state === 'editing';
    form.hidden = !editing || !readable();
    form.inert = busy || !readable();
    preview.hidden = !approval || editing || !readable();
    approve.disabled = busy || !writable() || !providerAvailable || state !== 'reviewed';
    approve.hidden = state !== 'reviewed';
    reconcile.disabled = busy || !writable() || !providerAvailable || state !== 'unknown';
    reconcile.hidden = state !== 'unknown';
    revise.disabled = busy || !readable();
    revise.hidden = state === 'unknown';
  }

  function renderApproval(next) {
    approval = next;
    summary.replaceChildren();
    if (!next) return;
    const draft = next.draft;
    const list = node('dl');
    for (const [name, value] of [
      ['Request', requestLabels[draft.kind]], ['Provider', draft.provider],
      ['Provider account', draft.mailboxBinding], ['Recipient', draft.recipient], ['Subject', draft.subject],
      ['Earliest send', new Date(draft.sendAfter).toLocaleString('en-AU')], ['Latest send', new Date(draft.sendBefore).toLocaleString('en-AU')],
      ['Follow-up', draft.reviewAt ? new Date(draft.reviewAt).toLocaleString('en-AU') : 'None scheduled'],
      ['Allowed outcome', { sent: 'Send one email', 'ticket-created': 'Create one support ticket', 'quote-accepted': 'Accept the exact supplier quote' }[draft.allowedOutcome]]
    ]) list.append(node('dt', name), node('dd', value));
    summary.append(node('h2', 'Review exact supplier request'), list, node('h3', 'Message body'), node('pre', draft.body), node('h3', 'Attachments'));
    const files = node('ul');
    for (const item of draft.attachments) files.append(node('li', `${item.name} · ${item.referenceId} · ${item.revision}`));
    summary.append(draft.attachments.length ? files : node('p', 'No attachments selected.'));
    if (draft.quote) {
      const approved = draft.quote;
      summary.append(node('h3', `Quote ${approved.id} · revision ${approved.revision}`), node('p', approved.scope), node('pre', approved.terms),
        node('p', `${money(approved.cents)} · Expires ${new Date(approved.expiresAt).toLocaleString('en-AU')}`),
        node('p', `Planned payment ${approved.paymentOn} · ${money(approved.cents)}`));
      if (approved.decisionId) summary.append(node('p', `Linked decision ${approved.decisionId} · revision ${approved.decisionRevision}`));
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
        onError?.();
        status.textContent = host.redact(error.message);
      }
    } finally { busy = false; if (!lifetime.aborted) sync(); }
  }

  function send(action) {
    if (!approval || !writable() || !providerAvailable) return;
    status.textContent = action === 'reconcile' ? 'Checking the original provider result…' : 'Submitting the approved request…';
    void run(methods.act, { action, input: approval.draft, logicalOperationId: approval.operationId, previewDigest: approval.intentDigest }, result => {
      state = result.status;
      status.textContent = state === 'applied' ? `${{ sent: 'Email sent', 'ticket-created': 'Support ticket created', 'quote-accepted': 'Quote accepted' }[result.receipt.outcome]} · ${result.receipt.id}`
        : state === 'not-applied' ? 'The provider confirmed that the request was not applied.' : 'Outcome uncertain. Check the provider result before sending again.';
      if (result.purchase) status.textContent += ` · ${money(result.purchase.cents)} planned for ${result.purchase.paymentOn} in Finances.`;
      if (result.decisionStatus === 'changed') status.textContent += ' The linked decision changed and needs review.';
      status.focus();
    }, () => { state = 'unknown'; });
  }

  function addAttachment() {
    const group = node('fieldset');
    group.append(node('legend', 'Attachment'));
    const name = field('Attachment name');
    const reference = field('Attachment reference');
    const revision = field('Attachment revision');
    const row = { name: name.input, reference: reference.input, revision: revision.input };
    entryFields.push(row);
    group.append(name.wrapper, reference.wrapper, revision.wrapper, button('Remove attachment', () => {
      entryFields.splice(entryFields.indexOf(row), 1);
      group.remove();
      add.disabled = entryFields.length >= 8;
      add.focus();
    }));
    attachments.append(group);
    add.disabled = entryFields.length >= 8;
    name.input.focus();
  }

  const summary = node('div');
  const approve = button('Approve and send', () => send('send'));
  const reconcile = button('Reconcile provider result', () => send('reconcile'));
  const revise = button('Return to draft', () => { state = 'editing'; status.textContent = ''; renderApproval(null); sync(); subject.input.focus(); });
  preview.append(summary, approve, reconcile, revise);
  const add = button('Add attachment', addAttachment);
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
    void run(methods.review, { logicalOperationId: crypto.randomUUID(), input }, result => {
      providerAvailable = result.providerAvailable;
      renderApproval(result.approval);
      state = 'reviewed';
      status.textContent = providerAvailable ? 'Review the exact request before approving it.' : 'This installation has no authorized supplier provider.';
      queueMicrotask(() => { if (readable()) (approve.disabled ? revise : approve).focus(); });
    });
  });
  form.append(label('Request type', kind), provider.wrapper, account.wrapper, recipient.wrapper, subject.wrapper, label('Message body', body),
    after.wrapper, before.wrapper, followUp.wrapper, quote, attachments, add, review);
  const page = node('section');
  page.className = 'cc-cooking cc-outbound';
  const stylesheet = node('link');
  stylesheet.rel = 'stylesheet';
  stylesheet.href = new URL('./cooking.css', import.meta.url).href;
  page.append(stylesheet, button('Back to Topic', returnToTopic), node('h1', `Supplier Requests · ${topicName}`), status, form, preview);
  container.replaceChildren(page);
  sync();
  const unsubscribe = host.subscribe(() => {
    if (!readable()) {
      form.reset();
      selectKind();
      entryFields.length = 0;
      attachments.replaceChildren();
      add.disabled = false;
      renderApproval(null);
      state = 'editing';
      providerAvailable = false;
      status.textContent = 'Open Supplier Requests again when read access is restored.';
    }
    sync();
  });
  void run(methods.inspect, { topicId: props.topicId }, result => {
    providerAvailable = result.providerAvailable;
    if (result.approval) {
      renderApproval(result.approval);
      state = 'unknown';
      status.textContent = 'An earlier request needs reconciliation.';
    }
  });
  return { dispose() { activity.abort(); unsubscribe(); page.remove(); } };
}
