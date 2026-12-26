import { isCanonicalUuid } from '../sources/operation-journal.mjs';
import { historyResultSchema } from './history-contracts.mjs';
import { billActionResultSchema } from './bill-action-contracts.mjs';
import { acceptedChatResultSchema, CHAT_CAPTURE_METHODS } from './chat-capture-contracts.mjs';
import { conversationPlanResultSchema } from './conversation-plan-contracts.mjs';
import { sourceError } from '../sources/errors.mjs';
import { validateFilesSyncStatus } from '../sources/files-sync-status.mjs';
import { validateScheduleDeclaration, validateScheduleUpdatePatch } from '../sources/scheduler-input.mjs';
import { parseLexicalQuery } from '../search/query.mjs';
import { attentionPlanDraftSchema, planNoteSelection } from '../attention/plan-draft-contract.mjs';
import { attentionOutcomeReport, planOutcomeKinds } from '../attention/plan-outcome-contract.mjs';
import { LOOP_INVENTORY_FIELDS, LOOP_STATES, normalizeLoopInventoryFilters, selectedMessageDeadline } from '../open-loops/contracts.mjs';
import { NOTE_PROPOSAL_METHODS, NOTE_PROPOSAL_PARAMS, NOTE_PROPOSAL_RESULT, proposalFields } from './note-proposal-contracts.mjs';

const organizationActions = ['plan', 'keep', 'review-later', 'someday', 'drop', 'start', 'wait', 'reopen', 'complete', 'set-priority'];
const organizationActionSchema = { type: 'object', additionalProperties: false, properties: {
  action: { type: 'string', enum: organizationActions },
  importance: { type: 'string', enum: ['critical', 'high', 'normal', 'low'] },
  plannedAt: { type: 'string', format: 'date-time' }, reviewAt: { type: 'string', format: 'date-time' }
}, required: ['action'] };

export const CONVERSATION_RECOVERY_METHODS = Object.freeze({
  'command-center.v1.sessions.creation.inspect': 'sessionsCreationInspect',
  'command-center.v1.sessions.creation.reconcile': 'sessionsCreationReconcile',
  'command-center.v1.sessions.creation.acknowledge': 'sessionsCreationAcknowledge'
});

export const READ_METHODS = Object.freeze([
  'command-center.v1.attention.plan-preview',
  'command-center.v1.attention.organization-preview',
  'command-center.v1.attention.plan-reminder-status',
  'command-center.v1.attention.plan-outcome-draft',
  'command-center.v1.sessions.creation.inspect',
  'command-center.v1.chat-capture.load',
  'command-center.v1.conversation-plans.messages',
  'command-center.v1.conversation-plans.list',
  'command-center.v1.bill-actions.list',
  'command-center.v1.bill-actions.read',
  'command-center.v1.histories.list',
  'command-center.v1.histories.read',
  'command-center.v1.histories.attachment-read',
  'command-center.v1.sources.status',
  'command-center.v1.migration.status',
  'command-center.v1.migration.review-failures',
  'command-center.v1.topics.list',
  'command-center.v1.topics.get',
  'command-center.v1.topics.recovery.status',
  'command-center.v1.topics.structural-change.preview',
  'command-center.v1.topics.archive.preview',
  'command-center.v1.topics.restore.preview',
  'command-center.v1.topics.structural-preview',
  'command-center.v1.topics.archive-preview',
  'command-center.v1.notes.browse',
  'command-center.v1.notes.read',
  'command-center.v1.sessions.browse',
  'command-center.v1.sessions.history',
  'command-center.v1.sessions.navigate',
  'command-center.v1.sessions.topic-context',
  'command-center.v1.sessions.group-preview',
  'command-center.v1.reminders.list',
  'command-center.v1.schedules.list',
  'command-center.v1.schedules.get',
  'command-center.v1.metadata.read',
  'command-center.v1.analysis.read',
  'command-center.v1.search.query',
  'command-center.v1.attention.list',
  'command-center.v1.attention.get',
  'command-center.v1.activity.list',
  'command-center.v1.activity.get',
  'command-center.v1.dashboard.get',
  'command-center.v1.mailbox.bindings',
  'command-center.v1.mailbox.list',
  'command-center.v1.mailbox.review',
  'command-center.v1.supplier-outbound.inspect',
  'command-center.v1.finance-plan.get',
  'command-center.v1.finance-plan.statement-selections',
  'command-center.v1.finance-plan.bills',
  'command-center.v1.finance-plan.shopping-plans',
  'command-center.v1.finance-plan.savings-watch',
  'command-center.v1.finance-plan.retailer-schedule-preview',
  'command-center.v1.finance-plan.insurance-schedule-preview',
  'command-center.v1.finance-plan.insurance-schedule-status',
  'command-center.v1.finance-plan.savings-reminder',
  'command-center.v1.finance-plan.subscription-reviews',
  'command-center.v1.supplier-outbound.purchases',
  'command-center.v1.research.equipment-links',
  'command-center.v1.supplier-outbound.review',
  'command-center.v1.intake-resume.reconcile',
  'command-center.v1.intake-review.list',
  'command-center.v1.intake-review.get',
  'command-center.v1.open-loops.list',
  'command-center.v1.open-loops.get',
  'command-center.v1.open-loops.renovation-stage-prerequisites'
]);

export const WRITE_METHODS = Object.freeze([
  'command-center.v1.documents.attachment.action',
  'command-center.v1.chat-capture.accept',
  'command-center.v1.chat-capture.replay',
  ...NOTE_PROPOSAL_METHODS,
  'command-center.v1.conversation-plans.track',
  'command-center.v1.conversation-plans.reconcile',
  'command-center.v1.bill-actions.reconcile',
  'command-center.v1.bill-actions.admit',
  'command-center.v1.bill-actions.handle',
  'command-center.v1.bill-actions.defer',
  'command-center.v1.migration.resume',
  'command-center.v1.reminders.create',
  'command-center.v1.topics.create',
  'command-center.v1.topics.provisioning.retry',
  'command-center.v1.topics.provisioning.rollback',
  'command-center.v1.topics.rename',
  'command-center.v1.topics.replace-primary-session',
  'command-center.v1.topics.structural-change.confirm',
  'command-center.v1.topics.archive.confirm',
  'command-center.v1.topics.restore.confirm',
  'command-center.v1.topics.recovery.verify',
  'command-center.v1.topics.recovery.relink',
  'command-center.v1.topics.recovery.replace',
  'command-center.v1.topics.retry',
  'command-center.v1.topics.rollback',
  'command-center.v1.topics.structural-confirm',
  'command-center.v1.topics.archive-confirm',
  'command-center.v1.topics.restore',
  'command-center.v1.topics.recovery-verify',
  'command-center.v1.topics.recovery-relink',
  'command-center.v1.topics.recovery-replace',
  'command-center.v1.notes.create',
  'command-center.v1.notes.edit',
  'command-center.v1.notes.rename',
  'command-center.v1.notes.move',
  'command-center.v1.sessions.create',
  'command-center.v1.sessions.creation.reconcile',
  'command-center.v1.sessions.creation.acknowledge',
  'command-center.v1.sessions.group',
  'command-center.v1.sessions.assign-topic',
  'command-center.v1.sessions.send',
  'command-center.v1.sessions.close',
  'command-center.v1.sessions.reopen',
  'command-center.v1.reminders.snooze',
  'command-center.v1.reminders.complete',
  'command-center.v1.schedules.create',
  'command-center.v1.schedules.update',
  'command-center.v1.schedules.set-enabled',
  'command-center.v1.schedules.run',
  'command-center.v1.metadata.write',
  'command-center.v1.attention.act',
  'command-center.v1.attention.plan-confirm',
  'command-center.v1.attention.organization-confirm',
  'command-center.v1.attention.plan-reminders-stop',
  'command-center.v1.attention.plan-reminder-reschedule',
  'command-center.v1.attention.plan-reminder-skip',
  'command-center.v1.attention.plan-reminder-repair',
  'command-center.v1.attention.plan-outcome',
  'command-center.v1.attention.plan-outcome-note-recovery',
  'command-center.v1.analysis.run',
  'command-center.v1.search.prepare-rebuild',
  'command-center.v1.mailbox.record',
  'command-center.v1.supplier-outbound.act',
  'command-center.v1.research.equipment-link-save',
  'command-center.v1.finance-plan.save',
  'command-center.v1.finance-plan.statement-selections-save',
  'command-center.v1.finance-plan.shopping-plan-save',
  'command-center.v1.finance-plan.savings-watch-save',
  'command-center.v1.finance-plan.insurance-schedule-stage',
  'command-center.v1.finance-plan.savings-reminder-save',
  'command-center.v1.finance-plan.subscription-save',
  'command-center.v1.finance-plan.subscription-observe',
  'command-center.v1.open-loops.intake-selected',
  'command-center.v1.intake-resume.apply',
  'command-center.v1.open-loops.capture',
  'command-center.v1.open-loops.decide',
  'command-center.v1.open-loops.clarify',
  'command-center.v1.open-loops.interpret-clarification',
  'command-center.v1.open-loops.resume-follow-up',
  'command-center.v1.open-loops.payment-status',
  'command-center.v1.open-loops.organize',
  'command-center.v1.open-loops.renovation-requirement',
  'command-center.v1.open-loops.renovation-purchase',
  'command-center.v1.open-loops.renovation-purchase-correction',
  'command-center.v1.open-loops.renovation-replacement',
  'command-center.v1.open-loops.renovation-fulfilment',
  'command-center.v1.open-loops.renovation-stage',
  'command-center.v1.open-loops.renovation-decision-conflict',
  'command-center.v1.open-loops.renovation-decision-revise',
  'command-center.v1.briefings.set-read',
  'command-center.v1.routines.decide',
  'command-center.v1.pool-log.edit', 'command-center.v1.pool-log.edit.reconcile',
  'command-center.v1.pool-log.restock'
]);

// The pinned host protects Cron mutations with operator.admin. These bridge
// methods can reach that boundary and therefore must require the same scope.
export const ADMIN_METHODS = Object.freeze([
  'command-center.v1.attention.plan-reminders-stop',
  'command-center.v1.attention.plan-reminder-reschedule',
  'command-center.v1.attention.plan-reminder-skip',
  'command-center.v1.attention.plan-reminder-repair',
  'command-center.v1.reminders.create',
  'command-center.v1.reminders.snooze',
  'command-center.v1.reminders.complete',
  'command-center.v1.schedules.create',
  'command-center.v1.schedules.update',
  'command-center.v1.schedules.set-enabled',
  'command-center.v1.schedules.run',
  'command-center.v1.attention.act',
  'command-center.v1.open-loops.intake-selected',
  'command-center.v1.open-loops.decide',
  'command-center.v1.open-loops.clarify',
  'command-center.v1.open-loops.interpret-clarification',
  'command-center.v1.open-loops.resume-follow-up',
  'command-center.v1.open-loops.payment-status',
  'command-center.v1.open-loops.organize',
  'command-center.v1.open-loops.renovation-requirement',
  'command-center.v1.open-loops.renovation-purchase',
  'command-center.v1.open-loops.renovation-purchase-correction',
  'command-center.v1.open-loops.renovation-replacement',
  'command-center.v1.open-loops.renovation-fulfilment'
]);

const common = ['schemaVersion'];
const intakeResumeFields = ['sourceExternalId', 'sourceVersion', 'outcomeId', 'expectedOutcomeRevision', 'topicId', 'expectedTopicRevision', 'logicalOperationId'];
const stringFields = new Set(['topicId', 'referenceId', 'sourceReferenceId', 'sessionReferenceId', 'scheduleReferenceId', 'path', 'notePath', 'sourcePath', 'newPath', 'destinationPath', 'text', 'content', 'expectedConfigRevision', 'expectedSourceRevision', 'logicalOperationId', 'structuralChangeId', 'message', 'attentionId', 'episodeId', 'activityId', 'actionId', 'approvalId', 'query', 'operation', 'cursor', 'sourceCapabilityId', 'stableSubjectId', 'name', 'paraCategory', 'previewDigest', 'digest', 'kind', 'replacementLocator', 'sessionKey', 'sessionId', 'loopId', 'clarificationObservationId', 'processorVersion', 'reviewAt', 'plannedAt', 'dueAt', 'dueDate', 'dueTimeZone', 'decidedAt', 'baselineThrough', 'rationale', 'currency', 'chosenOption', 'captureId', 'capturedAt', 'title', 'editionId', 'routineId', 'occurrenceDate', 'until']);
const objectFields = new Set(['patch', 'declaration', 'input', 'value', 'preview', 'authoritativeSession', 'authorization', 'checkpoint', 'window', 'requirement', 'reconciliation', 'correction', 'replacement', 'fulfilment', 'activation', 'stage', 'conflict']);
const arrayFields = new Set(['expectedRevisions', 'selections', 'contexts', 'dependencies', 'linkedIds']);

function parameterSchema(field, method) {
  if (method === 'command-center.v1.attention.plan-outcome-note-recovery') {
    if (field === 'expectedRevision') return { type: 'integer', minimum: 1 };
    if (field === 'originalId' || field === 'supersedes') return { type: 'string', pattern: '^[a-f0-9-]{36}$' };
    if (field === 'observedRevision') return { type: 'string', pattern: '^sha256:[a-f0-9]{64}$' };
  }
  if (method === 'command-center.v1.attention.plan-reminder-repair' && field === 'expectedRevision') return { type: 'integer', minimum: 1 };
  if (method === 'command-center.v1.attention.plan-reminder-skip') {
    if (field === 'expectedRevision') return { type: 'integer', minimum: 1 };
    if (field === 'occurrenceAt') return { type: 'string', minLength: 1 };
  }
  if (method === 'command-center.v1.attention.plan-reminder-reschedule') {
    if (field === 'expectedRevision') return { type: 'integer', minimum: 1 };
    if (field === 'occurrenceAt') return { type: 'string', minLength: 1 };
    if (field === 'at') return { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$' };
  }
  if (method === 'command-center.v1.attention.plan-outcome') {
    if (field === 'report') return attentionOutcomeReport;
    if (field === 'expectedRevision') return { type: 'integer', minimum: 1 };
  }
  if (method.startsWith('command-center.v1.attention.organization-')) {
    if (field === 'selection') return { type: 'array', minItems: 1, maxItems: 20, items: {
      type: 'object', additionalProperties: false,
      properties: { loopId: { type: 'string', minLength: 1, maxLength: 300 }, expectedRevision: { type: 'integer', minimum: 1 } },
      required: ['loopId', 'expectedRevision']
    } };
    if (field === 'organization') return organizationActionSchema;
    if (field === 'previewDigest') return { type: 'string', pattern: '^sha256:[a-f0-9]{64}$' };
  }
  if (method === 'command-center.v1.attention.plan-confirm' || method === 'command-center.v1.attention.plan-preview') {
    if (field === 'draft') return attentionPlanDraftSchema;
    if (field === 'previewDigest') return Object.freeze({ type: 'string', pattern: '^sha256:[a-f0-9]{64}$' });
  }
  if (field === 'filters' && method === 'command-center.v1.open-loops.list') {
    return Object.freeze({ type: 'object', additionalProperties: false,
      properties: Object.freeze(Object.fromEntries(LOOP_INVENTORY_FIELDS.map(name => [
        name, name === 'state' ? { type: 'string', enum: LOOP_STATES } : { type: 'string', minLength: 1 }
      ]))) });
  }
  if (field === 'policyIndex') return Object.freeze({ type: 'integer', minimum: 0 });
  if (field === 'checkOn') return Object.freeze({ type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' });
  if (field === 'sha256' || field === 'reviewDigest') return Object.freeze({ type: 'string', pattern: '^[a-f0-9]{64}$' });
  if (method.startsWith('command-center.v1.research.')) {
    if (field === 'attachment') return Object.freeze({ type: 'object' });
    if (field === 'assetIndex') return Object.freeze({ type: 'integer', minimum: 0, maximum: 499 });
    if (field === 'expectedRevision') return Object.freeze({ type: 'integer', minimum: 0 });
    if (field === 'purchaseId' || field === 'quoteRevision') return Object.freeze({ type: ['string', 'null'] });
  }
  if (method === 'command-center.v1.supplier-outbound.purchases' && field === 'view') {
    return Object.freeze({ type: 'string', enum: ['source'] });
  }
  if (field === 'action' && method === 'command-center.v1.supplier-outbound.act') return { type: 'string', enum: ['send', 'reconcile'] };
  if (field === 'selection' && method === 'command-center.v1.documents.attachment.action') return Object.freeze({ type: 'object' });
  if (field === 'poolLogEntry') return Object.freeze({ type: 'object' });
  if (field === 'contentRevision') return Object.freeze({ type: 'string', pattern: '^sha256:[a-f0-9]{64}$' });
  if (field === 'poolLogEntryId' || field === 'sourceUrl') return Object.freeze({ type: 'string', minLength: 1 });
  if (field === 'planId') return Object.freeze({ type: 'string', minLength: 1 });
  if (NOTE_PROPOSAL_METHODS.includes(method) && NOTE_PROPOSAL_PARAMS[field]) return NOTE_PROPOSAL_PARAMS[field];
  if (field === 'expectedUpdatedAt' || field === 'offsetMinutes') return Object.freeze({ type: 'number' });
  if (field === 'expectedEligibilityRevision') return Object.freeze({ type: 'integer', minimum: 0 });
  if (field === 'reason' && method === 'command-center.v1.intake-review.list') return Object.freeze({ type: 'string', enum: ['unresolved-topic', 'failed', 'unknown'] });
  if (field === 'limit' && method === 'command-center.v1.intake-review.list') return Object.freeze({ type: 'integer', minimum: 1, maximum: 50 });
  if (field === 'receiptId' && method === 'command-center.v1.intake-review.get') return Object.freeze({ type: 'string', minLength: 1 });
  if (field === 'expectedRevisions') return Object.freeze({ type: 'array', items: Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ source: { enum: ['topic', 'reference'] }, id: { type: 'string', minLength: 1 }, revision: { type: ['string', 'integer'] } }), required: ['source', 'id', 'revision'] }) });
  if (field === 'expectedOutcomeRevision' && method.startsWith('command-center.v1.intake-resume.')) return Object.freeze({ type: 'string', pattern: '^sha256:[a-f0-9]{64}$' });
  if (intakeResumeFields.includes(field) && ['sourceExternalId', 'sourceVersion', 'outcomeId'].includes(field)) return Object.freeze({ type: 'string', minLength: 1 });
  if (field === 'expectedTopicRevision') return Object.freeze({ type: 'integer', minimum: 0 });
  if (field === 'expectedArchivedAt') return Object.freeze({ type: 'integer', minimum: 0 });
  if (field === 'expectedSessionId') return Object.freeze({ type: 'string', minLength: 1 });
  if (field === 'expectedMembership' && method === 'command-center.v1.sessions.assign-topic') return Object.freeze({ type: 'string', enum: ['unassigned'] });
  if (field === 'expectedLifecycleRevision') return Object.freeze({ type: ['string', 'null'], minLength: 1 });
  if (field === 'schemaVersion') return Object.freeze({ const: 1 });
  if (field === 'fromChat' && method === 'command-center.v1.attention.plan-reminder-status') return Object.freeze({ type: 'boolean' });
  if (field === 'includeClosed' && method === 'command-center.v1.sessions.browse') return Object.freeze({ type: 'boolean' });
  if (field === 'includeDocuments' && method === 'command-center.v1.notes.browse') return Object.freeze({ type: 'boolean' });
  if (field === 'sourceKind' && method === 'command-center.v1.notes.read') return Object.freeze({ type: 'string', enum: ['note', 'document'] });
  if (field === 'expectedRevision' && method.startsWith('command-center.v1.finance-plan.')) return Object.freeze({ type: 'integer', minimum: 0 });
  if (field === 'expectedRevision') return Object.freeze({ type: method.includes('.topics.') || method.includes('.open-loops.') || method.includes('.routines.') || method === 'command-center.v1.sessions.create' || method === 'command-center.v1.attention.plan-reminders-stop' ? 'integer' : 'string' });
  if (field === 'decision') return Object.freeze({ type: 'string', enum: ['confirm', 'defer', 'dismiss', 'resolve', 'correct-date'] });
  if (['sharedDigest', 'channel', 'sourceUrl'].includes(field)) return Object.freeze({ type: 'string' });
  if (field === 'captureKind') return Object.freeze({ type: 'string', enum: ['task', 'idea'] });
  if (field === 'paymentState') return Object.freeze({ type: 'string', enum: ['partially-paid', 'payment-pending', 'paid', 'disputed', 'cancelled', 'uncertain'] });
  if (field === 'outcome') return Object.freeze({ type: 'string', enum: ['clear', 'ambiguous'] });
  if (field === 'action' && method.endsWith('.open-loops.organize')) return Object.freeze({ type: 'string', enum: organizationActions });
  if (field === 'action' && method.endsWith('.routines.decide')) return Object.freeze({ type: 'string', enum: ['complete', 'defer'] });
  if (field === 'read') return Object.freeze({ type: 'boolean' });
  if (field === 'importance') return Object.freeze({ type: 'string', enum: ['critical', 'high', 'normal', 'low'] });
  if (field === 'effortMinutes') return Object.freeze({ type: 'integer', minimum: 1, maximum: 10080 });
  if (field === 'paidAmount' || field === 'amount') return Object.freeze({ type: 'integer', minimum: 0 });
  if (arrayFields.has(field)) return Object.freeze({ type: 'array' });
  if (stringFields.has(field)) return Object.freeze({ type: 'string', minLength: 1 });
  if (objectFields.has(field)) return Object.freeze({ type: 'object' });
  if (field === 'enabled' || field === 'isPrimary' || field === 'nativeChat') return Object.freeze({ type: 'boolean' });
  if (field === 'limit') return Object.freeze({ type: 'integer', minimum: 1, maximum: 100 });
  if (field === 'offset') return Object.freeze({ type: 'integer', minimum: 0 });
  if (field === 'activityLimit') return Object.freeze({ type: 'integer', minimum: 1, maximum: 50 });
  if (field === 'activityOffset') return Object.freeze({ type: 'integer', minimum: 0 });
  if (field === 'expectedEpisodeRevision' || field === 'expectedMigrationRevision') return Object.freeze({ type: 'integer', minimum: 1 });
  return Object.freeze({ type: 'string' });
}

