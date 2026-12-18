import { SourceServiceError } from './sources/errors.mjs';

// ADR 0004: a build-owned policy, never a caller/configuration opt-in.
export const FIRST_LIVE_FEATURES = Object.freeze({
  topics: true, noteRead: true, conversations: true, topicDocuments: true,
  noteWrite: false, poolLogWrite: true, topicProvisioning: false, structuralChanges: false,
  search: true, topicNoteRecall: true, dashboard: true, scheduler: true, analysis: true,
  indexedSearch: false, analysisAutomation: false,
  notifications: false, noteMaintenance: false, acceptedChatCapture: true, noteProposals: true,
  billActions: true, conversationPlans: true, insuranceCollectionStaging: false, liveSupplierOutbound: false
});

// The ownership catalogue deliberately retains deferred tools so their domain
// rules and regression inventory cannot disappear. The sealed first-release
// manifest exposes neither tool; this mapping is the explicit audit bridge
// between those two facts.
export const FIRST_LIVE_DEFERRED_NATIVE_TOOLS = Object.freeze({
  command_center_update_working_note: 'noteMaintenance'
});

export const FIRST_LIVE_COMMANDS = Object.freeze({
  bridge: Object.freeze([
    'command-center.v1.documents.attachment.action',
    'command-center.v1.conversation-plans.messages', 'command-center.v1.conversation-plans.track',
    'command-center.v1.conversation-plans.reconcile', 'command-center.v1.conversation-plans.list',
    'command-center.v1.bill-actions.list', 'command-center.v1.bill-actions.read',
    'command-center.v1.bill-actions.admit', 'command-center.v1.bill-actions.handle',
    'command-center.v1.bill-actions.defer', 'command-center.v1.bill-actions.reconcile',
    'command-center.v1.histories.list', 'command-center.v1.histories.read', 'command-center.v1.histories.attachment-read',
    'command-center.v1.sources.status', 'command-center.v1.migration.status',
    'command-center.v1.migration.review-failures', 'command-center.v1.topics.list',
    'command-center.v1.topics.get', 'command-center.v1.topics.recovery.status',
    'command-center.v1.topics.recovery.verify',
    ...(FIRST_LIVE_FEATURES.search ? ['command-center.v1.search.query'] : []),
    ...(FIRST_LIVE_FEATURES.analysis ? ['command-center.v1.analysis.read', 'command-center.v1.analysis.run'] : []),
    'command-center.v1.notes.browse', 'command-center.v1.notes.read',
    'command-center.v1.sessions.creation.inspect', 'command-center.v1.sessions.creation.reconcile', 'command-center.v1.sessions.creation.acknowledge',
    'command-center.v1.sessions.browse', 'command-center.v1.sessions.navigate', 'command-center.v1.sessions.create',
    'command-center.v1.sessions.resolve-native', 'command-center.v1.sessions.topic-context',
    'command-center.v1.sessions.group-preview', 'command-center.v1.sessions.group',
    'command-center.v1.sessions.assign-topic', 'command-center.v1.sessions.reopen', 'command-center.v1.topics.replace-primary-session',
    'command-center.v1.reminders.list', 'command-center.v1.reminders.create',
    'command-center.v1.reminders.snooze', 'command-center.v1.reminders.complete',
    'command-center.v1.schedules.list', 'command-center.v1.schedules.get',
    'command-center.v1.schedules.create', 'command-center.v1.schedules.update',
    'command-center.v1.schedules.set-enabled', 'command-center.v1.schedules.run',
    'command-center.v1.attention.list', 'command-center.v1.attention.get',
    'command-center.v1.attention.act', 'command-center.v1.attention.plan-preview', 'command-center.v1.attention.plan-confirm', 'command-center.v1.attention.plan-reminders-stop', 'command-center.v1.attention.plan-reminder-status', 'command-center.v1.activity.list',
    'command-center.v1.attention.plan-outcome-draft', 'command-center.v1.attention.plan-outcome', 'command-center.v1.attention.plan-reminder-reschedule',
    'command-center.v1.attention.plan-reminder-skip',
    'command-center.v1.attention.plan-outcome-note-recovery',
    'command-center.v1.attention.plan-reminder-repair',
    'command-center.v1.attention.organization-preview', 'command-center.v1.attention.organization-confirm',
    'command-center.v1.activity.get', 'command-center.v1.dashboard.get',
    'command-center.v1.intake-resume.apply', 'command-center.v1.intake-resume.reconcile',
    'command-center.v1.intake-review.list', 'command-center.v1.intake-review.get',
    'command-center.v1.open-loops.list', 'command-center.v1.open-loops.get', 'command-center.v1.open-loops.capture',
    'command-center.v1.mailbox.bindings', 'command-center.v1.mailbox.list', 'command-center.v1.mailbox.review', 'command-center.v1.mailbox.record',
    'command-center.v1.supplier-outbound.inspect', 'command-center.v1.supplier-outbound.review', 'command-center.v1.supplier-outbound.act', 'command-center.v1.supplier-outbound.purchases',
    'command-center.v1.research.equipment-links', 'command-center.v1.research.equipment-link-save',
    'command-center.v1.finance-plan.get', 'command-center.v1.finance-plan.bills', 'command-center.v1.finance-plan.save',
    'command-center.v1.finance-plan.statement-selections', 'command-center.v1.finance-plan.statement-selections-save',
    'command-center.v1.finance-plan.shopping-plans', 'command-center.v1.finance-plan.shopping-plan-save',
    'command-center.v1.finance-plan.savings-watch', 'command-center.v1.finance-plan.savings-watch-save',
    'command-center.v1.finance-plan.retailer-schedule-preview',
    'command-center.v1.finance-plan.insurance-schedule-preview',
    ...(FIRST_LIVE_FEATURES.insuranceCollectionStaging
      ? ['command-center.v1.finance-plan.insurance-schedule-stage', 'command-center.v1.finance-plan.insurance-schedule-status'] : []),
    'command-center.v1.finance-plan.savings-reminder', 'command-center.v1.finance-plan.savings-reminder-save',
    'command-center.v1.finance-plan.subscription-reviews', 'command-center.v1.finance-plan.subscription-save', 'command-center.v1.finance-plan.subscription-observe',
    'command-center.v1.open-loops.intake-selected', 'command-center.v1.open-loops.decide', 'command-center.v1.open-loops.clarify', 'command-center.v1.open-loops.interpret-clarification', 'command-center.v1.open-loops.resume-follow-up',
    'command-center.v1.open-loops.payment-status',
    'command-center.v1.open-loops.organize',
    'command-center.v1.open-loops.renovation-requirement',
    'command-center.v1.open-loops.renovation-purchase',
    'command-center.v1.open-loops.renovation-purchase-correction',
    'command-center.v1.open-loops.renovation-replacement',
    'command-center.v1.open-loops.renovation-fulfilment',
    'command-center.v1.open-loops.renovation-stage',
    'command-center.v1.open-loops.renovation-stage-prerequisites',
    'command-center.v1.open-loops.renovation-decision-conflict',
    'command-center.v1.open-loops.renovation-decision-revise',
    'command-center.v1.briefings.set-read', 'command-center.v1.routines.decide',
    ...(FIRST_LIVE_FEATURES.poolLogWrite ? ['command-center.v1.pool-log.edit', 'command-center.v1.pool-log.edit.reconcile', 'command-center.v1.pool-log.restock'] : [])
  ]),
  topicAction: Object.freeze(['documents.attachments.list', 'documents.attachment.review', 'documents.attachment.prepare', 'documents.attachment.file', 'documents.attachment.check', 'documents.attachment.reopen', 'conversations.create', 'conversations.creation.inspect', 'conversations.creation.reconcile', 'conversations.creation.acknowledge', ...(FIRST_LIVE_FEATURES.poolLogWrite ? ['notes.pool-log.edit', 'notes.pool-log.edit.reconcile'] : [])])
});

