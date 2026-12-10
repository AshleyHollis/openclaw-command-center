import { createHash } from 'node:crypto';
import { normalizeProducerIntakeScope } from './producer-intake-plan.mjs';
import { supplierMailboxNamespace } from './message-intake.mjs';

const matchKinds = new Set(['quote', 'support-waiting', 'appointment-confirmed']);
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const text = value => typeof value === 'string' && value.length > 0 && value === value.trim();

export function scopedMailboxOperationId(system, accountBinding, { externalId, version }) {
  const identity = JSON.stringify([system, accountBinding, externalId, version]);
  return `scoped-mailbox:${createHash('sha256').update(identity).digest('hex')}`;
}

/** Admit an exact, versioned provider message to the existing message-intake owner. */
export function createScopedMailboxIntake({ mailbox, metadata }) {
  if (typeof mailbox?.readExact !== 'function' || typeof mailbox?.isCurrent !== 'function' || typeof metadata?.ingestIncomingMessage !== 'function') {
    throw new TypeError('Mailbox intake requires a scoped reader and the message-intake owner.');
  }
  return Object.freeze({
    async intake({ scope: requestedScope, topicId, message, signal, intakeFence }) {
      const scope = normalizeProducerIntakeScope(requestedScope, 1);
      if (!text(topicId) || !text(message?.externalId) || !text(message.version)) throw new TypeError('Select an exact Topic and message version.');
      signal?.throwIfAborted();
      const selection = Object.freeze({ externalId: message.externalId, version: message.version });
      const record = await mailbox.readExact(scope, selection, { signal });
      signal?.throwIfAborted();
      if (!record) fail('mailbox-message-unavailable', 'The selected message is unavailable.');
      if (record.accountBinding !== scope.accountBinding || !scope.folders.includes(record.folder) || !text(record.system) ||
          !Number.isFinite(Date.parse(record.occurredAt)) || Date.parse(record.occurredAt) < Date.parse(scope.sinceUtc) || Date.parse(record.occurredAt) >= Date.parse(scope.beforeUtc)) {
        fail('mailbox-scope-mismatch', 'The selected message is outside the authorized mailbox scope.');
      }
      if (record.externalId !== selection.externalId || record.version !== selection.version) {
        fail('mailbox-message-replaced', 'The selected message version changed.');
      }
      const association = record.accepted;
      const matched = association?.topicId === topicId && matchKinds.has(association.kind) && text(association.caseId);
      const quoteDecision = matched && association.kind === 'quote' && association.requiresDecision === true && record.historicalBaseline !== true;
      const input = {
        schemaVersion: 1, channel: 'email', mailboxBinding: scope.accountBinding, mailboxSystem: record.system,
        source: { system: supplierMailboxNamespace(record.system, scope.accountBinding), externalId: selection.externalId, version: selection.version },
        occurredAt: record.occurredAt, observedAt: record.observedAt, historicalBaseline: record.historicalBaseline === true,
        disposition: quoteDecision ? 'explicit-request' : 'informational', requestKind: quoteDecision ? 'review' : 'none', explicitRequest: quoteDecision,
        summary: record.summary, attachmentIds: record.attachmentIds, evidenceSelectors: record.evidenceSelectors
      };
      if (matched) {
        input.topicId = topicId;
        input.supplierEvent = { kind: association.kind, caseId: association.caseId };
        if (association.supportingNote !== undefined) input.supportingNote = association.supportingNote;
        if (association.kind === 'appointment-confirmed') {
          input.appointmentId = association.appointmentId;
          input.supplierEvent.appointmentAt = association.appointmentAt;
          if (association.plannerSlot) input.supplierEvent.plannerSlot = association.plannerSlot;
        }
        if (quoteDecision && association.deadlineAt !== undefined) input.deadlineAt = association.deadlineAt;
        if (association.kind === 'quote' && association.amount !== undefined) {
          input.amount = association.amount;
          input.currency = association.currency;
        }
      }
      const logicalOperationId = scopedMailboxOperationId(record.system, scope.accountBinding, selection);
      // The adapter must check the same scope, selected version and active Topic grant synchronously before the local commit.
      if (mailbox.isCurrent(scope, selection, { topicId }) !== true) fail('mailbox-admission-stale', 'Mailbox access or source evidence changed before intake.');
      signal?.throwIfAborted();
      const recorded = metadata.ingestIncomingMessage({ schemaVersion: 1, logicalOperationId, message: input }, intakeFence);
      return Object.freeze({ ...recorded, association: matched ? 'matched' : 'unmatched' });
    }
  });
}