const reviewedPlanNote = { type: 'object', additionalProperties: false,
  properties: { ...planNoteSelection.properties, kind: { const: 'note' }, name: { type: 'string' } },
  required: ['kind', 'referenceId', 'observedRevision', 'name'] };
const reminderOccurrence = { type: 'object', additionalProperties: false, properties: {
  status: { enum: ['scheduled', 'unavailable', 'conflict', 'unknown', 'not-applied', 'inactive', 'stopped'] },
  at: { type: 'string' }, reason: { type: 'string' }, referenceId: { type: 'string' }, jobId: { type: 'string' }
}, required: ['at', 'status'] };

function actionResultSchema(method) {
  if (method === 'command-center.v1.attention.plan-outcome-draft') {
    const string = { type: 'string' }, revision = { type: 'integer' };
    const { observedRevision: _revision, ...entry } = attentionOutcomeReport.properties.pool.properties;
    const recovery = { type: 'object', additionalProperties: false, properties: { originalId: string, supersedes: string,
      observedRevision: string, expectedRevision: revision, expectedTopicRevision: revision, entry: {
        type: 'object', additionalProperties: false, properties: entry, required: ['at', 'kind', 'additions']
      } }, required: ['originalId', 'supersedes', 'observedRevision', 'expectedRevision', 'expectedTopicRevision', 'entry'] };
    return { type: 'object', additionalProperties: false, properties: { schemaVersion: { const: 1 }, topicId: string, loopId: string,
      revision, topicRevision: revision, report: { ...attentionOutcomeReport, type: ['object', 'null'] }, noteRecovery: recovery, note: { type: 'object', additionalProperties: false,
        properties: { name: string, observedRevision: string }, required: ['name', 'observedRevision'] } },
    required: ['schemaVersion', 'topicId', 'loopId', 'revision', 'topicRevision', 'report'] };
  }
  if (method === 'command-center.v1.attention.plan-outcome' || method === 'command-center.v1.attention.plan-outcome-note-recovery') {
    const string = { type: 'string' };
    const fields = { schemaVersion: { const: 1 }, status: { const: 'outcome-recorded' }, topicId: string, loopId: string,
      revision: { type: 'integer' }, state: string, outcome: { enum: planOutcomeKinds }, observedAt: string,
      poolLog: { type: 'object', additionalProperties: false, properties: { status: { enum: ['none', 'applied', 'conflict', 'unknown', 'not-applied'] },
        revision: string, entryId: string }, required: ['status'] } };
    return { type: 'object', additionalProperties: false,
      properties: { ...fields, reminderStopStatus: { enum: ['stopped', 'partial', 'unavailable'] } }, required: Object.keys(fields) };
  }
  if (method.startsWith('command-center.v1.research.')) {
    const fields = { assetIndex: { type: 'integer' }, revision: { type: 'integer' },
      purchaseId: { type: ['string', 'null'] }, quoteRevision: { type: ['string', 'null'] } };
    const link = { type: 'object', additionalProperties: false, properties: fields, required: Object.keys(fields) };
    return method.endsWith('.equipment-link-save') ? link : { type: 'object', additionalProperties: false,
      properties: { links: { type: 'array', items: link } }, required: ['links'] };
  }
  if (method.startsWith('command-center.v1.mailbox.')) {
    const string = { type: 'string' };
    const object = (properties, required = Object.keys(properties)) => ({ type: 'object', additionalProperties: false, properties, required });
    const entry = { externalId: string, version: string, subject: string, receivedAt: string, sender: string };
    const message = object({ ...entry, webLink: string }, Object.keys(entry));
    if (method.endsWith('.bindings')) return object({ bindings: { type: 'array', items: object({
      id: string, name: string, folders: { type: 'array', items: object({ id: string, name: string }) }
    }) } });
    if (method.endsWith('.list')) return object({ messages: { type: 'array', items: message }, hasMore: { type: 'boolean' } });
    if (method.endsWith('.review')) return object({ ...entry, webLink: string, excerpt: string, reviewDigest: string,
      topicRevision: { type: 'integer', minimum: 0 },
      appointments: { type: 'array', maxItems: 25, items: object({ loopId: string, title: string, startsAt: string,
        revision: { type: 'integer', minimum: 1 }, confirmationId: string, provider: string, recipient: string,
        senderStatus: { type: 'string', enum: ['matches', 'differs', 'unverified'] } }) },
      matchedRequest: object({ subject: string,
        quote: object({ reference: string, cents: { type: 'integer' } }) }, ['subject']) },
    [...Object.keys(entry), 'excerpt', 'reviewDigest', 'topicRevision']);
    return object({ disposition: string, association: string, observationId: string, loopId: string, state: string,
      appointment: object({ startsAt: string, hasConflict: { type: 'boolean' } }),
      confirmedQuote: object({ cents: { type: 'integer' }, paymentOn: string, financeTopicId: string }, ['cents', 'paymentOn']) },
      ['disposition', 'association', 'observationId']);
  }
  if (method.startsWith('command-center.v1.finance-plan.')) {
    const revision = { type: 'integer', minimum: 1 };
    const string = { type: 'string' };
    const integer = { type: 'integer' };
    const nullableString = { type: ['string', 'null'] };
    if (method.endsWith('.savings-reminder') || method.endsWith('.savings-reminder-save')) {
      return { type: 'object', additionalProperties: false, properties: { timeZone: string,
        reminder: { type: ['object', 'null'], additionalProperties: false, properties: {
          configRevision: string, enabled: { type: 'boolean' }, everyDays: { type: ['integer', 'null'] }, nextAt: nullableString
        }, required: ['configRevision', 'enabled', 'everyDays', 'nextAt'] }
      }, required: ['reminder', 'timeZone'] };
    }
    if (method.endsWith('.bills')) return { type: 'object', additionalProperties: false, properties: {
      truncated: { type: 'boolean' }, bills: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
        id: string, topicId: string, topicName: string, title: string, revision,
        status: string, dueOn: nullableString, cents: { type: ['integer', 'null'] }, observationId: nullableString
      }, required: ['id', 'topicId', 'topicName', 'title', 'revision', 'status', 'dueOn', 'cents', 'observationId'] } }
    }, required: ['bills', 'truncated'] };
    if (method.endsWith('.shopping-plan-save')) return { type: 'object', additionalProperties: false,
      properties: { id: string, revision, updatedAt: string }, required: ['id', 'revision', 'updatedAt'] };
    if (method.endsWith('.shopping-plans')) {
      const nullableInteger = { type: ['integer', 'null'] };
      const line = { type: 'object', additionalProperties: false, properties: { name: string, packs: nullableInteger, cents: nullableInteger },
        required: ['name', 'packs', 'cents'] };
      const actual = { type: ['object', 'null'], additionalProperties: false, properties: { paidOn: string, cents: integer, reason: string },
        required: ['paidOn', 'cents', 'reason'] };
      const fields = { id: string, revision, kitchenTopicId: string, financeTopicId: nullableString, name: string, shopOn: string,
        lines: { type: 'array', items: line }, status: string, estimateCents: integer, allowanceCents: nullableInteger, actual };
      return { type: 'object', additionalProperties: false, properties: { plans: { type: 'array', items: {
        type: 'object', additionalProperties: false, properties: fields, required: Object.keys(fields)
      } } }, required: ['plans'] };
    }
    if (method.endsWith('.insurance-schedule-stage') || method.endsWith('.insurance-schedule-status')) {
      return { type: 'object', additionalProperties: false,
        properties: { status: { enum: ['pending', 'staged'] }, runId: string }, required: ['status'] };
    }
    if (WRITE_METHODS.includes(method)) return { type: 'object', additionalProperties: false,
      properties: { revision, updatedAt: string }, required: ['revision', 'updatedAt'] };
    if (method.endsWith('.statement-selections')) {
      const coverage = { type: 'object', additionalProperties: false,
        properties: { accountId: string, from: string, through: string }, required: ['accountId', 'from', 'through'] };
      const fields = { agent: string, vault: string, id: string, path: string, sha256: string,
        coverage: { type: 'array', items: coverage } };
      return { type: 'object', additionalProperties: false, properties: {
        revision: { type: 'integer', minimum: 0 }, sources: { type: 'array', items: { type: 'object',
          additionalProperties: false, properties: fields, required: Object.keys(fields) } }
      }, required: ['revision', 'sources'] };
    }
    if (method.endsWith('.insurance-schedule-preview')) {
      const recordFields = { kind: { enum: ['policy', 'quote'] }, provider: string, recordId: nullableString, version: {
        type: ['object', 'null'], additionalProperties: false, properties: { revision, hash: string }, required: ['revision', 'hash']
      } };
      const fields = { name: string, renewalOn: string, checkOn: string, checkAt: string, timeZone: string, reviewDigest: string,
        canStage: { type: 'boolean' }, sources: {
        type: 'array', items: { type: 'object', additionalProperties: false, properties: recordFields, required: Object.keys(recordFields) }
      } };
      return { type: 'object', additionalProperties: false, properties: fields, required: Object.keys(fields) };
    }
    if (method.endsWith('.retailer-schedule-preview')) {
      const fields = { revision, productName: string, count: integer, size: integer, unit: string, store: string,
        area: string, channel: string, listingUrl: string, nodeName: string, localTime: string, timeZone: string, cron: string };
      return { type: 'object', additionalProperties: false, properties: fields, required: Object.keys(fields) };
    }
    if (method.endsWith('.savings-watch')) {
      const sourceFields = { recordId: string, sha256: string, agent: string, vault: string };
      const source = { type: 'object', additionalProperties: false, properties: sourceFields, required: Object.keys(sourceFields) };
      const collectionFields = { source, productId: string, unit: string, size: integer, count: integer,
        listingUrl: string, area: string, store: string, channel: string, localTime: string, timeZone: string };
      return { type: 'object', additionalProperties: false, properties: {
        revision: { type: 'integer', minimum: 0 },
        today: string, timeZone: string,
        sources: { type: 'array', items: source },
        retailerCollection: { type: 'object', additionalProperties: false, properties: { ...collectionFields, nodeId: string },
          required: Object.keys(collectionFields) },
        cadence: { type: ['object', 'null'], additionalProperties: false,
          properties: { anchorOn: string, everyDays: integer, reviewedOn: nullableString }, required: ['anchorOn', 'everyDays', 'reviewedOn'] }
      }, required: ['revision', 'sources', 'cadence'] };
    }
    if (method.endsWith('.subscription-reviews')) {
      const boolean = { type: 'boolean' };
      const evidence = { type: 'object', additionalProperties: false, properties: { recordId: string, sha256: string, row: integer },
        required: ['recordId', 'sha256', 'row'] };
      const fields = { id: string, name: string, cents: integer, annual: boolean, monthEnd: boolean, ambiguous: boolean, choice: string, lastSeen: string, evidence,
        revisitOn: nullableString, effectiveOn: nullableString, includedInMonthlyCash: boolean, revision, updatedAt: string };
      const laterCharge = { type: 'object', additionalProperties: false, properties: { date: string, cents: integer, evidence },
        required: ['date', 'cents', 'evidence'] };
      return { type: 'object', additionalProperties: false, properties: {
        reviews: { type: 'array', items: { type: 'object', additionalProperties: false,
          properties: { ...fields, laterCharge }, required: Object.keys(fields) } }
      }, required: ['reviews'] };
    }
    const plan = { type: 'object', additionalProperties: false, properties: {
      start: string, availableCents: integer, monthlyCents: integer,
      goal: { type: ['object', 'null'], additionalProperties: false, properties: {
        name: string, targetCents: integer, savedCents: integer, monthlyCents: integer
      }, required: ['name', 'targetCents', 'savedCents', 'monthlyCents'] },
      commitments: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
        name: string, cents: integer, upperCents: { type: ['integer', 'null'] }, dueOn: { type: ['string', 'null'] }, annual: { type: 'boolean' }
      }, required: ['name', 'cents', 'upperCents', 'dueOn', 'annual'] } },
      linkedBills: { type: 'array', items: { type: 'object', additionalProperties: false,
        properties: { id: string, revision, dueOn: string }, required: ['id', 'revision', 'dueOn'] } }
    }, required: ['start', 'availableCents', 'monthlyCents', 'goal', 'commitments'] };
    return { type: 'object', additionalProperties: false, properties: {
      saved: { type: ['object', 'null'], additionalProperties: false, properties: { revision, updatedAt: string, plan }, required: ['revision', 'updatedAt', 'plan'] }
    }, required: ['saved'] };
  }
  const supplierPurchase = { type: 'object', additionalProperties: false, properties: {
    id: { type: 'string' }, title: { type: 'string' }, cents: { type: 'integer' }, currency: { type: 'string' }, paymentOn: { type: 'string' },
    quoteId: { type: 'string' }, quoteRevision: { type: 'string' }, receiptId: { type: 'string' },
    sourceLoopId: { type: 'string' }, sourceTopicId: { type: 'string' },
    financeTopicId: { type: 'string' }, confirmedAt: { type: 'string' }
  } };
  if (method === 'command-center.v1.supplier-outbound.purchases') return { type: 'object', additionalProperties: false,
    properties: { purchases: { type: 'array', items: supplierPurchase } }, required: ['purchases'] };
  if (method === 'command-center.v1.supplier-outbound.inspect' || method === 'command-center.v1.supplier-outbound.review') {
    const string = { type: 'string' };
    const draft = { type: 'object', additionalProperties: false, properties: {
      topicId: string, expectedTopicRevision: { type: 'integer' }, kind: string, provider: string, mailboxBinding: string, mailboxGrant: string,
      recipient: string, subject: string, body: string, sendAfter: string, sendBefore: string, reviewAt: string, allowedOutcome: string,
      attachments: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { referenceId: string, revision: string, name: string } } },
      quote: { type: 'object', additionalProperties: false, properties: { id: string, revision: string, scope: string, terms: string,
        cents: { type: 'integer' }, currency: string, expiresAt: string, paymentOn: string, decisionId: string, decisionRevision: { type: 'integer' } } },
      quoteEmail: { type: 'object', additionalProperties: false, properties: { externalId: string, version: string, reference: string, expiresAt: string,
        cents: { type: 'integer' },
        scope: { type: 'object', additionalProperties: false, properties: { accountBinding: string, folders: { type: 'array', items: string },
          sinceUtc: string, beforeUtc: string, maxMessages: { type: 'integer' }, batchKind: string } } } },
      appointment: { type: 'object', additionalProperties: false, properties: { requestId: string, type: string, slotFrom: string, slotTo: string,
        maxFeeCents: { type: 'integer' }, disclosures: { type: 'array', items: string } } }
    } };
    const properties = { providerAvailable: { type: 'boolean' }, emailAccounts: { type: 'array', items: { type: 'object',
      additionalProperties: false, properties: { id: string, name: string }, required: ['id', 'name'] } },
    approval: { type: ['object', 'null'], additionalProperties: false,
      properties: { operationId: string, intentDigest: string, draft },
      required: ['operationId', 'intentDigest', 'draft'] } };
    return { type: 'object', additionalProperties: false, properties, required: ['providerAvailable', 'approval'] };
  }
  if (method === 'command-center.v1.supplier-outbound.act') {
    return { type: 'object', additionalProperties: false, properties: {
      operationId: { type: 'string' }, status: { enum: ['unknown', 'applied', 'not-applied'] }, loopId: { type: 'string' }, purchase: supplierPurchase,
      decisionStatus: { enum: ['recorded', 'changed', 'not-linked'] },
      review: { type: 'object', additionalProperties: false, properties: { reason: { type: 'string' }, alternativeAt: { type: 'string' }, feeCents: { type: 'integer' } } },
      receipt: { type: 'object', additionalProperties: false, properties: { outcome: { type: 'string' }, id: { type: 'string' },
        version: { type: 'string' }, caseId: { type: 'string' }, acceptedAt: { type: 'string' }, quoteId: { type: 'string' },
        quoteRevision: { type: 'string' }, cents: { type: 'integer' }, currency: { type: 'string' },
        booking: { type: 'object', additionalProperties: false, properties: { id: { type: 'string' }, type: { type: 'string' }, startsAt: { type: 'string' },
          endsAt: { type: 'string' }, feeCents: { type: 'integer' }, currency: { type: 'string' } } } } }
    }, required: ['status', 'operationId'] };
  }
  if (method.startsWith('command-center.v1.pool-log.edit')) return Object.freeze({
    type: 'object', additionalProperties: false,
    properties: { status: { enum: ['applied', 'not-applied'] }, action: { type: 'string' }, topicId: { type: 'string' },
      referenceId: { type: 'string' }, path: { type: 'string' }, revision: { type: 'string' } },
    required: ['status', 'action', 'topicId', 'referenceId', 'path']
  });
  if (method === 'command-center.v1.pool-log.restock') return Object.freeze({ type: 'object', additionalProperties: false, properties: { cardId: { type: 'string' } }, required: ['cardId'] });
  if (Object.hasOwn(CONVERSATION_RECOVERY_METHODS, method)) return Object.freeze({
    type: 'object', additionalProperties: false,
    properties: {
      status: { enum: ['clear', 'blocked', 'unknown', 'applied', 'acknowledged'] },
      topicId: { type: 'string' }, logicalOperationId: { type: 'string' },
      referenceId: { type: 'string' }, expectedTopicRevision: { type: 'integer' }, label: { type: 'string' }
    },
    required: ['status', 'topicId']
  });
  if (CHAT_CAPTURE_METHODS.includes(method)) return acceptedChatResultSchema;
  if (NOTE_PROPOSAL_METHODS.includes(method)) return NOTE_PROPOSAL_RESULT;
  if (conversationPlanResultSchema(method)) return conversationPlanResultSchema(method);
  if (billActionResultSchema(method)) return billActionResultSchema(method);
  if (method.startsWith('command-center.v1.intake-resume.')) return Object.freeze({
    type: 'object', additionalProperties: false, properties: Object.freeze({ schemaVersion: { const: 1 },
      status: { type: 'string', enum: ['applied', 'unknown', 'not-applied'] }, topicId: { type: 'string' }, loopId: { type: 'string' }, outcomeId: { type: 'string' },
      reason: { type: 'string', enum: ['source-unavailable', 'selection-changed'] }
    }), required: ['schemaVersion', 'status']
  });
  if (method.startsWith('command-center.v1.intake-review.')) {
    const string = { type: 'string' };
    const closed = (properties, required = Object.keys(properties)) => ({ type: 'object', additionalProperties: false, properties, required });
    const schemaVersion = { const: 1 };
    const receipt = closed({ receiptId: string, sourceKind: string, status: string, summary: string, reason: string, recordedAt: string });
    if (method.endsWith('.list')) return closed({ schemaVersion, rows: { type: 'array', items: receipt }, total: { type: 'integer' }, nextCursor: { type: ['string', 'null'] } });
    const source = closed({ availability: string, topicId: string, sourceReferenceId: string, sourcePath: string, sourceVersion: string }, ['availability']);
    const selection = closed({ sourceExternalId: string, sourceVersion: string, outcomeId: string, expectedOutcomeRevision: string, title: string });
    return closed({ schemaVersion, receipt, source, selection }, ['schemaVersion', 'receipt', 'source']);
  }
  if (method === 'command-center.v1.briefings.set-read') return Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ schemaVersion: { const: 1 }, editionId: { type: 'string' }, read: { type: 'boolean' }, sequence: { type: 'integer' }, decidedAt: { type: 'string' } }), required: ['schemaVersion', 'editionId', 'read', 'sequence', 'decidedAt'] });
  if (method === 'command-center.v1.routines.decide') return Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ schemaVersion: { const: 1 }, routineId: { type: 'string' }, occurrenceDate: { type: 'string' }, action: { enum: ['complete', 'defer'] }, until: { type: 'string' }, revision: { type: 'integer' }, decidedAt: { type: 'string' } }), required: ['schemaVersion', 'routineId', 'occurrenceDate', 'action', 'revision', 'decidedAt'] });
  if (method.startsWith('command-center.v1.attention.organization-')) {
    const preview = method.endsWith('organization-preview');
    const string = { type: 'string' };
    const state = { type: 'string', enum: LOOP_STATES };
    const revision = { type: 'integer', minimum: 1 };
    const item = { type: 'object', additionalProperties: false, properties: {
      loopId: string, status: { enum: ['ready', 'applied', 'conflict', 'unavailable', 'unsupported-action', 'blocked'] },
      reminderEffect: { enum: ['unchanged', 'stop', 'reconcile'] }, reason: string,
      ...(preview
        ? { title: string, expectedRevision: revision, currentState: state, nextState: state }
        : { revision, state, reminderStatus: string })
    }, required: ['loopId', 'status'] };
    const properties = { schemaVersion: { const: 1 }, items: { type: 'array', maxItems: 20, items: item },
      ...(preview ? { organization: organizationActionSchema, previewDigest: string,
        selection: parameterSchema('selection', method), expectedTopicRevision: { type: 'integer', minimum: 0 } } : { confirmedAt: string }) };
    return { type: 'object', additionalProperties: false, properties,
      required: ['schemaVersion', 'items', ...(preview ? ['organization', 'selection', 'expectedTopicRevision'] : ['confirmedAt'])] };
  }
  if (method === 'command-center.v1.attention.plan-preview') {
    const string = { type: 'string' };
    const series = { type: 'object', additionalProperties: false,
      properties: { loopId: string, revision: { type: 'integer' }, stopRecorded: { type: 'boolean' } }, required: ['loopId', 'revision', 'stopRecorded'] };
    const step = { type: 'object', additionalProperties: false, properties: { stepId: string, title: string,
      completionCondition: string, disposition: { enum: ['create', 'revise', 'preserve', 'blocked', 'deferred', 'unavailable'] }, reason: string,
      dependsOn: { type: 'array', items: string }, completedDependencies: { type: 'array', items: string },
      planned: string, due: string, notification: string, series, loopId: string
    }, required: ['stepId', 'title', 'completionCondition', 'disposition', 'dependsOn', 'planned', 'due', 'notification'] };
    const fields = { schemaVersion: { const: 1 }, status: { const: 'draft-preview' }, planId: string,
      previewDigest: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$' },
      draft: attentionPlanDraftSchema, steps: { type: 'array', items: step },
      topic: { type: 'object', additionalProperties: false, properties: { topicId: string, revision: { type: 'integer', minimum: 0 } }, required: ['topicId', 'revision'] },
      notes: { type: 'array', items: { type: 'object', additionalProperties: false,
        properties: { stepId: string, note: reviewedPlanNote }, required: ['stepId', 'note'] } } };
    return { type: 'object', additionalProperties: false, properties: fields, required: Object.keys(fields) };
  }
  if (method === 'command-center.v1.attention.plan-reminder-status') {
    const string = { type: 'string' };
    const revision = { type: 'object', additionalProperties: false, properties: { expectedConfigRevision: string,
      expectedRevision: { type: 'integer', minimum: 1 }, expectedTopicRevision: { type: 'integer', minimum: 0 } },
      required: ['expectedConfigRevision', 'expectedRevision', 'expectedTopicRevision'] };
    const row = { type: 'object', additionalProperties: false, properties: { at: string, occurrenceAt: string, timeZone: string,
      schedule: { enum: ['scheduled', 'disabled', 'changed', 'not-scheduled', 'unknown'] },
      execution: { enum: ['completed', 'failed', 'skipped', 'not-run', 'unknown'] },
      delivery: { enum: ['delivered', 'posted-in-chat', 'not-delivered', 'not-attempted', 'unknown'] },
      reschedule: revision, skip: revision
    }, required: ['at', 'schedule', 'execution', 'delivery'] };
    const fields = { schemaVersion: { const: 1 }, loopId: string, topicId: string, cardState: string,
      occurrences: { type: 'array', items: row }, nextOffset: { type: ['integer', 'null'] } };
    return { type: 'object', additionalProperties: false, properties: { ...fields, proposedAt: string, proposedOccurrenceAt: string,
      repair: { type: 'object', additionalProperties: false,
      properties: { expectedRevision: { type: 'integer', minimum: 1 }, expectedTopicRevision: { type: 'integer', minimum: 0 } },
      required: ['expectedRevision', 'expectedTopicRevision'] },
      repairScope: { type: 'object', additionalProperties: false, properties: {
        occurrenceCount: { type: 'integer', minimum: 1, maximum: 90 }, firstAt: string, lastAt: string, timeZone: string
      }, required: ['occurrenceCount', 'firstAt', 'lastAt', 'timeZone'] },
      stop: { type: 'object', additionalProperties: false, properties: { expectedRevision: { type: 'integer', minimum: 1 } }, required: ['expectedRevision'] }
    }, required: Object.keys(fields) };
  }
  if (method === 'command-center.v1.attention.plan-confirm') {
    const string = { type: 'string' }, revision = { type: 'integer', minimum: 0 };
    const reminder = { type: 'object', additionalProperties: false, properties: {
      status: { enum: ['none', 'scheduled', 'unavailable', 'conflict', 'unknown', 'not-applied', 'partial'] },
      reason: string, referenceId: string, jobId: string, at: string, channel: string,
      occurrences: { type: 'array', items: reminderOccurrence }
    }, required: ['status'] };
    const step = { type: 'object', additionalProperties: false, properties: {
      stepId: string, status: { enum: ['created', 'revised', 'preserved', 'blocked', 'deferred', 'unavailable'] }, loopId: string, revision,
      reason: string, dependsOn: { type: 'array', items: string }, reminder, note: reviewedPlanNote
    }, required: ['stepId', 'status'] };
    const fields = { schemaVersion: { const: 1 }, status: { const: 'cards-recorded' }, planId: string,
      topicId: string, confirmedAt: string, steps: { type: 'array', items: step } };
    return { type: 'object', additionalProperties: false, properties: fields, required: Object.keys(fields) };
  }
  if (method === 'command-center.v1.attention.plan-reminder-reschedule') {
    const string = { type: 'string' };
    const fields = { schemaVersion: { const: 1 }, status: { enum: ['rescheduled', 'not-applied', 'unknown'] },
      topicId: string, loopId: string, at: string };
    return { type: 'object', additionalProperties: false, properties: { ...fields, occurrenceAt: string }, required: Object.keys(fields) };
  }
  if (method === 'command-center.v1.attention.plan-reminder-skip') {
    const string = { type: 'string' };
    const fields = { schemaVersion: { const: 1 }, status: { enum: ['skipped', 'not-applied', 'unknown'] },
      topicId: string, loopId: string, occurrenceAt: string };
    return { type: 'object', additionalProperties: false, properties: fields, required: Object.keys(fields) };
  }
  if (method === 'command-center.v1.attention.plan-reminder-repair') {
    const string = { type: 'string' };
    const fields = { schemaVersion: { const: 1 }, topicId: string, loopId: string,
      status: { enum: ['scheduled', 'unavailable', 'conflict', 'unknown', 'not-applied', 'partial'] } };
    return { type: 'object', additionalProperties: false, properties: fields, required: Object.keys(fields) };
  }
  if (method === 'command-center.v1.attention.plan-reminders-stop') {
    const string = { type: 'string' };
    const fields = { schemaVersion: { const: 1 }, status: { enum: ['stopped', 'partial'] }, topicId: string, loopId: string,
      stoppedAt: string, occurrences: { type: 'array', items: reminderOccurrence } };
    return { type: 'object', additionalProperties: false, properties: fields, required: Object.keys(fields) };
  }
  if (method.startsWith('command-center.v1.open-loops.')) {
    const supportingNote = Object.freeze({ type: 'object', additionalProperties: false,
      properties: Object.freeze({ status: { enum: ['pending', 'completed', 'unknown', 'conflict', 'unavailable', 'superseded'] },
        logicalOperationId: { type: 'string' }, reason: { type: 'string' }, priorDecision: { type: 'boolean' } }), required: ['status'] });
    const attention = Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ reason: { type: 'string' }, whyNow: { type: 'string' }, actions: { type: 'array', items: { type: 'string' } }, materialRevision: { type: 'string' }, pendingClarificationId: { type: 'string' }, activated: { type: 'boolean' }, currentEvidence: { type: 'boolean' }, importance: { type: 'string' }, importanceOrigin: { type: 'string' }, plannedAt: { type: 'string' }, plannedDate: { type: 'string' }, plannedTimeZone: { type: 'string' }, effortMinutes: { type: 'integer' }, contexts: { type: 'array', items: { type: 'string' } }, dependencies: { type: 'array', items: { type: 'string' } }, provenance: { type: 'string' }, confidence: { type: 'number' }, lastConsideredAt: { type: 'string' }, someday: { type: 'boolean' } }) });
    const loop = Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ schemaVersion: { const: 1 }, loopId: { type: 'string' }, kind: { type: 'string' }, stableSubjectId: { type: 'string' }, title: { type: 'string' }, topicId: { type: 'string' }, state: { type: 'string' }, paymentState: { type: 'string' }, amount: { type: 'integer' }, currency: { type: 'string' }, dueAt: { type: 'string' }, dueDate: { type: 'string' }, dueTimeZone: { type: 'string' }, reviewAt: { type: 'string' }, expectedEvent: { type: 'string' }, attention, evidenceObservationIds: { type: 'array', items: { type: 'string' } }, revision: { type: 'integer' } }), required: ['schemaVersion', 'loopId', 'kind', 'stableSubjectId', 'title', 'state', 'evidenceObservationIds', 'revision'] });
    if (method.endsWith('.renovation-stage')) return Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ schemaVersion: { const: 1 }, disposition: { enum: ['applied', 'duplicate'] }, observationId: { type: 'string' } }), required: ['schemaVersion', 'disposition', 'observationId'] });
    if (method.endsWith('.renovation-stage-prerequisites')) {
      const stage = Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ namespace: { type: 'string' }, id: { type: 'string' } }), required: ['namespace', 'id'] });
      const item = Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ loop, reason: { type: 'string' }, whyNow: { type: 'string' }, actions: { type: 'array', items: { type: 'string' } } }), required: ['loop', 'reason', 'whyNow', 'actions'] });
      return Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ schemaVersion: { const: 1 }, active: { type: 'boolean' }, stage, activationObservationId: { type: 'string' }, items: { type: 'array', items: item } }), required: ['schemaVersion', 'active', 'stage', 'items'] });
    }
    if (method.endsWith('.intake-selected')) {
      const checkpoint = Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ schemaVersion: { const: 1 }, laneId: { type: 'string' }, scopeId: { type: 'string' }, sourceSystem: { type: 'string' }, sourceKind: { type: 'string' }, resourceId: { type: 'string' }, cursor: { type: 'string' }, processedCount: { type: 'integer' }, lastObservedAt: { type: 'string' }, lastAvailableAt: { type: 'string' }, freshness: { type: 'string' }, digest: { type: 'string' } }), required: ['schemaVersion', 'laneId', 'scopeId', 'sourceSystem', 'sourceKind', 'resourceId', 'cursor', 'processedCount', 'lastObservedAt', 'freshness', 'digest'] });
      const freshness = Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ status: { type: 'string' }, lastObservedAt: { type: 'string' }, lastAvailableAt: { type: 'string' } }), required: ['status', 'lastObservedAt'] });
      const item = Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ disposition: { type: 'string' }, observationId: { type: 'string' }, sourceVersion: { type: 'string' }, historicalBaseline: { type: 'boolean' }, loop }), required: ['disposition', 'observationId', 'sourceVersion', 'historicalBaseline'] });
      return Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ schemaVersion: { const: 1 }, disposition: { enum: ['applied', 'duplicate'] }, checkpoint, freshness, hasMore: { type: 'boolean' }, results: { type: 'array', items: item } }), required: ['schemaVersion', 'disposition', 'checkpoint', 'freshness', 'hasMore', 'results'] });
    }
    const evidence = Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ observationId: { type: 'string' }, type: { type: 'string' }, sourceSystem: { type: 'string' }, sourceKind: { type: 'string' }, sourceVersion: { type: 'string' }, sourceAvailable: { type: 'boolean' }, topicId: { type: 'string' }, sourceReferenceId: { type: 'string' }, sourcePath: { type: 'string' }, sourceReferenceVersion: { type: 'string' }, originalEmailStatus: { type: 'string', enum: ['available', 'unavailable'] }, originalEmailUrl: { type: 'string' }, occurredAt: { type: 'string' }, observedAt: { type: 'string' }, historicalBaseline: { type: 'boolean' }, summary: { type: 'string' }, payee: { type: 'string' }, purpose: { type: 'string' }, amount: { type: 'integer' }, currency: { type: 'string' }, dueAt: { type: 'string' }, dueDate: { type: 'string' }, dueTimeZone: { type: 'string' }, extractionStatus: { type: 'string' }, pageCount: { type: 'integer' }, pageEvidence: { type: 'array', items: { type: 'integer' } }, authorityId: { type: 'string' }, invoiceId: { type: 'string' }, accountId: { type: 'string' }, eventKind: { type: 'string' }, appointmentConfirmationId: { type: 'string' }, appointmentEndsAt: { type: 'string' }, appointmentProviderVerifiedByOperator: { type: 'boolean' }, subjectKind: { type: 'string' }, subjectNamespace: { type: 'string' }, subjectId: { type: 'string' }, requirementKind: { type: 'string' }, requirementNamespace: { type: 'string' }, requirementId: { type: 'string' }, purchaseNamespace: { type: 'string' }, purchaseId: { type: 'string' }, stageNamespace: { type: 'string' }, stageId: { type: 'string' }, fulfilledItemIds: { type: 'array', items: { type: 'string' } }, outstandingItemIds: { type: 'array', items: { type: 'string' } }, expectedAt: { type: 'string' }, note: { type: 'string' }, chosenOption: { type: 'string' }, recordedChoice: { type: 'string' }, observedChoice: { type: 'string' }, conflictKind: { type: 'string' }, rationale: { type: 'string' }, assumption: { type: 'string' }, assessment: { type: 'string' }, material: { type: 'boolean' }, decisionId: { type: 'string' }, status: { type: 'string' }, paymentState: { type: 'string' }, provenance: { type: 'string' }, interpretationOf: { type: 'string' }, processorVersion: { type: 'string' }, resolvesClarificationId: { type: 'string' }, supersedesDecisionId: { type: 'string' }, supersededByDecisionId: { type: 'string' } }), required: ['observationId', 'type', 'sourceSystem', 'sourceKind', 'sourceVersion', 'occurredAt', 'observedAt', 'historicalBaseline'] });
    if (method.endsWith('.list')) return Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ schemaVersion: { const: 1 }, loops: { type: 'array', items: loop }, total: { type: 'integer' }, offset: { type: 'integer' }, nextOffset: { type: ['integer', 'null'] }, nextCursor: { type: ['string', 'null'] }, hasMore: { type: 'boolean' },
      topic: { type: 'object', additionalProperties: false, properties: { topicId: { type: 'string' }, revision: { type: 'integer', minimum: 0 } }, required: ['topicId', 'revision'] }
    }), required: ['schemaVersion', 'loops', 'total', 'offset', 'nextOffset', 'nextCursor', 'hasMore'] });
    if (method.endsWith('.get')) {
      const followUp = Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ status: { enum: ['pending', 'completed', 'unknown', 'conflict', 'blocked', 'unavailable'] }, logicalOperationId: { type: 'string' }, action: { enum: ['create', 'reschedule', 'cancel', 'none', 'blocked', 'conflict'] }, reason: { type: 'string' }, priorDecision: { type: 'boolean' } }), required: ['status', 'logicalOperationId'] });
      const interpretation = Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ status: { enum: ['pending', 'proposal-saved', 'review-required', 'processing-failed'] } }), required: ['status'] });
      return Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ schemaVersion: { const: 1 }, loop, evidence: { type: 'array', items: evidence }, interpretation, followUp, supportingNote }), required: ['schemaVersion', 'loop', 'evidence'] });
    }
    const reminder = Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ status: { type: 'string' }, action: { enum: ['create', 'reschedule', 'cancel', 'none', 'blocked', 'conflict'] }, referenceId: { type: 'string' }, reason: { type: 'string' } }), required: ['status', 'action', 'referenceId'] });
    if (method.endsWith('.interpret-clarification')) return Object.freeze({ type: 'object', additionalProperties: false,
      properties: Object.freeze({ schemaVersion: { const: 1 }, status: { type: 'string' }, reason: { type: 'string' }, loopId: { type: 'string' }, disposition: { enum: ['applied', 'duplicate'] }, loop, reminder, supportingNote }), required: ['schemaVersion'] });
    if (method.endsWith('.resume-follow-up')) return Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ schemaVersion: { const: 1 }, disposition: { enum: ['duplicate', 'superseded'] }, loop, reminder, supportingNote }), required: ['schemaVersion', 'disposition', 'loop'] });
    return Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ schemaVersion: { const: 1 }, disposition: { enum: ['applied', 'duplicate'] }, loop, reminder, supportingNote }), required: ['schemaVersion', 'disposition', 'loop'] });
  }
  if (method === 'command-center.v1.sessions.group-preview') return Object.freeze({ type: 'object', additionalProperties: false, properties: {
    schemaVersion: { const: 1 }, topicId: { type: 'string' }, name: { type: 'string' }, revision: { type: 'integer' },
    members: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
      referenceId: { type: 'string' }, sessionId: { type: 'string' }, lifecycleRevision: { type: ['string', 'null'] }, grouped: { type: 'boolean' }, label: { type: 'string' }, eligible: { type: 'boolean' }
    } } }
  } });
  if (historyResultSchema(method)) return historyResultSchema(method);
  if (method === 'command-center.v1.analysis.read') {
    const string = { type: 'string' };
    const proposal = { type: 'object', additionalProperties: false, properties: {
      proposalId: string, operation: { enum: ['archive', 'restore', 'recategorize'] },
      paraCategory: { enum: ['archive', 'project', 'area', 'resource'] }, reason: string,
      evidence: { type: 'array', items: string }
    }, required: ['proposalId', 'operation', 'paraCategory', 'reason', 'evidence'] };
    return Object.freeze({ type: 'object', additionalProperties: false, properties: {
      status: { type: 'string', enum: ['ready', 'applied', 'failed'] }, analysisId: string, observedRevision: string,
      evaluatedCount: { type: 'integer', enum: [0, 1] }, proposalCount: { type: 'integer', enum: [0, 1] }, reason: string,
      proposals: { type: 'array', items: proposal, maxItems: 1 }
    }, required: ['status'] });
  }
  if (method === 'command-center.v1.search.query') {
    const sourceReference = Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({
      version: { const: 1 }, referenceId: { type: 'string' }, topicId: { type: 'string' }, sourceSystem: { type: 'string' }, sourceKind: { type: 'string' }, externalSourceId: { type: 'string' }, observedRevision: { type: ['string', 'null'] }, createdAt: { type: ['string', 'null'] }, updatedAt: { type: ['string', 'null'] }
    }), required: ['version', 'referenceId', 'topicId', 'sourceSystem', 'sourceKind', 'observedRevision', 'createdAt', 'updatedAt'] });
    const highlights = Object.freeze({ type: 'array', items: Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ start: { type: 'integer' }, end: { type: 'integer' } }), required: ['start', 'end'] }) });
    const noteNavigation = Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ kind: { const: 'note' }, topicId: { type: 'string' }, referenceId: { type: 'string' }, path: { type: 'string' }, heading: { type: ['string', 'null'] }, observedRevision: { type: ['string', 'null'] } }), required: ['kind', 'topicId', 'referenceId', 'path', 'heading', 'observedRevision'] });
    const conversationNavigation = Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ kind: { const: 'conversation' }, topicId: { type: 'string' }, referenceId: { type: 'string' }, sessionKey: { type: 'string' }, sessionId: { type: 'string' }, messageId: { type: ['string', 'null'] } }), required: ['kind', 'topicId', 'referenceId', 'sessionKey', 'sessionId', 'messageId'] });
    const shared = { topicId: { type: 'string' }, sourceReference, snippet: { type: 'string' }, highlights, contextBefore: { type: 'string' }, contextAfter: { type: 'string' } };
    const note = Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ kind: { const: 'note' }, ...shared, path: { type: 'string' }, heading: { type: ['string', 'null'] }, navigation: noteNavigation }), required: ['kind', 'topicId', 'sourceReference', 'path', 'heading', 'snippet', 'highlights', 'contextBefore', 'contextAfter', 'navigation'] });
    const provenance = Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ role: { enum: ['primary', 'former-primary', 'topic-conversation'] }, status: { enum: ['open', 'closed'] }, importedPrimaryHistory: { type: 'boolean' } }), required: ['role', 'status', 'importedPrimaryHistory'] });
    const conversation = Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ kind: { const: 'conversation' }, ...shared, sessionKey: { type: 'string' }, messageId: { type: ['string', 'null'] }, conversationName: { type: 'string' }, date: { type: 'string' }, originatingTopicId: { type: ['string', 'null'] }, provenance, navigation: conversationNavigation }), required: ['kind', 'topicId', 'sourceReference', 'sessionKey', 'messageId', 'conversationName', 'date', 'originatingTopicId', 'snippet', 'highlights', 'contextBefore', 'contextAfter', 'provenance', 'navigation'] });
    const group = (items) => Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ results: { type: 'array', items } }), required: ['results'] });
    return Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ schemaVersion: { const: 1 }, topicId: { type: 'string' }, query: { type: 'string' }, notes: group(note), conversations: group(conversation) }), required: ['schemaVersion', 'topicId', 'query', 'notes', 'conversations'] });
  }
  if (method === 'command-center.v1.sessions.topic-context') return Object.freeze({
    type: 'object', additionalProperties: false,
    properties: Object.freeze({ schemaVersion: { const: 1 }, status: { enum: ['bound', 'unbound', 'protected', 'protected-unavailable'] }, sessionKey: { type: 'string' }, sessionId: { type: 'string' }, topicId: { type: ['string', 'null'] }, referenceId: { type: 'string' }, name: { type: 'string' } }),
    required: ['schemaVersion', 'status', 'sessionKey']
  });
  if (method === 'command-center.v1.notes.browse') {
    const sourceReference = Object.freeze({ type: 'object' });
    const note = Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ schemaVersion: { const: 1 }, path: { type: 'string' }, revision: { type: 'string' }, displayTitle: { type: 'string', maxLength: 90 }, modifiedAt: { type: 'string', format: 'date-time' }, sourceKind: { enum: ['note', 'document'] }, sourceReference }), required: ['schemaVersion', 'path', 'revision', 'sourceKind', 'sourceReference'] });
    return Object.freeze({
      type: 'object', additionalProperties: false,
      properties: Object.freeze({ schemaVersion: { const: 1 }, notes: { type: 'array', items: note }, total: { type: 'integer' }, offset: { type: 'integer' }, nextOffset: { type: ['integer', 'null'] }, hasMore: { type: 'boolean' }, cursor: { type: 'string' } }),
      required: ['schemaVersion', 'notes', 'total', 'offset', 'nextOffset', 'hasMore', 'cursor']
    });
  }
  const properties = {
    billActions: billActionResultSchema('command-center.v1.bill-actions.list'),
    schemaVersion: Object.freeze({ const: 1 }),
    status: Object.freeze({ type: 'string' }),
    name: Object.freeze({ type: 'string' }),
    mode: Object.freeze({ type: 'string' }),
    requestId: Object.freeze({ type: ['string', 'null'] }),
    logicalOperationId: Object.freeze({ type: ['string', 'null'] }),
    value: Object.freeze({ type: ['object', 'array', 'null'] }),
    note: Object.freeze({ type: 'object' }),
    sourceReference: Object.freeze({ type: 'object' }),
    sessionKey: Object.freeze({ type: 'string' }),
    job: Object.freeze({ type: 'object' }),
    results: Object.freeze({ type: 'array' }),
    activity: Object.freeze({ type: method === 'command-center.v1.attention.act' ? ['object', 'null'] : method === 'command-center.v1.dashboard.get' ? 'object' : 'array' }),
    diagnostics: Object.freeze({ type: 'array' }),
    unavailableCapabilities: Object.freeze({ type: 'array' }),
    metadataSchemaVersion: Object.freeze({ type: ['integer', 'null'] }),
    path: Object.freeze({ type: 'string' }),
    text: Object.freeze({ type: 'string' }),
    contentBase64: Object.freeze({ type: 'string' }),
    contentEncoding: Object.freeze({ enum: ['identity', 'gzip'] }),
    byteOffset: Object.freeze({ type: 'integer' }),
    totalBytes: Object.freeze({ type: 'integer' }),
    complete: Object.freeze({ type: 'boolean' }),
    revision: Object.freeze({ type: ['string', 'integer', 'null'] }),
    messages: Object.freeze({ type: 'array' }),
    topics: Object.freeze({ type: 'array' }),
    topic: Object.freeze({ type: ['object', 'null'] }),
    sourceReferences: Object.freeze({ type: 'array' }),
    preferences: Object.freeze({ type: ['object', 'null'] }),
    query: Object.freeze({ type: 'string' }),
    limit: Object.freeze({ type: 'integer' }),
    analysisId: Object.freeze({ type: 'string' }),
    observedRevision: Object.freeze({ type: ['string', 'null'] }),
    referenceId: Object.freeze({ type: 'string' }),
    replacementReferenceId: Object.freeze({ type: 'string' }),
    topicId: Object.freeze({ type: 'string' }),
    topicRevision: Object.freeze({ type: 'integer' }),
    sourceSystem: Object.freeze({ type: 'string' }),
    sourceKind: Object.freeze({ type: 'string' }),
    externalSourceId: Object.freeze({ type: 'string' }),
    version: Object.freeze({ const: 1 }),
    createdAt: Object.freeze({ type: 'string' }),
    updatedAt: Object.freeze({ type: 'string' }),
    sessionId: Object.freeze({ type: 'string' }),
    offset: Object.freeze({ type: 'integer' }),
    nextOffset: Object.freeze({ type: ['integer', 'null'] }),
    hasMore: Object.freeze({ type: 'boolean' }),
    totalMessages: Object.freeze({ type: 'integer' }),
    completeSnapshot: Object.freeze({ type: 'boolean' }),
    defaults: Object.freeze({ type: 'object' }),
    sessionInfo: Object.freeze({ type: 'object' }),
    conversations: Object.freeze({ type: 'array', items: Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ referenceId: { type: 'string' }, sessionId: { type: 'string' }, displayName: { type: 'string' }, status: { enum: ['open', 'closed'] }, availability: { enum: ['replaced-unavailable', 'native-archived', 'unverified', 'missing', 'identity-changed', 'ambiguous', 'inaccessible'] }, archivedAt: { type: 'integer' }, lastActivity: { type: 'integer' }, messageCount: { type: 'integer', minimum: 0 }, isPrimary: { type: 'boolean' }, wasPrimary: { type: 'boolean' }, updatedAt: { type: 'string' } }), required: ['referenceId', 'sessionId', 'displayName', 'status', 'isPrimary', 'wasPrimary', 'updatedAt'] }) }),
    thinkingLevel: Object.freeze({ type: ['string', 'null'] }),
    fastMode: Object.freeze({ type: ['boolean', 'null'] }),
    toolOverrides: Object.freeze({ type: ['object', 'null'] }),
    verboseLevel: Object.freeze({ type: ['string', 'null'] }),
    inFlightRun: Object.freeze({ type: 'object' }),
    agentsList: Object.freeze({ type: 'array' }),
    metadata: Object.freeze({ type: 'object' }),
    activeGroups: Object.freeze({ type: 'object' }),
    directoryRevision: Object.freeze({ type: 'string' }),
    nextCursor: Object.freeze({ type: ['string', 'null'] }),
    provisioning: Object.freeze({ type: 'array' }),
    recovery: Object.freeze({ type: ['array', 'object'] }),
    archived: Object.freeze({ type: 'array' }),
    retired: Object.freeze({ type: 'array' }),
    preview: Object.freeze({ type: 'object' }),
    enabled: Object.freeze({ type: 'boolean' }),
    complete: Object.freeze({ type: 'boolean' }),
    phase: Object.freeze({ type: 'string' }),
    actions: Object.freeze({ type: 'array' }),
    channels: Object.freeze({ type: 'array' }),
    failures: Object.freeze({ type: 'array' }),
    migrationRevision: Object.freeze({ type: 'integer' }),
    completion: Object.freeze({ type: 'object' }),
    episode: Object.freeze({ type: method === 'command-center.v1.attention.get' ? ['object', 'null'] : 'object' }),
    buckets: Object.freeze({ type: 'array' }),
    episodes: Object.freeze({ type: 'array' }),
    inProgress: Object.freeze({ type: 'array' }),
    records: Object.freeze({ type: 'array' }),
    record: Object.freeze({ type: ['object', 'null'] }),
    cursor: Object.freeze({ type: ['string', 'null'] }),
    attempt: Object.freeze({ type: ['object', 'null'] }),
    navigation: Object.freeze({ type: ['object', 'null'] }),
    approval: Object.freeze({ type: ['object', 'null'] }),
    serverTime: Object.freeze({ type: 'string' }),
    attention: Object.freeze({ type: 'array' }),
    attentionBadgeCount: Object.freeze({ type: 'integer' }),
    comingUp: Object.freeze({ type: 'array' }),
    openLoops: Object.freeze({ type: 'object' }),
    activityOffset: Object.freeze({ type: 'integer' }),
    activityLimit: Object.freeze({ type: 'integer' }),
    notificationSettings: Object.freeze({ type: 'object' }),
    intakeCoverage: Object.freeze({ type: 'array' }),
    briefings: Object.freeze({ type: 'array' }),
    briefingHistory: Object.freeze({ type: 'array' }),
    routineOccurrences: Object.freeze({ type: 'array' }),
    savingsReviews: Object.freeze({ type: 'array', items: Object.freeze({ type: 'object', additionalProperties: false,
      properties: { topicId: { type: 'string' }, dueOn: { type: 'string' }, due: { type: 'boolean' } }, required: ['topicId', 'dueOn', 'due'] }) }),
    topicIds: Object.freeze({ type: 'array' })
  };
  if (method === 'command-center.v1.sessions.assign-topic') return Object.freeze({
    type: 'object', additionalProperties: false,
    properties: Object.freeze({
      schemaVersion: properties.schemaVersion,
      status: Object.freeze({ type: 'string', enum: ['applied', 'replayed'] }),
      logicalOperationId: Object.freeze({ type: 'string', minLength: 1 }),
      topicId: properties.topicId,
      referenceId: properties.referenceId,
      sessionKey: properties.sessionKey,
      sessionId: properties.sessionId,
      topicRevision: properties.topicRevision
    }),
    required: Object.freeze(['schemaVersion', 'status', 'logicalOperationId', 'topicId', 'referenceId', 'sessionKey', 'sessionId', 'topicRevision'])
  });
  const arrayResult = method.endsWith('reminders.list') || method.endsWith('schedules.list');
  const allowed = method.includes('.migration.')
    ? ['schemaVersion', 'enabled', 'phase', 'complete', 'actions', 'channels', 'failures', 'completion', 'migrationRevision']
    : method.endsWith('sources.status')
    ? ['schemaVersion', 'mode', 'metadataSchemaVersion', 'diagnostics', 'unavailableCapabilities']
    : method.endsWith('notes.read')
    ? ['schemaVersion', 'path', 'contentBase64', 'contentEncoding', 'byteOffset', 'nextOffset', 'totalBytes', 'revision', 'complete', 'sourceReference']
    : method.endsWith('sessions.history')
    ? ['sessionKey', 'sessionId', 'messages', 'offset', 'nextOffset', 'hasMore', 'totalMessages', 'completeSnapshot', 'defaults', 'sessionInfo', 'thinkingLevel', 'fastMode', 'toolOverrides', 'verboseLevel', 'inFlightRun', 'agentsList', 'metadata']
    : method.endsWith('sessions.browse')
      ? ['schemaVersion', 'topicId', 'conversations']
    : method.endsWith('sessions.navigate')
    ? ['schemaVersion', 'status', 'sessionKey', 'sessionId', 'sourceReference']
    : method.endsWith('sessions.topic-context')
    ? ['schemaVersion', 'status', 'sessionKey', 'sessionId', 'topicId', 'referenceId', 'name']
    : method.endsWith('schedules.get')
    ? ['schemaVersion', 'sourceReference', 'job']
    : method.endsWith('metadata.read')
    ? ['schemaVersion', 'topic', 'topics', 'sourceReferences', 'preferences', 'activity', 'maintenance', 'state', 'version', 'referenceId', 'topicId', 'sourceSystem', 'sourceKind', 'externalSourceId', 'observedRevision', 'createdAt', 'updatedAt']
    : method.endsWith('search.query')
    ? ['schemaVersion', 'query', 'limit', 'results']
    : method.endsWith('search.prepare-rebuild')
    ? ['schemaVersion', 'status', 'topicIds']
    : method.endsWith('topics.list')
    ? ['schemaVersion', 'activeGroups', 'provisioning', 'recovery', 'archived', 'retired', 'nextCursor', 'directoryRevision']
    : method.endsWith('topics.get')
    ? ['schemaVersion', 'topic']
    : method.endsWith('topics.recovery.status')
    ? ['schemaVersion', 'recovery']
    : method.endsWith('topics.structural-change.preview') || method.endsWith('topics.archive.preview') || method.endsWith('topics.restore.preview') || method.endsWith('topics.structural-preview') || method.endsWith('topics.archive-preview')
    ? ['schemaVersion', 'preview']
    : method.endsWith('topics.recovery.verify') || method.endsWith('topics.recovery.relink') || method.endsWith('topics.recovery.replace') || method.endsWith('topics.recovery-verify') || method.endsWith('topics.recovery-relink') || method.endsWith('topics.recovery-replace')
    ? ['schemaVersion', 'status', 'replacementReferenceId', 'recovery']
    : method.endsWith('attention.list')
    ? ['schemaVersion', 'revision', 'buckets', 'episodes', 'inProgress']
    : method.endsWith('attention.get')
    ? ['schemaVersion', 'revision', 'episode']
    : method.endsWith('activity.list')
    ? ['schemaVersion', 'records', 'nextOffset', 'hasMore']
    : method.endsWith('activity.get')
    ? ['schemaVersion', 'record']
    : method.endsWith('dashboard.get')
    ? ['schemaVersion', 'serverTime', 'attention', 'attentionBadgeCount', 'inProgress', 'comingUp', 'openLoops', 'topics', 'activity', 'activityOffset', 'activityLimit', 'intakeCoverage', 'briefings', 'briefingHistory', 'routineOccurrences', 'notificationSettings', 'billActions', 'savingsReviews']
    : ['schemaVersion', 'status', 'requestId', 'logicalOperationId', 'value', 'note', 'sourceReference', 'job', 'results', 'activity', 'episode', 'attempt', 'navigation', 'approval'];
  const itemProperties = Object.freeze(Object.fromEntries([
    'schemaVersion', 'path', 'revision', 'sourceReference', 'job'
  ].map((key) => [key, properties[key]])));
  return Object.freeze({
    type: arrayResult ? 'array' : 'object',
    additionalProperties: false,
    ...(arrayResult ? { items: Object.freeze({ type: 'object', additionalProperties: false, properties: itemProperties }) } : {
      properties: Object.freeze(Object.fromEntries(allowed.map((key) => [key, properties[key]])))
    })
  });
}
const required = Object.freeze({
  'command-center.v1.research.equipment-links': ['topicId', 'attachment'],
  'command-center.v1.research.equipment-link-save': ['topicId', 'attachment', 'assetIndex', 'expectedRevision', 'expectedTopicRevision', 'purchaseId', 'quoteRevision'],
  'command-center.v1.supplier-outbound.purchases': ['topicId'],
  'command-center.v1.finance-plan.get': ['topicId'],
  'command-center.v1.finance-plan.statement-selections': ['topicId'],
  'command-center.v1.finance-plan.statement-selections-save': ['topicId', 'expectedRevision', 'expectedTopicRevision', 'input'],
  'command-center.v1.finance-plan.bills': ['topicId', 'linkedIds'],
  'command-center.v1.finance-plan.shopping-plans': ['topicId'],
  'command-center.v1.finance-plan.shopping-plan-save': ['topicId', 'expectedRevision', 'expectedTopicRevision', 'input'],
  'command-center.v1.finance-plan.savings-watch': ['topicId'],
  'command-center.v1.finance-plan.retailer-schedule-preview': ['topicId', 'expectedRevision', 'expectedTopicRevision'],
  'command-center.v1.finance-plan.insurance-schedule-preview': ['topicId', 'expectedRevision', 'expectedTopicRevision', 'recordId', 'sha256', 'policyIndex', 'checkOn'],
  'command-center.v1.finance-plan.insurance-schedule-stage': ['topicId', 'expectedRevision', 'expectedTopicRevision', 'recordId', 'sha256', 'policyIndex', 'checkOn', 'reviewDigest'],
  'command-center.v1.finance-plan.insurance-schedule-status': ['topicId', 'runId'],
  'command-center.v1.finance-plan.savings-watch-save': ['topicId', 'expectedRevision', 'expectedTopicRevision', 'input'],
  'command-center.v1.finance-plan.savings-reminder': ['topicId'],
  'command-center.v1.finance-plan.savings-reminder-save': ['topicId', 'expectedRevision', 'expectedTopicRevision', 'input'],
  'command-center.v1.finance-plan.subscription-reviews': ['topicId'],
  'command-center.v1.finance-plan.subscription-save': ['topicId', 'expectedRevision', 'expectedTopicRevision', 'input'],
  'command-center.v1.finance-plan.subscription-observe': ['topicId', 'expectedRevision', 'expectedTopicRevision', 'input'],
  'command-center.v1.finance-plan.save': ['topicId', 'expectedRevision', 'expectedTopicRevision', 'input'],
  'command-center.v1.mailbox.bindings': ['topicId'],
  'command-center.v1.mailbox.list': ['topicId', 'input'],
  'command-center.v1.mailbox.review': ['topicId', 'input'],
  'command-center.v1.mailbox.record': ['topicId', 'input'],
  'command-center.v1.supplier-outbound.inspect': ['topicId'],
  'command-center.v1.supplier-outbound.review': ['logicalOperationId', 'input'],
  'command-center.v1.supplier-outbound.act': ['action', 'input', 'previewDigest'],
  'command-center.v1.chat-capture.accept': ['input'],
  'command-center.v1.chat-capture.load': ['planId'],
  'command-center.v1.chat-capture.replay': ['planId'],
  'command-center.v1.conversation-plans.messages': ['topicId', 'referenceId'],
  'command-center.v1.conversation-plans.list': [],
  'command-center.v1.conversation-plans.track': ['input', 'logicalOperationId'],
  'command-center.v1.conversation-plans.reconcile': ['input', 'logicalOperationId'],
  'command-center.v1.bill-actions.list': [],
  'command-center.v1.bill-actions.read': [],
  'command-center.v1.bill-actions.reconcile': ['loopId', 'logicalOperationId'],
  'command-center.v1.bill-actions.admit': ['loopId', 'tenantId', 'boardId'],
  'command-center.v1.bill-actions.handle': ['loopId', 'expectedUpdatedAt'],
  'command-center.v1.bill-actions.defer': ['loopId', 'expectedEligibilityRevision', 'reviewAt', 'timeZone', 'offsetMinutes'],
  'command-center.v1.intake-resume.apply': intakeResumeFields,
  'command-center.v1.intake-resume.reconcile': intakeResumeFields,
  'command-center.v1.intake-review.get': ['receiptId'],
  'command-center.v1.histories.list': [],
  'command-center.v1.histories.read': ['historyId'],
  'command-center.v1.histories.attachment-read': ['historyId', 'messageId', 'attachmentId', 'offset'],
  'command-center.v1.migration.status': [],
  'command-center.v1.migration.review-failures': [],
  'command-center.v1.migration.resume': ['expectedMigrationRevision'],
  'command-center.v1.topics.structural-preview': ['topicId', 'paraCategory'],
  'command-center.v1.topics.archive-preview': ['topicId'],
  'command-center.v1.topics.retry': ['topicId'],
  'command-center.v1.topics.rollback': ['topicId'],
  'command-center.v1.topics.structural-confirm': ['topicId', 'paraCategory', 'structuralChangeId', 'previewDigest', 'expectedRevisions'],
  'command-center.v1.topics.archive-confirm': ['topicId', 'structuralChangeId', 'previewDigest', 'expectedRevisions'],
  'command-center.v1.topics.restore': ['topicId', 'paraCategory', 'structuralChangeId', 'previewDigest', 'expectedRevisions'],
  'command-center.v1.topics.recovery-verify': ['topicId', 'referenceId', 'expectedRevision', 'expectedSourceRevision'],
  'command-center.v1.topics.recovery-relink': ['topicId', 'referenceId', 'sessionKey', 'sessionId', 'expectedRevision', 'expectedSourceRevision'],
  'command-center.v1.topics.recovery-replace': ['topicId', 'referenceId', 'expectedRevision', 'expectedSourceRevision'],
  'command-center.v1.topics.get': ['topicId'],
  'command-center.v1.topics.recovery.status': ['topicId', 'referenceId'],
  'command-center.v1.topics.create': ['topicId', 'name', 'paraCategory'],
  'command-center.v1.topics.replace-primary-session': ['topicId', 'expectedRevision'],
  'command-center.v1.topics.provisioning.retry': ['topicId', 'expectedRevision'],
  'command-center.v1.topics.provisioning.rollback': ['topicId', 'expectedRevision'],
  'command-center.v1.topics.rename': ['topicId', 'name', 'expectedRevision'],
  'command-center.v1.topics.structural-change.preview': ['topicId', 'paraCategory', 'expectedRevision', 'logicalOperationId'],
  'command-center.v1.topics.structural-change.confirm': ['topicId', 'structuralChangeId', 'previewDigest', 'expectedRevision', 'expectedRevisions'],
  'command-center.v1.topics.archive.preview': ['topicId', 'expectedRevision', 'logicalOperationId'],
  'command-center.v1.topics.archive.confirm': ['topicId', 'structuralChangeId', 'previewDigest', 'expectedRevision', 'expectedRevisions'],
  'command-center.v1.topics.restore.preview': ['topicId', 'paraCategory', 'expectedRevision', 'logicalOperationId'],
  'command-center.v1.topics.restore.confirm': ['topicId', 'structuralChangeId', 'previewDigest', 'expectedRevision', 'expectedRevisions'],
  'command-center.v1.topics.recovery.verify': ['topicId', 'referenceId', 'expectedRevision', 'expectedSourceRevision'],
  'command-center.v1.topics.recovery.relink': ['topicId', 'referenceId', 'sessionKey', 'sessionId', 'expectedRevision', 'expectedSourceRevision'],
  'command-center.v1.topics.recovery.replace': ['topicId', 'referenceId', 'expectedRevision', 'expectedSourceRevision'],
  'command-center.v1.notes.browse': ['topicId'],
  'command-center.v1.notes.read': ['topicId', 'referenceId', 'offset'],
  'command-center.v1.notes.create': ['topicId', 'referenceId'],
  'command-center.v1.notes.edit': ['topicId', 'referenceId', 'expectedRevision'],
  'command-center.v1.notes.rename': ['topicId', 'referenceId', 'expectedRevision'],
  'command-center.v1.notes.move': ['topicId', 'referenceId', 'expectedRevision'],
  'command-center.v1.sessions.history': ['topicId', 'referenceId'],
  'command-center.v1.sessions.browse': ['topicId'],
  'command-center.v1.sessions.navigate': ['topicId', 'referenceId'],
  'command-center.v1.sessions.topic-context': ['sessionKey'],
  'command-center.v1.sessions.group-preview': ['topicId'],
  'command-center.v1.sessions.group': ['topicId', 'referenceId', 'expectedSessionId', 'expectedLifecycleRevision', 'expectedTopicRevision', 'name'],
  'command-center.v1.sessions.assign-topic': ['topicId', 'sessionKey', 'expectedSessionId', 'expectedSessionRevision', 'expectedMembership', 'expectedTopicRevision'],
  'command-center.v1.sessions.create': ['topicId'],
  'command-center.v1.documents.attachment.action': ['action', 'topicId', 'sessionKey', 'sessionId', 'offset', 'selection', 'subfolder'],
  'command-center.v1.sessions.creation.inspect': ['topicId'],
  'command-center.v1.sessions.creation.reconcile': ['topicId'],
  'command-center.v1.sessions.creation.acknowledge': ['topicId', 'referenceId'],
  'command-center.v1.sessions.send': ['topicId', 'referenceId', 'message'],
  'command-center.v1.sessions.close': ['topicId', 'referenceId'],
  'command-center.v1.sessions.reopen': ['topicId', 'referenceId'],
  'command-center.v1.reminders.list': ['topicId'],
  'command-center.v1.reminders.create': ['topicId', 'declaration'],
  'command-center.v1.reminders.snooze': ['topicId', 'expectedConfigRevision', 'patch'],
  'command-center.v1.reminders.complete': ['topicId', 'expectedConfigRevision'],
  'command-center.v1.schedules.list': ['topicId'],
  'command-center.v1.schedules.get': ['topicId'],
  'command-center.v1.schedules.create': ['topicId', 'referenceId', 'declaration'],
  'command-center.v1.schedules.update': ['topicId', 'expectedConfigRevision', 'patch'],
  'command-center.v1.schedules.set-enabled': ['topicId', 'expectedConfigRevision', 'enabled'],
  'command-center.v1.schedules.run': ['topicId'],
  'command-center.v1.analysis.read': ['topicId'],
  'command-center.v1.analysis.run': ['topicId', 'input'],
  'command-center.v1.attention.act': ['topicId', 'sourceReferenceId', 'episodeId', 'expectedEpisodeRevision', 'expectedSourceRevision', 'actionId'],
  'command-center.v1.attention.plan-confirm': ['sessionKey', 'sessionId', 'expectedTopicRevision', 'previewDigest', 'draft'],
  'command-center.v1.attention.organization-preview': ['sessionKey', 'sessionId'],
  'command-center.v1.attention.organization-confirm': ['sessionKey', 'sessionId', 'expectedTopicRevision', 'selection', 'organization', 'previewDigest'],
  'command-center.v1.attention.plan-reminders-stop': ['sessionKey', 'sessionId', 'loopId', 'expectedRevision'],
  'command-center.v1.attention.plan-reminder-reschedule': ['sessionKey', 'sessionId', 'loopId', 'expectedRevision', 'expectedTopicRevision', 'expectedConfigRevision', 'at', 'logicalOperationId'],
  'command-center.v1.attention.plan-reminder-skip': ['sessionKey', 'sessionId', 'loopId', 'expectedRevision', 'expectedTopicRevision', 'expectedConfigRevision', 'occurrenceAt', 'logicalOperationId'],
  'command-center.v1.attention.plan-reminder-repair': ['sessionKey', 'sessionId', 'loopId', 'expectedRevision', 'expectedTopicRevision', 'logicalOperationId'],
  'command-center.v1.attention.plan-preview': ['sessionKey', 'sessionId'],
  'command-center.v1.attention.plan-reminder-status': ['sessionKey', 'sessionId', 'loopId'],
  'command-center.v1.attention.plan-outcome-draft': ['sessionKey', 'sessionId', 'loopId'],
  'command-center.v1.attention.plan-outcome': ['sessionKey', 'sessionId', 'loopId', 'expectedRevision', 'expectedTopicRevision', 'report'],
  'command-center.v1.attention.plan-outcome-note-recovery': ['sessionKey', 'sessionId', 'loopId', 'expectedRevision', 'expectedTopicRevision', 'observedRevision', 'originalId', 'supersedes', 'logicalOperationId'],
  'command-center.v1.search.query': ['topicId', 'query'],
  'command-center.v1.search.prepare-rebuild': ['topicId', 'logicalOperationId'],
  'command-center.v1.metadata.write': ['operation', 'value'],
  'command-center.v1.attention.list': [],
  'command-center.v1.attention.get': ['episodeId'],
  'command-center.v1.activity.list': [],
  'command-center.v1.activity.get': ['activityId'],
  'command-center.v1.dashboard.get': ['activityOffset', 'activityLimit'],
  'command-center.v1.briefings.set-read': ['editionId', 'read'],
  'command-center.v1.routines.decide': ['routineId', 'occurrenceDate', 'expectedRevision', 'action'],
  'command-center.v1.pool-log.edit': ['topicId', 'referenceId', 'path', 'expectedRevision', 'expectedTopicRevision', 'poolLogEntry', 'contentRevision'],
  'command-center.v1.pool-log.edit.reconcile': ['topicId', 'referenceId', 'path', 'expectedRevision', 'expectedTopicRevision', 'poolLogEntry', 'contentRevision'],
  'command-center.v1.pool-log.restock': ['topicId', 'referenceId', 'path', 'expectedRevision', 'poolLogEntryId', 'sourceUrl'],
  'command-center.v1.open-loops.list': [],
  'command-center.v1.open-loops.get': ['loopId'],
  'command-center.v1.open-loops.capture': ['topicId', 'captureId', 'captureKind', 'capturedAt', 'title', 'logicalOperationId'],
  'command-center.v1.open-loops.intake-selected': ['authorization', 'baselineThrough', 'selections'],
  'command-center.v1.open-loops.decide': ['loopId', 'expectedRevision', 'decision', 'rationale'],
  'command-center.v1.open-loops.clarify': ['loopId', 'expectedRevision', 'rationale'],
  'command-center.v1.open-loops.interpret-clarification': ['loopId', 'expectedRevision', 'clarificationObservationId', 'processorVersion', 'outcome'],
  'command-center.v1.open-loops.resume-follow-up': ['logicalOperationId'],
  'command-center.v1.open-loops.payment-status': ['loopId', 'expectedRevision', 'paymentState', 'rationale'],
  'command-center.v1.open-loops.organize': ['loopId', 'expectedRevision', 'action'],
  'command-center.v1.open-loops.renovation-requirement': ['expectedRevision', 'requirement'],
  'command-center.v1.open-loops.renovation-purchase': ['expectedRevision', 'reconciliation'],
  'command-center.v1.open-loops.renovation-purchase-correction': ['expectedRevision', 'correction'],
  'command-center.v1.open-loops.renovation-replacement': ['expectedRevision', 'replacement'],
  'command-center.v1.open-loops.renovation-fulfilment': ['expectedRevision', 'fulfilment'],
  'command-center.v1.open-loops.renovation-stage': ['expectedRevision', 'activation'],
  'command-center.v1.open-loops.renovation-stage-prerequisites': ['stage'],
  'command-center.v1.open-loops.renovation-decision-conflict': ['expectedRevision', 'conflict'],
  'command-center.v1.open-loops.renovation-decision-revise': ['loopId', 'expectedRevision', 'chosenOption', 'rationale', 'decidedAt']
});
const fields = Object.freeze({
  'command-center.v1.research.equipment-links': ['topicId', 'attachment'],
  'command-center.v1.research.equipment-link-save': ['topicId', 'attachment', 'assetIndex', 'expectedRevision', 'expectedTopicRevision', 'purchaseId', 'quoteRevision'],
  'command-center.v1.supplier-outbound.purchases': ['topicId', 'view'],
  'command-center.v1.finance-plan.get': ['topicId'],
  'command-center.v1.finance-plan.statement-selections': ['topicId'],
  'command-center.v1.finance-plan.statement-selections-save': ['topicId', 'expectedRevision', 'expectedTopicRevision', 'input'],
  'command-center.v1.finance-plan.bills': ['topicId', 'linkedIds'],
  'command-center.v1.finance-plan.shopping-plans': ['topicId'],
  'command-center.v1.finance-plan.shopping-plan-save': ['topicId', 'expectedRevision', 'expectedTopicRevision', 'input'],
  'command-center.v1.finance-plan.savings-watch': ['topicId'],
  'command-center.v1.finance-plan.retailer-schedule-preview': ['topicId', 'expectedRevision', 'expectedTopicRevision'],
  'command-center.v1.finance-plan.insurance-schedule-preview': ['topicId', 'expectedRevision', 'expectedTopicRevision', 'recordId', 'sha256', 'policyIndex', 'checkOn'],
  'command-center.v1.finance-plan.insurance-schedule-stage': ['topicId', 'expectedRevision', 'expectedTopicRevision', 'recordId', 'sha256', 'policyIndex', 'checkOn', 'reviewDigest'],
  'command-center.v1.finance-plan.insurance-schedule-status': ['topicId', 'runId'],
  'command-center.v1.finance-plan.savings-watch-save': ['topicId', 'expectedRevision', 'expectedTopicRevision', 'input'],
  'command-center.v1.finance-plan.savings-reminder': ['topicId'],
  'command-center.v1.finance-plan.savings-reminder-save': ['topicId', 'expectedRevision', 'expectedTopicRevision', 'input'],
  'command-center.v1.finance-plan.subscription-reviews': ['topicId'],
  'command-center.v1.finance-plan.subscription-save': ['topicId', 'expectedRevision', 'expectedTopicRevision', 'input'],
  'command-center.v1.finance-plan.subscription-observe': ['topicId', 'expectedRevision', 'expectedTopicRevision', 'input'],
  'command-center.v1.finance-plan.save': ['topicId', 'expectedRevision', 'expectedTopicRevision', 'input'],
  'command-center.v1.mailbox.bindings': ['topicId'],
  'command-center.v1.mailbox.list': ['topicId', 'input'],
  'command-center.v1.mailbox.review': ['topicId', 'input'],
  'command-center.v1.mailbox.record': ['topicId', 'input'],
  'command-center.v1.supplier-outbound.inspect': ['topicId'],
  'command-center.v1.supplier-outbound.review': ['logicalOperationId', 'input'],
  'command-center.v1.supplier-outbound.act': ['action', 'input', 'previewDigest'],
  'command-center.v1.chat-capture.accept': ['input'],
  'command-center.v1.chat-capture.load': ['planId'],
  'command-center.v1.chat-capture.replay': ['planId'],
  'command-center.v1.conversation-plans.messages': ['topicId', 'referenceId'],
  'command-center.v1.conversation-plans.list': ['topicId'],
  'command-center.v1.conversation-plans.track': ['input', 'logicalOperationId'],
  'command-center.v1.conversation-plans.reconcile': ['input', 'logicalOperationId'],
  'command-center.v1.bill-actions.list': ['topicId', 'offset', 'limit'],
  'command-center.v1.bill-actions.read': ['loopId', 'notificationRecord'],
  'command-center.v1.bill-actions.reconcile': ['loopId', 'logicalOperationId'],
  'command-center.v1.bill-actions.admit': ['loopId', 'tenantId', 'boardId', 'previewDigest'],
  'command-center.v1.bill-actions.handle': ['loopId', 'expectedUpdatedAt'],
  'command-center.v1.bill-actions.defer': ['loopId', 'expectedEligibilityRevision', 'reviewAt', 'timeZone', 'offsetMinutes'],
  'command-center.v1.intake-resume.apply': intakeResumeFields,
  'command-center.v1.intake-resume.reconcile': intakeResumeFields,
  'command-center.v1.histories.list': ['topicId'],
  'command-center.v1.histories.read': ['historyId', 'offset', 'limit'],
  'command-center.v1.histories.attachment-read': ['historyId', 'messageId', 'attachmentId', 'offset', 'observedRevision'],
  'command-center.v1.migration.status': [],
  'command-center.v1.migration.review-failures': [],
  'command-center.v1.migration.resume': ['expectedMigrationRevision'],
  'command-center.v1.topics.structural-preview': ['topicId', 'paraCategory'],
  'command-center.v1.topics.archive-preview': ['topicId'],
  'command-center.v1.topics.retry': ['topicId'],
  'command-center.v1.topics.rollback': ['topicId'],
  'command-center.v1.topics.structural-confirm': ['topicId', 'paraCategory', 'structuralChangeId', 'previewDigest', 'expectedRevisions'],
  'command-center.v1.topics.archive-confirm': ['topicId', 'structuralChangeId', 'previewDigest', 'expectedRevisions'],
  'command-center.v1.topics.restore': ['topicId', 'paraCategory', 'structuralChangeId', 'previewDigest', 'expectedRevisions'],
  'command-center.v1.topics.recovery-verify': ['topicId', 'referenceId', 'expectedRevision', 'expectedSourceRevision'],
  'command-center.v1.topics.recovery-relink': ['topicId', 'referenceId', 'sessionKey', 'sessionId', 'expectedRevision', 'expectedSourceRevision'],
  'command-center.v1.topics.recovery-replace': ['topicId', 'referenceId', 'replacementLocator', 'sessionKey', 'sessionId', 'expectedRevision', 'expectedSourceRevision'],
  'command-center.v1.topics.list': ['offset', 'limit'],
  'command-center.v1.topics.get': ['topicId'],
  'command-center.v1.topics.recovery.status': ['topicId', 'referenceId'],
  'command-center.v1.topics.create': ['topicId', 'name', 'paraCategory', 'authoritativeSession'],
  'command-center.v1.topics.replace-primary-session': ['topicId', 'expectedRevision', 'referenceId', 'expectedSessionId'],
  'command-center.v1.topics.provisioning.retry': ['topicId', 'expectedRevision'],
  'command-center.v1.topics.provisioning.rollback': ['topicId', 'expectedRevision'],
  'command-center.v1.topics.rename': ['topicId', 'name', 'expectedRevision'],
  'command-center.v1.topics.structural-change.preview': ['topicId', 'paraCategory', 'expectedRevision', 'logicalOperationId'],
  'command-center.v1.topics.structural-change.confirm': ['topicId', 'paraCategory', 'structuralChangeId', 'previewDigest', 'expectedRevision', 'expectedRevisions'],
  'command-center.v1.topics.archive.preview': ['topicId', 'expectedRevision', 'logicalOperationId'],
  'command-center.v1.topics.archive.confirm': ['topicId', 'structuralChangeId', 'previewDigest', 'expectedRevision', 'expectedRevisions'],
  'command-center.v1.topics.restore.preview': ['topicId', 'paraCategory', 'expectedRevision', 'logicalOperationId'],
  'command-center.v1.topics.restore.confirm': ['topicId', 'paraCategory', 'structuralChangeId', 'previewDigest', 'expectedRevision', 'expectedRevisions'],
  'command-center.v1.topics.recovery.verify': ['topicId', 'referenceId', 'replacementLocator', 'expectedRevision', 'expectedSourceRevision'],
  'command-center.v1.topics.recovery.relink': ['topicId', 'referenceId', 'sessionKey', 'sessionId', 'expectedRevision', 'expectedSourceRevision'],
  'command-center.v1.topics.recovery.replace': ['topicId', 'referenceId', 'replacementLocator', 'sessionKey', 'sessionId', 'expectedRevision', 'expectedSourceRevision'],
  'command-center.v1.sources.status': [],
  'command-center.v1.notes.browse': ['topicId', 'limit', 'offset', 'cursor', 'includeDocuments'],
  'command-center.v1.notes.read': ['topicId', 'referenceId', 'path', 'notePath', 'offset', 'observedRevision', 'sourceKind'],
  'command-center.v1.notes.create': ['topicId', 'referenceId', 'path', 'notePath', 'text', 'content', 'logicalOperationId'],
  'command-center.v1.notes.edit': ['topicId', 'referenceId', 'path', 'notePath', 'text', 'content', 'expectedRevision', 'logicalOperationId'],
  'command-center.v1.notes.rename': ['topicId', 'referenceId', 'path', 'newPath', 'destinationPath', 'expectedRevision', 'logicalOperationId'],
  'command-center.v1.notes.move': ['topicId', 'referenceId', 'sourcePath', 'path', 'destinationPath', 'newPath', 'expectedRevision', 'logicalOperationId'],
  'command-center.v1.sessions.history': ['topicId', 'referenceId', 'sessionReferenceId', 'limit', 'offset', 'messageId'],
  'command-center.v1.sessions.browse': ['topicId', 'includeClosed'],
  'command-center.v1.sessions.navigate': ['topicId', 'referenceId', 'sessionReferenceId', 'nativeChat'],
  'command-center.v1.sessions.topic-context': ['sessionKey'],
  'command-center.v1.sessions.group-preview': ['topicId'],
  'command-center.v1.sessions.group': ['topicId', 'referenceId', 'expectedSessionId', 'expectedLifecycleRevision', 'expectedTopicRevision', 'name'],
  'command-center.v1.sessions.assign-topic': ['topicId', 'sessionKey', 'expectedSessionId', 'expectedSessionRevision', 'expectedMembership', 'expectedTopicRevision'],
  'command-center.v1.sessions.create': ['topicId', 'label', 'isPrimary', 'expectedRevision', 'logicalOperationId', 'authoritativeSession'],
  'command-center.v1.sessions.creation.inspect': ['topicId'],
  'command-center.v1.sessions.creation.reconcile': ['topicId'],
  'command-center.v1.sessions.creation.acknowledge': ['topicId', 'referenceId'],
  'command-center.v1.sessions.send': ['topicId', 'referenceId', 'message', 'logicalOperationId'],
  'command-center.v1.sessions.close': ['topicId', 'referenceId', 'sessionReferenceId', 'isPrimary', 'logicalOperationId'],
  'command-center.v1.sessions.reopen': ['topicId', 'referenceId', 'expectedSessionId', 'expectedTopicRevision', 'expectedArchivedAt', 'sessionReferenceId', 'isPrimary', 'logicalOperationId'],
  'command-center.v1.reminders.list': ['topicId'],
  'command-center.v1.reminders.create': ['topicId', 'declaration', 'logicalOperationId'],
  'command-center.v1.reminders.snooze': ['topicId', 'referenceId', 'scheduleReferenceId', 'expectedConfigRevision', 'patch', 'logicalOperationId'],
  'command-center.v1.reminders.complete': ['topicId', 'referenceId', 'scheduleReferenceId', 'expectedConfigRevision', 'logicalOperationId'],
  'command-center.v1.schedules.get': ['topicId', 'referenceId', 'scheduleReferenceId'],
  'command-center.v1.schedules.list': ['topicId'],
  'command-center.v1.schedules.create': ['topicId', 'referenceId', 'declaration', 'logicalOperationId'],
  'command-center.v1.schedules.update': ['topicId', 'referenceId', 'scheduleReferenceId', 'expectedConfigRevision', 'patch', 'logicalOperationId'],
  'command-center.v1.schedules.set-enabled': ['topicId', 'referenceId', 'scheduleReferenceId', 'expectedConfigRevision', 'enabled', 'logicalOperationId'],
  'command-center.v1.schedules.run': ['topicId', 'referenceId', 'scheduleReferenceId', 'logicalOperationId'],
  'command-center.v1.metadata.read': ['topicId', 'referenceId'],
  'command-center.v1.metadata.write': ['operation', 'value', 'logicalOperationId'],
  'command-center.v1.analysis.read': ['topicId'],
  'command-center.v1.analysis.run': ['topicId', 'input', 'logicalOperationId'],
  'command-center.v1.attention.act': ['topicId', 'sourceCapabilityId', 'stableSubjectId', 'episodeId', 'expectedEpisodeRevision', 'expectedSourceRevision', 'sourceReferenceId', 'actionId', 'input', 'approvalId', 'logicalOperationId'],
  'command-center.v1.attention.plan-confirm': ['sessionKey', 'sessionId', 'expectedTopicRevision', 'previewDigest', 'draft'],
  'command-center.v1.attention.organization-preview': ['sessionKey', 'sessionId', 'expectedTopicRevision', 'selection', 'organization'],
  'command-center.v1.attention.organization-confirm': ['sessionKey', 'sessionId', 'expectedTopicRevision', 'selection', 'organization', 'previewDigest'],
  'command-center.v1.attention.plan-reminders-stop': ['sessionKey', 'sessionId', 'loopId', 'expectedRevision'],
  'command-center.v1.attention.plan-reminder-reschedule': ['sessionKey', 'sessionId', 'loopId', 'expectedRevision', 'expectedTopicRevision', 'expectedConfigRevision', 'at', 'logicalOperationId', 'occurrenceAt'],
  'command-center.v1.attention.plan-reminder-skip': ['sessionKey', 'sessionId', 'loopId', 'expectedRevision', 'expectedTopicRevision', 'expectedConfigRevision', 'occurrenceAt', 'logicalOperationId'],
  'command-center.v1.attention.plan-reminder-repair': ['sessionKey', 'sessionId', 'loopId', 'expectedRevision', 'expectedTopicRevision', 'logicalOperationId'],
  'command-center.v1.attention.plan-preview': ['sessionKey', 'sessionId', 'draft'],
  'command-center.v1.attention.plan-reminder-status': ['sessionKey', 'sessionId', 'loopId', 'offset', 'fromChat'],
  'command-center.v1.attention.plan-outcome-draft': ['sessionKey', 'sessionId', 'loopId'],
  'command-center.v1.attention.plan-outcome': ['sessionKey', 'sessionId', 'loopId', 'expectedRevision', 'expectedTopicRevision', 'report'],
  'command-center.v1.attention.plan-outcome-note-recovery': ['sessionKey', 'sessionId', 'loopId', 'expectedRevision', 'expectedTopicRevision', 'observedRevision', 'originalId', 'supersedes', 'logicalOperationId'],
  'command-center.v1.search.query': ['topicId', 'query', 'limit'],
  'command-center.v1.search.prepare-rebuild': ['topicId', 'logicalOperationId'],
  'command-center.v1.attention.list': ['topicId', 'limit'],
  'command-center.v1.attention.get': ['episodeId'],
  'command-center.v1.activity.list': ['topicId', 'episodeId', 'offset', 'limit'],
  'command-center.v1.activity.get': ['activityId'],
  'command-center.v1.dashboard.get': ['activityOffset', 'activityLimit'],
  'command-center.v1.intake-review.list': ['reason', 'cursor', 'limit'],
  'command-center.v1.intake-review.get': ['receiptId'],
  'command-center.v1.briefings.set-read': ['editionId', 'read'],
  'command-center.v1.routines.decide': ['routineId', 'occurrenceDate', 'expectedRevision', 'action', 'until'],
  'command-center.v1.pool-log.edit': ['topicId', 'referenceId', 'path', 'expectedRevision', 'expectedTopicRevision', 'poolLogEntry', 'contentRevision'],
  'command-center.v1.pool-log.edit.reconcile': ['topicId', 'referenceId', 'path', 'expectedRevision', 'expectedTopicRevision', 'poolLogEntry', 'contentRevision'],
  'command-center.v1.pool-log.restock': ['topicId', 'referenceId', 'path', 'expectedRevision', 'poolLogEntryId', 'sourceUrl'],
  'command-center.v1.open-loops.list': ['offset', 'limit', 'cursor', 'filters', 'sessionKey', 'sessionId'],
  'command-center.v1.open-loops.get': ['loopId'],
  'command-center.v1.open-loops.capture': ['topicId', 'captureId', 'captureKind', 'capturedAt', 'title', 'sharedDigest', 'channel', 'sourceUrl', 'plannedAt', 'dueAt', 'dueDate', 'dueTimeZone'],
  'command-center.v1.open-loops.intake-selected': ['authorization', 'baselineThrough', 'selections', 'logicalOperationId'],
  'command-center.v1.open-loops.decide': ['loopId', 'expectedRevision', 'decision', 'reviewAt', 'dueAt', 'dueDate', 'dueTimeZone', 'amount', 'currency', 'rationale', 'logicalOperationId'],
  'command-center.v1.open-loops.clarify': ['loopId', 'expectedRevision', 'rationale', 'logicalOperationId'],
  'command-center.v1.open-loops.interpret-clarification': ['loopId', 'expectedRevision', 'clarificationObservationId', 'processorVersion', 'outcome', 'decision', 'paymentState', 'paidAmount', 'currency', 'reviewAt', 'dueAt', 'dueDate', 'dueTimeZone'],
  'command-center.v1.open-loops.resume-follow-up': ['logicalOperationId'],
  'command-center.v1.open-loops.payment-status': ['loopId', 'expectedRevision', 'paymentState', 'paidAmount', 'currency', 'rationale', 'logicalOperationId'],
  'command-center.v1.open-loops.organize': ['loopId', 'expectedRevision', 'action', 'importance', 'plannedAt', 'reviewAt', 'effortMinutes', 'contexts', 'dependencies', 'logicalOperationId'],
  'command-center.v1.open-loops.renovation-requirement': ['expectedRevision', 'requirement', 'logicalOperationId'],
  'command-center.v1.open-loops.renovation-purchase': ['expectedRevision', 'reconciliation', 'logicalOperationId'],
  'command-center.v1.open-loops.renovation-purchase-correction': ['expectedRevision', 'correction', 'logicalOperationId'],
  'command-center.v1.open-loops.renovation-replacement': ['expectedRevision', 'replacement', 'logicalOperationId'],
  'command-center.v1.open-loops.renovation-fulfilment': ['expectedRevision', 'fulfilment', 'logicalOperationId'],
  'command-center.v1.open-loops.renovation-stage': ['expectedRevision', 'activation', 'logicalOperationId'],
  'command-center.v1.open-loops.renovation-stage-prerequisites': ['stage', 'topicId'],
  'command-center.v1.open-loops.renovation-decision-conflict': ['expectedRevision', 'conflict', 'logicalOperationId'],
  'command-center.v1.open-loops.renovation-decision-revise': ['loopId', 'expectedRevision', 'chosenOption', 'rationale', 'decidedAt', 'logicalOperationId']
});

