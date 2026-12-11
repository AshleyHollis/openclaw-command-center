import { createHash } from 'node:crypto';
import { appointmentIntroduction, appointmentReview, checkedAppointmentSlot, normalizeAppointmentGrant } from './appointment-call.mjs';
import { parseGraphMailboxSelection } from './graph-mailbox-reader.mjs';

export const supplierOutboundKind = 'supplier-outbound.v1';
export const hasQuoteReference = (record, reference) =>
  new RegExp(`(?<![\\p{L}\\p{N}])${RegExp.escape(reference)}(?![\\p{L}\\p{N}])`, 'u').test(`${record.summary ?? ''}\n${record.excerpt ?? ''}`);
const outcomes = { 'supplier-email': 'sent', 'support-request': 'ticket-created', 'quote-acceptance': 'quote-accepted', 'appointment-call': 'appointment-booked' };
const fields = ['topicId', 'expectedTopicRevision', 'kind', 'provider', 'mailboxBinding', 'mailboxGrant', 'recipient', 'subject', 'body', 'attachments', 'sendAfter', 'sendBefore', 'reviewAt', 'allowedOutcome', 'quote', 'quoteEmail', 'appointment'];
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

function value(input, name, max, verbatim = false) {
  if (typeof input !== 'string' || !input.trim() || input.length > max || input.includes('\0')) fail('outbound-invalid', `${name} is required.`);
  return verbatim ? input : input.trim();
}

function instant(input, name) {
  if (typeof input !== 'string' || !Number.isFinite(Date.parse(input))) fail('outbound-invalid', `${name} requires a date and time.`);
  return new Date(input).toISOString();
}

function normalizeQuote(quote) {
  const fields = ['id', 'revision', 'scope', 'terms', 'cents', 'currency', 'expiresAt', 'paymentOn', 'decisionId', 'decisionRevision'];
  if (!quote || typeof quote !== 'object' || Array.isArray(quote) || Object.keys(quote).some(key => !fields.includes(key)) ||
      !Number.isSafeInteger(quote.cents) || quote.cents < 1 || quote.currency !== 'AUD' ||
      typeof quote.paymentOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(quote.paymentOn) ||
      instant(quote.paymentOn, 'Planned payment').slice(0, 10) !== quote.paymentOn) {
    fail('outbound-invalid', 'Use the exact quote, AUD amount and planned payment date.');
  }
  const linked = quote.decisionId !== undefined || quote.decisionRevision !== undefined;
  if (linked && (!Number.isSafeInteger(quote.decisionRevision) || quote.decisionRevision < 1)) fail('outbound-invalid', 'Select the exact linked decision revision.');
  return Object.freeze({ id: value(quote.id, 'Quote identity', 300), revision: value(quote.revision, 'Quote revision', 300),
    scope: value(quote.scope, 'Quoted work', 3000, true), terms: value(quote.terms, 'Quote terms', 6000, true), cents: quote.cents, currency: quote.currency,
    expiresAt: instant(quote.expiresAt, 'Quote expiry'), paymentOn: quote.paymentOn,
    ...(linked ? { decisionId: value(quote.decisionId, 'Linked decision', 300), decisionRevision: quote.decisionRevision } : {}) });
}

function normalizeQuoteEmail(input, draft) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['scope', 'externalId', 'version', 'reference', 'expiresAt', 'cents'].includes(key)) ||
      draft.kind !== 'supplier-email' || draft.provider !== 'microsoft-graph') {
    fail('outbound-invalid', 'Select one reviewed Outlook quote for this email.');
  }
  const scope = parseGraphMailboxSelection(input.scope);
  const expiresAt = instant(input.expiresAt, 'Quote expiry');
  const reference = value(input.reference, 'Supplier quote reference', 300);
  if (scope.accountBinding !== draft.mailboxBinding || expiresAt < draft.sendBefore) {
    fail('outbound-invalid', 'Use the original Outlook account and end the send window by the quote expiry.');
  }
  if (/[\x00-\x1f\x7f]/u.test(reference) || !draft.body.includes(reference)) {
    fail('outbound-invalid', 'Include the exact quote reference in the acceptance email.');
  }
  if (input.cents !== undefined && (!Number.isSafeInteger(input.cents) || input.cents < 1 || input.cents > 900_000_000_000)) {
    fail('outbound-invalid', 'Use the exact positive AUD amount from the quote.');
  }
  if (input.cents !== undefined) {
    const amount = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' }).format(input.cents / 100);
    const formatted = RegExp.escape(amount);
    if (!new RegExp(`(?:\\bAUD ${formatted}(?!\\d|[.,]\\d)|${formatted} AUD\\b)`, 'u').test(draft.body)) {
      fail('outbound-invalid', `Include ${amount} AUD in the acceptance email to link a later planned payment.`);
    }
  }
  return Object.freeze({ scope, externalId: value(input.externalId, 'Original quote message', 500),
    version: value(input.version, 'Original quote message revision', 300), reference, expiresAt,
    ...(input.cents === undefined ? {} : { cents: input.cents }) });
}

