import { protectTopicMains } from './sources/conversation-protection.mjs';
import { verifyResearchEquipmentSource } from './open-loops/research-equipment-evidence.mjs';
import { findSelectedFinanceStatement, readSelectedFinanceStatement } from './native-ui/finance-knowledge-source.mjs';
import { createTopicKnowledgeReader } from './native-ui/topic-knowledge.mjs';
import { verifySubscriptionChargeEvidence } from './open-loops/finance-subscription-evidence.mjs';
import { verifyRetailerCollection } from './open-loops/retailer-collection-evidence.mjs';
import { previewInsuranceSchedule } from './open-loops/insurance-schedule-preview.mjs';
import { readStagedInsuranceSchedule, submitInsuranceSchedule } from './open-loops/insurance-schedule-stage.mjs';
import { assertLogicalOperationId } from './sources/operation-journal.mjs';
import { createHash } from 'node:crypto';
import { createCurrentTopicSearchProvider, topicSearchAvailable } from './search/current.mjs';
import { createManualTopicAnalysisProvider } from './topics/analysis-provider.mjs';
import { createTopicSearchService } from './search/service.mjs';
import { createCurrentTopicNoteRecallPolicy } from './search/context.mjs';
import { extractSelectedDocumentText } from './open-loops/selected-document-text.mjs';
import { createAttentionService } from './attention/service.mjs';
import { createDashboardService } from './dashboard/service.mjs';
import { CommandCenterMetadataError, openCommandCenterMetadataService } from './metadata/service.mjs';
import { createLegacyDiscordMigrationService } from './migration/service.mjs';
import { createPreservedHistoryReader } from './migration/preserved-history-read.mjs';
import { createAuthoritativeSourceService, readPublishedSessionRows } from './sources/service.mjs';
import { createTopicService } from './topics/service.mjs';
import { inspectTopicDiscoverability } from './topics/discoverability.mjs';
import { assertNoUnexpectedKeys, SourceServiceError } from './sources/errors.mjs';
import { withNoteFilesystemOwner } from './sources/note-filesystem-owner.mjs';
import { prepareSupportingNoteAnnotation } from './open-loops/supporting-note-annotation.mjs';
import { FIRST_LIVE_FEATURES } from './release-scope.mjs';
import { createOpenLoopReminderCoordinator, openLoopReminderOperationId } from './open-loops/reminder-coordinator.mjs';
import { createReminderServiceCronTransport } from './open-loops/service-cron-transport.mjs';
import { refreshStartupReminderAttention } from './open-loops/startup-reminder-attention.mjs';
import { sharedMessageSource, validateSelection } from './native-ui/shared-selection.mjs';
import { createCommitmentCaptureService } from './open-loops/commitment-capture.mjs';
import { applyAttentionPlanReminders, attentionPlanCardConversation, isAttentionPlanCard, readAttentionPlanReminderStatus, readAttentionPlanSeries, repairAttentionPlanReminder, rescheduleAttentionPlanReminder, skipAttentionPlanReminder, stopAttentionPlanReminders } from './open-loops/attention-plan-reminders.mjs';
import { withAttentionPlanNotes } from './open-loops/attention-plan-notes.mjs';
import { previewAttentionPlan } from './attention/plan-preview-tool.mjs';
import { attentionPlanReminderUnavailable } from './attention/plan-draft-contract.mjs';
import { readAttentionNotificationProposal, readAttentionOrganizationProposal, readAttentionOutcomeProposal, readAttentionPlanProposal } from './attention/plan-chat-proposal.mjs';
import { getAttentionOutcomeTarget, normalizeAttentionOutcome, publishAttentionPoolLog, withPreparedAttentionPoolLog } from './open-loops/attention-plan-outcome.mjs';
import { readConversationOpenLoopInventory, withAdmittedAttentionConversation } from './open-loops/conversation-inventory.mjs';
import { createAcceptedChatReplayService } from './open-loops/accepted-chat-replay.mjs';
import { createEmailIntakeResumeOwner } from './open-loops/intake-resume.mjs';
import { loadIntakeSourceAccount } from './open-loops/intake-accounting.mjs';
import { createIntakeReviewService } from './open-loops/intake-review.mjs';
import { clarificationInterpretationOperationId, loadPendingClarificationContext } from './open-loops/clarification-context.mjs';
import { createClarificationWorker } from './open-loops/clarification-worker.mjs';
import { clarificationInterpretationStatus } from './open-loops/clarification-status.mjs';
import { createCapacityReviewService } from './open-loops/capacity-review.mjs';
import { createDailyWorkspaceService } from './daily-workspace/service.mjs';
import { createSupplierOutbound, reviewSupplierOutbound } from './open-loops/supplier-outbound.mjs';
import { createGraphMailboxReader } from './open-loops/graph-mailbox-reader.mjs';
import { createGraphSupplierProvider, outlookMailboxGrantRevision } from './open-loops/graph-supplier-provider.mjs';
import { createTopicMailbox } from './open-loops/topic-mailbox.mjs';
import { scopedMailboxReaderIdentity } from './open-loops/email-reader-locator.mjs';
import { savingsReviewReminder } from './open-loops/savings-review-reminder.mjs';
import { createBillActionAdapter } from './open-loops/bill-actions.mjs';
import { createConversationPlanOwner } from './conversation-plans/owner.mjs';
import { createConversationPlanSource } from './conversation-plans/source.mjs';
import { readPlanHumanRequests, verifyPlanHumanRequest } from './conversation-plans/human-requests.mjs';
import { createPlanRequestEpisodeOwner } from './conversation-plans/request-episodes.mjs';
import { createNativePlanTranscriptAdapter, nativePlanSourceSelection } from './conversation-plans/native-source.mjs';
import { createNativePlanGatewayAdapter } from './conversation-plans/native-gateway.mjs';
import { readBillActionEvidence } from './open-loops/bill-action-source.mjs';

const activeTopicMaintenanceOwners = Symbol.for('openclaw.command-center.active-topic-maintenance-owners.v1');

function publishTopicMaintenanceOwners(owners) {
  globalThis[activeTopicMaintenanceOwners] = owners;
  return () => { if (globalThis[activeTopicMaintenanceOwners] === owners) delete globalThis[activeTopicMaintenanceOwners]; };
}

function readTopicMaintenanceOwners() {
  return globalThis[activeTopicMaintenanceOwners];
}

function unavailable(feature) {
  const reason = FIRST_LIVE_FEATURES[feature] === false
    ? 'is deferred from the first live release'
    : 'is not available in this service activation';
  throw new SourceServiceError('capability-unavailable', `Command Center ${feature} ${reason}.`);
}

const publicEvidenceFields = Object.freeze(['summary', 'payee', 'purpose', 'amount', 'currency', 'dueAt', 'dueDate', 'dueTimeZone', 'authorityId', 'invoiceId', 'accountId', 'eventKind', 'subjectKind', 'appointmentConfirmationId', 'appointmentEndsAt', 'subjectNamespace', 'subjectId', 'requirementKind', 'requirementNamespace', 'requirementId', 'purchaseNamespace', 'purchaseId', 'stageNamespace', 'stageId', 'installationRequired', 'fulfilmentKind', 'fulfilledItemIds', 'outstandingItemIds', 'expectedAt', 'note', 'replacementPurchaseId', 'replacedItemId', 'dispositionKind', 'obligationId', 'chosenOption', 'recordedChoice', 'observedChoice', 'conflictKind', 'rationale', 'assumption', 'assessment', 'material', 'decisionId', 'status', 'paymentState', 'resolvesClarificationId', 'interpretationOf', 'provenance', 'processorVersion', 'supersedesDecisionId', 'supersededByDecisionId', 'sourceReferenceId', 'sourcePath', 'sourceReferenceVersion', 'extractionStatus', 'pageCount', 'pageEvidence']);
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonical(item)]))
  : value;
const operationDigest = value => `sha256:${createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')}`;
function publicOpenLoopEvidence(observation, metadata, mailboxGrants = []) {
  let emailReader = observation.source.kind === 'email' && observation.source.system === 'command-center-capture'
    ? metadata.getEmailReaderLocator?.(observation.source.externalId, observation.facts.sourceVersion)
    : null;
  if (observation.source.kind === 'email' && observation.facts.mailboxSystem === 'microsoft-graph') {
    const quoteConfirmation = observation.source.system.startsWith('outlook-quote:');
    const matching = mailboxGrants.filter(grant => grant.topicIds.includes(observation.topicId) &&
      (quoteConfirmation ? observation.source.system === `outlook-quote:${outlookMailboxGrantRevision(grant)}` : grant.id === observation.facts.mailboxBinding));
    emailReader = matching.flatMap(grant => grant.folders.map(folder => metadata.getEmailReaderLocator(
      scopedMailboxReaderIdentity(grant.mailboxId, folder.id, observation.source), observation.source.version
    ))).filter(Boolean).sort((left, right) => right.observedAt.localeCompare(left.observedAt))[0];
  }
  return Object.freeze({
    observationId: observation.observationId,
    type: observation.type,
    sourceSystem: observation.source.system,
    sourceKind: observation.source.kind,
    sourceVersion: observation.facts.sourceVersion ?? observation.source.version,
    occurredAt: observation.occurredAt,
    observedAt: observation.observedAt,
    historicalBaseline: observation.historicalBaseline,
    ...(observation.topicId ? { topicId: observation.topicId } : {}),
    ...Object.fromEntries(publicEvidenceFields.filter(key => observation.facts[key] !== undefined).map(key => [key, observation.facts[key]])),
    ...(observation.facts.appointmentProviderVerifiedBy ? { appointmentProviderVerifiedByOperator: true } : {}),
    ...(emailReader ? { originalEmailStatus: emailReader.status, ...(emailReader.webLink ? { originalEmailUrl: emailReader.webLink } : {}) } : {}),
    ...(typeof observation.facts.sourceAvailable === 'boolean'
      ? { sourceAvailable: observation.facts.sourceAvailable }
      : observation.facts.availability === 'available'
        ? { sourceAvailable: true }
        : observation.facts.availability === 'unavailable'
          ? { sourceAvailable: false }
          : {})
  });
}

export function runtimeHostIdentity(stateDir) {
  const value = String(stateDir ?? '').trim();
  if (!value) throw new TypeError('Runtime host identity requires a resolved state directory.');
  return `command-center-runtime:${createHash('sha256').update(value).digest('hex')}`;
}

export function runNoteMaintenance() { return unavailable('noteMaintenance'); }

// History remains a retained read path. Its host SDK is needed only when that
// path is requested, not to activate Topics or to launch a background index.
async function readVisibleTranscript(input) {
  const { readVisibleSessionTranscriptMessageEntries } = await import('openclaw/plugin-sdk/session-transcript-runtime');
  return readVisibleSessionTranscriptMessageEntries(input);
}

async function readTranscriptDelta(input) {
  const { readSessionTranscriptVisibleMessageDelta } = await import('openclaw/plugin-sdk/session-transcript-runtime');
  return readSessionTranscriptVisibleMessageDelta(input);
}

function formatPlanTime(time) {
  if (!time || time.kind === 'none') return 'None';
  if (time.kind === 'all-day') return `${time.date} (all day, ${time.timeZone})`;
  return `${time.localDateTime.replace('T', ' ')} (${time.timeZone}, UTC${time.offset})`;
}

function reviewPlanStep(step, current, revisionReason, canScheduleReminder) {
  const reminder = step.reminder;
  let notification = reminder.kind === 'daily'
    ? `${reminder.occurrenceCount} daily, ${formatPlanTime(reminder.first)} through ${formatPlanTime(reminder.last)} · ${reminder.channel}${reminder.stopWhen ? ` · Stop when ${reminder.stopWhen}` : ''}`
    : reminder.kind === 'once' ? `${formatPlanTime(reminder)} · ${reminder.channel}` : 'None';
  const unavailable = attentionPlanReminderUnavailable(reminder, canScheduleReminder);
  if (current) notification = 'Keep current notification settings.';
  else if (reminder.kind !== 'none') {
    if (unavailable === 'unsupported-delivery-channel') notification += ' · Choose Main Chat or None.';
    else if (unavailable) notification += ' · Card only in this review. Scheduling requires an administrator with native Reminder access.';
    if (step.readiness !== 'ready-for-review') notification += ' · Held with this step.';
  }
  return { stepId: step.stepId, title: step.title, completionCondition: step.completionCondition,
    disposition: step.revise ? current ? revisionReason ? 'preserve' : 'revise' : 'unavailable'
      : current ? 'preserve' : step.readiness === 'ready-for-review' ? 'create' : step.readiness,
    dependsOn: step.dependsOn, ...(step.deferReason || revisionReason ? { reason: step.deferReason ?? revisionReason } : {}),
    planned: formatPlanTime(step.planned), due: formatPlanTime(step.due), notification };
}