export const BRIDGE_CONTRACTS = Object.freeze(Object.fromEntries([...READ_METHODS, ...WRITE_METHODS].map((method) => {
  const operationIdRequired = WRITE_METHODS.includes(method) && method !== 'command-center.v1.documents.attachment.action';
  const contractFields = [...common, ...(NOTE_PROPOSAL_METHODS.includes(method) ? proposalFields(method) : fields[method] ?? []), ...(WRITE_METHODS.includes(method) ? ['logicalOperationId'] : [])];
  const properties = Object.freeze(Object.fromEntries(
    contractFields.map((key) => [key, parameterSchema(key, method)])
  ));
  return [method, Object.freeze({
    method,
    version: 1,
    scope: CHAT_CAPTURE_METHODS.includes(method) || Object.hasOwn(CONVERSATION_RECOVERY_METHODS, method) ? 'operator.write' : READ_METHODS.includes(method) ? 'operator.read' : ADMIN_METHODS.includes(method) ? 'operator.admin' : 'operator.write',
    closed: true,
    fields: Object.freeze(contractFields),
    paramsSchema: Object.freeze({
      type: 'object',
      additionalProperties: false,
      properties,
      required: Object.freeze([
        'schemaVersion',
        ...(NOTE_PROPOSAL_METHODS.includes(method) ? proposalFields(method).filter(key => key !== 'panel') : required[method] ?? []),
        ...(operationIdRequired ? ['logicalOperationId'] : [])
      ])
    }),
    resultSchema: Object.freeze({ type: 'object', additionalProperties: false, properties: Object.freeze({ schemaVersion: Object.freeze({ const: 1 }), status: Object.freeze({ type: 'string' }), requestId: Object.freeze({ type: ['string', 'null'] }), logicalOperationId: Object.freeze({ type: ['string', 'null'] }), result: actionResultSchema(method) }), required: Object.freeze(['schemaVersion', 'status', 'requestId', 'logicalOperationId', 'result']) })
  })];
})));