function normalizeDraft(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.includes(key))) fail('outbound-invalid', 'Select the exact outbound draft to review.');
  if (!Object.hasOwn(outcomes, input.kind) || input.allowedOutcome !== undefined && input.allowedOutcome !== outcomes[input.kind] ||
      !Number.isSafeInteger(input.expectedTopicRevision) || input.expectedTopicRevision < 0) fail('outbound-invalid', 'Select a supported request and exact Topic revision.');
  const draft = {
    topicId: value(input.topicId, 'Topic', 300), expectedTopicRevision: input.expectedTopicRevision, kind: input.kind,
    provider: value(input.provider, 'Provider', 80), mailboxBinding: value(input.mailboxBinding, 'Provider account', 300),
    recipient: value(input.recipient, 'Recipient', 300), subject: value(input.subject, 'Subject', 300), body: value(input.body, 'Body', 12000, true),
    sendAfter: instant(input.sendAfter, 'Earliest send'), sendBefore: instant(input.sendBefore, 'Latest send'),
    ...(input.reviewAt === undefined ? {} : { reviewAt: instant(input.reviewAt, 'Follow-up time') }), allowedOutcome: outcomes[input.kind]
  };
  if (input.mailboxGrant !== undefined) {
    if (typeof input.mailboxGrant !== 'string' || !/^[a-f0-9]{64}$/u.test(input.mailboxGrant)) fail('outbound-invalid', 'The reviewed Outlook account is invalid.');
    draft.mailboxGrant = input.mailboxGrant;
  }
  if (draft.kind === 'quote-acceptance') {
    draft.quote = normalizeQuote(input.quote);
    if (draft.sendBefore > draft.quote.expiresAt) fail('outbound-invalid', 'The send window must end by the quote expiry.');
  } else if (input.quote !== undefined) fail('outbound-invalid', 'Quote terms require a quote acceptance request.');
  if (input.quoteEmail !== undefined) draft.quoteEmail = normalizeQuoteEmail(input.quoteEmail, draft);
  if (draft.kind === 'appointment-call') draft.appointment = normalizeAppointmentGrant(input.appointment);
  else if (input.appointment !== undefined) fail('outbound-invalid', 'Appointment terms require an appointment call request.');
  if (draft.sendAfter >= draft.sendBefore || draft.reviewAt && draft.reviewAt < draft.sendAfter || /[\r\n]/u.test(draft.subject) ||
      (draft.kind === 'supplier-email' && !/^[^\s@,;<>]+@[^\s@,;<>]+$/u.test(draft.recipient))) {
    fail('outbound-invalid', 'Review one recipient, subject and valid time window.');
  }
  const attachments = input.attachments ?? [];
  if (!Array.isArray(attachments) || attachments.length > 8) fail('outbound-invalid', 'Select at most eight exact attachments.');
  draft.attachments = Object.freeze(attachments.map(attachment => {
    if (!attachment || Object.keys(attachment).some(key => !['referenceId', 'revision', 'name'].includes(key))) fail('outbound-invalid', 'Use an exact attachment reference.');
    return Object.freeze({ referenceId: value(attachment.referenceId, 'Attachment reference', 300), revision: value(attachment.revision, 'Attachment revision', 300), name: value(attachment.name, 'Attachment name', 300) });
  }));
  if (new Set(draft.attachments.map(item => item.referenceId)).size !== draft.attachments.length) fail('outbound-invalid', 'Each attachment can only be included once.');
  return Object.freeze(draft);
}

export function reviewSupplierOutbound(input, { principalId, logicalOperationId }) {
  const draft = normalizeDraft(input);
  const operator = value(principalId, 'Operator', 300);
  const operationId = value(logicalOperationId, 'Operation identity', 300);
  const intentDigest = `sha256:${createHash('sha256').update(JSON.stringify([supplierOutboundKind, operator, operationId, draft])).digest('hex')}`;
  return Object.freeze({ operationId, principalId: operator, intentDigest, draft });
}