export function createMetadataService(api, { supplierProvider, mailboxReader = createGraphMailboxReader(), graphOutboundTransport } = {}) {
  let metadataService;
  let sourceService;
  let attentionService;
  let dashboardService;
  let openLoopReminders;
  let capacityReview;
  let dailyWorkspace;
  let topicService;
  let stopPromise;
  let activation;
  let clarificationWorker;
  let clarificationWorkerTimer;
  let clarificationWorkerCursor;
  let clarificationFollowUpCursor;
  let clarificationWorkerRun;
  let enqueueClarificationWorkerRun;
  const processorCapability = Symbol('command-center-clarification-processor');
  let releaseDurableFolderStager;
  let releaseFilesystemIdentityReader;
  let releaseNoteFilesystemCoordinator;
  let releaseTopicMaintenanceOwners;
  let recoveryOnly = false;
  const closeActivation = () => {
    if (clarificationWorkerTimer) clearTimeout(clarificationWorkerTimer);
    clarificationWorkerTimer = undefined;
    clarificationWorker = undefined;
    clarificationWorkerCursor = undefined;
    clarificationFollowUpCursor = undefined;
    clarificationWorkerRun = undefined;
    enqueueClarificationWorkerRun = undefined;
    releaseDurableFolderStager?.();
    releaseDurableFolderStager = undefined;
    releaseFilesystemIdentityReader?.();
    releaseFilesystemIdentityReader = undefined;
    releaseNoteFilesystemCoordinator?.();
    releaseNoteFilesystemCoordinator = undefined;
    releaseTopicMaintenanceOwners?.();
    releaseTopicMaintenanceOwners = undefined;
    sourceService?.close?.();
    attentionService?.close?.();
    metadataService?.close();
    metadataService = undefined;
    sourceService = undefined;
    attentionService = undefined;
    dashboardService = undefined;
    openLoopReminders = undefined;
    capacityReview = undefined;
    dailyWorkspace = undefined;
    topicService = undefined;
  };
  const refuseRecovery = () => { throw new SourceServiceError('recovery-only', 'Command Center is recovery-only; authoritative data and mutations remain unavailable.'); };
  const requireOperational = () => { if (recoveryOnly) refuseRecovery(); };
  function billAdapter(runtime, plannerBindings) {
    requireOperational();
    const metadata = metadataService;
    const sources = sourceService;
    const assertCurrent = () => {
      requireOperational();
      if (stopPromise || metadataService !== metadata || sourceService !== sources || typeof runtime?.assertCurrent !== 'function' || runtime.assertCurrent()?.then)
        throw new SourceServiceError('unauthenticated', 'Current bill-action owner authority is required.');
    };
    assertCurrent();
    const authorize = ({ loopId, write, observation }) => {
      assertCurrent();
      if (write && runtime.canWrite !== true) throw new SourceServiceError('read-only', 'Current Workboard write authority is required.');
      const loop = metadata.getOpenLoop(loopId);
      if (!loop) throw new SourceServiceError('unavailable', 'The exact accepted action is unavailable.');
      sources.requireTopicService({ topicId: loop.topicId }, { write });
      if (observation) {
        const facts = observation.facts ?? {};
        sources.assertExactNoteReference({ topicId: loop.topicId, referenceId: facts.sourceReferenceId,
          path: facts.sourcePath, observedRevision: facts.sourceReferenceVersion }, { read: true });
      }
      return { principalId: runtime.principalId };
    };
    return createBillActionAdapter({ metadata, plannerBindings, nativeRequest: runtime.nativeRequest, authorize, sendPrivateWebPush: runtime.sendPrivateWebPush, logger: api.logger,
      prepareRetainedNoteRead: ({ topicId, referenceId, path, revision }) => sources.prepareNotesRecall({ schemaVersion: 1, topicId, referenceId, path, observedRevision: revision }),
      readEvidence: ({ loop, observation }) => readBillActionEvidence({ metadata, sourceService: sources, loop, observation, assertCurrent }) });
  }
  const billInput = input => {
    const { requestId: _requestId, authenticatedOperatorId: _operatorId, ...command } = input;
    return command;
  };
  async function conversationPlans(runtime) {
    requireOperational();
    const metadata = metadataService, sources = sourceService;
    const assertCurrent = () => {
      requireOperational();
      if (stopPromise || metadataService !== metadata || sourceService !== sources || typeof runtime.assertCurrent !== 'function' || runtime.assertCurrent()?.then) throw new SourceServiceError('unauthenticated', 'Current Conversation plan authority is required.');
    };
    assertCurrent();
    const transcripts = await import('openclaw/plugin-sdk/session-transcript-runtime'); assertCurrent();
    const gatewaySdk = await import('openclaw/plugin-sdk/gateway-runtime'); assertCurrent();
    const { dispatchGatewayMethod } = await import('openclaw/plugin-sdk/gateway-method-runtime'); assertCurrent();
    const nativeGateway = createNativePlanGatewayAdapter({ sdk: gatewaySdk, gateway: runtime.sourceBoundGateway, dispatchGatewayMethod, assertCurrent });
    const nativeTranscript = createNativePlanTranscriptAdapter(transcripts);
    const source = createConversationPlanSource({ metadata, sources, assertCurrent,
      readEntries: nativeTranscript.readEntries, readRecentEntries: nativeTranscript.readRecentEntries,
      assertCreateAdmissionAvailable(origin) {
        nativePlanSourceSelection(origin);
        nativeGateway.assertAvailable();
      },
      withTranscriptLock: transcripts.withSessionTranscriptWriteLock });
    const requestEpisodes = attentionService ? createPlanRequestEpisodeOwner({ metadata, attention: attentionService,
      verifyRequest: ({ card, request, known, requestLink, assertCurrent }) => verifyPlanHumanRequest({ card, request, known, requestLink, nativeRequest: runtime.nativeRequest, assertCurrent }) }) : null;
    const owner = createConversationPlanOwner({ metadata, nativeRequest: (method, params, options) => method === 'workboard.cards.create' ? nativeGateway.create(params, options) : runtime.nativeRequest(method, params, options),
      projectHumanRequests: requestEpisodes ? requestEpisodes.project : async () => ({ availability: 'unavailable', eligible: false, requests: [], unavailableCount: 0, resultReviewAvailability: 'unqualified' }),
      readHumanRequests: (card, assertCurrent) => readPlanHumanRequests({ card, nativeRequest: runtime.nativeRequest, assertCurrent }),
      // Native retains transcript identity under its writer lock. This closure
      // checks CC ownership only and must never query the paused source worker.
      readSource: source.readSource, assertSourceCurrent: origin => source.inspect(origin, false, { nativeIdentity: false }),
      authorize: ({ source: origin, write }) => { assertCurrent(); if (write && runtime.canWrite !== true) throw new SourceServiceError('read-only', 'Workboard write access is required.'); source.inspect(origin, write, { nativeIdentity: false }); return { principalId: runtime.principalId }; } });
    const command = input => { if (input.input?.logicalOperationId !== input.logicalOperationId) throw new SourceServiceError('intent-mismatch', 'The plan must retain its original logical operation ID.'); return input.input; };
    return { messages: input => source.messages(input),
      // Native dispatch validates the exact message while holding the source writer.
      // Retaining the legacy writer around dispatch would block that admission.
      track: input => owner.track(command(input)),
      reconcile: input => source.withSource(command(input).source, () => owner.reconcile(command(input)), { write: false }),
      async list(input) {
        const rows = []; let unavailableCount = 0;
        for (const binding of metadata.listConversationPlans()) {
          if (binding.principalId !== runtime.principalId) continue;
          if (input.topicId && input.topicId !== binding.input.source.topicId) continue;
          try { rows.push(await owner.reconcile(binding.input)); } catch { unavailableCount++; }
        }
        assertCurrent();
        const currentRows = rows.filter(row => { try { if (!row.input) { unavailableCount++; return false; } source.inspect(row.input.source); return true; } catch { unavailableCount++; return false; } });
        return { rows: currentRows, coverage: unavailableCount ? 'partial' : 'tracked-plans-only', unavailableCount };
      } };
  }
  const billRow = (row, runtime) => {
    let canWrite = runtime.canWrite === true;
    try { sourceService.requireTopicService({ topicId: row.topicId }, { write: true }); }
    catch { canWrite = false; }
    return Object.freeze({ ...row, canWrite });
  };
  const refuseDeferred = feature => { requireOperational(); return unavailable(feature); };
  const requireOperator = (input, action) => {
    const operatorId = typeof input?.authenticatedOperatorId === 'string' ? input.authenticatedOperatorId.trim() : '';
    if (!operatorId) throw new SourceServiceError('unauthenticated', `Authenticated operator identity is required for ${action}.`);
    return operatorId;
  };
  const outbound = supplierProvider ?? createGraphSupplierProvider({
    getBindings: () => api.pluginConfig?.outlookMailboxes, transport: graphOutboundTransport, mailboxReader,
    readAttachment: (topicId, attachment, maxBytes) => sourceService.readOutboundAttachment({
      topicId, referenceId: attachment.referenceId, revision: attachment.revision, maxBytes
    })
  });
  const providerReady = typeof outbound?.authorize === 'function' && typeof outbound?.dispatch === 'function' && typeof outbound?.reconcile === 'function';
  const canUseSupplierProvider = (approval, action = 'send') => providerReady &&
    (supplierProvider !== undefined || FIRST_LIVE_FEATURES.liveSupplierOutbound) &&
    (!approval?.draft.quote || typeof outbound.readQuote === 'function') &&
    (!approval?.draft.appointment || typeof outbound.callAppointment === 'function') &&
    (supplierProvider !== undefined || Boolean(approval && outbound.authorize(approval, action)));
  function withFinancePlan(runtime, operation) {
    requireOperational();
    const metadata = metadataService;
    const authority = runtime?.financePlanAuthority;
    if (!metadata) throw new SourceServiceError('unavailable', 'Cash Plan storage is unavailable.');
    if (!authority?.principalId || typeof authority.assertCurrent !== 'function') throw new SourceServiceError('unauthenticated', 'An authenticated Cash Plan request is required.');
    const assertCurrent = () => {
      authority.assertCurrent();
      if (metadata !== metadataService) throw new SourceServiceError('unavailable', 'The Cash Plan activation changed.');
    };
    const report = error => {
      if (error instanceof CommandCenterMetadataError &&
          ['invalid-request', 'not-found', 'not-applied', 'conflict', 'capability-unavailable'].includes(error.code)) {
        throw new SourceServiceError(error.code, error.message);
      }
      throw error;
    };
    try {
      const result = operation(metadata, authority.principalId, assertCurrent);
      return typeof result?.then === 'function' ? Promise.resolve(result).catch(report) : result;
    } catch (error) { return report(error); }
  }
  function savingsToday(instant = new Date()) {
    const timeZone = api.config?.agents?.defaults?.userTimezone ?? 'UTC';
    try {
      const formatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
      const { year, month, day } = Object.fromEntries(formatter.formatToParts(instant).map(part => [part.type, part.value]));
      return `${year}-${month}-${day}`;
    } catch { return instant.toISOString().slice(0, 10); }
  }
  function withInsuranceReview(request, runtime, useReview) {
    const { topicId, expectedRevision, expectedTopicRevision, recordId, sha256, policyIndex, checkOn } = request;
    return withFinancePlan(runtime, async (metadata, principalId, assertFinanceCurrent) => {
      const timeZone = api.config?.agents?.defaults?.userTimezone ?? 'UTC';
      const currentSource = () => {
        const state = metadata.getSavingsWatch({ topicId, principalId }, assertFinanceCurrent);
        if (state.revision !== expectedRevision || metadata.getTopic(topicId)?.revision !== expectedTopicRevision ||
            (api.config?.agents?.defaults?.userTimezone ?? 'UTC') !== timeZone) {
          throw new SourceServiceError('conflict', 'The Topic or watched sources changed. Refresh them before reviewing.');
        }
        const matches = state.sources.filter(item => item.recordId === recordId && item.sha256 === sha256);
        if (matches.length !== 1) throw new SourceServiceError('not-applied', 'Watch the exact insurance comparison before reviewing its check.');
        return matches[0];
      };
      const source = currentSource();
      const preview = await previewInsuranceSchedule({ source, policyIndex, checkOn, timeZone, now: () => new Date() }, {
        request: runtime.requestFinanceKnowledge, assertCurrent: currentSource, signal: runtime.signal
      });
      const review = { topicId, principalId, expectedRevision, expectedTopicRevision, source, policyIndex, preview };
      const reviewDigest = createHash('sha256').update(JSON.stringify(review)).digest('hex');
      return useReview(metadata, currentSource, review, reviewDigest);
    });
  }
  async function resolveInsuranceParent(sources, { topicId, referenceId }, assertCurrent) {
    const { sessionKey, sessionId, lifecycleRevision } = await sources.sessionsNavigate(
      { topicId, referenceId, nativeChat: true }, { includeLifecycleRevision: true });
    assertCurrent();
    const state = metadataService?.getSessionState(referenceId);
    if (sourceService !== sources || !sessionId || !/^agent:[^:]+:(?!cron:).+$/u.test(sessionKey ?? '') ||
        !state?.isPrimary || state.status !== 'open') {
      throw new SourceServiceError('not-applied', 'The Main conversation could not be verified.');
    }
    return { referenceId, sessionKey, sessionId, lifecycleRevision };
  }
  async function verifyInsuranceParent(sources, approval, assertCurrent) {
    const current = await resolveInsuranceParent(sources, {
      topicId: approval.topicId, referenceId: approval.parent.referenceId
    }, assertCurrent);
    if (current.sessionKey !== approval.parent.sessionKey || current.sessionId !== approval.parent.sessionId ||
        current.lifecycleRevision !== approval.parent.lifecycleRevision) {
      throw new SourceServiceError('conflict', 'The Main conversation changed. Review the insurance check again.');
    }
  }
  function withSavingsReminder(request, runtime, operation) {
    return withFinancePlan(runtime, (metadata, principalId, assertFinanceCurrent) => {
      const { topicId, expectedTopicRevision, expectedRevision } = request;
      const source = sourceService;
      const timeZone = api.config?.agents?.defaults?.userTimezone ?? 'UTC';
      const settings = () => {
        assertFinanceCurrent();
        if (sourceService !== source) throw new SourceServiceError('unavailable', 'The Reminder activation changed.');
        const state = metadata.getSavingsWatch({ topicId, principalId }, assertFinanceCurrent);
        if (expectedRevision !== undefined && (state.revision !== expectedRevision || metadata.getTopic(topicId)?.revision !== expectedTopicRevision)) {
          throw new SourceServiceError('conflict', 'The Topic or saved review cadence changed. Reload before scheduling.');
        }
        if (request.input && request.input.timeZone !== (api.config?.agents?.defaults?.userTimezone ?? 'UTC')) {
          throw new SourceServiceError('conflict', 'The native Reminder timezone changed. Reload before scheduling.');
        }
        return state;
      };
      const saved = settings();
      if (!runtime.savingsReminderGateway) throw new SourceServiceError('capability-unavailable', 'The authenticated native Scheduler is unavailable.');
      const gateway = runtime.savingsReminderGateway(settings);
      const schedulerGateway = { async request(...args) {
        settings();
        const result = await gateway.request(...args);
        settings();
        return result;
      } };
      const { reminders } = source.requireTopicService({ topicId }, { write: expectedRevision !== undefined, schedulerGateway });
      if (!reminders) throw new SourceServiceError('capability-unavailable', 'The native Scheduler is unavailable.');
      const owner = savingsReviewReminder({ metadata, reminder: reminders, topicId, principalId,
        timeZone, assertCurrent: settings });
      return operation(owner, saved.cadence);
    });
  }
  function topicMailbox(topicId, runtime) {
    requireOperational();
    const metadata = metadataService;
    const authority = runtime?.mailboxAuthority;
    if (!metadata) throw new SourceServiceError('unavailable', 'Mailbox storage is unavailable.');
    if (!authority?.principalId || typeof authority.assertCurrent !== 'function') {
      throw new SourceServiceError('unauthenticated', 'An authenticated mailbox request is required.');
    }
    return createTopicMailbox({ reader: mailboxReader, getBindings: () => api.pluginConfig?.outlookMailboxes,
      metadata, topicId, principalId: authority.principalId, signal: runtime.signal, current() {
        authority.assertCurrent();
        if (metadata !== metadataService) throw new SourceServiceError('unavailable', 'The mailbox activation changed.');
      } });
  }
  function supplierContext(runtime, topicId) {
    requireOperational();
    if (!metadataService) throw new SourceServiceError('unavailable', 'Supplier request storage is unavailable.');
    const authority = runtime?.supplierAuthority;
    if (!authority?.principalId || typeof authority.assertCurrent !== 'function') throw new SourceServiceError('unauthenticated', 'An authenticated supplier request is required.');
    const metadata = metadataService;
    const current = () => {
      authority.assertCurrent();
      if (metadataService !== metadata) throw new SourceServiceError('unavailable', 'The supplier request activation changed.');
    };
    current();
    const topic = metadata.getTopic(topicId);
    if (topic?.lifecycle !== 'active') throw new SourceServiceError('not-found', 'The exact supplier Topic is unavailable.');
    return { metadata, topic, principalId: authority.principalId, current };
  }
  async function withResearchEquipment(input, runtime, operation) {
    const { metadata, principalId, current } = supplierContext(runtime, input.topicId);
    try { return await operation(metadata, { ...input, principalId }, current); }
    catch (error) {
      if (error instanceof CommandCenterMetadataError && ['invalid-request', 'not-found', 'not-applied', 'conflict', 'capability-unavailable'].includes(error.code)) {
        throw new SourceServiceError(error.code, error.message);
      }
      throw error;
    }
  }
  const publicApproval = approval => approval && ({ operationId: approval.operationId, intentDigest: approval.intentDigest, draft: approval.draft });
  async function runIntakeResume(action, input, runtime) {
    requireOperational();
    const currentAuthority = runtime?.intakeResumeAuthority;
    if (!currentAuthority || currentAuthority.principalId !== requireOperator(input, 'Intake resume')
      || typeof currentAuthority.assertCurrent !== 'function') {
      throw new SourceServiceError('unauthenticated', 'Current Intake resume authority is unavailable.');
    }
    const currentMetadata = metadataService;
    const currentSources = sourceService;
    const authority = {
      principalId: currentAuthority.principalId,
      assertCurrent() {
        requireOperational();
        if (!currentMetadata || !currentSources || currentMetadata !== metadataService || currentSources !== sourceService) {
          throw new SourceServiceError('capability-unavailable', 'The Intake resume owners changed.');
        }
        return currentAuthority.assertCurrent();
      }
    };
    try {
      return await createEmailIntakeResumeOwner({ metadata: currentMetadata, sourceService: currentSources })[action](input, authority);
    } catch (error) {
      const conflict = ['conflict', 'open-loop-intent-mismatch', 'open-loop-observation-conflict', 'open-loop-stale-revision'].includes(error?.code);
      const sourceUnavailable = error instanceof SourceServiceError && ['source-recovery', 'not-found'].includes(error.code);
      if (action === 'apply' && (conflict || sourceUnavailable)) {
        return Object.freeze({ schemaVersion: 1, status: 'not-applied', reason: sourceUnavailable ? 'source-unavailable' : 'selection-changed' });
      }
      if (error instanceof SourceServiceError) throw error;
      if (conflict) throw new SourceServiceError('conflict', 'The recorded Intake outcome or assignment no longer matches the reviewed intent.');
      throw error;
    }
  }
  const reminderSummary = (status, plan) => Object.freeze({ status, action: plan.action, referenceId: plan.referenceId, ...(plan.reason ? { reason: plan.reason } : {}) });
  function withCurrentAttentionConversation({ sessionKey, sessionId }, runtime, useConversation) {
    requireOperational();
    const metadata = metadataService, sources = sourceService;
    const assertCurrent = () => {
      requireOperational();
      if (!metadata || !sources || stopPromise || metadataService !== metadata || sourceService !== sources ||
          typeof runtime.assertCurrent !== 'function' || runtime.assertCurrent()?.then) {
        throw new SourceServiceError('unauthenticated', 'Current signed plan authority is required.');
      }
    };
    const conversation = { sessionKey, sessionId };
    const authority = {
      assertCurrent, readSession: runtime.readSession, resolveBinding: input => sources.resolveAdmittedSessionTopic(input)
    };
    return withAdmittedAttentionConversation(conversation, authority, binding => useConversation(binding, {
      metadata, sources, assertCurrent, topicId: binding.topicId,
      revalidate: () => withAdmittedAttentionConversation(conversation, authority, latest => {
        if (latest.topicId !== binding.topicId || latest.referenceId !== binding.referenceId) {
          throw new SourceServiceError('conflict', 'The reviewed Conversation changed its Topic binding.');
        }
      })
    }));
  }
  function withPlanInboxWrite(loopId, runtime, commit) {
    const loop = metadataService.getOpenLoop(loopId);
    const conversation = attentionPlanCardConversation(loop, metadataService);
    if (!conversation) return commit(runtime);
    if (typeof runtime.withPlanInboxWrite !== 'function') {
      throw new SourceServiceError('unauthenticated', 'Current native Conversation management is required.');
    }
    return runtime.withPlanInboxWrite(conversation, admitted => withCurrentAttentionConversation(conversation, admitted, (binding, { assertCurrent, sources }) => {
      const assertBinding = () => {
        assertCurrent();
        const current = sources.resolveAdmittedSessionTopic(conversation);
        if (current?.status !== 'bound' || current.topicId !== loop.topicId || current.referenceId !== conversation.referenceId ||
            binding.topicId !== current.topicId || binding.referenceId !== current.referenceId) {
          throw new SourceServiceError('conflict', 'The Attention card’s original Conversation binding changed.');
        }
      };
      assertBinding();
      return commit({ ...admitted, assertCurrent: assertBinding });
    }));
  }
  function commitDecisionWithNoteFence(input, commit) {
    const loop = metadataService.getOpenLoop(input.loopId);
    // The owner checks expectedRevision again at the actual SQLite commit.
    // A Note-backed decision also shares the Note owner's cross-process lock
    // so an older Note effect cannot publish across a newer user decision.
    const note = loop?.revision === input.expectedRevision
      ? metadataService.previewOpenLoopSupportingNoteTarget(loop.loopId) : null;
    return note && note.status !== 'none' ? withNoteFilesystemOwner(metadataService, commit) : commit();
  }
  function attentionReminderPublicationGuard(binding, expectedTopicRevision, { metadata, sources, assertCurrent }) {
    return () => {
      assertCurrent();
      const current = sources.resolveAdmittedSessionTopic(binding);
      if (current.topicId !== binding.topicId || current.referenceId !== binding.referenceId ||
          metadata.getTopic(binding.topicId)?.revision !== expectedTopicRevision) {
        throw new SourceServiceError('conflict', 'The reviewed Topic or Conversation changed before Reminder publication.');
      }
    };
  }
  function reconcileDecisionEffects(committed, logicalOperationId, runtime, requireGateway = false) {
    const run = result => {
      const saved = metadataService.getOpenLoopSupportingNoteIntent(logicalOperationId);
      const reconcileReminder = () => {
        if (requireGateway && typeof runtime?.gateway?.request !== 'function') {
          throw new SourceServiceError('capability-unavailable', 'An authenticated Scheduler request is required to resume follow-up.');
        }
        return reconcileOpenLoopReminder(result, logicalOperationId, runtime);
      };
      if (!saved || saved.target.status === 'none') return reconcileReminder();
      // Both intents were committed with the decision. An unavailable Scheduler
      // must not prevent the independent supporting Note from being reconciled.
      return Promise.allSettled([
        Promise.resolve().then(reconcileReminder),
        Promise.resolve().then(() => reconcileOpenLoopSupportingNote(logicalOperationId))
      ]).then(([reminder, note]) => {
        if (reminder.status === 'rejected') throw reminder.reason;
        if (note.status === 'rejected') throw note.reason;
        return Object.freeze({ ...reminder.value, supportingNote: note.value });
      });
    };
    return committed && typeof committed.then === 'function' ? committed.then(run) : run(committed);
  }
  function afterDecisionCommit(committed, logicalOperationId, runtime) {
    if (runtime?.deferFollowUp === true) {
      const pending = result => {
        const { followUpIntent, supportingNoteTarget, ...publicResult } = result;
        return Object.freeze({ ...publicResult,
          ...(followUpIntent ? { reminder: reminderSummary('pending', followUpIntent) } : {}),
          ...(supportingNoteTarget && supportingNoteTarget.status !== 'none'
            ? { supportingNote: Object.freeze({ status: supportingNoteTarget.status === 'ready' ? 'pending' : supportingNoteTarget.status }) } : {}) });
      };
      return committed && typeof committed.then === 'function' ? committed.then(pending) : pending(committed);
    }
    return reconcileDecisionEffects(committed, logicalOperationId, runtime);
  }
  async function reconcileOpenLoopSupportingNote(decisionOperationId) {
    const initial = metadataService.getOpenLoopSupportingNoteIntent(decisionOperationId);
    if (!initial?.current) return Object.freeze({ status: 'superseded' });
    if (initial.target.status !== 'ready') return Object.freeze({ status: initial.target.status, ...(initial.target.reason ? { reason: initial.target.reason } : {}) });
    return withNoteFilesystemOwner(metadataService, async () => {
      const saved = metadataService.getOpenLoopSupportingNoteIntent(decisionOperationId);
      if (!saved?.current) return Object.freeze({ status: 'superseded' });
      if (saved.outcome?.status === 'completed') {
        if (saved.intent && metadataService.getOperation(saved.intent.logicalOperationId)?.state === 'applied') {
          return Object.freeze({ status: 'completed', logicalOperationId: saved.intent.logicalOperationId });
        }
        return Object.freeze({ status: 'unknown', reason: 'missing-effect-receipt' });
      }
      const target = saved.target.target;
      let prepared = saved.intent;
      try {
        // A retained producer Note is also the exact evidence for sibling
        // outcomes in the accepted source plan. Keep its admitted revision
        // stable until those effects finish; otherwise a crash retry cannot
        // verify the original evidence without silently adopting new bytes.
        const capture = metadataService.getOpenLoopObservation(target.captureObservationId);
        if (capture?.source?.system === 'command-center-capture' && capture.source.kind === 'email') {
          if (capture.facts?.sourceVersion !== target.upstreamSourceVersion
            || capture.facts?.sourceReferenceId !== target.referenceId
            || capture.facts?.sourcePath !== target.path
            || capture.facts?.sourceReferenceVersion !== target.retainedNoteRevision) {
            throw new SourceServiceError('conflict', 'The supporting Note no longer matches its accepted source evidence.');
          }
          const admitted = loadIntakeSourceAccount(metadataService, { sourceKind: 'email',
            sourceExternalId: capture.source.externalId, sourceVersion: capture.facts.sourceVersion });
          if (admitted?.plan.retainedNoteRevision !== undefined
            && admitted.plan.retainedNoteRevision !== target.retainedNoteRevision) {
            throw new SourceServiceError('conflict', 'The retained source Note revision differs from the accepted plan.');
          }
          if (admitted && !admitted.account?.accounted) {
            return Object.freeze({ status: 'pending', reason: 'source-outcomes-pending' });
          }
        }
        if (!prepared) {
          const current = await sourceService.notesRead({ schemaVersion: 1, topicId: target.topicId,
            referenceId: target.referenceId, path: target.path, sourceKind: 'note' });
          if (current.revision !== target.expectedRevision) throw new SourceServiceError('conflict', 'The supporting Note changed before the decision could be recorded there.');
          let annotation;
          try { annotation = prepareSupportingNoteAnnotation({ text: current.text,
            loopId: saved.loopId, observation: saved.observation }); }
          catch { throw new SourceServiceError('conflict', 'The managed supporting Note block needs review before it can be updated.'); }
          prepared = metadataService.prepareOpenLoopSupportingNoteIntent({ schemaVersion: 1,
            decisionOperationId, expectedLoopRevision: saved.loopRevision,
            target, text: annotation.text });
        }
        if (!metadataService.getOpenLoopSupportingNoteIntent(decisionOperationId)?.current) return Object.freeze({ status: 'superseded' });
        const noteEffect = { schemaVersion: 1, logicalOperationId: prepared.logicalOperationId,
          topicId: target.topicId, referenceId: target.referenceId, path: target.path,
          expectedRevision: target.expectedRevision, text: prepared.text };
        if (saved.intent) {
          const verified = await sourceService.notesEditReconcile(noteEffect);
          if (verified.status === 'not-applied') await sourceService.notesEdit(noteEffect);
          else if (verified.status !== 'applied') throw new SourceServiceError('unknown', 'The supporting Note effect is not yet verified.');
        } else await sourceService.notesEdit(noteEffect);
        const sourceOperation = metadataService.getOperation(prepared.logicalOperationId);
        if (sourceOperation?.state !== 'applied' || !sourceOperation.observedRevision) throw new SourceServiceError('unknown', 'The supporting Note effect lacks an applied operation receipt.');
        const outcome = metadataService.recordOpenLoopSupportingNoteOutcome({ schemaVersion: 1,
          decisionOperationId, expectedLoopRevision: saved.loopRevision,
          status: 'completed', observedRevision: sourceOperation.observedRevision });
        return Object.freeze({ status: outcome.status, logicalOperationId: prepared.logicalOperationId });
      } catch (error) {
        const status = error?.code === 'conflict' || error?.code === 'open-loop-note-intent-mismatch' ? 'conflict'
          : error?.code === 'unknown' ? 'unknown' : 'unavailable';
        const reason = typeof error?.code === 'string' && /^[a-z0-9-]{1,80}$/u.test(error.code) ? error.code : 'supporting-note-effect-failed';
        if (saved.outcome?.status === 'completed') return Object.freeze({ status, reason });
        try { metadataService.recordOpenLoopSupportingNoteOutcome({ schemaVersion: 1,
          decisionOperationId, expectedLoopRevision: saved.loopRevision,
          status, reason }); }
        catch { return Object.freeze({ status: 'superseded' }); }
        return Object.freeze({ status, reason });
      }
    });
  }
  function reconcileOpenLoopReminder(result, parentOperationId, runtime = {}) {
    const reminderCoordinator = runtime?.gateway?.request
      ? createOpenLoopReminderCoordinator({ api, gateway: runtime.gateway, metadata: metadataService })
      : openLoopReminders;
    const { followUpIntent, supportingNoteTarget: _supportingNoteTarget, ...publicResult } = result;
    if (isAttentionPlanCard(result.loop, metadataService)) {
      const stop = metadataService.getAttentionPlanReminderStop(result.loop.loopId);
      if (!stop) return Object.freeze(publicResult);
      const plan = { action: 'cancel', referenceId: result.loop.loopId, reason: 'plan-card-reminder-stop' };
      return reconcilePlanReminderStop(stop, metadataService, sourceService, runtime).then(status =>
        Object.freeze({ ...publicResult, reminder: reminderSummary(status, plan) }));
    }
    if (!reminderCoordinator) return Object.freeze(publicResult);
    if (result.followUpIntent) {
      return reminderCoordinator.reconcileAccepted({ loop: result.loop, followUpIntent })
        .then(receipt => Object.freeze({ ...publicResult, reminder: reminderSummary(receipt.status, receipt.plan) }));
    }
    const plan = reminderCoordinator.plan({ loop: result.loop });
    if (['none', 'blocked'].includes(plan.action)) return Object.freeze({ ...publicResult, reminder: reminderSummary(plan.action, plan) });
    const logicalOperationId = openLoopReminderOperationId(parentOperationId);
    const prior = metadataService.getOperation(logicalOperationId);
    if (prior) {
      if (prior.state === 'unknown') throw new SourceServiceError('unknown', 'The native Reminder outcome is unknown. Retry the unchanged open-loop action to reconcile it.');
      if (prior.state !== 'applied') throw new SourceServiceError('conflict', 'The native Reminder was not changed. Refresh the open loop and retry with a new action.');
      return Object.freeze({ ...publicResult, reminder: reminderSummary(prior.state, plan) });
    }
    return reminderCoordinator.reconcile({
      loop: result.loop,
      logicalOperationId
    }).then(receipt => Object.freeze({ ...publicResult, reminder: reminderSummary(receipt.status, receipt.plan) }));
  }
  async function reconcilePlanReminderStop(stop, metadata, sources, runtime) {
    if (typeof runtime.reminderRequest !== 'function' || typeof runtime.assertCurrent !== 'function') return 'unavailable';
    const result = await stopAttentionPlanReminders(stop, {
      metadata, coordinator: sources.coordinator, nativeRequest: runtime.reminderRequest, assertCurrent: runtime.assertCurrent
    });
    return result.status;
  }
  const service = {
    id: 'command-center-metadata',
    async start(context = {}) {
      if (stopPromise) await stopPromise;
      stopPromise = undefined;
      const owner = Symbol();
      activation = owner;
      const assertActive = () => {
        if (stopPromise || activation !== owner) throw new SourceServiceError('capability-unavailable', 'Command Center stopped.');
      };
      try {
      const [{ setHostDurableFolderStager, setHostFilesystemIdentityReader }, { setHostNoteFilesystemCoordinator }, fileAccess, sqlite] = await Promise.all([
        import('./sources/note-folder-identity.mjs'), import('./sources/note-filesystem-owner.mjs'),
        import('openclaw/plugin-sdk/file-access-runtime'), import('openclaw/plugin-sdk/sqlite-runtime')
      ]);
      assertActive();
      const fixtureFileAccess = api.runtime?.fileAccess ?? {};
      releaseDurableFolderStager = setHostDurableFolderStager(fixtureFileAccess.stageDurableFileInDirectory);
      releaseFilesystemIdentityReader = setHostFilesystemIdentityReader(fixtureFileAccess.readDurableFilesystemIdentity ?? fileAccess.readDurableFilesystemIdentity);
      releaseNoteFilesystemCoordinator = setHostNoteFilesystemCoordinator(fixtureFileAccess.tryAcquireExclusiveSqliteCoordinator ?? sqlite.tryAcquireExclusiveSqliteCoordinator);
      const stateDir = api.runtime.state.resolveStateDir(process.env);
      const gatewayAvailable = typeof api.runtime?.gateway?.request === 'function';
      const serviceCronAvailable = typeof context.getCron === 'function';
      const sessionCatalogAvailable = typeof api.runtime?.agent?.session?.listSessionEntries === 'function';
      const configured = api.pluginConfig?.sourceCapabilities ?? {};
      const capabilities = {
        notes: FIRST_LIVE_FEATURES.noteRead && configured.notes !== false,
        sessions: FIRST_LIVE_FEATURES.conversations && (gatewayAvailable || sessionCatalogAvailable) && configured.sessions !== false,
        // Lightweight operation receipts remain core metadata. This does not
        // instantiate the rich Activity/Dashboard presentation or event owners.
        activity: configured.activity !== false,
        scheduler: FIRST_LIVE_FEATURES.scheduler && gatewayAvailable && configured.scheduler !== false,
        attention: FIRST_LIVE_FEATURES.dashboard
      };
      capabilities.search = FIRST_LIVE_FEATURES.search && configured.search !== false &&
        topicSearchAvailable({ notes: capabilities.notes, sessions: capabilities.sessions, transcriptReader: readTranscriptDelta });
      capabilities.analysis = FIRST_LIVE_FEATURES.analysis && configured.analysis !== false && capabilities.notes && capabilities.activity;
      metadataService = openCommandCenterMetadataService({ stateDir, capabilities });
      dailyWorkspace = createDailyWorkspaceService({ metadata: metadataService, routines: api.pluginConfig?.routines ?? [] });
      recoveryOnly = metadataService.getOperatingStatus().mode === 'recovery-only';
      if (recoveryOnly) {
        // Refused metadata must never be opened independently by a consumer.
        const closedPresentation = reads => new Proxy(Object.freeze(reads), {
          get(target, property) { return Object.hasOwn(target, property) ? target[property] : property === 'then' ? undefined : refuseRecovery; }
        });
        const destination = () => ({ activeGroups: { project: [], area: [], resource: [] }, provisioning: [], recovery: [], archived: [], retired: [] });
        sourceService = closedPresentation({
          status() {
            const status = metadataService.getOperatingStatus();
            return { schemaVersion: 1, mode: 'recovery-only', metadataSchemaVersion: status.schemaVersion, diagnostics: status.diagnostics ?? [], unavailableCapabilities: status.unavailableCapabilities ?? [] };
          },
          close() {}
        });
        topicService = closedPresentation({ listDestination: destination, listDestinationVerified: destination });
        return sourceService.status();
      }
      const migrationService = createLegacyDiscordMigrationService({ metadata: metadataService, api, gateway: api.runtime?.gateway, config: api.pluginConfig?.legacyDiscordMigration, logger: api.logger });
      const activatedMetadata = metadataService;
      // Reconcile imported Mains before publishing operational services.
      const migrationResult = await migrationService.start();
      assertActive();
      const store = api.runtime?.agent?.session;
      const protectionStore = store?.listSessionEntries && store.prepareSessionEntryPatch ? {
        listSessionEntries: params => readPublishedSessionRows(store, params),
        prepareSessionEntryPatch: params => store.prepareSessionEntryPatch(params)
      } : null;
      const unprotected = await protectTopicMains(activatedMetadata, protectionStore, assertActive);
      assertActive();
      if (unprotected) api.logger?.warn?.(`Review Main conversation protection for ${unprotected} Topics.`);
      if (FIRST_LIVE_FEATURES.dashboard) {
        attentionService = createAttentionService({
          metadata: metadataService,
          host: runtimeHostIdentity(stateDir),
          timeZone: api.config?.agents?.defaults?.userTimezone ?? 'UTC',
          sourceActions: {
            complete: ({ episode, parameters, logicalOperationId }) => sourceService.forTopic(episode.topicId).reminders.complete({ schemaVersion: 1, referenceId: episode.sourceReferenceId, expectedConfigRevision: parameters.expectedConfigRevision, logicalOperationId }),
            snooze: ({ episode, parameters, logicalOperationId }) => sourceService.forTopic(episode.topicId).reminders.snooze({ schemaVersion: 1, referenceId: episode.sourceReferenceId, expectedConfigRevision: parameters.expectedConfigRevision, logicalOperationId, patch: { schedule: { kind: 'at', at: parameters.until } } }),
            verify: async ({ episode, actionId, parameters }) => {
              const rows = await sourceService.forTopic(episode.topicId).reminders.list({ schemaVersion: 1 });
              const row = rows.find((item) => item.sourceReference?.referenceId === episode.sourceReferenceId);
              if (actionId === 'reminder.complete') return row?.job?.enabled === false;
              return row?.job?.schedule?.kind === 'at' && row.job.schedule.at === parameters.until;
            }
          }
        });
        attentionService.registerSourceCapability({
          sourceCapabilityId: 'reminders', sourceKind: 'reminder', monitoring: true,
          deriveEvidence: (occurrence) => occurrence.evidenceFacts,
          verifyTransition: (occurrence) => occurrence.transitionEvidence?.verifiedSource === 'scheduler-readback' && occurrence.transitionEvidence?.version === occurrence.occurrenceVersion,
          actions: []
        });
      }
      const historySource = structuredClone(api.pluginConfig?.preservedHistorySource);
      const nativeHistorySource = structuredClone(api.pluginConfig?.nativeHistorySource);
      const messengerHistorySource = structuredClone(api.pluginConfig?.messengerHistorySource);
      let historyReaderPromise;
      const historyReader = async () => {
        const assertActive = () => {
          requireOperational();
          if (stopPromise || metadataService !== activatedMetadata) throw new SourceServiceError('capability-unavailable', 'This history reader activation has ended.');
        };
        assertActive();
        if (!historySource && !nativeHistorySource && !messengerHistorySource) throw new SourceServiceError('capability-unavailable', 'The preserved history source is not configured.');
        historyReaderPromise ??= Promise.all([import('openclaw/plugin-sdk/session-store-runtime'), import('openclaw/plugin-sdk/session-transcript-runtime')])
          .then(([sessionStore, transcripts]) => { assertActive(); return createPreservedHistoryReader({ metadata: activatedMetadata, sourceOptions: historySource, nativeSourceOptions: nativeHistorySource, messengerSourceOptions: messengerHistorySource, sessionStore, transcripts, config: api.config }); })
          .catch(error => { historyReaderPromise = undefined; throw error; });
        const reader = await historyReaderPromise;
        assertActive();
        return reader;
      };
      sourceService = createAuthoritativeSourceService({
        assertStartupActive: assertActive,
        metadata: activatedMetadata, api, capabilities, attentionService, migration: migrationService,
        transcriptReader: readVisibleTranscript, historyReader, noteRecoveryEffects: false,
        searchProvider: capabilities.search ? createCurrentTopicSearchProvider({
          metadata: activatedMetadata, transcriptReader: readTranscriptDelta, emptyTranscriptReader: readVisibleTranscript,
          getSources: () => sourceService, assertActive
        }) : undefined,
        analysisProvider: capabilities.analysis ? createManualTopicAnalysisProvider({ metadata: activatedMetadata, assertCurrent: assertActive }) : undefined
      });
      if (capabilities.scheduler) openLoopReminders = createOpenLoopReminderCoordinator({ api, gateway: api.runtime.gateway, metadata: metadataService });
      if ((serviceCronAvailable || gatewayAvailable) && api.pluginConfig?.capacityReview) {
        const serviceCron = context.getCron?.();
        capacityReview = createCapacityReviewService({ metadata: metadataService, sourceService, scheduler: serviceCron, gateway: serviceCron ? undefined : api.runtime.gateway, config: api.pluginConfig.capacityReview });
        await capacityReview.reconcileSchedule();
        assertActive();
      }
      const activatedSources = sourceService;
      topicService = createTopicService({
        metadata: activatedMetadata, api, noteVaultRoot: api.pluginConfig?.topics?.noteRoot,
        sessionsAvailable: () => activation === owner && !stopPromise && sourceService === activatedSources &&
          !activatedSources.closed && activatedSources.capabilities.sessions?.available === true
      });
      // A running Gateway is insufficient evidence that existing Topics and
      // their Main conversations survived startup. Report the bounded audit
      // without making an unavailable Note source hide healthy Conversations.
      try {
        const discoverability = await inspectTopicDiscoverability({ metadata: metadataService, topics: topicService, sources: sourceService });
        api.logger?.info?.(`Command Center discoverability ${JSON.stringify(discoverability)}`);
      } catch (error) {
        api.logger?.error?.(`Command Center discoverability ${JSON.stringify({ code: error?.code ?? 'topic-discoverability-check-failed', ...(error?.summary ? { summary: error.summary } : {}) })}`);
      }
      assertActive();
      releaseTopicMaintenanceOwners = publishTopicMaintenanceOwners(Object.freeze({ sourceService, metadata: metadataService, capacityReview, dailyWorkspace,
        interpretClarification: (input, runtime) => service.openLoopsInterpretClarification(input, runtime) }));
      if (FIRST_LIVE_FEATURES.dashboard) {
        try {
          await refreshStartupReminderAttention({ sources: sourceService, metadata: activatedMetadata,
            getCron: serviceCronAvailable ? () => context.getCron() : undefined, assertActive });
        }
        catch { api.logger?.warn?.('Command Center could not refresh Reminder attention during startup.'); }
        assertActive();
        dashboardService = createDashboardService({
          sourceService,
          attentionService,
          metadata: metadataService,
          dailyWorkspace,
          now: () => new Date().toISOString(),
          timeZone: api.config?.agents?.defaults?.userTimezone ?? 'UTC',
          navigationResolver: async (record) => {
            const referenceId = record?.sourceReferenceId;
            const topicId = record?.topicId;
            if (typeof referenceId !== 'string' || typeof topicId !== 'string') return undefined;
            const reference = metadataService.getSourceReference?.(referenceId);
            if (!reference || reference.topicId !== topicId) return undefined;
            if (reference.sourceKind === 'session') {
              try {
                const navigation = await sourceService.sessionsNavigate({ schemaVersion: 1, topicId, referenceId });
                if (navigation?.sessionKey && navigation?.sessionId) return Object.freeze({ kind: 'session', topicId, referenceId, sessionKey: navigation.sessionKey, sessionId: navigation.sessionId, verified: true });
              } catch { return undefined; }
            }
            return Object.freeze({ kind: 'source', topicId, referenceId, sourceKind: reference.sourceKind, verified: true });
          }
        });
      }
      // Startup can read a bound Reminder through the service handle.
      // Authenticated callers retain ownership of full inventory refreshes.
      const workerConfig = api.pluginConfig?.clarificationWorker;
      if (workerConfig?.enabled === true) {
        if (typeof api.runtime?.llm?.complete !== 'function' || !openLoopReminders || typeof workerConfig.notBefore !== 'string'
          || !Number.isFinite(Date.parse(workerConfig.notBefore)))
          throw new SourceServiceError('capability-unavailable', 'The configured clarification worker needs an isolated model completion capability and valid admission time.');
        const admissionTime = workerConfig.notBefore;
        const assertCurrent = () => {
          if (stopPromise || metadataService !== activatedMetadata || api.pluginConfig?.clarificationWorker !== workerConfig
            || workerConfig.enabled !== true || workerConfig.notBefore !== admissionTime)
            throw new SourceServiceError('capability-unavailable', 'The clarification worker activation has ended.');
        };
        const reminderCron = createReminderServiceCronTransport({ getCron: () => context.getCron?.(), assertCurrent });
        clarificationWorker = createClarificationWorker({ metadata: activatedMetadata,
          complete: request => api.runtime.llm.complete(request),
          // The interpretation commits one durable decision first. Native
          // follow-up belongs to this registered service's recovery pass; a
          // background timer cannot borrow an authenticated Gateway caller.
          interpret: input => service.openLoopsInterpretClarification(input, { processorCapability, assertCurrent, deferFollowUp: true }),
          followUp: async receipt => {
            assertCurrent();
            const result = await afterDecisionCommit({ schemaVersion: 1, disposition: 'duplicate', loop: receipt.loop,
              ...(receipt.followUpIntent ? { followUpIntent: receipt.followUpIntent } : {}),
              ...(receipt.supportingNoteTarget ? { supportingNoteTarget: receipt.supportingNoteTarget } : {}) },
            receipt.logicalOperationId, { gateway: reminderCron });
            assertCurrent();
            return result;
          },
          assertCurrent, notBefore: admissionTime });
        const enqueueRun = work => {
          const previous = clarificationWorkerRun;
          const run = Promise.resolve(previous).catch(() => {}).then(() => { assertCurrent(); return work(); });
          clarificationWorkerRun = run;
          const release = () => { if (clarificationWorkerRun === run) clarificationWorkerRun = undefined; };
          void run.then(release, release);
          return run;
        };
        enqueueClarificationWorkerRun = enqueueRun;
        const intervalMs = (workerConfig.intervalSeconds ?? 300) * 1000;
        const tick = async () => {
          assertCurrent();
          if (clarificationWorkerRun) return;
          await enqueueRun(async () => {
            const recovery = await clarificationWorker.runFollowUpPage({ ...(clarificationFollowUpCursor ? { cursor: clarificationFollowUpCursor } : {}) });
            assertCurrent();
            clarificationFollowUpCursor = recovery.nextCursor;
            const pending = await clarificationWorker.runPage({ ...(clarificationWorkerCursor ? { cursor: clarificationWorkerCursor } : {}) });
            assertCurrent();
            clarificationWorkerCursor = pending.nextCursor;
          });
        };
        const schedule = () => {
          clarificationWorkerTimer = setTimeout(async () => {
            try { await tick(); }
            catch (error) { if (!stopPromise) api.logger?.warn?.(`Command Center clarification worker ${typeof error?.code === 'string' ? error.code : 'failed'}`); }
            finally {
              if (!stopPromise && metadataService === activatedMetadata) schedule();
            }
          }, intervalMs);
          clarificationWorkerTimer.unref?.();
        };
        schedule();
      }
      return migrationResult;
      } catch (error) {
        if (activation === owner) closeActivation();
        throw error;
      }
    },
    stop() {
      if (stopPromise) return stopPromise;
      stopPromise = Promise.resolve().then(() => {
        // Do not retain an old host activation's capability across a restart.
        // The release closure cannot clear a capability installed by its successor.
        closeActivation();
      });
      return stopPromise;
    },
    get sourceService() { return sourceService; },
    get topicService() { return topicService; },
    // The working-Note tool is part of this activation, not a consumer of an
    // arbitrary Source-service projection. Keep its two durable owners paired
    // at the owning activation boundary so a host tool invocation cannot
    // depend on a secondary public-property lookup.
    getTopicMaintenanceOwners() {
      return sourceService && metadataService ? { sourceService, metadata: metadataService } : readTopicMaintenanceOwners() ?? {};
    },
    acceptedChatCaptureAccept(input, runtime) {
      if (!FIRST_LIVE_FEATURES.acceptedChatCapture) unavailable('acceptedChatCapture');
      requireOperational();
      return createAcceptedChatReplayService({ metadata: metadataService, sourceService }).accept(input, runtime);
    },
    acceptedChatCaptureLoad(input, runtime) {
      if (!FIRST_LIVE_FEATURES.acceptedChatCapture) unavailable('acceptedChatCapture');
      requireOperational();
      return createAcceptedChatReplayService({ metadata: metadataService, sourceService }).load(input, runtime);
    },
    acceptedChatCaptureReplay(input, runtime) {
      if (!FIRST_LIVE_FEATURES.acceptedChatCapture) unavailable('acceptedChatCapture');
      requireOperational();
      return createAcceptedChatReplayService({ metadata: metadataService, sourceService }).replay(input, runtime);
    },
    get capacityReview() { return capacityReview ?? readTopicMaintenanceOwners()?.capacityReview; },
    get dailyWorkspace() { return dailyWorkspace ?? readTopicMaintenanceOwners()?.dailyWorkspace; },
    async runClarificationWorkerOnce(input = {}) {
      const worker = clarificationWorker;
      const enqueueRun = enqueueClarificationWorkerRun;
      if (!worker || !enqueueRun) throw new SourceServiceError('capability-unavailable', 'The clarification worker is not enabled.');
      return enqueueRun(async () => {
        const recovery = await worker.runFollowUpPage({ ...(input.recoveryCursor ? { cursor: input.recoveryCursor } : {}) });
        const pending = await worker.runPage(input);
        return Object.freeze({ ...pending, recovered: recovery.results, nextRecoveryCursor: recovery.nextCursor });
      });
    },
    get attentionService() { return attentionService; },
    get maintenanceService() { return undefined; },
    get searchService() { return undefined; },
    get searchRebuildService() { return undefined; },
    get dashboardService() { return dashboardService; },
    get notificationService() { return undefined; },
    get topicAnalysisRunner() { return undefined; },
    get topicAnalysisSchedule() { return undefined; },
    get topicReview() { return undefined; },
    topicAnalysisRead() { return refuseDeferred('analysis'); },
    topicAnalysisRun() { return refuseDeferred('analysis'); },
    topicAnalysisScheduleUpdate() { return refuseDeferred('analysis'); },
    topicReviewGet() { return refuseDeferred('analysis'); },
    topicReviewDecide() { return refuseDeferred('analysis'); },
    topicReviewSnooze() { return refuseDeferred('analysis'); },
    topicReviewCheckpoint() { return refuseDeferred('analysis'); },
    topicReviewApply() { return refuseDeferred('analysis'); },
    async dashboardGet(input = {}, runtime = {}) {
      requireOperational();
      if (!dashboardService) return unavailable('dashboard');
      try { await sourceService?.refreshReminderAttention?.(); } catch { /* unavailable scheduler rows are omitted */ }
      const request = { ...input };
      delete request.requestId;
      const dashboard = await dashboardService.get(request, FIRST_LIVE_FEATURES.billActions
        ? bindings => service.billActionsList({ schemaVersion: 1 }, runtime, bindings) : undefined);
      if (FIRST_LIVE_FEATURES.billActions) runtime.assertCurrent();
      if (!runtime.financePlanAuthority) return dashboard;
      return withFinancePlan(runtime, (metadata, principalId, assertCurrent) => {
        const today = savingsToday(new Date(dashboard.serverTime));
        const dates = metadata.listSavingsReviewDates({ topicIds: dashboard.topics.map(topic => topic.topicId), principalId }, assertCurrent);
        return { ...dashboard, savingsReviews: dates.map(date => ({ ...date, due: date.dueOn <= today })) };
      });
    },
    mailboxBindings({ topicId }, runtime) { return topicMailbox(topicId, runtime).bindings(); },
    mailboxList({ topicId, input }, runtime) { return topicMailbox(topicId, runtime).list(input); },
    mailboxReview({ topicId, input }, runtime) { return topicMailbox(topicId, runtime).review(input); },
    mailboxRecord({ topicId, input }, runtime) { return topicMailbox(topicId, runtime).record(input); },
    financePlanGet({ topicId }, runtime) {
      return withFinancePlan(runtime, (metadata, principalId, assertCurrent) => ({
        saved: metadata.getFinancePlan({ topicId, principalId }, assertCurrent)
      }));
    },
    financeStatementSelections({ topicId }, runtime) {
      return withFinancePlan(runtime, (metadata, principalId, assertCurrent) =>
        metadata.getFinanceStatementSelections({ topicId, principalId }, assertCurrent));
    },
    financeStatementSelectionsSave(params, runtime) {
      return withFinancePlan(runtime, (metadata, principalId, assertCurrent) => metadata.saveFinanceStatementSelections(
        { ...params, principalId }, assertCurrent, async selections => {
          if (typeof runtime.requestFinanceKnowledge !== 'function') {
            throw new SourceServiceError('capability-unavailable', 'The authenticated Knowledge reader is unavailable.');
          }
          const signal = runtime.signal ?? new AbortController().signal;
          const reader = createTopicKnowledgeReader({
            connection: { connected: true, canRead: true }, request: runtime.requestFinanceKnowledge
          }, signal);
          try {
            for (const selection of selections) await readSelectedFinanceStatement(reader, selection, signal);
            if (selections.length > 1) {
              for (const selection of selections) await findSelectedFinanceStatement(reader, selection);
            }
          } catch {
            assertCurrent();
            throw new SourceServiceError('not-applied', 'A selected original or its account coverage could not be verified in Knowledge.');
          }
          assertCurrent();
        }));
    },
    financePlanBills({ topicId, linkedIds }, runtime) {
      return withFinancePlan(runtime, (metadata, _principalId, assertCurrent) => metadata.listFinancePlanBills({
        topicId, linkedIds, timeZone: api.config?.agents?.defaults?.userTimezone ?? 'UTC'
      }, assertCurrent));
    },
    financePlanSave({ topicId, expectedRevision, expectedTopicRevision, logicalOperationId, input }, runtime) {
      return withFinancePlan(runtime, (metadata, principalId, assertCurrent) => metadata.saveFinancePlan({
        topicId, principalId, expectedRevision, expectedTopicRevision, logicalOperationId, input,
        timeZone: api.config?.agents?.defaults?.userTimezone ?? 'UTC'
      }, assertCurrent));
    },
    financeShoppingPlans({ topicId }, runtime) {
      return withFinancePlan(runtime, (metadata, principalId, assertCurrent) =>
        metadata.listShoppingPlans({ topicId, principalId }, assertCurrent));
    },
    financeShoppingPlanSave({ topicId, expectedRevision, expectedTopicRevision, logicalOperationId, input }, runtime) {
      return withFinancePlan(runtime, (metadata, principalId, assertCurrent) => metadata.saveShoppingPlan({
        topicId, principalId, expectedRevision, expectedTopicRevision, logicalOperationId, input,
        timeZone: api.config?.agents?.defaults?.userTimezone ?? 'UTC'
      }, assertCurrent));
    },
    financeSavingsWatch({ topicId }, runtime) {
      return withFinancePlan(runtime, (metadata, principalId, assertCurrent) => ({
        ...metadata.getSavingsWatch({ topicId, principalId }, assertCurrent), today: savingsToday(),
        timeZone: api.config?.agents?.defaults?.userTimezone ?? 'UTC'
      }));
    },
    financeInsuranceSchedulePreview(request, runtime) {
      return withInsuranceReview(request, runtime, (_metadata, _assertCurrent, { preview }, reviewDigest) =>
        ({ ...preview, reviewDigest, canStage: FIRST_LIVE_FEATURES.insuranceCollectionStaging }));
    },
    financeInsuranceScheduleStage(request, runtime) {
      return withInsuranceReview(request, runtime, async (metadata, assertCurrent, review, reviewDigest) => {
        const sources = sourceService;
        if (request.reviewDigest !== reviewDigest) throw new SourceServiceError('conflict', 'The insurance evidence changed. Review the current schedule before staging.');
        if (!review.preview.sources.some(item => item.version)) throw new SourceServiceError('not-applied', 'Verify at least one linked record before staging an insurance check.');
        if (!sources || !runtime.insuranceScheduler) throw new SourceServiceError('capability-unavailable', 'The native Scheduler is unavailable.');
        const reference = metadata.listSourceReferences(review.topicId).filter(item =>
          item.sourceSystem === 'openclaw' && item.sourceKind === 'session' && metadata.getSessionState(item.referenceId)?.isPrimary);
        if (reference.length !== 1) throw new SourceServiceError('not-applied', 'An open Main conversation is required to stage this check.');
        const referenceId = reference[0].referenceId;
        const parent = await resolveInsuranceParent(sources, { topicId: review.topicId, referenceId }, assertCurrent);
        const runId = assertLogicalOperationId(request.logicalOperationId);
        const approval = metadata.prepareInsuranceSchedule({ ...review, parent, runId }, assertCurrent);
        const assertReviewed = () => {
          assertCurrent();
          if (sourceService !== sources || !metadata.getCurrentInsuranceSchedule(approval.runId)) {
            throw new SourceServiceError('conflict', 'The insurance schedule approval is stale.');
          }
        };
        const observed = await readStagedInsuranceSchedule(approval, runtime.insuranceScheduler, assertReviewed,
          () => metadata.getInsuranceScheduleReceipt(approval.runId));
        await verifyInsuranceParent(sources, approval, assertReviewed);
        if (observed.status === 'staged') return { ...observed, runId: approval.runId };
        await submitInsuranceSchedule(approval, assertReviewed, runtime.dispatchInsuranceTurn);
        return { ...observed, runId: approval.runId };
      });
    },
    financeInsuranceScheduleStatus({ topicId, runId }, runtime) {
      return withFinancePlan(runtime, async (metadata, principalId, assertCurrent) => {
        const sources = sourceService;
        if (!sources || !runtime.insuranceScheduler) throw new SourceServiceError('capability-unavailable', 'The native Scheduler is unavailable.');
        const reviewed = () => {
          assertCurrent();
          if (sourceService !== sources) throw new SourceServiceError('capability-unavailable', 'The insurance schedule owner changed.');
          const approval = metadata.getCurrentInsuranceSchedule(runId);
          if (!approval || approval.topicId !== topicId || approval.principalId !== principalId) {
            throw new SourceServiceError('not-applied', 'The current insurance approval is unavailable.');
          }
          return approval;
        };
        const approval = reviewed();
        await verifyInsuranceParent(sources, approval, reviewed);
        const status = await readStagedInsuranceSchedule(approval, runtime.insuranceScheduler, reviewed,
          () => metadata.getInsuranceScheduleReceipt(runId));
        await verifyInsuranceParent(sources, approval, reviewed);
        return status;
      });
    },
    async currentInsuranceSchedule(context) {
      const { runId, sessionKey, sessionId } = context ?? {};
      const metadata = metadataService;
      const sources = sourceService;
      if (typeof runId !== 'string' || !sessionKey || !sessionId || !metadata || !sources || recoveryOnly) return null;
      const approval = metadata.getCurrentInsuranceSchedule(runId);
      if (approval?.parent.sessionKey !== sessionKey || approval.parent.sessionId !== sessionId) return null;
      await verifyInsuranceParent(sources, approval, () => {
        if (recoveryOnly || metadata !== metadataService || sources !== sourceService || !metadata.getCurrentInsuranceSchedule(runId)) {
          throw new SourceServiceError('conflict', 'The insurance schedule approval is stale.');
        }
      });
      return approval;
    },
    async recordInsuranceScheduleReceipt(context, receipt) {
      const metadata = metadataService;
      if (!await this.currentInsuranceSchedule(context) || metadata !== metadataService || recoveryOnly) return;
      metadata.recordInsuranceScheduleReceipt(context.runId, receipt);
    },
    financeRetailerSchedulePreview({ topicId, expectedRevision, expectedTopicRevision }, runtime) {
      return withFinancePlan(runtime, async (metadata, principalId, assertFinanceCurrent) => {
        const currentSettings = () => {
          const state = metadata.getSavingsWatch({ topicId, principalId }, assertFinanceCurrent);
          if (state.revision !== expectedRevision || metadata.getTopic(topicId)?.revision !== expectedTopicRevision) {
            throw new SourceServiceError('conflict', 'The Topic or saved collection settings changed. Refresh watched sources before reviewing.');
          }
          return state.retailerCollection;
        };
        const collection = currentSettings();
        if (!collection?.nodeId) throw new SourceServiceError('not-applied', 'Save a listing, Computer Use node and time before reviewing the schedule.');
        const { source, count, size, unit, store, area, channel, listingUrl, localTime, timeZone } = collection;
        const { productName, nodeName } = await verifyRetailerCollection({ action: 'collect-daily', source, collection }, {
          request: runtime.requestFinanceKnowledge, listNodes: runtime.listRetailerNodes, assertCurrent: currentSettings, signal: runtime.signal
        });
        currentSettings();
        const [hour, minute] = localTime.split(':').map(Number);
        return { revision: expectedRevision, productName, count, size, unit, store, area, channel, listingUrl, nodeName,
          localTime, timeZone, cron: `${minute} ${hour} * * *` };
      });
    },
    financeSavingsWatchSave({ topicId, expectedRevision, expectedTopicRevision, logicalOperationId, input }, runtime) {
      return withFinancePlan(runtime, (metadata, principalId, assertCurrent) => metadata.saveSavingsWatch({
        topicId, principalId, expectedRevision, expectedTopicRevision, logicalOperationId, input
      }, assertCurrent, settings => verifyRetailerCollection(settings, {
        request: runtime.requestFinanceKnowledge, listNodes: runtime.listRetailerNodes, assertCurrent, signal: runtime.signal
      })));
    },
    financeSavingsReminder(input, runtime) {
      return withSavingsReminder(input, runtime, owner => owner.inspect());
    },
    financeSavingsReminderSave(request, runtime) {
      assertNoUnexpectedKeys(request.input, ['action', 'expectedConfigRevision', 'timeZone'], 'Savings Review Reminder');
      const { action, expectedConfigRevision, timeZone } = request.input;
      if (!['set', 'pause'].includes(action) || typeof timeZone !== 'string' || (expectedConfigRevision !== null &&
          (typeof expectedConfigRevision !== 'string' || !expectedConfigRevision.trim() || expectedConfigRevision.length > 300)) ||
          (action === 'pause' && expectedConfigRevision === null)) {
        throw new SourceServiceError('invalid-request', 'Review the exact schedule and its current version.');
      }
      return withSavingsReminder(request, runtime, (owner, cadence) => owner.save({
        action, expectedConfigRevision, logicalOperationId: request.logicalOperationId, cadence
      }));
    },
    financeSubscriptionReviews({ topicId }, runtime) {
      return withFinancePlan(runtime, (metadata, principalId, assertCurrent) =>
        metadata.listSubscriptionReviews({ topicId, principalId }, assertCurrent));
    },
    financeSubscriptionSave({ topicId, expectedRevision, expectedTopicRevision, logicalOperationId, input }, runtime) {
      return withFinancePlan(runtime, (metadata, principalId, assertCurrent) => metadata.saveSubscriptionReview({
        topicId, principalId, expectedRevision, expectedTopicRevision, logicalOperationId, input
      }, assertCurrent));
    },
    financeSubscriptionObserve({ topicId, expectedRevision, expectedTopicRevision, logicalOperationId, input }, runtime) {
      return withFinancePlan(runtime, (metadata, principalId, assertCurrent) => metadata.observeSubscriptionCharge({
        topicId, principalId, expectedRevision, expectedTopicRevision, logicalOperationId, input
      }, assertCurrent, observed => verifySubscriptionChargeEvidence(observed, {
        request: runtime.requestFinanceKnowledge, assertCurrent, signal: runtime.signal
      })));
    },
    supplierOutboundInspect(input, runtime) {
      const { metadata, principalId, current } = supplierContext(runtime, input.topicId);
      const approval = metadata.inspectSupplierOutbound({ topicId: input.topicId, principalId }, current);
      const emailAccounts = supplierProvider === undefined && FIRST_LIVE_FEATURES.liveSupplierOutbound
        ? outbound.accounts(principalId, input.topicId) : [];
      return { providerAvailable: approval ? canUseSupplierProvider(approval, 'reconcile') : canUseSupplierProvider(approval) || emailAccounts.length > 0,
        approval: publicApproval(approval), ...(emailAccounts.length ? { emailAccounts } : {}) };
    },
    supplierOutboundPurchases(input, runtime) {
      const { metadata, principalId, current } = supplierContext(runtime, input.topicId);
      return { purchases: metadata.listConfirmedSupplierPurchases(input.topicId, current, input.view === 'source' ? principalId : null) };
    },
    researchEquipmentLinks(input, runtime) {
      return withResearchEquipment(input, runtime, (metadata, request, current) => metadata.listResearchEquipmentLinks(request, current));
    },
    researchEquipmentLinkSave(input, runtime) {
      return withResearchEquipment(input, runtime, (metadata, request, current) => metadata.saveResearchEquipmentLink(
        request, current, () => verifyResearchEquipmentSource(request, {
          request: runtime.requestResearchKnowledge, assertCurrent: current, signal: runtime.signal
        })));
    },
    async supplierOutboundReview(input, runtime) {
      const { metadata, principalId, topic, current } = supplierContext(runtime, input.input?.topicId);
      if (input.input.expectedTopicRevision !== topic.revision) throw new SourceServiceError('conflict', 'The Topic changed. Open it again before reviewing this request.');
      const identity = { principalId, logicalOperationId: input.logicalOperationId };
      const draft = reviewSupplierOutbound(input.input, identity).draft;
      const approval = reviewSupplierOutbound(outbound.bindReview?.(draft, principalId) ?? draft, identity);
      const providerAvailable = canUseSupplierProvider(approval);
      if (draft.quoteEmail && providerAvailable) {
        await outbound.verifyQuoteEmail?.(approval, () => {
          current();
          if (metadata.getTopic(topic.topicId)?.revision !== topic.revision) throw new SourceServiceError('conflict', 'The Topic changed. Review the quote again.');
        });
      }
      return { providerAvailable, approval: publicApproval(approval) };
    },
    async supplierOutboundAct(input, runtime) {
      const { metadata, principalId, current } = supplierContext(runtime, input.input?.topicId);
      const approval = supplierProvider === undefined && input.input?.provider === 'microsoft-graph'
        ? reviewSupplierOutbound(input.input, { principalId, logicalOperationId: input.logicalOperationId }) : null;
      if (!canUseSupplierProvider(approval, input.action)) throw new SourceServiceError('capability-unavailable', 'This exact supplier request has no authorized provider.');
      const workflow = createSupplierOutbound({ metadata, provider: outbound });
      const operation = { operationId: input.logicalOperationId, approvedDigest: input.previewDigest, draft: input.input };
      const authority = { principalId, isCurrent(intent) { current(); return outbound.authorize(intent, input.action) === true; } };
      return input.action === 'reconcile' ? workflow.reconcile(operation, authority) : workflow.send(operation, authority);
    },
    async billActionsList(input = {}, runtime = {}, plannerBindings) {
      const rows = await billAdapter(runtime, plannerBindings).list(billInput(input));
      runtime.assertCurrent();
      const userTimeZone = api.config?.agents?.defaults?.userTimezone;
      return Object.freeze({ ...rows, rows: rows.rows.map(row => billRow(row, runtime)),
        ...(typeof userTimeZone === 'string' && userTimeZone.trim() ? { userTimeZone } : {}) });
    },
    async billActionsRead(input = {}, runtime = {}) {
      const row = await billAdapter(runtime).read(billInput(input));
      runtime.assertCurrent();
      return billRow(row, runtime);
    },
    billActionsAdmit(input = {}, runtime = {}) { return billAdapter(runtime).admit(billInput(input)); },
    billActionsHandle(input = {}, runtime = {}) { return billAdapter(runtime).handle(billInput(input)); },
    billActionsDefer(input = {}, runtime = {}) { return billAdapter(runtime).defer(billInput(input)); },
    billActionsReconcile(input = {}, runtime = {}) { return billAdapter(runtime).reconcile(billInput(input)); },
    async conversationPlansMessages(input, runtime) { return { messages: await (await conversationPlans(runtime)).messages(billInput(input)) }; },
    async conversationPlansTrack(input, runtime) { return (await conversationPlans(runtime)).track(billInput(input)); },
    async conversationPlansReconcile(input, runtime) { return (await conversationPlans(runtime)).reconcile(billInput(input)); },
    async conversationPlansList(input, runtime) { return (await conversationPlans(runtime)).list(billInput(input)); },
    intakeReviewList(input = {}, runtime = {}) {
      requireOperational();
      return createIntakeReviewService({ metadata: metadataService }).list(input, runtime.assertCurrent);
    },
    intakeReviewGet(input = {}, runtime = {}) {
      requireOperational();
      return createIntakeReviewService({ metadata: metadataService, sourceService }).get(input, runtime.assertCurrent);
    },
    briefingSetRead(input = {}) { requireOperational(); return dailyWorkspace.setBriefingRead(input); },
    routineDecide(input = {}) { requireOperational(); return dailyWorkspace.decideRoutine(input); },
    attentionDiscover({ kind, offset, limit, filters, planId }, runtime) {
      const { sessionKey, sessionId, assertCurrent } = runtime;
      return withCurrentAttentionConversation({ sessionKey, sessionId }, {
        assertCurrent,
        // A native tool has the current incarnation from the host grant.
        // It has no dispatcher and cannot describe a caller-selected Session.
        readSession: key => key === sessionKey ? { key, sessionId } : undefined
      }, async (binding, owners) => {
        const { metadata, sources } = owners;
        const topic = metadata.getTopic(binding.topicId);
        const scope = { topicId: binding.topicId, revision: topic.revision, name: topic.name };
        const notePage = kind === 'notes'
          ? await sources.notesBrowse({ topicId: scope.topicId, offset, limit, observe: false })
          : null;
        const observedBefore = notePage && new Map(notePage.notes.map(({ sourceReference: { referenceId } }) =>
          [referenceId, metadata.getSourceReference(referenceId)?.observedRevision]));
        await owners.revalidate();
        if (metadata.getTopic(scope.topicId)?.revision !== scope.revision) {
          throw new SourceServiceError('conflict', 'The Conversation Topic changed during discovery.');
        }
        if (kind === 'topics') return { schemaVersion: 1, topics: offset === 0 ? [scope] : [], nextOffset: null };
        if (kind === 'plans') return { schemaVersion: 1, topic: scope,
          ...metadata.listAttentionPlansPage({ offset, limit, planId }, binding) };
        if (notePage) {
          const notes = notePage.notes.flatMap(note => {
            const { referenceId } = note.sourceReference;
            const retained = metadata.getSourceReference(referenceId);
            if (retained?.topicId !== scope.topicId || retained.sourceSystem !== 'obsidian' || retained.sourceKind !== 'note' ||
                retained.externalSourceId !== note.sourceReference.externalSourceId) return [];
            if (retained.observedRevision !== observedBefore.get(referenceId) && retained.observedRevision !== note.revision) {
              throw new SourceServiceError('conflict', 'A Note was updated during discovery. Refresh the inventory.');
            }
            return [{ referenceId, observedRevision: note.revision, name: note.path.split('/').at(-1) }];
          });
          return { schemaVersion: 1, topic: scope, notes, nextOffset: notePage.nextOffset };
        }
        const page = metadata.listOpenLoopsPage({ offset, limit, filters: { ...filters, topicId: scope.topicId }, conversation: binding });
        const cards = page.loops.map(loop => {
          const { loopId, revision, title, state, dueAt, dueDate, dueTimeZone } = loop;
          const originId = loop.evidenceObservationIds.find(id => id.startsWith('attention-plan-observation:'));
          const origin = originId && metadata.getOpenLoopObservation(originId);
          const plan = origin?.source?.system === 'command-center' && origin.source.kind === 'attention-plan' &&
            origin.topicId === scope.topicId && origin.facts.referenceId === binding.referenceId && origin.facts.sessionId === sessionId
            ? { planId: origin.facts.planId, stepId: origin.facts.stepId }
            : undefined;
          return { loopId, revision, title, state, dueAt, dueDate, dueTimeZone, plan };
        });
        return { schemaVersion: 1, topic: scope, cards, nextOffset: page.nextOffset };
      });
    },
    attentionPlanPreview(input, runtime = {}) {
      return withCurrentAttentionConversation(input, runtime, async (binding, owners) => {
        let { draft } = input;
        if (draft === undefined) {
          if (typeof runtime.readPlanHistory !== 'function') throw new SourceServiceError('capability-unavailable', 'The signed Conversation history reader is unavailable.');
          const history = await runtime.readPlanHistory(binding.sessionKey);
          owners.assertCurrent();
          draft = readAttentionPlanProposal(history, binding);
        }
        const preservedStepIds = owners.metadata.readPreservedAttentionPlanSteps(draft, binding);
        const revisionTargets = owners.metadata.readAttentionPlanRevisionTargets(draft, binding);
        const completedDependencies = owners.metadata.readCompletedAttentionPlanDependencies(draft, binding);
        const now = Date.now();
        const preview = previewAttentionPlan(draft, now, { preservedStepIds, revisionTargets, completedDependencies, canScheduleReminder: runtime.canScheduleReminder });
        return withAttentionPlanNotes(preview.steps.filter(step => !preservedStepIds.has(step.stepId)), owners, async ({ links, assertNotesCurrent }) => {
          if (links.size) { await owners.revalidate(); assertNotesCurrent(); }
          const topic = owners.metadata.getTopic(owners.topicId);
          if (topic?.lifecycle !== 'active' || topic.paraCategory === 'archive') throw new SourceServiceError('unavailable', 'The current Conversation Topic is unavailable.');
          if (links.size) {
            const afterRead = previewAttentionPlan(draft, now, {
              preservedStepIds: owners.metadata.readPreservedAttentionPlanSteps(draft, binding),
              revisionTargets: owners.metadata.readAttentionPlanRevisionTargets(draft, binding),
              completedDependencies: owners.metadata.readCompletedAttentionPlanDependencies(draft, binding),
              canScheduleReminder: runtime.canScheduleReminder
            });
            if (afterRead.previewDigest !== preview.previewDigest) throw new SourceServiceError('conflict', 'An Attention card changed while reading the draft.');
          }
          const steps = preview.steps.map(step => {
            const loop = owners.metadata.inspectAttentionPlanStep(preview.planId, step.stepId, binding);
            const series = readAttentionPlanSeries(loop, binding, owners.metadata);
            const revisionReason = step.revise ? owners.metadata.readAttentionPlanRevisionReason(preview.planId, step, binding) : undefined;
            const completed = step.dependsOn.filter(id => completedDependencies.has(id));
            return { ...reviewPlanStep(step, loop, revisionReason, runtime.canScheduleReminder), ...(completed.length ? { completedDependencies: completed } : {}),
              ...(loop ? { loopId: loop.loopId } : {}), ...(series ? { series } : {}) };
          });
          return { schemaVersion: 1, status: 'draft-preview', planId: preview.planId, previewDigest: preview.previewDigest, draft, steps,
            topic: { topicId: topic.topicId, revision: topic.revision }, notes: [...links].map(([stepId, note]) => ({ stepId, note })) };
        });
      });
    },
    attentionPlanConfirm(input, runtime = {}) {
      const { draft, previewDigest, logicalOperationId, expectedTopicRevision } = input;
      return withCurrentAttentionConversation(input, runtime, async (binding, owners) => {
        const { metadata, sources, assertCurrent } = owners;
        sources.requireTopicService({ topicId: binding.topicId }, { write: true, requiredSourceKinds: ['session'] });
        const authority = { ...binding, principalId: runtime.principalId, expectedTopicRevision, assertCurrent, canScheduleReminder: runtime.canScheduleReminder };
        const command = { logicalOperationId, previewDigest, draft };
        const assertReminderCurrent = attentionReminderPublicationGuard(binding, expectedTopicRevision, owners);
        let receipt;
        try {
          receipt = metadata.getAttentionPlanConfirmationReceipt(command, authority);
          if (!receipt) {
            const preserved = metadata.readPreservedAttentionPlanSteps(draft, binding);
            const newSteps = draft.steps.filter(step => !step.revise && !preserved.has(step.stepId.trim()));
            receipt = await withAttentionPlanNotes(newSteps, owners, async ({ links, assertNotesCurrent }) => {
              if (links.size) { await owners.revalidate(); assertNotesCurrent(); }
              return metadata.confirmAttentionPlanCards(command, { ...authority, assertNotesCurrent, noteLinks: links });
            });
          }
        } catch (error) {
          if (error instanceof CommandCenterMetadataError && ['invalid-request', 'unauthenticated', 'conflict'].includes(error.code)) {
            throw new SourceServiceError(error.code, error.message);
          }
          if (error instanceof CommandCenterMetadataError && error.code === 'open-loop-intent-mismatch') {
            throw new SourceServiceError('conflict', 'This confirmation was already recorded for different reviewed intent.');
          }
          throw error;
        }
        if (runtime.reminderRequest) await owners.revalidate();
        const result = await applyAttentionPlanReminders(receipt, { metadata, coordinator: sources.coordinator,
          nativeRequest: runtime.reminderRequest, assertCurrent: assertReminderCurrent });
        return { ...result, steps: result.steps.map(step => {
          if (!step.note) return step;
          const reference = metadata.getSourceReference(step.note.referenceId);
          if (reference?.topicId === binding.topicId && reference.observedRevision === step.note.observedRevision) return step;
          const { note: _unavailable, ...rest } = step;
          return rest;
        }) };
      });
    },
    attentionOrganizationPreview(input, runtime = {}) {
      const { selection, organization, expectedTopicRevision } = input;
      return withCurrentAttentionConversation(input, runtime, async (binding, { metadata, assertCurrent, revalidate }) => {
        let draft = { selection, organization };
        let revision = expectedTopicRevision;
        if (selection === undefined && organization === undefined) {
          if (typeof runtime.readPlanHistory !== 'function') throw new SourceServiceError('capability-unavailable', 'The signed Conversation history reader is unavailable.');
          const history = await runtime.readPlanHistory(binding.sessionKey);
          await revalidate();
          draft = readAttentionOrganizationProposal(history, binding);
          revision = metadata.getTopic(binding.topicId)?.revision;
        }
        try {
          return metadata.previewAttentionOrganization(draft,
            { ...binding, principalId: runtime.principalId, expectedTopicRevision: revision, assertCurrent });
        } catch (error) {
          if (error instanceof CommandCenterMetadataError && ['invalid-request', 'unauthenticated', 'conflict', 'open-loop-intent-invalid'].includes(error.code)) {
            throw new SourceServiceError(error.code === 'open-loop-intent-invalid' ? 'invalid-request' : error.code, error.message);
          }
          throw error;
        }
      });
    },
    attentionOrganizationConfirm(input, runtime = {}) {
      const { selection, organization, expectedTopicRevision, previewDigest, logicalOperationId } = input;
      return withCurrentAttentionConversation(input, runtime, async (binding, owners) => {
        const { metadata, sources, assertCurrent } = owners;
        sources.requireTopicService({ topicId: binding.topicId }, { write: true, requiredSourceKinds: ['session'] });
        let recorded;
        try {
          recorded = metadata.confirmAttentionOrganization({ selection, organization, previewDigest, logicalOperationId },
            { ...binding, principalId: runtime.principalId, expectedTopicRevision, assertCurrent });
        } catch (error) {
          if (error instanceof CommandCenterMetadataError) {
            if (error.code === 'open-loop-intent-mismatch') throw new SourceServiceError('conflict', 'This organization batch ID belongs to different reviewed work.');
            if (['invalid-request', 'unauthenticated', 'conflict', 'open-loop-intent-invalid'].includes(error.code)) {
              throw new SourceServiceError(error.code === 'open-loop-intent-invalid' ? 'invalid-request' : error.code, error.message);
            }
          }
          throw error;
        }
        await owners.revalidate();
        const guard = attentionReminderPublicationGuard(binding, expectedTopicRevision, owners);
        const items = [];
        for (const { loop, ...item } of recorded.items) {
          guard();
          if (!loop) { items.push(item); continue; }
          const card = { ...item, revision: loop.revision, state: loop.state };
          if (metadata.getOpenLoop(loop.loopId)?.revision !== loop.revision) {
            items.push({ ...card, reminderStatus: 'superseded' });
            continue;
          }
          if (item.reminderEffect === 'unchanged') { items.push(card); continue; }
          const assertCardCurrent = () => {
            guard();
            if (metadata.getOpenLoop(loop.loopId)?.revision !== loop.revision) {
              throw new SourceServiceError('conflict', 'The card changed before Reminder reconciliation.');
            }
          };
          const gateway = runtime.organizationReminderGateway?.(assertCardCurrent);
          if (item.reminderEffect === 'reconcile' && !gateway) {
            items.push({ ...card, reminderStatus: 'unavailable' });
            continue;
          }
          try {
            const result = await reconcileOpenLoopReminder({ loop }, `attention-batch:${logicalOperationId}:${loop.loopId}`,
              { ...runtime, gateway, assertCurrent: assertCardCurrent });
            items.push({ ...card, reminderStatus: result.reminder?.status ?? 'none' });
          } catch (error) {
            items.push({ ...card, reminderStatus: ['conflict', 'not-applied', 'unknown'].includes(error?.code) ? error.code : 'unknown' });
          }
        }
        guard();
        return { schemaVersion: 1, confirmedAt: recorded.confirmedAt, items };
      });
    },
    attentionPlanOutcomeDraft(input, runtime = {}) {
      if (typeof runtime.readPlanHistory !== 'function') throw new SourceServiceError('capability-unavailable', 'The signed Conversation history reader is unavailable.');
      return withCurrentAttentionConversation(input, runtime, async (binding, owners) => {
        const history = await runtime.readPlanHistory(binding.sessionKey);
        await owners.revalidate();
        const { loop, note } = getAttentionOutcomeTarget(input.loopId, binding, owners.metadata);
        const topic = owners.metadata.getTopic(binding.topicId);
        const proposal = readAttentionOutcomeProposal(history, binding, loop.loopId);
        const reference = note && owners.metadata.getSourceReference(note.referenceId);
        const observedRevision = reference?.topicId === binding.topicId ? reference?.observedRevision : null;
        let recovery;
        if (observedRevision && runtime.principalId) {
          const pending = owners.metadata.readAttentionPoolRecovery(input, { ...binding, principalId: runtime.principalId, assertCurrent: owners.assertCurrent });
          if (pending && pending.retained.expectedRevision !== observedRevision) {
            const { id: _entryId, ...entry } = pending.retained.poolLogEntry;
            recovery = { originalId: pending.originalId, supersedes: pending.retained.logicalOperationId, observedRevision,
              expectedRevision: pending.recorded.revision, expectedTopicRevision: pending.topicRevision, entry };
          }
        }
        const report = proposal ? normalizeAttentionOutcome(proposal.pool && proposal.pool.observedRevision === undefined
          ? { ...proposal, pool: { ...proposal.pool, observedRevision } } : proposal, '00000000-0000-4000-8000-000000000000') : null;
        const editable = report && { kind: report.kind, detail: report.detail, ...(report.reviewAt ? { reviewAt: report.reviewAt } : {}),
          ...(report.pool ? { pool: { observedRevision: report.pool.observedRevision, at: report.pool.entry.at, kind: report.pool.entry.kind,
            additions: report.pool.entry.additions, ...(report.pool.entry.readings ? { readings: report.pool.entry.readings } : {}) } } : {}) };
        return { schemaVersion: 1, topicId: binding.topicId, loopId: loop.loopId, revision: loop.revision, topicRevision: topic.revision,
          ...(observedRevision ? { note: { name: note.name, observedRevision } } : {}), ...(recovery ? { noteRecovery: recovery } : {}), report: editable };
      });
    },
    attentionPlanOutcomeNoteRecovery(input, runtime = {}) {
      return withCurrentAttentionConversation(input, runtime, async (binding, owners) => {
        const { metadata, sources, assertCurrent } = owners;
        const { loopId, logicalOperationId, originalId, supersedes, observedRevision, expectedRevision, expectedTopicRevision } = input;
        const command = { loopId, logicalOperationId, originalId, supersedes, observedRevision, expectedRevision, expectedTopicRevision };
        sources.requireTopicService({ topicId: binding.topicId }, { write: true, requiredSourceKinds: ['session', 'note_folder'] });
        const authority = { ...binding, principalId: runtime.principalId, assertCurrent };
        try {
          return await withNoteFilesystemOwner(metadata, async () => {
            await owners.revalidate();
            let recorded = metadata.getAttentionPoolRecoveryReceipt(command, authority);
            if (!recorded) {
              const pending = metadata.readAttentionPoolRecovery(command, authority);
              if (!pending || pending.originalId !== command.originalId || pending.retained.logicalOperationId !== command.supersedes ||
                  pending.retained.expectedRevision === command.observedRevision) {
                throw new SourceServiceError('conflict', 'The saved Pool Log entry needs a fresh review.');
              }
              const target = getAttentionOutcomeTarget(input.loopId, binding, metadata);
              recorded = await withPreparedAttentionPoolLog(target, { pool: {
                observedRevision: command.observedRevision, entry: pending.retained.poolLogEntry
              } }, command.logicalOperationId, { ...owners, expectedTopicRevision: command.expectedTopicRevision }, (prepared, assertNoteCurrent) =>
                metadata.recordAttentionPoolRecovery(command, { ...authority, assertNoteCurrent }, prepared));
            }
            return publishAttentionPoolLog(recorded, { metadata, sources, assertCurrent });
          });
        } catch (error) {
          if (error instanceof CommandCenterMetadataError && ['conflict', 'open-loop-intent-mismatch'].includes(error.code)) {
            throw new SourceServiceError('conflict', 'The saved Pool Log entry needs a fresh review.');
          }
          throw error;
        }
      });
    },
    attentionPlanOutcome(input, runtime = {}) {
      return withCurrentAttentionConversation(input, runtime, async (binding, owners) => {
        const { metadata, sources, assertCurrent } = owners;
        sources.requireTopicService({ topicId: binding.topicId }, { write: true, requiredSourceKinds: ['session'] });
        const command = { loopId: input.loopId, logicalOperationId: assertLogicalOperationId(input.logicalOperationId),
          expectedRevision: input.expectedRevision, expectedTopicRevision: input.expectedTopicRevision,
          outcome: normalizeAttentionOutcome(input.report, input.logicalOperationId) };
        const authority = { ...binding, principalId: runtime.principalId, assertCurrent };
        try {
          let recorded = metadata.getAttentionPlanOutcomeReceipt(command, authority);
          if (!recorded) {
            const target = getAttentionOutcomeTarget(input.loopId, binding, metadata);
            recorded = await withPreparedAttentionPoolLog(target, command.outcome, command.logicalOperationId,
              { ...owners, expectedTopicRevision: command.expectedTopicRevision }, async (poolIntent, assertNoteCurrent) => {
                if (poolIntent) await owners.revalidate();
                return metadata.recordAttentionPlanOutcome(command, { ...authority, assertNoteCurrent }, poolIntent);
              });
          }
          const stop = metadata.getAttentionPlanReminderStop(recorded.loopId);
          const [result, reminderStopStatus] = await Promise.all([
            publishAttentionPoolLog(recorded, { metadata, sources, assertCurrent }),
            stop ? reconcilePlanReminderStop(stop, metadata, sources, { ...runtime, assertCurrent }) : undefined
          ]);
          return { ...result, ...(reminderStopStatus ? { reminderStopStatus } : {}) };
        } catch (error) {
          if (error instanceof CommandCenterMetadataError && ['conflict', 'invalid-request'].includes(error.code)) throw new SourceServiceError(error.code, error.message);
          if (error instanceof CommandCenterMetadataError && error.code === 'open-loop-intent-mismatch') throw new SourceServiceError('conflict', 'This outcome ID belongs to different reviewed work.');
          throw error;
        }
      });
    },
    attentionPlanReminderStatus(input, runtime = {}) {
      if (typeof runtime.readReminderJob !== 'function') throw new SourceServiceError('capability-unavailable', 'The native Reminder reader is unavailable.');
      return withCurrentAttentionConversation(input, runtime, async (binding, owners) => {
        let draft;
        if (input.fromChat) {
          if (typeof runtime.readPlanHistory !== 'function') throw new SourceServiceError('capability-unavailable', 'The signed Conversation history reader is unavailable.');
          const history = await runtime.readPlanHistory(binding.sessionKey);
          await owners.revalidate();
          draft = readAttentionNotificationProposal(history, binding, input.loopId);
        }
        const result = await readAttentionPlanReminderStatus({ ...input, notificationDraft: draft }, binding, {
          ...owners, readJob: runtime.readReminderJob, readRunChat: runtime.readReminderRunChat
        });
        if (!draft) return result;
        const selected = result.occurrences.find(row => row.occurrenceAt === draft.occurrenceAt &&
          row.reschedule?.expectedRevision === draft.expectedRevision);
        if (!selected || Date.parse(draft.at) <= Date.now() ||
            draft.occurrenceAt !== undefined && Date.parse(draft.at) <= Date.parse(selected.at)) {
          throw new SourceServiceError('conflict', 'The notification draft is out of date or the linked reminder is no longer pending.');
        }
        return { ...result, proposedAt: draft.at,
          ...(draft.occurrenceAt === undefined ? {} : { proposedOccurrenceAt: draft.occurrenceAt }) };
      });
    },
    attentionPlanReminderReschedule(input, runtime = {}) {
      return withCurrentAttentionConversation(input, runtime, async (binding, owners) => {
        owners.sources.requireTopicService({ topicId: binding.topicId }, { write: true, requiredSourceKinds: ['session'] });
        return await rescheduleAttentionPlanReminder(input, { ...binding, principalId: runtime.principalId }, { ...owners,
          coordinator: owners.sources.coordinator, nativeRequest: runtime.reminderRequest });
      });
    },
    attentionPlanReminderSkip(input, runtime = {}) {
      return withCurrentAttentionConversation(input, runtime, (binding, owners) => {
        owners.sources.requireTopicService({ topicId: binding.topicId }, { write: true, requiredSourceKinds: ['session'] });
        return skipAttentionPlanReminder(input, { ...binding, principalId: runtime.principalId }, { ...owners,
          coordinator: owners.sources.coordinator, nativeRequest: runtime.reminderRequest });
      });
    },
    attentionPlanReminderRepair(input, runtime = {}) {
      return withCurrentAttentionConversation(input, runtime, async (binding, owners) => {
        owners.sources.requireTopicService({ topicId: binding.topicId }, { write: true, requiredSourceKinds: ['session'] });
        await owners.revalidate();
        return repairAttentionPlanReminder(input, binding, { ...owners, assertCurrent: attentionReminderPublicationGuard(binding, input.expectedTopicRevision, owners),
          coordinator: owners.sources.coordinator, nativeRequest: runtime.reminderRequest });
      });
    },
    attentionPlanRemindersStop(input, runtime = {}) {
      if (typeof runtime.reminderRequest !== 'function') throw new SourceServiceError('unauthenticated', 'Current native Reminder administrator authority is required.');
      return withCurrentAttentionConversation(input, runtime, (binding, { metadata, sources, assertCurrent }) => {
        sources.requireTopicService({ topicId: binding.topicId }, { write: true, requiredSourceKinds: ['session'] });
        let stop;
        try {
          stop = metadata.recordAttentionPlanReminderStop({ loopId: input.loopId, expectedRevision: input.expectedRevision,
            logicalOperationId: input.logicalOperationId }, { ...binding, principalId: runtime.principalId, assertCurrent });
        } catch (error) {
          if (error instanceof CommandCenterMetadataError && ['invalid-request', 'conflict'].includes(error.code)) throw new SourceServiceError(error.code, error.message);
          if (error instanceof CommandCenterMetadataError && error.code === 'open-loop-intent-mismatch') throw new SourceServiceError('conflict', 'This stop ID belongs to another reviewed intent.');
          throw error;
        }
        return stopAttentionPlanReminders(stop, { metadata, coordinator: sources.coordinator, nativeRequest: runtime.reminderRequest, assertCurrent });
      });
    },
    openLoopsList(input = {}, runtime = {}) {
      requireOperational();
      const offset = Number.isInteger(input.offset) ? input.offset : 0;
      const limit = Number.isInteger(input.limit) ? input.limit : 50;
      const page = { offset, limit, cursor: input.cursor, filters: input.filters };
      if (input.sessionKey === undefined && input.sessionId === undefined) return metadataService.listOpenLoopsPage(page);
      const metadata = metadataService, sources = sourceService;
      const assertCurrent = () => {
        requireOperational();
        if (!metadata || !sources || stopPromise || metadataService !== metadata || sourceService !== sources ||
            typeof runtime.assertCurrent !== 'function' || runtime.assertCurrent()?.then) {
          throw new SourceServiceError('unauthenticated', 'Current Conversation inventory authority is required.');
        }
      };
      return readConversationOpenLoopInventory({ ...page, sessionKey: input.sessionKey, sessionId: input.sessionId }, {
        assertCurrent, readSession: runtime.readSession,
        resolveBinding: input => sources.resolveAdmittedSessionTopic(input),
        readPage: (input, conversation) => {
          const topic = metadata.getTopic(input.filters.topicId);
          if (!topic || topic.lifecycle !== 'active' || topic.paraCategory === 'archive') {
            throw new SourceServiceError('unavailable', 'The current Conversation Topic is unavailable.');
          }
          return { ...metadata.listOpenLoopsPage({ ...input, conversation }), topic: { topicId: topic.topicId, revision: topic.revision } };
        }
      });
    },
    openLoopsGet(input = {}) {
      requireOperational();
      const loop = metadataService.getOpenLoop(input.loopId);
      if (!loop) throw new SourceServiceError('not-found', 'The exact open loop is unavailable.');
      const priorUserActionOperationId = loop.attention?.pendingClarificationId && loop.attention?.priorUserActionOperationId;
      const prior = priorUserActionOperationId ? metadataService.getOpenLoopUserActionReceipt(priorUserActionOperationId) : null;
      const accepted = metadataService.getCurrentOpenLoopUserActionReceipt(loop.loopId)
        ?? (prior?.loop.loopId === loop.loopId ? prior : null);
      const priorDecision = Boolean(accepted && accepted.current === false);
      let followUp;
      let supportingNote;
      if (accepted) {
        let plan;
        let planningConflict = false;
        try { plan = accepted.followUpIntent ?? openLoopReminders?.plan({ loop: accepted.loop }); }
        catch { planningConflict = true; }
        const operation = metadataService.getOperation(openLoopReminderOperationId(accepted.logicalOperationId));
        const status = operation?.state === 'applied' ? 'completed' : !openLoopReminders ? 'unavailable'
          : planningConflict || plan?.action === 'conflict' ? 'conflict' : !plan ? 'unavailable'
          : operation?.state === 'unknown' ? 'unknown' : operation ? 'conflict'
            : plan.action === 'none' ? 'completed' : plan.action === 'blocked' ? 'blocked' : 'pending';
        followUp = Object.freeze({ status, logicalOperationId: accepted.logicalOperationId,
          ...(priorDecision ? { priorDecision: true } : {}),
          ...(accepted.recoverable ? { recoverable: true } : {}),
          ...(plan ? { action: plan.action, ...(plan.reason ? { reason: plan.reason } : {}) } : {}) });
        const note = metadataService.getOpenLoopSupportingNoteIntent(accepted.logicalOperationId);
        if (note && note.target.status !== 'none') {
          const operation = note?.intent && metadataService.getOperation(note.intent.logicalOperationId);
          const noteStatus = note.target.status === 'conflict' ? 'conflict'
            : note.outcome?.status === 'completed' && operation?.state !== 'applied' ? 'unknown'
              : note.outcome?.status ?? (operation?.state === 'unknown' ? 'unknown'
                : operation?.state === 'conflict' ? 'conflict' : 'pending');
          supportingNote = Object.freeze({ status: noteStatus,
            ...(priorDecision ? { priorDecision: true } : {}),
            ...(note.outcome?.reason ? { reason: note.outcome.reason } : {}),
            ...(note.intent ? { logicalOperationId: note.intent.logicalOperationId } : {}) });
        }
      }
      const interpretationStatus = clarificationInterpretationStatus(metadataService, loop);
      const mailboxGrants = (api.pluginConfig?.outlookMailboxes ?? []).filter(grant => grant.principalId === input.authenticatedOperatorId);
      return Object.freeze({ schemaVersion: 1, loop, evidence: Object.freeze(loop.evidenceObservationIds.map(id =>
        publicOpenLoopEvidence(metadataService.getOpenLoopObservation(id), metadataService, mailboxGrants))),
        ...(interpretationStatus ? { interpretation: { status: interpretationStatus } } : {}),
        ...(followUp ? { followUp } : {}), ...(supportingNote ? { supportingNote } : {}) });
    },
    intakeResumeApply(input, runtime) { return runIntakeResume('apply', input, runtime); },
    intakeResumeReconcile(input, runtime) { return runIntakeResume('reconcile', input, runtime); },
    async openLoopsCapture(input = {}) {
      requireOperational();
      const operatorId = requireOperator(input, 'quick capture');
      const topic = metadataService.getTopic(input.topicId);
      if (!topic || topic.lifecycle !== 'active') throw new SourceServiceError('not-found', 'Quick capture requires one exact active Topic.');
      const now = input.capturedAt;
      const capture = createCommitmentCaptureService({ metadata: metadataService, sourceService });
      let result;
      try {
        const shared = [input.sharedDigest, input.channel, input.sourceUrl, input.plannedAt, input.dueAt, input.dueDate, input.dueTimeZone].some(value => value !== undefined);
        let selected;
        if (shared) {
          if (topic.paraCategory === 'archive' || input.captureKind !== 'task' || typeof input.sharedDigest !== 'string' ||
              !/^[0-9a-f]{64}$/u.test(input.sharedDigest)) throw new Error('Select a message and an active Topic.');
          validateSelection(input.channel, input.title, input.sourceUrl);
          if ([input.dueAt, input.dueDate, input.dueTimeZone].some(value => value !== undefined) &&
              !['sms', 'messenger'].includes(input.channel)) throw new Error('Select SMS or Messenger to record a shared deadline.');
          const identity = operationDigest([operatorId, topic.topicId, input.sharedDigest, ...(input.sourceUrl ? [input.sourceUrl] : [])]);
          selected = {
            obligationId: `selection:${identity}`,
            sourceVersion: operationDigest([identity, input.channel, input.sourceUrl ?? null]),
            selectedSource: `Selected ${input.channel.toUpperCase()} · ${input.sourceUrl ?? 'No original link supplied'}`,
            plannedAt: input.plannedAt, dueAt: input.dueAt, dueDate: input.dueDate, dueTimeZone: input.dueTimeZone
          };
        }
        result = await capture.capture({
          schemaVersion: 1,
          logicalOperationId: input.logicalOperationId,
          sourceKind: 'manual',
          sourceExternalId: `operator:${operatorId}`,
          sourceVersion: `quick-capture:${input.captureId}`,
          topicId: input.topicId,
          title: input.title,
          obligationId: input.captureId,
          ...selected,
          provenance: input.captureKind === 'idea' ? 'idea' : 'explicit',
          occurredAt: now,
          observedAt: now,
          historicalBaseline: false
        });
      } catch (error) {
        if (error instanceof SourceServiceError) throw error;
        throw new SourceServiceError('invalid-request', error?.message ?? 'Quick capture is invalid.');
      }
      return Object.freeze({ schemaVersion: 1, disposition: result.disposition === 'duplicate' ? 'duplicate' : 'applied', loop: result.loop });
    },
    async openLoopsIngestSelected(input = {}) {
      requireOperational();
      const operatorId = typeof input.authenticatedOperatorId === 'string' ? input.authenticatedOperatorId.trim() : '';
      if (!operatorId) throw new SourceServiceError('unauthenticated', 'Authenticated operator identity is required for selected-source intake.');
      if (!input.authorization || typeof input.authorization !== 'object' || Array.isArray(input.authorization) || Object.keys(input.authorization).some(key => !['sourceSystem', 'sourceKind', 'resourceId'].includes(key))) throw new SourceServiceError('invalid-request', 'Selected-source authorization must identify one exact persisted source reference.');
      const authorization = { ...input.authorization, scopeId: operatorId };
      if (authorization.sourceKind !== 'document') throw new SourceServiceError('invalid-request', 'The bounded intake pilot accepts one existing document source reference.');
      if (!Array.isArray(input.selections) || input.selections.length !== 1) throw new SourceServiceError('invalid-request', 'The bounded intake pilot accepts exactly one selected document.');
      const selection = input.selections[0];
      if (!selection || typeof selection !== 'object' || Array.isArray(selection) || Object.keys(selection).some(key => !['topicId', 'path', 'occurredAt', 'observedAt'].includes(key))) throw new SourceServiceError('invalid-request', 'The selected document must identify its exact Topic, path, and selection times.');
      const operationKind = 'selected-source-intake-root';
      const rootIntent = { schemaVersion: 1, operatorId, authorization: input.authorization, baselineThrough: input.baselineThrough, selections: input.selections };
      const intentDigest = operationDigest(rootIntent);
      const prior = metadataService.getOperation(input.logicalOperationId);
      if (prior && (prior.operationKind !== operationKind || prior.intentDigest !== intentDigest)) throw new SourceServiceError('conflict', 'The selected-source operation ID was reused with different intent.');
      const schedule = result => {
        const scheduled = result.results.map((item, index) => item.loop && item.historicalBaseline !== true
          ? reconcileOpenLoopReminder({ schemaVersion: 1, disposition: item.disposition, loop: item.loop }, `${input.logicalOperationId}:${index}`)
          : null);
        return scheduled.some(value => value && typeof value.then === 'function')
          ? Promise.all(scheduled.map(value => Promise.resolve(value))).then(() => result)
          : result;
      };
      const publicize = result => Object.freeze({
        schemaVersion: 1,
        disposition: result.disposition,
        checkpoint: result.checkpoint,
        freshness: result.freshness,
        hasMore: result.hasMore,
        results: Object.freeze(result.results.map(item => Object.freeze({
          disposition: item.disposition,
          observationId: item.observation.observationId,
          sourceVersion: item.observation.source.version,
          historicalBaseline: item.observation.historicalBaseline,
          ...(item.loop ? { loop: item.loop } : {})
        })))
      });
      if (prior?.state === 'applied') return schedule(Object.freeze(JSON.parse(prior.resultIdentity)));
      if (prior && prior.state !== 'pending') throw new SourceServiceError('unknown', 'The selected-source operation outcome is unknown. Reconcile it before selecting the source again.');
      let pending = prior;
      const recovery = pending ? JSON.parse(pending.resultIdentity) : null;
      let prepared = recovery?.status === 'prepared' ? recovery.prepared : null;
      if (prepared) {
        const publicResult = publicize(metadataService.applyPreparedSelectedSourceBatch(prepared));
        metadataService.recordOperation({ ...pending, state: 'applied', resultStatus: publicResult.disposition, resultIdentity: JSON.stringify(publicResult), updatedAt: selection.observedAt });
        return schedule(publicResult);
      }
      const reference = metadataService.getSourceReference(authorization.resourceId);
      if (!reference || reference.sourceSystem !== authorization.sourceSystem || reference.sourceKind !== authorization.sourceKind) throw new SourceServiceError('source-recovery', 'The selected document is not an exact persisted source reference.');
      if (selection.topicId !== reference.topicId) throw new SourceServiceError('invalid-request', 'The selected document Topic does not match its persisted Source Reference.');
      pending ??= metadataService.recordOperation({ logicalOperationId: input.logicalOperationId, transportRequestId: input.logicalOperationId, intentDigest, operationKind, state: 'pending', resultStatus: 'pending', resultIdentity: JSON.stringify({ schemaVersion: 1, status: 'source-read-pending' }), observedRevision: reference.observedRevision ?? 'unknown', createdAt: selection.observedAt, updatedAt: selection.observedAt });
      if (!prepared) {
        const expectedSourceRevision = pending.observedRevision === 'unknown' ? undefined : pending.observedRevision;
        let note; let readFailure;
        try { note = await sourceService.notesRead({ schemaVersion: 1, topicId: reference.topicId, referenceId: reference.referenceId, path: selection.path, ...(expectedSourceRevision === undefined ? {} : { observedRevision: expectedSourceRevision }), sourceKind: 'document', returnBytes: true }); }
        catch (error) { readFailure = error; }
        const extraction = !readFailure && Buffer.isBuffer(note?.bytes) ? await extractSelectedDocumentText({ bytes: note.bytes, path: selection.path }) : null;
        if (!readFailure && (!extraction || typeof note.revision !== 'string' || note.revision.trim() === '')) throw new SourceServiceError('source-recovery', 'The selected document did not return authoritative bytes and version evidence.');
        const unavailableReason = readFailure?.code === 'not-found' ? 'not-found' : readFailure?.code === 'unauthenticated' || readFailure?.code === 'forbidden' ? 'permission-revoked' : readFailure?.code === 'conflict' || readFailure?.code === 'source-recovery' ? 'version-replaced' : 'temporarily-unavailable';
        prepared = metadataService.prepareSelectedSourceBatch({
          schemaVersion: 1,
          logicalOperationId: input.logicalOperationId,
          authorization,
          baselineThrough: input.baselineThrough,
          window: { cursor: `selected:${input.logicalOperationId}`, nextCursor: `complete:${input.logicalOperationId}`, hasMore: false },
          selections: [readFailure
            ? { version: `unavailable:${expectedSourceRevision ?? 'unknown'}:${unavailableReason}`, occurredAt: selection.occurredAt, observedAt: selection.observedAt, availability: 'unavailable', unavailableReason, sourcePath: selection.path, ...(selection.topicId ? { topicId: selection.topicId } : {}) }
            : { version: note.revision, occurredAt: selection.occurredAt, observedAt: selection.observedAt, availability: 'available', content: extraction.content, sourcePath: selection.path, extractionStatus: extraction.extractionStatus, reviewRequired: extraction.reviewRequired, ...(extraction.pageCount === undefined ? {} : { pageCount: extraction.pageCount }), pageEvidence: extraction.pageEvidence, ...(selection.topicId ? { topicId: selection.topicId } : {}) }]
        });
        pending = metadataService.recordOperation({ ...pending, resultIdentity: JSON.stringify({ schemaVersion: 1, status: 'prepared', prepared }), updatedAt: selection.observedAt });
      }
      const publicResult = publicize(metadataService.applyPreparedSelectedSourceBatch(prepared));
      metadataService.recordOperation({ ...pending, state: 'applied', resultStatus: publicResult.disposition, resultIdentity: JSON.stringify(publicResult), updatedAt: selection.observedAt });
      return schedule(publicResult);
    },
    openLoopsDecide(input = {}, runtime = {}) {
      requireOperational();
      if (typeof input.authenticatedOperatorId !== 'string' || input.authenticatedOperatorId.trim() === '') throw new SourceServiceError('unauthenticated', 'Authenticated operator identity is required for open-loop decisions.');
      return withPlanInboxWrite(input.loopId, runtime, scoped => {
        const committed = commitDecisionWithNoteFence(input, () => {
          scoped.assertCurrent?.();
          return metadataService.recordOpenLoopDecision({ schemaVersion: 1, logicalOperationId: input.logicalOperationId, loopId: input.loopId, expectedRevision: input.expectedRevision, decision: input.decision, ...(input.reviewAt === undefined ? {} : { reviewAt: input.reviewAt }), ...(input.dueAt === undefined ? {} : { dueAt: input.dueAt }), ...(input.dueDate === undefined ? {} : { dueDate: input.dueDate, dueTimeZone: input.dueTimeZone }), ...(input.amount === undefined ? {} : { amount: input.amount, currency: input.currency }), actorId: input.authenticatedOperatorId, rationale: input.rationale, updatedAt: new Date().toISOString() });
        });
        return afterDecisionCommit(committed, input.logicalOperationId, scoped);
      });
    },
    openLoopsClarify(input = {}, runtime = {}) {
      requireOperational();
      const actorId = requireOperator(input, 'item-specific clarification');
      return withPlanInboxWrite(input.loopId, runtime, scoped => commitDecisionWithNoteFence(input, () => {
        scoped.assertCurrent?.();
        return metadataService.recordOpenLoopClarification({ schemaVersion: 1, logicalOperationId: input.logicalOperationId, loopId: input.loopId,
          expectedRevision: input.expectedRevision, actorId, rationale: input.rationale, updatedAt: new Date().toISOString() });
      }));
    },
    openLoopsInterpretClarification(input = {}, runtime = {}) {
      requireOperational();
      const processorRun = runtime.processorCapability === processorCapability;
      if (!processorRun && (typeof runtime.authenticatedRequesterId !== 'string' || !runtime.authenticatedRequesterId.trim()))
        throw new SourceServiceError('unauthenticated', 'Targeted interpretation requires a trusted owner request.');
      if (typeof runtime.assertCurrent !== 'function')
        throw new SourceServiceError('unauthenticated', 'Targeted interpretation requires a live authority check.');
      runtime.assertCurrent();
      if (!metadataService) {
        const active = readTopicMaintenanceOwners()?.interpretClarification;
        if (typeof active !== 'function') throw new SourceServiceError('capability-unavailable', 'Active clarification owner is unavailable.');
        return active(input, runtime);
      }
      if (typeof input.clarificationObservationId !== 'string' || !input.clarificationObservationId.trim())
        throw new SourceServiceError('invalid-request', 'An exact saved clarification is required.');
      const logicalOperationId = clarificationInterpretationOperationId(input.clarificationObservationId);
      if (input.logicalOperationId !== undefined && input.logicalOperationId !== logicalOperationId)
        throw new SourceServiceError('conflict', 'Interpretation operation identity does not match the saved clarification.');
      const prior = metadataService.getOpenLoopUserActionReceipt(logicalOperationId);
      if (prior && input.outcome !== 'clear') throw new SourceServiceError('conflict', 'The clarification already has a clear interpretation.');
      const context = prior ? null : loadPendingClarificationContext(metadataService, { loopId: input.loopId, expectedRevision: input.expectedRevision });
      if (context && context.status !== 'pending') return Object.freeze({ schemaVersion: 1, ...context });
      if (context && (input.clarificationObservationId !== context.clarificationObservationId || input.processorVersion !== context.processorVersion))
        throw new SourceServiceError('conflict', 'The targeted clarification identity changed.');
      if (!prior && input.outcome === 'ambiguous') return Object.freeze({ schemaVersion: 1, status: 'review-required', reason: 'clarification-ambiguous', loopId: context.loopId });
      const decision = ['confirm', 'defer', 'dismiss', 'resolve', 'correct-date'].includes(input.decision);
      const payment = ['partially-paid', 'payment-pending', 'paid', 'disputed', 'cancelled', 'uncertain'].includes(input.paymentState);
      if (input.outcome !== 'clear' || decision === payment)
        throw new SourceServiceError('invalid-request', 'A clear interpretation requires one supported decision or payment status.');
      const priorEvidence = prior?.loop.evidenceObservationIds.map(id => metadataService.getOpenLoopObservation(id))
        .find(item => item?.source?.kind === 'processor-interpretation' && item.source.externalId === logicalOperationId);
      if (prior && (!priorEvidence || priorEvidence.facts.interpretationOf !== input.clarificationObservationId
        || priorEvidence.facts.processorVersion !== input.processorVersion || !priorEvidence.facts.interpretationFence))
        throw new SourceServiceError('conflict', 'The saved interpretation identity differs.');
      const clarification = prior ? null : metadataService.getOpenLoopObservation(context.clarificationObservationId);
      const clarificationActorId = priorEvidence?.facts.actorId ?? clarification?.facts.actorId;
      if (!processorRun && clarificationActorId !== runtime.authenticatedRequesterId)
        throw new SourceServiceError('unauthorized', 'The saved clarification belongs to another operator.');
      if (processorRun) {
        const saved = metadataService.getClarificationProposal(input.clarificationObservationId);
        const requested = Object.fromEntries(['outcome', 'decision', 'paymentState', 'paidAmount', 'currency', 'reviewAt', 'dueAt', 'dueDate', 'dueTimeZone']
          .filter(key => input[key] !== undefined).map(key => [key, input[key]]));
        const accepted = saved?.proposal && Object.fromEntries(Object.entries(saved.proposal).filter(([key]) => key !== 'evidenceQuote'));
        if (!saved || saved.loopId !== input.loopId || saved.expectedRevision !== input.expectedRevision
          || saved.processorVersion !== input.processorVersion || JSON.stringify(requested) !== JSON.stringify(accepted))
          throw new SourceServiceError('conflict', 'The processor action differs from the accepted proposal.');
      }
      const interpretationFence = priorEvidence?.facts.interpretationFence ?? { clarificationObservationId: context.clarificationObservationId,
        ...context.source, outcomeId: context.outcomeId, processorVersion: context.processorVersion };
      const common = { schemaVersion: 1, logicalOperationId, loopId: input.loopId, expectedRevision: input.expectedRevision,
        actorId: clarificationActorId,
        rationale: priorEvidence?.facts.rationale ?? context.userWords, updatedAt: new Date().toISOString(), interpretationFence };
      const committed = commitDecisionWithNoteFence(input, () => {
        runtime.assertCurrent();
        return payment
        ? metadataService.recordOpenLoopPaymentStatus({ ...common, paymentState: input.paymentState,
          ...(input.paidAmount === undefined ? {} : { paidAmount: input.paidAmount, currency: input.currency }) })
        : metadataService.recordOpenLoopDecision({ ...common, decision: input.decision,
          ...(input.reviewAt === undefined ? {} : { reviewAt: input.reviewAt }),
          ...(input.dueAt === undefined ? {} : { dueAt: input.dueAt }),
          ...(input.dueDate === undefined ? {} : { dueDate: input.dueDate, dueTimeZone: input.dueTimeZone }) });
      });
      return afterDecisionCommit(committed, logicalOperationId, runtime);
    },
    openLoopsResumeFollowUp(input = {}, runtime = {}) {
      requireOperational();
      const actorId = requireOperator(input, 'open-loop follow-up recovery');
      const accepted = metadataService.getOpenLoopUserActionReceipt(input.logicalOperationId);
      if (!accepted) throw new SourceServiceError('not-found', 'The exact saved user decision is unavailable.');
      if (accepted.actorId !== actorId) throw new SourceServiceError('unauthorized', 'The saved decision belongs to another operator.');
      return withPlanInboxWrite(accepted.loop.loopId, runtime, scoped => {
        if (!accepted.current && !accepted.recoverable) {
          return Object.freeze({ schemaVersion: 1, disposition: 'superseded', loop: metadataService.getOpenLoop(accepted.loop.loopId) });
        }
        return reconcileDecisionEffects({ schemaVersion: 1, disposition: 'duplicate', loop: accepted.loop,
          ...(accepted.followUpIntent ? { followUpIntent: accepted.followUpIntent } : {}) }, accepted.logicalOperationId,
          scoped, true);
      });
    },
    openLoopsPaymentStatus(input = {}, runtime = {}) {
      requireOperational();
      if (typeof input.authenticatedOperatorId !== 'string' || input.authenticatedOperatorId.trim() === '') throw new SourceServiceError('unauthenticated', 'Authenticated operator identity is required for payment status records.');
      const committed = commitDecisionWithNoteFence(input, () => metadataService.recordOpenLoopPaymentStatus({ schemaVersion: 1, logicalOperationId: input.logicalOperationId, loopId: input.loopId, expectedRevision: input.expectedRevision, paymentState: input.paymentState, ...(input.paidAmount === undefined ? {} : { paidAmount: input.paidAmount, currency: input.currency }), actorId: input.authenticatedOperatorId, rationale: input.rationale, updatedAt: new Date().toISOString() }));
      return afterDecisionCommit(committed, input.logicalOperationId, runtime);
    },
    openLoopsOrganize(input = {}, runtime = {}) {
      requireOperational();
      const actorId = requireOperator(input, 'open-loop organization');
      const { logicalOperationId, loopId, expectedRevision, action, importance, plannedAt, reviewAt, effortMinutes, contexts, dependencies } = input;
      return withPlanInboxWrite(loopId, runtime, scoped => {
        let result;
        try {
          scoped.assertCurrent?.();
          result = metadataService.organizeOpenLoop({ logicalOperationId, loopId, expectedRevision, actorId,
            organization: { action, importance, plannedAt, reviewAt, effortMinutes, contexts, dependencies } });
        } catch (error) {
          if (error?.code === 'open-loop-intent-invalid') throw new SourceServiceError('invalid-request', error.message);
          if (error?.code === 'not-found') throw new SourceServiceError('not-found', error.message);
          if (['open-loop-stale-revision', 'open-loop-intent-mismatch'].includes(error?.code)) throw new SourceServiceError('conflict', error.message);
          throw error;
        }
        if (result.disposition === 'duplicate' && metadataService.getOpenLoop(loopId)?.revision !== result.loop.revision) {
          throw new SourceServiceError('conflict', 'The saved organization action was followed by another change. Refresh the open loop.');
        }
        if (action === 'reopen' && isAttentionPlanCard(result.loop, metadataService)) return result;
        // Organizing an existing message card does not request a new notification
        // at its source deadline. Preserve any independent native reminder.
        if (!['review-later', 'complete', 'drop'].includes(action) && (metadataService.getBillActionBinding(loopId) ||
            sharedMessageSource(result.loop, result.loop.evidenceObservationIds.map(id => metadataService.getOpenLoopObservation(id))))) return result;
        return reconcileOpenLoopReminder(result, logicalOperationId, scoped);
      });
    },
    openLoopsRenovationRequirement(input = {}, runtime = {}) {
      requireOperational(); const actorId = requireOperator(input, 'renovation requirement records');
      const result = metadataService.recordRenovationRequirement({ schemaVersion: 1, logicalOperationId: input.logicalOperationId, expectedRevision: input.expectedRevision, actorId, requirement: input.requirement });
      return reconcileOpenLoopReminder(result, input.logicalOperationId, runtime);
    },
    openLoopsRenovationPurchase(input = {}, runtime = {}) {
      requireOperational(); const actorId = requireOperator(input, 'renovation purchase reconciliation');
      const result = metadataService.reconcileRenovationPurchase({ schemaVersion: 1, logicalOperationId: input.logicalOperationId, expectedRevision: input.expectedRevision, actorId, reconciliation: input.reconciliation });
      return reconcileOpenLoopReminder(result, input.logicalOperationId, runtime);
    },
    openLoopsRenovationPurchaseCorrection(input = {}, runtime = {}) {
      requireOperational(); const actorId = requireOperator(input, 'renovation purchase relationship corrections');
      const result = metadataService.correctRenovationPurchase({ schemaVersion: 1, logicalOperationId: input.logicalOperationId, expectedRevision: input.expectedRevision, actorId, correction: input.correction });
      return reconcileOpenLoopReminder(result, input.logicalOperationId, runtime);
    },
    openLoopsRenovationReplacement(input = {}, runtime = {}) {
      requireOperational(); const actorId = requireOperator(input, 'renovation replacement records');
      const result = metadataService.recordRenovationReplacement({ schemaVersion: 1, logicalOperationId: input.logicalOperationId, expectedRevision: input.expectedRevision, actorId, replacement: input.replacement });
      return reconcileOpenLoopReminder(result, input.logicalOperationId, runtime);
    },
    openLoopsRenovationFulfilment(input = {}, runtime = {}) {
      requireOperational(); const actorId = requireOperator(input, 'renovation fulfilment records');
      const result = metadataService.recordRenovationFulfilment({ schemaVersion: 1, logicalOperationId: input.logicalOperationId, expectedRevision: input.expectedRevision, actorId, fulfilment: input.fulfilment });
      return reconcileOpenLoopReminder(result, input.logicalOperationId, runtime);
    },
    openLoopsRenovationStage(input = {}) {
      requireOperational(); const actorId = requireOperator(input, 'renovation stage activation');
      const result = metadataService.recordRenovationStageActivation({ schemaVersion: 1, logicalOperationId: input.logicalOperationId, expectedRevision: input.expectedRevision, actorId, activation: input.activation });
      return Object.freeze({ schemaVersion: 1, disposition: result.disposition, observationId: result.observation.observationId });
    },
    openLoopsRenovationStagePrerequisites(input = {}) {
      requireOperational();
      return metadataService.projectRenovationStagePrerequisites({ stage: input.stage, ...(input.topicId ? { topicId: input.topicId } : {}) });
    },
    openLoopsRenovationDecisionConflict(input = {}) {
      requireOperational(); const actorId = requireOperator(input, 'renovation decision review');
      const result = metadataService.recordRenovationDecisionConflict({ schemaVersion: 1, logicalOperationId: input.logicalOperationId, expectedRevision: input.expectedRevision, actorId, conflict: input.conflict });
      return Object.freeze({ schemaVersion: 1, disposition: result.disposition, loop: result.decision.loop });
    },
    openLoopsRenovationDecisionRevise(input = {}) {
      requireOperational();
      const actorId = requireOperator(input, 'renovation decision revision');
      return metadataService.reviseRenovationDecision({ schemaVersion: 1, logicalOperationId: input.logicalOperationId, expectedRevision: input.expectedRevision, actorId, revision: { loopId: input.loopId, chosenOption: input.chosenOption, rationale: input.rationale, decidedAt: input.decidedAt } });
    },
    dashboardUpdateSettings() { return refuseDeferred('dashboard'); },
    notificationReconcile() { return refuseDeferred('notifications'); },
    notificationCaptureBinding() { return refuseDeferred('notifications'); },
    assertGeneralChild(input) {
      requireOperational();
      sourceService.assertGeneralChild(input);
    },
    async topicNoteRecallRetrieve(input, generalAccess) {
      if (!FIRST_LIVE_FEATURES.topicNoteRecall) return refuseDeferred('topicNoteRecall');
      const metadata = metadataService;
      const sources = sourceService;
      if (!metadata || !sources || recoveryOnly) return refuseDeferred('topicNoteRecall');
      const assertActive = () => {
        if (stopPromise || metadataService !== metadata || sourceService !== sources || !FIRST_LIVE_FEATURES.topicNoteRecall) unavailable('topicNoteRecall');
      };
      const search = createTopicSearchService({ stateDir: api.runtime.state.resolveStateDir(process.env), metadata, sourceService: sources });
      try {
        sources.assertPrivateRecallSession(input);
        const publication = await createCurrentTopicNoteRecallPolicy({ metadata, searchService: search, assertActive }).retrieve(input, generalAccess);
        return Object.freeze({ ...publication,
          assertCurrent() { sources.assertPrivateRecallSession(input); publication.assertCurrent(); },
          close() { publication.close(); search.close(); } });
      } catch (error) { search.close(); throw error; }
    },
    topicContextRetrieve() { return refuseDeferred('search'); },
    async searchRebuild() { return refuseDeferred('search'); },
    async searchPrepareRebuild() { return refuseDeferred('search'); }
  };
  return service;
}