export function validateBridgeRequest(method, params, { mutation = WRITE_METHODS.includes(method) } = {}) {
  const contract = BRIDGE_CONTRACTS[method];
  if (!contract) throw sourceError('invalid-request', 'Unsupported Command Center bridge method.');
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw sourceError('invalid-request', 'Bridge request params must be an object.');
  for (const key of Object.keys(params)) if (!contract.fields.includes(key)) throw sourceError('invalid-request', `Unsupported bridge request field: ${key}`);
  if (params.schemaVersion !== 1) throw sourceError('unsupported-version', 'Bridge request schemaVersion must be 1.');
  if (method === 'command-center.v1.bill-actions.read' &&
      (params.loopId === undefined) === (params.notificationRecord === undefined)) {
    throw sourceError('invalid-request', 'Bill read requires one exact loop or private alert record.');
  }
  if (method === 'command-center.v1.search.query') parseLexicalQuery(params.query);
  if (method === 'command-center.v1.open-loops.list' && params.filters !== undefined) {
    try { normalizeLoopInventoryFilters(params.filters); }
    catch (error) { throw sourceError('invalid-request', error.message); }
  }
  if (method === 'command-center.v1.open-loops.list' && (params.sessionKey !== undefined || params.sessionId !== undefined) &&
      (!params.sessionKey || !params.sessionId || params.filters?.topicId !== undefined)) {
    throw sourceError('invalid-request', 'Conversation inventory requires both Session identities and derives its Topic.');
  }
  for (const [key, schema] of Object.entries(contract.paramsSchema.properties)) {
    if (params[key] === undefined) continue;
    const expected = schema.type;
    const expectedTypes = Array.isArray(expected) ? expected : [expected];
    if (params[key] === null && expectedTypes.includes('null')) continue;
    const valid = expected === undefined
      || expectedTypes.includes('integer') && Number.isInteger(params[key])
      || expectedTypes.includes(typeof params[key])
      || expected === 'object' && params[key] !== null && typeof params[key] === 'object' && !Array.isArray(params[key])
      || expected === 'array' && Array.isArray(params[key])
      || expected === typeof params[key];
    if (!valid) throw sourceError('invalid-request', `${key} must be a ${expected}.`);
    if (schema.enum && !schema.enum.includes(params[key])) throw sourceError('invalid-request', `${key} must be one of ${schema.enum.join(', ')}.`);
    if (schema.minLength !== undefined && params[key].trim().length < schema.minLength) throw sourceError('invalid-request', `${key} must be a non-blank string.`);
    if (schema.minimum !== undefined && params[key] < schema.minimum) throw sourceError('invalid-request', `${key} must be at least ${schema.minimum}.`);
    if (schema.maximum !== undefined && params[key] > schema.maximum) throw sourceError('invalid-request', `${key} must be at most ${schema.maximum}.`);
  }
  for (const key of required[method] ?? []) {
    const type = contract.paramsSchema.properties[key]?.type;
    const nullable = Array.isArray(type) && type.includes('null');
    if (params[key] === undefined || params[key] === null && !nullable || params[key] === '') throw sourceError('invalid-request', ['referenceId'].includes(key) && method.includes('.sessions.') ? 'Bridge Session request requires an exact Source Reference.' : `Bridge request requires ${key}.`);
  }
  if (method === 'command-center.v1.attention.organization-preview') {
    const manual = [params.selection, params.organization, params.expectedTopicRevision].filter(value => value !== undefined);
    if (manual.length !== 0 && manual.length !== 3) throw sourceError('invalid-request', 'Supply the full reviewed selection or load it from Chat.');
  }
  if (params.expectedRevisions !== undefined) {
    const seen = new Set();
    for (const item of params.expectedRevisions) {
      if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some((key) => !['source', 'id', 'revision'].includes(key)) ||
        !['topic', 'reference'].includes(item.source) || typeof item.id !== 'string' || !item.id.trim() ||
        !Object.hasOwn(item, 'revision') || !(item.source === 'topic' ? Number.isInteger(item.revision) && item.revision >= 0 : typeof item.revision === 'string' && item.revision.trim())) {
        throw sourceError('invalid-request', 'expectedRevisions requires closed exact source identities and revisions.');
      }
      const identity = `${item.source}:${item.id}`;
      if (seen.has(identity)) throw sourceError('invalid-request', 'expectedRevisions contains a duplicate source identity.');
      seen.add(identity);
    }
  }
  if (method === 'command-center.v1.sessions.create' && params.authoritativeSession === undefined && !Number.isInteger(params.expectedRevision)) throw sourceError('invalid-request', 'Native Conversation creation requires the original Topic revision.');
  const requiresPath = method.startsWith('command-center.v1.notes.') && !method.endsWith('.browse') && !NOTE_PROPOSAL_METHODS.includes(method);
  if (requiresPath && !(typeof params.path === 'string' || typeof params.notePath === 'string' || typeof params.sourcePath === 'string')) throw sourceError('invalid-request', 'Bridge Note request requires a path.');
  if (['notes.create', 'notes.edit'].some((suffix) => method.endsWith(suffix)) && !(typeof params.text === 'string' || typeof params.content === 'string')) throw sourceError('invalid-request', 'Bridge Note request requires Markdown text.');
  if (method.endsWith('notes.rename') && !(typeof params.newPath === 'string' || typeof params.destinationPath === 'string')) throw sourceError('invalid-request', 'Bridge rename requires a destination path.');
  if (method.endsWith('notes.move') && !(typeof params.newPath === 'string' || typeof params.destinationPath === 'string')) throw sourceError('invalid-request', 'Bridge move requires a destination path.');
  if (method.includes('.sessions.') && !Object.hasOwn(CONVERSATION_RECOVERY_METHODS, method) && !method.endsWith('.create') && !method.endsWith('.browse') && !method.endsWith('.topic-context') && !method.endsWith('.group-preview') && !method.endsWith('.assign-topic') && !(typeof params.referenceId === 'string' || typeof params.sessionReferenceId === 'string')) throw sourceError('invalid-request', 'Bridge Session request requires an exact Source Reference.');
  if (method.endsWith('.metadata.read') && params.referenceId !== undefined && typeof params.topicId !== 'string') throw sourceError('invalid-request', 'Bridge metadata Source Reference reads require topicId ownership.');
  if ((method.includes('.reminders.') && !method.endsWith('.list') && !method.endsWith('.create')) || (method.includes('.schedules.') && !method.endsWith('.list') && !method.endsWith('.create'))) {
    if (!(typeof params.referenceId === 'string' || typeof params.scheduleReferenceId === 'string')) throw sourceError('invalid-request', 'Bridge scheduler request requires an exact Source Reference.');
  }
  if (params.enabled !== undefined && typeof params.enabled !== 'boolean') throw sourceError('invalid-request', 'enabled must be a boolean.');
  for (const key of ['patch', 'declaration', 'input', 'value']) if (params[key] !== undefined && (!params[key] || typeof params[key] !== 'object' || Array.isArray(params[key]))) throw sourceError('invalid-request', `${key} must be an object.`);
  if (params.authoritativeSession !== undefined) {
    const session = params.authoritativeSession;
    if (!session || typeof session !== 'object' || Array.isArray(session)) throw sourceError('invalid-request', 'authoritativeSession must be an object.');
    const allowed = ['key', 'sessionId', 'revision', 'idempotencyKey', 'label'];
    for (const key of Object.keys(session)) if (!allowed.includes(key)) throw sourceError('invalid-request', `Unsupported authoritativeSession field: ${key}`);
    for (const key of allowed) if (typeof session[key] !== 'string' || session[key].trim() === '') throw sourceError('invalid-request', `authoritativeSession.${key} must be a non-blank string.`);
    if (session.idempotencyKey !== params.logicalOperationId) throw sourceError('invalid-request', 'The authoritative Session idempotency key must match logicalOperationId.');
    const expectedLabel = method.endsWith('topics.create') ? params.name : params.label;
    if (session.label !== expectedLabel) throw sourceError('invalid-request', 'The authoritative Session label must match the requested label.');
  }
  if (method.endsWith('topics.create') && !isCanonicalUuid(params.topicId)) throw sourceError('invalid-request', 'Topic creation requires a canonical topicId.');
  if (method.endsWith('.schedules.create')) validateScheduleDeclaration(params.declaration);
  if (method.endsWith('.schedules.update')) validateScheduleUpdatePatch(params.patch);
  if (method.endsWith('.analysis.run') && Object.keys(params.input).length !== 0) throw sourceError('invalid-request', 'Topic Analysis input does not support caller-defined fields.');
  if (method.endsWith('.attention.act') && ['approval.approve', 'approval.reject'].includes(params.actionId) && (typeof params.approvalId !== 'string' || params.approvalId.trim() === '')) throw sourceError('invalid-request', 'Approval decisions require the exact approvalId.');
  if (method.endsWith('.open-loops.decide') && (params.decision === 'defer') !== (params.reviewAt !== undefined)) throw sourceError('invalid-request', 'Only a deferred open loop requires reviewAt.');
  if (method.endsWith('.open-loops.decide')) {
    const dateOnly = params.dueDate !== undefined || params.dueTimeZone !== undefined;
    if ((params.dueDate === undefined) !== (params.dueTimeZone === undefined) || params.dueAt !== undefined && dateOnly) throw sourceError('invalid-request', 'Corrected timing must be one instant or one calendar date with timezone.');
    const correctedTiming = params.dueAt !== undefined || dateOnly;
    if (correctedTiming && !['correct-date', 'confirm'].includes(params.decision) || params.decision === 'correct-date' && !correctedTiming) throw sourceError('invalid-request', 'corrected timing is required for correct-date and optional while confirming a suggestion.');
    if ((params.amount === undefined) !== (params.currency === undefined) || params.amount !== undefined && params.decision !== 'confirm') throw sourceError('invalid-request', 'Corrected amount and currency are only accepted together while confirming a suggestion.');
  }
  if (method.endsWith('.open-loops.payment-status') && ((params.paidAmount === undefined) !== (params.currency === undefined))) throw sourceError('invalid-request', 'paidAmount and currency must be provided together.');
  if (method.endsWith('.open-loops.interpret-clarification')) {
    const decision = params.decision !== undefined;
    const payment = params.paymentState !== undefined;
    if (params.outcome === 'clear' && decision === payment || params.outcome === 'ambiguous' && (decision || payment)) throw sourceError('invalid-request', 'Interpretation requires exactly one clear decision or payment status, or an ambiguous result without either.');
    if ((params.paidAmount === undefined) !== (params.currency === undefined) || params.paidAmount !== undefined && !payment) throw sourceError('invalid-request', 'Interpreted payment amount and currency must accompany a payment status.');
    const dateOnly = params.dueDate !== undefined || params.dueTimeZone !== undefined;
    if ((params.dueDate === undefined) !== (params.dueTimeZone === undefined) || params.dueAt !== undefined && dateOnly) throw sourceError('invalid-request', 'Interpreted timing must be one instant or one calendar date with timezone.');
  }
  if (method.endsWith('.open-loops.capture')) {
    const deadline = ['dueAt', 'dueDate', 'dueTimeZone'].find(key => params[key] !== undefined);
    if (deadline && (params.captureKind !== 'task' || !['sms', 'messenger'].includes(params.channel) ||
        !/^[0-9a-f]{64}$/u.test(params.sharedDigest))) throw sourceError('invalid-request', `Unsupported bridge request field: ${deadline}`);
    try { selectedMessageDeadline(params); }
    catch (error) { throw sourceError('invalid-request', error.message); }
  }
  if (method.endsWith('.open-loops.organize')) {
    if ((params.action === 'plan') !== (params.plannedAt !== undefined)) throw sourceError('invalid-request', 'Only plan requires plannedAt.');
    if ((params.action === 'review-later') !== (params.reviewAt !== undefined)) throw sourceError('invalid-request', 'Only review-later requires reviewAt.');
    if ((params.action === 'set-priority') !== (params.importance !== undefined)) throw sourceError('invalid-request', 'Only set-priority requires importance.');
  }
  if (method.endsWith('.routines.decide') && (params.action === 'defer') !== (params.until !== undefined)) throw sourceError('invalid-request', 'Only a deferred routine occurrence requires until.');
  const requiresOperationId = mutation && method !== 'command-center.v1.documents.attachment.action' || method === 'command-center.v1.intake-resume.reconcile';
  if (requiresOperationId && !isCanonicalUuid(params.logicalOperationId)) throw sourceError('invalid-request', 'Mutations require a canonical logicalOperationId.');
  return contract;
}