export function assertFirstLiveCommand(surface, command, { nativePlanAdmission = false } = {}) {
  if (surface === 'bridge' && !FIRST_LIVE_FEATURES.billActions && command.startsWith('command-center.v1.bill-actions.')) {
    throw new SourceServiceError('capability-unavailable', 'Guarded bill actions require Workboard commit-time source authorization.', { retryable: false });
  }
  if (surface === 'bridge' && command === 'command-center.v1.conversation-plans.track' && !nativePlanAdmission) {
    throw new SourceServiceError('capability-unavailable', 'Track this plan requires native authenticated transcript source admission.', { retryable: false });
  }
  if (surface === 'bridge' && FIRST_LIVE_FEATURES.acceptedChatCapture &&
      ['command-center.v1.chat-capture.accept', 'command-center.v1.chat-capture.load', 'command-center.v1.chat-capture.replay'].includes(command)) return;
  if (surface === 'bridge' && FIRST_LIVE_FEATURES.noteProposals && ['prepare', 'context', 'publish', 'inspect', 'discard'].some(action => command === `command-center.v1.notes.proposals.${action}`)) return;
  if (!Object.hasOwn(FIRST_LIVE_COMMANDS, surface) || !FIRST_LIVE_COMMANDS[surface].includes(command)) {
    throw new SourceServiceError('feature-unavailable', 'This feature is not available in the first live release.', { retryable: false });
  }
}

export function assertFirstLiveTopicAction(body) {
  assertFirstLiveCommand('topicAction', body?.action);
  if (Object.hasOwn(body, 'authoritativeSession')) {
    throw new SourceServiceError('invalid-request', 'Conversation creation must use the authenticated native host, not a caller-supplied Session result.');
  }
}
