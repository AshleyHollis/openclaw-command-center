import { scopedMailboxReaderIdentity } from './email-reader-locator.mjs';
import { supplierMailboxNamespace } from './message-intake.mjs';
import { createHash } from 'node:crypto';
import { SourceServiceError } from '../sources/errors.mjs';
import { parseGraphMailboxSelection } from './graph-mailbox-reader.mjs';
import { createScopedMailboxIntake, scopedMailboxOperationId } from './scoped-mailbox-intake.mjs';
import { confirmedAppointmentEvent } from './appointment-call.mjs';
import { bookingSenderStatus, hasBookingReference } from './confirmed-appointment.mjs';
import { outlookMailboxGrantRevision } from './graph-supplier-provider.mjs';
import { hasQuoteReference } from './supplier-outbound.mjs';

const fail = (code, message) => { throw new SourceServiceError(code, message); };
const invalid = () => fail('invalid-request', 'Review an exact Outlook message and its outcome.');
const object = (value, fields) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== fields.length ||
      fields.some(field => !Object.hasOwn(value, field))) invalid();
  return value;
};
const selected = input => {
  const { externalId, version } = object(input, ['externalId', 'version']);
  if (typeof externalId !== 'string' || typeof version !== 'string') invalid();
  return { externalId, version };
};
const idText = value => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 300 || /[\x00-\x1f\x7f]/u.test(value)) invalid();
  return value.trim();
};
const toInstant = value => {
  if (typeof value !== 'string' || value.length > 64 || !Number.isFinite(Date.parse(value))) invalid();
  return new Date(value).toISOString();
};
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function decision(input, topicId) {
  switch (input?.kind) {
    case 'activity':
      object(input, ['kind']);
      return undefined;
    case 'support-waiting':
      object(input, ['kind', 'caseId']);
      return { kind: input.kind, topicId, caseId: input.caseId === null ? null : idText(input.caseId) };
    case 'appointment-confirmed': {
      const fields = ['kind', 'confirmationId', 'startsAt', 'endsAt'];
      if (Object.hasOwn(input, 'existingAppointment')) fields.push('existingAppointment');
      const { existingAppointment } = object(input, fields);
      let appointmentTarget;
      if (existingAppointment !== undefined) {
        const fields = ['loopId', 'revision'];
        if (Object.hasOwn(existingAppointment ?? {}, 'verifiedProvider')) fields.push('verifiedProvider');
        const { loopId, revision, verifiedProvider } = object(existingAppointment, fields);
        if (idText(loopId) !== loopId || !Number.isSafeInteger(revision) || revision < 1 ||
            (Object.hasOwn(existingAppointment, 'verifiedProvider') && verifiedProvider !== true)) invalid();
        appointmentTarget = { loopId, revision, ...(verifiedProvider ? { verifiedProvider } : {}) };
      }
      const appointmentAt = toInstant(input.startsAt);
      const endsAt = input.endsAt === null ? null : toInstant(input.endsAt);
      if (endsAt && endsAt <= appointmentAt) invalid();
      const appointmentId = idText(input.confirmationId);
      return { kind: input.kind, topicId, caseId: appointmentId, appointmentId,
        appointmentAt, plannerSlot: { endsAt }, ...(appointmentTarget ? { appointmentTarget } : {}) };
    }
    case 'quote': {
      object(input, ['kind', 'caseId', 'amount', 'deadlineAt']);
      const details = {};
      if (input.amount !== null) {
        if (!Number.isSafeInteger(input.amount) || input.amount < 0 || input.amount > 900_000_000_000) invalid();
        Object.assign(details, { amount: input.amount, currency: 'AUD' });
      }
      if (input.deadlineAt !== null) details.deadlineAt = toInstant(input.deadlineAt);
      return { kind: input.kind, topicId, caseId: input.caseId === null ? null : idText(input.caseId), requiresDecision: true, ...details };
    }
    case 'quote-confirmed': {
      const fields = ['kind', 'amount', 'paymentOn'];
      if (Object.hasOwn(input, 'financeTarget')) fields.push('financeTarget');
      const { amount, paymentOn, financeTarget } = object(input, fields);
      if (!Number.isSafeInteger(amount) || amount < 1 || amount > 900_000_000_000 ||
          typeof paymentOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(paymentOn) ||
          toInstant(paymentOn).slice(0, 10) !== paymentOn) invalid();
      if (financeTarget !== undefined) {
        object(financeTarget, ['topicId', 'revision']);
        if (idText(financeTarget.topicId) !== financeTarget.topicId ||
            !Number.isSafeInteger(financeTarget.revision) || financeTarget.revision < 0) invalid();
      }
      return { kind: input.kind, amount, paymentOn, financeTarget };
    }
    default: return invalid();
  }
}