function matchesType(value, expected) {
  const choices = Array.isArray(expected) ? expected : [expected];
  return choices.some((type) => type === 'null' ? value === null
    : type === 'array' ? Array.isArray(value)
    : type === 'integer' ? Number.isInteger(value)
    : type === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value)
    : typeof value === type);
}

function sanitize(value, schema, field) {
  if (schema.const !== undefined && value !== schema.const) throw sourceError('source-recovery', `${field} returned an unsupported contract version.`);
  if (schema.type !== undefined && !matchesType(value, schema.type)) throw sourceError('source-recovery', `${field} returned an invalid result type.`);
  if (schema.type === 'array' && schema.items) return value.map((item, index) => sanitize(item, schema.items, `${field}[${index}]`));
  if (value !== null && (schema.type === 'object' || schema.type?.includes('object')) && schema.properties) {
    const result = {};
    for (const [key, child] of Object.entries(schema.properties)) if (value[key] !== undefined) result[key] = sanitize(value[key], child, `${field}.${key}`);
    for (const key of schema.required ?? []) if (result[key] === undefined) throw sourceError('source-recovery', `${field} omitted required result field ${key}.`);
    return result;
  }
  return value;
}

function copyClosed(value, keys, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw sourceError('source-recovery', `${field} returned an invalid object.`);
  return Object.fromEntries(keys.filter((key) => value[key] !== undefined).map((key) => [key, value[key]]));
}