function checkedReceipt(intent, response) {
  if (!response || response.operationId !== intent.operationId || response.intentDigest !== intent.intentDigest || response.provider !== intent.draft.provider) return null;
  // An empty provider search is not proof of absence. A terminal refusal must seal the dispatch key.
  if (response.outcome === 'not-applied' && response.dispatchKeyClosed === true) return Object.freeze({ outcome: 'not-applied' });
  const appointment = intent.draft.appointment;
  if (appointment && response.outcome === 'needs-review' && response.dispatchKeyClosed === true) {
    const review = appointmentReview(response);
    return review ? Object.freeze({ outcome: 'not-applied', review }) : null;
  }
  if (response.outcome !== intent.draft.allowedOutcome) return null;
  const acceptedAt = instant(response.acceptedAt, 'Provider receipt time');
  if (acceptedAt < intent.draft.sendAfter || acceptedAt >= intent.draft.sendBefore) return null;
  const quote = intent.draft.quote;
  if (quote && (response.quoteId !== quote.id || response.quoteRevision !== quote.revision || response.cents !== quote.cents || response.currency !== quote.currency)) return null;
  const booking = appointment ? { ...checkedAppointmentSlot(appointment, response.booking), id: value(response.booking.id, 'Confirmed booking identity', 300) } : undefined;
  if (booking && booking.startsAt < acceptedAt) return null;
  const internetMessageId = intent.draft.provider === 'microsoft-graph' && response.outcome === 'sent'
    ? value(response.internetMessageId, 'Original Internet message identity', 500) : undefined;
  if (internetMessageId && !/^<[^\s<>]+>$/u.test(internetMessageId)) return null;
  return Object.freeze({ outcome: response.outcome, id: value(response.id, 'Provider receipt', 300), version: value(response.version, 'Provider version', 300),
    caseId: value(response.caseId, 'Supplier case', 300), acceptedAt, ...(internetMessageId ? { internetMessageId } : {}),
    ...(quote ? { quoteId: quote.id, quoteRevision: quote.revision, cents: quote.cents, currency: quote.currency } : {}),
    ...(booking ? { booking: Object.freeze(booking) } : {}) });
}

async function assertQuoteCurrent(intent, provider, current) {
  const quote = intent.draft.quote;
  if (typeof provider.readQuote !== 'function') fail('outbound-provider-unavailable', 'This provider cannot verify the exact quote.');
  const received = await provider.readQuote(intent);
  current();
  if (!received || received.recipient !== intent.draft.recipient ||
      ['id', 'revision', 'scope', 'terms', 'cents', 'currency', 'expiresAt'].some(key => received[key] !== quote[key])) {
    fail('outbound-quote-revised', 'The supplier quote changed. Review the current terms before accepting.');
  }
}

export function createSupplierOutbound({ metadata, provider, clock = () => new Date().toISOString() }) {
  if (typeof metadata?.claimSupplierOutbound !== 'function' || typeof provider?.dispatch !== 'function' || typeof provider?.reconcile !== 'function') throw new TypeError('Supplier delivery requires its journal and provider owner.');
  function identify(operation, authority) {
    const intent = reviewSupplierOutbound(operation.draft, { principalId: authority.principalId, logicalOperationId: operation.operationId });
    if (operation.approvedDigest !== intent.intentDigest) fail('outbound-approval-mismatch', 'The approved request differs from this draft.');
    const current = () => {
      if (authority.isCurrent(intent) !== true) fail('outbound-authority-revoked', 'The current operator grant is unavailable.');
    };
    current();
    return { intent, current };
  }

  async function settle(intent, current, readProvider) {
    let response;
    try { response = checkedReceipt(intent, await readProvider()); }
    catch { return { status: 'unknown', operationId: intent.operationId }; }
    current();
    if (!response) return { status: 'unknown', operationId: intent.operationId };
    return metadata.finishSupplierOutbound(intent, response, current);
  }

  return Object.freeze({
    async send(operation, authority) {
      const { intent, current } = identify(operation, authority);
      if (intent.draft.appointment && typeof provider.callAppointment !== 'function') fail('outbound-provider-unavailable', 'This provider has no appointment calling capability.');
      const recorded = metadata.readSupplierOutbound(intent, current, { allowMissing: true });
      if (recorded) return recorded;
      if (intent.draft.quote) {
        await assertQuoteCurrent(intent, provider, current);
      }
      const prepared = provider.prepare ? await provider.prepare(intent, current) : undefined;
      const clockTime = instant(clock(), 'Current time');
      const claim = metadata.claimSupplierOutbound(intent, clockTime, current);
      if (!claim.dispatch) return claim.result;
      const beforeEffect = () => metadata.assertSupplierOutbound(intent, instant(clock(), 'Current time'), current);
      return settle(intent, current, () => {
        beforeEffect();
        if (intent.draft.appointment) return provider.callAppointment(intent, {
          introduction: appointmentIntroduction,
          beforeCall: beforeEffect,
          approveBooking(proposal) {
            beforeEffect();
            const slot = checkedAppointmentSlot(intent.draft.appointment, proposal);
            if (slot.startsAt <= instant(clock(), 'Current time')) fail('outbound-appointment-outside-grant', 'The offered appointment has already started.');
            return slot;
          }
        });
        return provider.dispatch(intent, beforeEffect, current, prepared);
      });
    },
    async reconcile(operation, authority) {
      const { intent, current } = identify(operation, authority);
      const record = metadata.readSupplierOutbound(intent, current);
      if (record.status !== 'unknown') return record;
      return settle(intent, current, () => provider.reconcile(intent, current));
    }
  });
}