const publicMessage = value => ({
  externalId: value.externalId, version: value.version, subject: value.summary, receivedAt: value.occurredAt, sender: value.sender,
  ...(value.webLink ? { webLink: value.webLink } : {})
});

const fileSelector = (binding, file) => 'quote-file:' + digest([outlookMailboxGrantRevision(binding), file.id, file.revision]);

function previewDigest(binding, topicId, scope, record, matched) {
  return digest([outlookMailboxGrantRevision(binding), topicId, scope.accountBinding, scope.folders, scope.sinceUtc, scope.beforeUtc,
    record.externalId, record.version, record.occurredAt, record.summary, record.sender, record.excerpt, record.inReplyTo, matched?.operationId,
    ...(record.quoteFileSelector ? [record.quoteFileSelector] : [])]);
}

function recordedMailboxOutcome(result) {
  return { disposition: result.disposition, association: result.association, observationId: result.observation.observationId,
    ...(result.loop ? { loopId: result.loop.loopId, state: result.loop.state } : {}),
    ...(result.loop?.expectedEvent === confirmedAppointmentEvent
      ? { appointment: { startsAt: result.loop.dueAt, hasConflict: result.loop.attention?.reason === 'evidence-conflict' } } : {}) };
}

/** The Topic grant and the reviewed Outlook message both have to survive the awaited provider read. */
// A private domain selection, never a field of the mailbox bridge request.
export function createTopicMailbox({ reader, getBindings, metadata, topicId, principalId, current, signal, quoteAttachmentId }) {
  function matchReply(binding, record, assertCurrent) {
    if (!record.inReplyTo || !record.sender) return undefined;
    return metadata.findOutlookSupplierReply({ topicId, principalId, mailboxGrant: outlookMailboxGrantRevision(binding),
      inReplyTo: record.inReplyTo, sender: record.sender }, assertCurrent);
  }
  function grants() {
    current();
    const configured = getBindings() ?? [];
    return configured.filter(binding => binding.principalId === principalId && binding.topicIds.includes(topicId));
  }
  function activeTopic() {
    current();
    const topic = metadata.getTopic(topicId);
    if (topic?.lifecycle !== 'active' || topic.paraCategory === 'archive') fail('not-found', 'The active mailbox Topic is unavailable.');
    return topic;
  }
  function authorize(scope, topicRevision, allowReceipt = false) {
    const binding = grants().find(grant => grant.id === scope.accountBinding);
    if (!binding || !scope.folders.every(id => binding.folders.some(folder => folder.id === id))) {
      return fail('unauthenticated', 'The selected Outlook folder is outside the Topic grant.');
    }
    const fingerprint = digest(binding);
    const assertGrant = () => {
      signal?.throwIfAborted();
      if (!grants().some(candidate => candidate.id === binding.id && digest(candidate) === fingerprint)) {
        fail('unauthenticated', 'The selected Outlook mailbox grant changed.');
      }
    };
    const assertActiveGrant = () => { assertGrant(); return activeTopic(); };
    const assertCurrent = () => {
      if (assertActiveGrant().revision !== topicRevision) fail('conflict', 'The Topic changed. Open Mailbox again.');
    };
    if (allowReceipt) assertActiveGrant();
    else assertCurrent();
    return { binding, assertCurrent, assertGrant, assertActiveGrant };
  }
  async function readSelection(binding, scope, identity, assertCurrent) {
    const runtime = { current: assertCurrent, signal };
    if (quoteAttachmentId === undefined) return reader.readExact(binding, scope, identity, runtime);
    if (typeof quoteAttachmentId !== 'string' || !quoteAttachmentId) invalid();
    const { text, attachment, ...record } = await reader.readQuoteOriginal(binding, scope, identity, quoteAttachmentId, runtime);
    assertCurrent();
    return { ...record, quoteFileSelector: fileSelector(binding, attachment),
      quoteAttachment: { id: attachment.id, revision: attachment.revision } };
  }
  return {
    bindings() {
      activeTopic();
      return { bindings: grants().map(binding => ({ id: binding.id, name: binding.name, folders: binding.folders })) };
    },
    async list(input) {
      const scope = parseGraphMailboxSelection(object(input, ['scope']).scope);
      const { binding, assertCurrent } = authorize(scope, activeTopic().revision);
      const listed = await reader.list(binding, scope, { current: assertCurrent, signal });
      assertCurrent();
      return { messages: listed.messages.map(publicMessage), hasMore: listed.hasMore };
    },
    async readQuoteOriginal(input) {
      const { scope: selection, observationId, attachment } = object(input, ['scope', 'observationId', 'attachment']);
      const scope = parseGraphMailboxSelection(selection);
      if (typeof observationId !== 'string' || !observationId || observationId.length > 300) invalid();
      const file = attachment === null ? null : { ...object(attachment, ['id', 'revision']) };
      if (file && (typeof file.id !== 'string' || typeof file.revision !== 'string')) invalid();
      const { binding, assertCurrent } = authorize(scope, activeTopic().revision);
      function accepted() {
        assertCurrent();
        const observation = metadata.getOpenLoopObservation(observationId);
        const source = observation?.source;
        if (observation?.type !== 'quote' || observation.topicId !== topicId || source?.kind !== 'email' ||
            observation.facts.mailboxSystem !== 'microsoft-graph' || observation.facts.mailboxBinding !== binding.id ||
            source.system !== supplierMailboxNamespace('microsoft-graph', binding.id)) {
          fail('not-found', 'The accepted Outlook quote is unavailable.');
        }
        if (file && (observation.facts.attachmentIds?.length !== 1 || observation.facts.attachmentIds[0] !== file.id ||
            !observation.facts.evidenceSelectors?.includes(fileSelector(binding, file)))) {
          fail('not-found', 'The selected file is not the reviewed quote.');
        }
        // The selected folder may change. The grant must still cover the original
        // folder and physical account recorded with this specific observation.
        const locators = binding.folders.map(folder => metadata.getEmailReaderLocator(
          scopedMailboxReaderIdentity(binding.mailboxId, folder.id, source), source.version
        )).filter(Boolean);
        if (locators.length !== 1 || locators[0].status !== 'available' ||
            locators[0].messageId !== source.externalId || locators[0].sourceVersion !== source.version) {
          fail('not-found', 'The original Outlook quote is unavailable.');
        }
        return { observation, locator: locators[0] };
      }
      const evidence = accepted();
      const fingerprint = digest(evidence);
      const current = () => {
        if (digest(accepted()) !== fingerprint) fail('conflict', 'The Outlook evidence changed.');
      };
      const original = await reader.readQuoteOriginal(binding, scope, evidence.observation.source, file?.id ?? null, { current, signal });
      current();
      if ((file && (original.attachment?.id !== file.id || original.attachment.revision !== file.revision)) ||
          original.externalId !== evidence.observation.source.externalId ||
          original.version !== evidence.observation.source.version || original.occurredAt !== evidence.observation.occurredAt) {
        fail('conflict', 'The Outlook original changed.');
      }
      const { externalId, version, sender, text } = original;
      return { externalId, version, sender, text, ...(file ? { attachment: original.attachment } : {}) };
    },
    async review(input) {
      const { scope: rawScope, message } = object(input, ['scope', 'message']);
      const scope = parseGraphMailboxSelection(rawScope);
      const topic = activeTopic();
      const { binding, assertCurrent } = authorize(scope, topic.revision);
      const record = await readSelection(binding, scope, selected(message), assertCurrent);
      assertCurrent();
      if (!record) fail('not-found', 'The selected Outlook message is unavailable in this scope.');
      const matched = matchReply(binding, record, assertCurrent);
      const appointments = metadata.listCallAppointmentTargets({ topicId, principalId }, assertCurrent)
        .filter(({ confirmationId }) => hasBookingReference(record, confirmationId)).slice(0, 25)
        .map(appointment => ({ ...appointment, senderStatus: bookingSenderStatus(appointment.recipient, record.sender) }));
      return { ...publicMessage(record), ...(record.quoteAttachment ? { quoteAttachment: record.quoteAttachment } : {}),
        excerpt: record.excerpt, ...(appointments.length ? { appointments } : {}), reviewDigest: previewDigest(binding, topicId, scope, record, matched),
        topicRevision: topic.revision, ...(matched ? { matchedRequest: { subject: matched.subject,
          ...(matched.quoteCents && hasQuoteReference(record, matched.quoteReference)
            ? { quote: { reference: matched.quoteReference, cents: matched.quoteCents } } : {}) } } : {}) };
    },
    async record(input) {
      const { scope: rawScope, message, reviewDigest, topicRevision, outcome } =
        object(input, ['scope', 'message', 'reviewDigest', 'topicRevision', 'outcome']);
      if (quoteAttachmentId !== undefined && outcome?.kind !== 'quote') invalid();
      if (typeof reviewDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(reviewDigest) ||
          !Number.isSafeInteger(topicRevision) || topicRevision < 0) invalid();
      const scope = parseGraphMailboxSelection(rawScope);
      const accepted = decision(outcome, topicId);
      const confirmingQuote = accepted?.kind === 'quote-confirmed';
      const { binding, assertCurrent, assertGrant, assertActiveGrant } = authorize(scope, topicRevision,
        confirmingQuote || Boolean(accepted?.appointmentTarget));
      async function readReviewed(reviewedScope, identity) {
        const record = await readSelection(binding, reviewedScope, identity, assertCurrent);
        assertCurrent();
        if (!record) return null;
        const matched = matchReply(binding, record, assertCurrent);
        if (previewDigest(binding, topicId, scope, record, matched) !== reviewDigest) {
          fail('conflict', 'The selected Outlook message changed. Review it again.');
        }
        return { record, matched };
      }
      if (confirmingQuote) {
        const identity = selected(message);
        const { amount, paymentOn, financeTarget } = accepted;
        const mailboxGrant = outlookMailboxGrantRevision(binding);
        const confirmationIntent = digest([topicRevision, scope, identity, reviewDigest, amount, paymentOn,
          financeTarget?.topicId, financeTarget?.revision]);
        const replay = () => metadata.replayOutlookSupplierConfirmation({ topicId, principalId, mailboxGrant,
          externalId: identity.externalId, confirmationIntent }, assertActiveGrant);
        try {
          const recorded = replay();
          if (recorded) return recorded;
          let reviewed;
          try {
            assertCurrent();
            reviewed = await readReviewed(scope, identity);
            if (!reviewed) fail('not-found', 'The selected Outlook message is unavailable in this scope.');
          } catch (error) {
            // A competing exact request can publish while the original is being read.
            const recovered = replay();
            if (recovered) return recovered;
            throw error;
          }
          const { record, matched } = reviewed;
          if (!matched?.quoteCents || matched.quoteCents !== amount || !hasQuoteReference(record, matched.quoteReference)) {
            fail('not-applied', 'The reply must match the exact sent acceptance, quote reference and approved AUD amount.');
          }
          return metadata.confirmOutlookSupplierQuote({ topicId, topicRevision, principalId, mailboxId: binding.mailboxId,
            mailboxGrant, operationId: matched.operationId, record, amount, paymentOn, financeTarget, confirmationIntent }, assertGrant);
        } catch (error) {
          if (['conflict', 'not-applied'].includes(error.code)) fail(error.code, error.message);
          if (['outbound-topic-stale', 'open-loop-stale-revision', 'open-loop-clarification-pending'].includes(error.code)) {
            fail('conflict', 'The Topic or linked item changed. Review the confirmation again.');
          }
          throw error;
        }
      }
      const identity = selected(message);
      const fence = { topicId, revision: topicRevision, assertCurrent: assertGrant };
      const appointmentTarget = accepted?.appointmentTarget;
      if (appointmentTarget) {
        fence.appointmentTarget = { ...appointmentTarget, principalId };
        fence.appointmentLinkReceipt = {
          owner: digest([topicId, principalId, outlookMailboxGrantRevision(binding)]),
          intent: digest([topicRevision, scope, identity, reviewDigest, accepted.appointmentId, accepted.appointmentAt,
            accepted.plannerSlot.endsAt, appointmentTarget.loopId, appointmentTarget.revision, appointmentTarget.verifiedProvider === true])
        };
      }
      const replayAppointment = () => {
        if (!appointmentTarget) return null;
        const operationId = scopedMailboxOperationId('microsoft-graph', scope.accountBinding, identity);
        try {
          const replay = metadata.replayLinkedAppointmentMail(operationId, fence.appointmentLinkReceipt, assertActiveGrant);
          return replay ? recordedMailboxOutcome({ ...replay, disposition: 'duplicate', association: 'matched' }) : null;
        } catch (error) {
          if (error.code === 'open-loop-intent-mismatch') fail('conflict', error.message);
          throw error;
        }
      };
      const intake = createScopedMailboxIntake({
        metadata,
        mailbox: {
          async readExact(reviewedScope, identity) {
            const reviewed = await readReviewed(reviewedScope, identity);
            if (!reviewed) return null;
            const { record, matched } = reviewed;
            if (accepted?.caseId === null && !matched) fail('not-applied', 'The original sent request could not be verified.');
            fence.reader = { mailboxId: binding.mailboxId, folderId: record.folder, webLink: record.webLink };
            if (accepted?.plannerSlot && !/^[^\s@]+@[^\s@]+$/u.test(record.sender)) {
              fail('not-applied', 'The original does not identify an appointment sender. Record it as reference evidence instead.');
            }
            if (accepted?.appointmentTarget && !hasBookingReference(record, accepted.appointmentId)) {
              fail('not-applied', 'The reviewed Outlook message does not show this booking reference. Open the original before linking it.');
            }
            const file = record.quoteAttachment;
            return { ...record, ...(file ? { attachmentIds: [file.id] } : {}),
              evidenceSelectors: file ? ['message', record.quoteFileSelector] : ['message'], accepted: accepted?.plannerSlot
              ? { ...accepted, plannerSlot: { ...accepted.plannerSlot, sender: record.sender } }
              : accepted?.caseId === null ? { ...accepted, caseId: matched.caseId } : accepted };
          },
          isCurrent() { assertCurrent(); return true; }
        }
      });
      let result;
      try {
        const replay = replayAppointment();
        if (replay) return replay;
        assertCurrent();
        result = await intake.intake({ scope, topicId, message: identity, signal, intakeFence: fence });
      } catch (error) {
        if (['mailbox-message-unavailable', 'not-found', 'unavailable', 'conflict'].includes(error.code)) {
          const replay = replayAppointment();
          if (replay) return replay;
        }
        if (error.code === 'mailbox-message-unavailable') fail('not-found', 'The selected Outlook message is unavailable in this scope.');
        if (['conflict', 'not-applied'].includes(error.code)) fail(error.code, error.message);
        if (['open-loop-clarification-pending', 'open-loop-follow-up-pending'].includes(error.code)) fail('conflict', error.message);
        if (['mailbox-message-replaced', 'mailbox-admission-stale', 'open-loop-intent-mismatch', 'open-loop-stale-revision'].includes(error.code)) {
          fail('conflict', 'This reviewed Outlook message changed or was already recorded with a different outcome.');
        }
        throw error;
      }
      assertCurrent();
      return recordedMailboxOutcome(result);
    }
  };
}