function sanitizeSourceReference(value) {
  return copyClosed(value, ['version', 'referenceId', 'topicId', 'sourceSystem', 'sourceKind', 'externalSourceId', 'observedRevision', 'createdAt', 'updatedAt'], 'Source Reference');
}

function sanitizeTopicSourceReference(value) {
  return copyClosed(value, ['version', 'referenceId', 'topicId', 'sourceSystem', 'sourceKind', 'observedRevision', 'createdAt', 'updatedAt'], 'Topic Source Reference');
}

function sanitizeTopicLocator(value) {
  return copyClosed(value, ['referenceId', 'locatorVersion', 'ownership', 'observedRevision', 'createdAt', 'updatedAt'], 'Topic Source locator');
}

function sanitizeSchedule(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const keys = value.kind === 'at' ? ['kind', 'at'] : value.kind === 'every' ? ['kind', 'everyMs', 'anchorMs'] : value.kind === 'cron' ? ['kind', 'expr', 'tz', 'staggerMs'] : ['kind'];
  return copyClosed(value, keys, 'Schedule');
}

function sanitizePayload(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const keys = value.kind === 'systemEvent' ? ['kind', 'text'] : value.kind === 'agentTurn' ? ['kind', 'message', 'model', 'thinking'] : ['kind'];
  return copyClosed(value, keys, 'Schedule payload');
}

function sanitizeJob(value) {
  const result = copyClosed(value, ['id', 'declarationKey', 'displayName', 'owner', 'agentId', 'name', 'description', 'enabled', 'deleteAfterRun', 'createdAtMs', 'updatedAtMs', 'configRevision', 'schedule', 'payload', 'nextRunAtMs', 'lastRunAtMs', 'lastRunStatus', 'lastDelivered', 'lastDeliveryStatus'], 'Scheduler job');
  if (result.schedule !== undefined) result.schedule = sanitizeSchedule(result.schedule);
  if (result.payload !== undefined) result.payload = sanitizePayload(result.payload);
  return result;
}

function sanitizeNote(value) {
  const result = copyClosed(value, ['schemaVersion', 'path', 'text', 'revision', 'displayTitle', 'modifiedAt', 'sourceKind', 'sourceReference'], 'Note');
  if (result.sourceReference !== undefined) result.sourceReference = sanitizeSourceReference(result.sourceReference);
  return result;
}

function sanitizeRecovery(value) {
  const result = copyClosed(value, ['recoveryId', 'topicId', 'referenceId', 'sourceKind', 'state', 'diagnostics', 'expectedRevision', 'createdAt', 'updatedAt'], 'Source Recovery');
  if (Array.isArray(result.diagnostics)) result.diagnostics = result.diagnostics.map((diagnostic) => ({
    topicId: result.topicId,
    referenceId: result.referenceId,
    sourceKind: result.sourceKind,
    expectedIdentity: result.sourceKind === 'note_folder' ? 'exact Note Folder identity' : 'exact Primary Session identity',
    check: String(diagnostic?.check ?? 'exact-identity').slice(0, 80),
    status: result.state === 'required' ? 'recovery-required' : 'verified',
    retryable: result.state === 'required'
  }));
  return result;
}

function sanitizeTopic(value, includeSyncStatus = false) {
  const result = copyClosed(value, ['topicId', 'name', 'revision', 'paraCategory', 'lifecycle', 'health', 'usable', 'noteFolderReferenceId', 'provisioningOperationId', 'recovery', 'sourceReferences', 'locators', 'activatedAt', 'createdAt', 'updatedAt'], 'Topic');
  if (Array.isArray(result.recovery)) result.recovery = result.recovery.map(sanitizeRecovery);
  if (Array.isArray(result.sourceReferences)) result.sourceReferences = result.sourceReferences.map(sanitizeTopicSourceReference);
  if (Array.isArray(result.locators)) result.locators = result.locators.map(sanitizeTopicLocator);
  if (includeSyncStatus) {
    const syncStatus = validateFilesSyncStatus(value.filesSyncStatus, { allowUnknown: true });
    if (syncStatus) result.filesSyncStatus = syncStatus;
  }
  return result;
}

const publicParaCategories = new Set(['project', 'area', 'resource', 'archive']);

function sanitizePreviewChange(change = {}) {
  if (change.aspect === 'note-folder-location') return { aspect: change.aspect, ...(change.managed === undefined ? {} : { managed: change.managed }), fromConvention: 'current-managed', toConvention: 'target-conventional' };
  if (change.aspect === 'category' && publicParaCategories.has(change.from) && publicParaCategories.has(change.to)) return copyClosed(change, ['aspect', 'from', 'to', 'managed'], 'Structural Change change');
  return copyClosed(change, ['aspect', 'managed'], 'Structural Change change');
}

function sanitizePreview(value) {
  const result = copyClosed(value, ['kind', 'topicId', 'structuralChangeId', 'from', 'to', 'expectedRevisions', 'changes', 'commitments', 'policy', 'digest'], 'Structural Change preview');
  if (!publicParaCategories.has(result.from)) delete result.from;
  if (!publicParaCategories.has(result.to)) delete result.to;
  if (Array.isArray(result.expectedRevisions)) result.expectedRevisions = result.expectedRevisions.map((revision) => copyClosed(revision, ['source', 'id', 'revision'], 'Expected revision'));
  if (Array.isArray(result.changes)) result.changes = result.changes.map(sanitizePreviewChange);
  if (Array.isArray(result.commitments)) result.commitments = result.commitments.map((commitment) => copyClosed(commitment, ['referenceId', 'revision', 'kind', 'enabled', 'disposition'], 'Archive commitment'));
  return result;
}

function sanitizeGroups(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw sourceError('source-recovery', 'Topic groups returned an invalid object.');
  return Object.fromEntries(['project', 'area', 'resource'].map((category) => [category, Array.isArray(value[category]) ? value[category].map(sanitizeTopic) : []]));
}

function sanitizeMutationValue(method, value) {
  if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) return value;
  const allowed = ['schemaVersion', 'status', 'logicalOperationId', 'key', 'sessionKey', 'sessionId', 'runId', 'referenceId', 'replacementReferenceId', 'topicId', 'isPrimary', 'updatedAt', 'observedRevision', 'attentionId', 'actionId', 'analysisId', 'paraCategory', 'lifecycle', 'createdAt', 'displayLabel', 'sortOrder', 'collapsed', 'aspect', 'state', 'policyId', 'version', 'digest', 'proposalId', 'revision', 'name', 'usable', 'topic', 'recovery', 'sourceReferences', 'locators', 'result', 'note', 'sourceReference', 'job'];
  const result = copyClosed(value, allowed, `${method} mutation result`);
  if (result.topic && typeof result.topic === 'object') result.topic = sanitizeTopic(result.topic);
  if (Array.isArray(result.recovery)) result.recovery = result.recovery.map(sanitizeRecovery);
  if (Array.isArray(result.sourceReferences)) result.sourceReferences = result.sourceReferences.map(method.includes('.topics.') ? sanitizeTopicSourceReference : sanitizeSourceReference);
  if (Array.isArray(result.locators)) result.locators = result.locators.map(method.includes('.topics.') ? sanitizeTopicLocator : (locator) => copyClosed(locator, ['referenceId', 'locatorVersion', 'locator', 'ownership', 'observedRevision', 'createdAt', 'updatedAt'], 'Source locator'));
  if (result.note !== undefined) result.note = sanitizeNote(result.note);
  if (result.sourceReference !== undefined) result.sourceReference = method.includes('.topics.') ? sanitizeTopicSourceReference(result.sourceReference) : sanitizeSourceReference(result.sourceReference);
  if (result.job !== undefined) result.job = sanitizeJob(result.job);
  return result;
}

function sanitizeAttentionEpisode(value) {
  const result = copyClosed(value, ['episodeId', 'generation', 'sourceCapabilityId', 'stableSubjectId', 'attentionReason', 'state', 'severity', 'attentionSince', 'occurredAt', 'terminalAt', 'snoozedUntil', 'revision', 'sourceRevision', 'topicId', 'sourceReferenceId', 'diagnosis', 'evidenceFacts', 'updatedAt', 'createdAt', 'sourceKind', 'due', 'actions', 'eligibleSnoozeChoices', 'notificationEligible'], 'Attention episode');
  if (result.diagnosis !== undefined) result.diagnosis = copyClosed(result.diagnosis, ['reason'], 'Attention diagnosis');
  if (result.evidenceFacts !== undefined) result.evidenceFacts = copyClosed(result.evidenceFacts, ['facts', 'due', 'dueAt', 'reminderDue', 'actionOutcome'], 'Attention evidence');
  if (result.actions !== undefined) result.actions = result.actions.slice(0, 3).map((action) => copyClosed(action, ['actionId', 'label', 'kind', 'target', 'parameterSchema', 'sideEffects', 'approvalMode', 'idempotency'], 'Attention action'));
  return result;
}

const activityKeys = ['activityId', 'episodeId', 'logicalOperationId', 'attemptId', 'topicId', 'sourceReferenceId', 'actorMode', 'actionId', 'operationKind', 'outcome', 'verificationRevision', 'occurredAt'];

function sanitizeAttentionValue(method, value) {
  if (method.endsWith('attention.act')) {
    const result = copyClosed(value, ['schemaVersion', 'status', 'episode', 'attempt', 'activity', 'navigation', 'approval'], 'Attention action result');
    if (result.episode != null) result.episode = sanitizeAttentionEpisode(result.episode);
    if (result.attempt != null) result.attempt = copyClosed(result.attempt, ['attemptId', 'episodeId', 'logicalOperationId', 'actionId', 'expectedEpisodeRevision', 'expectedSourceRevision', 'retryCount', 'state', 'outcome', 'verificationRevision', 'createdAt', 'updatedAt'], 'Attention attempt');
    if (result.activity != null) result.activity = copyClosed(result.activity, activityKeys, 'Activity record');
    return result;
  }
  if (method.endsWith('attention.get')) return { ...copyClosed(value, ['schemaVersion', 'revision', 'episode'], 'Attention get result'), episode: value.episode === null ? null : sanitizeAttentionEpisode(value.episode) };
  if (method.endsWith('attention.list')) return { ...copyClosed(value, ['schemaVersion', 'revision', 'buckets', 'episodes', 'inProgress'], 'Attention list result'), buckets: value.buckets.map((bucket) => bucket.map(sanitizeAttentionEpisode)), episodes: value.episodes.map(sanitizeAttentionEpisode), inProgress: (value.inProgress ?? []).map(sanitizeAttentionEpisode) };
  if (method.endsWith('activity.get')) return { ...copyClosed(value, ['schemaVersion', 'record'], 'Activity get result'), record: value.record === null ? null : copyClosed(value.record, activityKeys, 'Activity record') };
  if (method.endsWith('activity.list')) return { ...copyClosed(value, ['schemaVersion', 'records', 'nextOffset', 'hasMore'], 'Activity list result'), records: value.records.map((record) => copyClosed(record, activityKeys, 'Activity record')) };
  return value;
}

export function sanitizeBridgeResult(method, result) {
  const contract = BRIDGE_CONTRACTS[method];
  if (!contract) throw sourceError('invalid-request', 'Unsupported Command Center bridge method.');
  const resultSchema = contract.resultSchema.properties.result;
  const sanitized = sanitize(result, resultSchema, 'Bridge result');
  if (method.startsWith('command-center.v1.intake-resume.')) {
    const applied = sanitized.status === 'applied' && sanitized.topicId && sanitized.loopId && sanitized.outcomeId && sanitized.reason === undefined;
    const unknown = method.endsWith('.reconcile') && sanitized.status === 'unknown' && Object.keys(sanitized).length === 2;
    const rejected = method.endsWith('.apply') && sanitized.status === 'not-applied' && Object.keys(sanitized).length === 3
      && resultSchema.properties.reason.enum.includes(sanitized.reason);
    if (!applied && !unknown && !rejected) throw sourceError('source-recovery', 'The Intake assignment result is unavailable.');
  }
  if (sanitized?.topic !== undefined) sanitized.topic = sanitizeTopic(sanitized.topic, method === 'command-center.v1.topics.get');
  if (sanitized?.activeGroups !== undefined) sanitized.activeGroups = sanitizeGroups(sanitized.activeGroups);
  for (const key of ['provisioning', 'archived', 'retired']) if (Array.isArray(sanitized?.[key])) sanitized[key] = sanitized[key].map(sanitizeTopic);
  if (Array.isArray(sanitized?.recovery)) sanitized.recovery = sanitized.recovery.map(sanitizeTopic);
  if (sanitized?.preview !== undefined) sanitized.preview = sanitizePreview(sanitized.preview);
  if (sanitized?.recovery !== undefined && !Array.isArray(sanitized.recovery)) sanitized.recovery = sanitizeRecovery(sanitized.recovery);
  if (sanitized?.sourceReference !== undefined) sanitized.sourceReference = sanitizeSourceReference(sanitized.sourceReference);
  if (method === 'command-center.v1.notes.browse' && Array.isArray(sanitized?.notes)) sanitized.notes = sanitized.notes.map(sanitizeNote);
  if (sanitized?.note !== undefined) sanitized.note = sanitizeNote(sanitized.note);
  if (sanitized?.job !== undefined) sanitized.job = sanitizeJob(sanitized.job);
  if (sanitized?.value !== undefined) sanitized.value = sanitizeMutationValue(method, sanitized.value);
  if (method.includes('.attention.') || method.includes('.activity.')) return sanitizeAttentionValue(method, sanitized);
  if (Array.isArray(sanitized)) return sanitized.map((item) => ({ ...item, ...(item.sourceReference === undefined ? {} : { sourceReference: sanitizeSourceReference(item.sourceReference) }), ...(item.job === undefined ? {} : { job: sanitizeJob(item.job) }) }));
  return sanitized;
}
