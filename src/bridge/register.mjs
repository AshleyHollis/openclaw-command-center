import { BRIDGE_CONTRACTS, CONVERSATION_RECOVERY_METHODS, READ_METHODS, WRITE_METHODS, sanitizeBridgeResult, validateBridgeRequest } from './contracts.mjs';
import { assertNoUnexpectedKeys, errorResult, nonBlank, SourceServiceError, SOURCE_SERVICE_NOT_READY_MESSAGE } from '../sources/errors.mjs';
import { assertFirstLiveCommand, FIRST_LIVE_COMMANDS, FIRST_LIVE_FEATURES } from '../release-scope.mjs';
import { assertWorkspaceAccess, captureOperatorReadAuthority } from './read-authority.mjs';
import { createRequestScopedConversationRuntime, loadScopedAttachmentAdmission } from './gateway-method-dispatch.mjs';
import { dispatchTopicAttachmentAction, TOPIC_ATTACHMENT_ACTION_METHOD } from '../topics/page-http.mjs';
import { CHAT_CAPTURE_METHODS, invokeAcceptedChatCommand } from './chat-capture-contracts.mjs';
import { NOTE_PROPOSAL_METHODS } from './note-proposal-contracts.mjs';

const schedulerRuntimeMethods = new Set([
  'command-center.v1.reminders.list',
  'command-center.v1.reminders.create',
  'command-center.v1.reminders.snooze',
  'command-center.v1.reminders.complete',
  'command-center.v1.schedules.get',
  'command-center.v1.schedules.list',
  'command-center.v1.schedules.create',
  'command-center.v1.schedules.update',
  'command-center.v1.schedules.set-enabled',
  'command-center.v1.schedules.run',
  'command-center.v1.attention.act',
  'command-center.v1.dashboard.get',
  'command-center.v1.open-loops.decide',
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

const sessionScopedAttentionMethods = new Set([
  'command-center.v1.attention.plan-preview', 'command-center.v1.attention.plan-confirm',
  'command-center.v1.attention.plan-reminder-status', 'command-center.v1.attention.plan-reminder-repair',
  'command-center.v1.attention.plan-reminder-skip', 'command-center.v1.attention.plan-reminder-reschedule',
  'command-center.v1.attention.plan-reminders-stop', 'command-center.v1.attention.plan-outcome-draft',
  'command-center.v1.attention.plan-outcome', 'command-center.v1.attention.plan-outcome-note-recovery',
  'command-center.v1.attention.organization-preview', 'command-center.v1.attention.organization-confirm'
]);

function gatewayError(error, method) {
  const rawCode = String(error?.code ?? '').toUpperCase();
  const code = rawCode === 'INVALID_REQUEST' ? 'invalid-request'
    : rawCode === 'NOT_FOUND' ? 'not-found'
      : ['CONFLICT', 'CRON_JOB_CHANGED', 'WORKBOARD_CONFLICT'].includes(rawCode) ? 'conflict'
        : 'unavailable';
  return new SourceServiceError(code, error?.message || `The authenticated ${method} request was refused.`);
}

const guardedWorkboardWrites = new Set(['workboard.cards.create', 'workboard.cards.move']);

export function createAuthenticatedCoreGateway({ req, client, context, isWebchatConnect, signal, sessionMutationAuthorization, sessionMutationCommitGuard }) {
  return Object.freeze({
    request(method, params, options = {}) {
      if (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some((key) => key !== 'requestId')) throw new SourceServiceError('invalid-request', 'Gateway request options are closed.');
      const handler = context?.getGatewayMethodRegistry?.()?.getHandler?.(method);
      if (typeof handler !== 'function') throw new SourceServiceError('capability-unavailable', `The authenticated ${method} method is unavailable.`);
      const guardedWorkboardWrite = guardedWorkboardWrites.has(method) && typeof sessionMutationCommitGuard === 'function';
      if (guardedWorkboardWrite && typeof sessionMutationAuthorization?.assertCurrent !== 'function') throw new SourceServiceError('unauthenticated', 'The original host mutation authority is unavailable.');
      // Raw registry dispatch does not run the host dispatcher composition.
      // Workboard retains authorization.assertCurrent through its queue and
      // SQLite admission, so carry the source fence on that same authority.
      const mutationAuthorization = guardedWorkboardWrite ? Object.freeze({
        ...sessionMutationAuthorization,
        assertCurrent() { sessionMutationAuthorization.assertCurrent(); sessionMutationCommitGuard(); }
      }) : sessionMutationAuthorization;
      const scopedParams = method === 'sessions.create' && params && typeof params === 'object'
        ? { ...params, catalogId: 'command-center' }
        : params;
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (ok, payload, error) => {
          if (settled) return;
          settled = true;
          if (ok) resolve(payload);
          else reject(gatewayError(error, method));
        };
        Promise.resolve(handler({
            req: { ...req, ...(options.requestId ? { id: options.requestId } : {}), method, params: scopedParams },
          params: scopedParams,
          client,
          context,
          isWebchatConnect,
          respond: finish,
          ...(mutationAuthorization ? { sessionMutationAuthorization: mutationAuthorization } : {}),
          ...(sessionMutationCommitGuard ? { sessionMutationCommitGuard } : {}),
          ...(signal ? { signal } : {})
        })).then(
          () => { if (!settled) finish(false, null, { message: `The authenticated ${method} request completed without an acknowledgement.` }); },
          (error) => { if (!settled) { settled = true; reject(gatewayError(error, method)); } }
        );
      });
    }
  });
}

/**
 * The native sidebar's group catalogue is deliberately separate from a
 * Session's category field.  Keep this a closed capability: Command Center
 * may ensure one exact Topic presentation group, but it never receives a
 * general-purpose Gateway dispatcher or permission to reorder groups.
 */
export function createAuthenticatedNativeGroupCatalog({ authority, gatewayRequest, assertDispatchCurrent = () => {} }) {
  if (!authority || typeof authority.assertCurrent !== 'function') throw new SourceServiceError('unauthenticated', 'A current authenticated operator is required to organize native groups.');
  if (typeof gatewayRequest !== 'function') throw new SourceServiceError('capability-unavailable', 'The authenticated native group dispatcher is unavailable.');
  const namesFrom = (payload) => {
    const groups = payload?.groups;
    if (!Array.isArray(groups)) throw new SourceServiceError('delivery-unknown', 'The native group catalogue returned an invalid receipt.');
    const names = groups.map((group) => group?.name);
    if (names.some((name) => typeof name !== 'string' || !name.trim()) || new Set(names).size !== names.length) {
      throw new SourceServiceError('delivery-unknown', 'The native group catalogue returned an unsafe receipt.');
    }
    return names;
  };
  return Object.freeze({
    async ensureGroup(requestedName) {
      const name = nonBlank(requestedName, 'name');
      authority.assertCurrent();
      assertDispatchCurrent();
      const before = namesFrom(await gatewayRequest('sessions.groups.list', {}));
      if (before.includes(name)) return Object.freeze({ name, alreadyPresent: true });
      authority.assertCurrent();
      assertDispatchCurrent();
      // Omit sectionOrder: Command Center must not rearrange groups it does
      // not own. The host retains its own validation, locking and audit path.
      await gatewayRequest('sessions.groups.put', { names: [...before, name] });
      authority.assertCurrent();
      assertDispatchCurrent();
      const after = namesFrom(await gatewayRequest('sessions.groups.list', {}));
      if (!after.includes(name)) throw new SourceServiceError('delivery-unknown', 'The native group catalogue did not confirm the requested Topic group.');
      return Object.freeze({ name, alreadyPresent: false });
    }
  });
}

function captureAuthenticatedConversationAuthority({ client, context, signal, sessionMutationAuthorization }) {
  // Token-authenticated isolated operators may not have an external profile.
  // Bind authority to another durable host-attested user/operator identity;
  // the current connection remains a separate lifetime fence.
  const principalId = client?.authenticatedUserProfile?.profileId
    ?? client?.authenticatedUserId
    ?? client?.authenticatedOperatorId;
  const connId = client?.connId;
  const role = client?.connect?.role;
  const scopes = JSON.stringify([...(client?.connect?.scopes ?? [])].sort());
  if (typeof principalId !== 'string' || !principalId.trim() || typeof connId !== 'string' || !connId.trim() || role !== 'operator' || typeof context?.getClientConnIds !== 'function') {
    throw new SourceServiceError('unauthenticated', `The authenticated operator connection is unavailable (client=${client ? 'present' : 'missing'}, connId=${typeof connId}, role=${String(role ?? 'missing')}, connectionRegistry=${typeof context?.getClientConnIds}).`);
  }
  const assertCurrent = () => {
    sessionMutationAuthorization?.assertCurrent?.();
    const currentIds = context.getClientConnIds(current => current === client);
    const currentPrincipal = client?.authenticatedUserProfile?.profileId
      ?? client?.authenticatedUserId
      ?? client?.authenticatedOperatorId;
    if (signal?.aborted || currentPrincipal !== principalId || client.connect?.role !== role || JSON.stringify([...(client.connect?.scopes ?? [])].sort()) !== scopes || !currentIds.has(connId)) {
      throw new SourceServiceError('unauthenticated', 'The original authenticated Conversation request is no longer available.');
    }
  };
  assertCurrent();
  return Object.freeze({ principalId, assertCurrent });
}

const intakeResumeMethods = new Set(['command-center.v1.intake-resume.apply', 'command-center.v1.intake-resume.reconcile']);

const handlerMap = Object.freeze({
  'command-center.v1.chat-capture.accept': (service, params, runtime) => invokeAcceptedChatCommand(service, 'Accept', params.input, runtime),
  'command-center.v1.chat-capture.load': (service, params, runtime) => invokeAcceptedChatCommand(service, 'Load', { schemaVersion: 1, planId: params.planId }, runtime),
  'command-center.v1.chat-capture.replay': (service, params, runtime) => invokeAcceptedChatCommand(service, 'Replay', { schemaVersion: 1, planId: params.planId }, runtime),
  ...Object.fromEntries(NOTE_PROPOSAL_METHODS.map(method => [method, (service, params, runtime) => {
    const { requestId, authenticatedOperatorId, ...input } = params;
    const action = method.slice(method.lastIndexOf('.') + 1);
    return service[`notesProposal${action[0].toUpperCase()}${action.slice(1)}`](input, runtime);
  }])),
  'command-center.v1.conversation-plans.messages': (service, params, runtime) => service.conversationPlansMessages(params, runtime),
  'command-center.v1.conversation-plans.track': (service, params, runtime) => service.conversationPlansTrack(params, runtime),
  'command-center.v1.conversation-plans.reconcile': (service, params, runtime) => service.conversationPlansReconcile(params, runtime),
  'command-center.v1.conversation-plans.list': (service, params, runtime) => service.conversationPlansList(params, runtime),
  'command-center.v1.bill-actions.list': (service, params, runtime) => service.billActionsList(params, runtime),
  'command-center.v1.bill-actions.read': (service, params, runtime) => service.billActionsRead(params, runtime),
  'command-center.v1.bill-actions.admit': (service, params, runtime) => service.billActionsAdmit(params, runtime),
  'command-center.v1.bill-actions.handle': (service, params, runtime) => service.billActionsHandle(params, runtime),
  'command-center.v1.bill-actions.defer': (service, params, runtime) => service.billActionsDefer(params, runtime),
  'command-center.v1.bill-actions.reconcile': (service, params, runtime) => service.billActionsReconcile(params, runtime),
  'command-center.v1.intake-resume.apply': (service, params, runtime) => service.intakeResumeApply(params, runtime),
  'command-center.v1.intake-resume.reconcile': (service, params, runtime) => service.intakeResumeReconcile(params, runtime),
  'command-center.v1.histories.list': (service, params, runtime) => service.historiesList(params, runtime),
  'command-center.v1.histories.read': (service, params, runtime) => service.historiesRead(params, runtime),
  'command-center.v1.histories.attachment-read': (service, params, runtime) => service.historiesAttachmentRead(params, runtime),
  'command-center.v1.sources.status': (service) => service.status(),
  'command-center.v1.migration.status': (service) => service.migrationStatus(),
  'command-center.v1.migration.review-failures': (service) => service.migrationReview(),
  'command-center.v1.migration.resume': (service, params) => service.migrationResume(params),
  'command-center.v1.topics.list': async (service, { offset, limit }) => {
    const topics = service.topics;
    if (!topics) throw new SourceServiceError('source-not-ready', SOURCE_SERVICE_NOT_READY_MESSAGE);
    if (offset !== undefined || limit !== undefined) {
      if (typeof topics.listDestinationPageVerified !== 'function') throw new SourceServiceError('capability-unavailable', 'Topic paging is unavailable.');
      return topics.listDestinationPageVerified({ cursor: offset ?? 0, limit: limit ?? 100, bindRevision: true });
    }
    return topics.listDestinationVerified ? topics.listDestinationVerified() : topics.listDestination();
  },
  'command-center.v1.topics.get': async (service, params) => ({ topic: service.topics.getVerified ? await service.topics.getVerified(params.topicId) : service.topics.get(params.topicId) }),
  'command-center.v1.topics.recovery.status': async (service, params) => ({ recovery: await service.topics.inspectSourceRecovery(params) }),
  'command-center.v1.topics.create': async (service, params, runtime) => {
    const { authoritativeSession, ...input } = params;
    if (authoritativeSession === undefined && typeof runtime?.gatewayRequest !== 'function') throw new SourceServiceError('capability-unavailable', 'Topic creation requires authenticated HTTP dispatch.');
    return { value: await service.topics.create(input, { ...runtime, authoritativeSession }) };
  },
  'command-center.v1.topics.provisioning.retry': async (service, params, runtime) => ({ value: await service.topics.provisioningRetry(params, runtime) }),
  'command-center.v1.topics.provisioning.rollback': async (service, params) => ({ value: await service.topics.provisioningRollback(params) }),
  'command-center.v1.topics.rename': async (service, params) => ({ value: await service.topics.rename(params) }),
  'command-center.v1.topics.replace-primary-session': async (service, params, runtime) => ({ value: await service.topics.replacePrimarySession(params, runtime) }),
  'command-center.v1.topics.structural-change.preview': (service, params) => ({ preview: service.topics.recategorizationPreview(params) }),
  'command-center.v1.topics.structural-change.confirm': async (service, params) => ({ value: await service.topics.recategorizationConfirm(params) }),
  'command-center.v1.topics.archive.preview': async (service, params) => ({ preview: await service.topics.archivePreview(params) }),
  'command-center.v1.topics.archive.confirm': async (service, params) => ({ value: await service.topics.archiveConfirm(params) }),
  'command-center.v1.topics.restore.preview': (service, params) => ({ preview: service.topics.restorePreview(params) }),
  'command-center.v1.topics.restore.confirm': async (service, params) => ({ value: await service.topics.restoreConfirm(params) }),
  'command-center.v1.topics.recovery.verify': (service, params) => service.topics.recoveryVerify(params),
  'command-center.v1.topics.recovery.relink': (service, params) => service.topics.recoveryRelink(params),
  'command-center.v1.topics.recovery.replace': (service, params) => service.topics.recoveryReplace(params),
  'command-center.v1.topics.retry': async (service, params) => ({ value: await service.topics.retry(params) }),
  'command-center.v1.topics.rollback': async (service, params) => ({ value: await service.topics.rollback(params) }),
  'command-center.v1.topics.structural-preview': (service, params) => ({ preview: service.topics.recategorizePreview(params) }),
  'command-center.v1.topics.structural-confirm': async (service, params) => ({ value: await service.topics.recategorizeConfirm(params) }),
  'command-center.v1.topics.archive-preview': async (service, params) => ({ preview: await service.topics.archivePreview(params) }),
  'command-center.v1.topics.archive-confirm': async (service, params) => ({ value: await service.topics.archiveConfirm(params) }),
  'command-center.v1.topics.restore': async (service, params) => ({ value: await service.topics.restoreConfirm(params) }),
  'command-center.v1.topics.recovery-verify': (service, params) => service.topics.recoveryVerify(params),
  'command-center.v1.topics.recovery-relink': (service, params) => service.topics.recoveryRelink(params),
  'command-center.v1.topics.recovery-replace': (service, params) => service.topics.recoveryReplace(params),
  'command-center.v1.notes.browse': (service, params) => service.notesBrowse(params),
  'command-center.v1.notes.read': (service, params) => service.notesRead(params),
  'command-center.v1.notes.create': (service, params) => service.notesCreate(params),
  'command-center.v1.notes.edit': (service, params) => service.notesEdit(params),
  'command-center.v1.notes.rename': (service, params) => service.notesRename(params),
  'command-center.v1.notes.move': (service, params) => service.notesMove(params),
  'command-center.v1.sessions.history': (service, params) => service.sessionsHistory(params),
  'command-center.v1.sessions.browse': (service, params) => service.sessionsList(params),
  'command-center.v1.sessions.navigate': (service, params) => service.sessionsNavigate(params),
  'command-center.v1.sessions.topic-context': (service, params) => service.sessionTopicContext(params),
  'command-center.v1.sessions.group-preview': (service, params) => service.sessionGroupPreview(params),
  'command-center.v1.sessions.group': (service, params, runtime) => service.sessionGroup(params, runtime),
  'command-center.v1.sessions.assign-topic': (service, params, runtime) => service.sessionsAssignTopic(params, runtime),
  'command-center.v1.sessions.create': (service, params, runtime) => {
    const { authoritativeSession, expectedRevision, ...input } = params;
    return service.sessionsCreate({ ...input, ...(expectedRevision === undefined ? {} : { expectedTopicRevision: expectedRevision }) }, {
      ...(authoritativeSession === undefined ? {} : { authoritativeSession }),
      ...(runtime?.creationAuthority ? { creationAuthority: runtime.creationAuthority } : {}),
      ...(typeof runtime?.gatewayRequest === 'function' ? { gatewayRequest: runtime.gatewayRequest } : {})
    });
  },
  ...Object.fromEntries(Object.entries(CONVERSATION_RECOVERY_METHODS).map(([method, owner]) => [
    method, async (service, params, runtime) => {
      const { schemaVersion, topicId, logicalOperationId: requestedId, referenceId: requestedReference } = params;
      const result = await service[owner]({
        schemaVersion, topicId,
        ...(requestedId === undefined ? {} : { logicalOperationId: requestedId }),
        ...(requestedReference === undefined ? {} : { referenceId: requestedReference })
      }, runtime);
      const referenceId = result.value?.sourceReference?.referenceId ?? result.referenceId;
      const logicalOperationId = result.logicalOperationId ?? params.logicalOperationId;
      return {
        status: result.status, topicId: params.topicId,
        ...(logicalOperationId === undefined ? {} : { logicalOperationId }),
        ...(referenceId === undefined ? {} : { referenceId }),
        ...(result.expectedTopicRevision === undefined ? {} : { expectedTopicRevision: result.expectedTopicRevision }),
        ...(result.label === undefined || result.label === null ? {} : { label: result.label })
      };
    }
  ])),
  'command-center.v1.sessions.send': (service, params, runtime) => service.sessionsSend(params, runtime),
  'command-center.v1.sessions.close': (service, params) => service.sessionsClose(params),
  'command-center.v1.sessions.reopen': (service, params, runtime) => service.sessionsReopen(params, runtime),
  'command-center.v1.reminders.list': (service, params, runtime) => service.remindersList(params, runtime),
  'command-center.v1.reminders.create': (service, params, runtime) => service.remindersCreate(params, runtime),
  'command-center.v1.reminders.snooze': async (service, params, runtime) => { const result = await service.remindersSnooze(params, runtime); if (FIRST_LIVE_FEATURES.notifications) await service.notificationReconcile?.(runtime); return result; },
  'command-center.v1.reminders.complete': async (service, params, runtime) => { const result = await service.remindersComplete(params, runtime); if (FIRST_LIVE_FEATURES.notifications) await service.notificationReconcile?.(runtime); return result; },
  'command-center.v1.schedules.get': (service, params, runtime) => service.schedulesGet(params, runtime),
  'command-center.v1.schedules.list': (service, params, runtime) => service.schedulesList(params, runtime),
  'command-center.v1.schedules.create': (service, params, runtime) => service.schedulesCreate(params, runtime),
  'command-center.v1.schedules.update': (service, params, runtime) => service.schedulesUpdate(params, runtime),
  'command-center.v1.schedules.set-enabled': (service, params, runtime) => service.schedulesSetEnabled(params, runtime),
  'command-center.v1.schedules.run': (service, params, runtime) => service.schedulesRun(params, runtime),
  'command-center.v1.metadata.read': (service, params) => service.metadataRead(params),
  'command-center.v1.metadata.write': (service, params) => service.metadataWrite(params),
  'command-center.v1.analysis.read': (service, params, runtime) => service.analysisRead(params, runtime),
  'command-center.v1.analysis.run': (service, params, runtime) => service.analysisRun(params, runtime),
  'command-center.v1.attention.act': async (service, params, runtime) => { const result = await service.attentionAct(params, runtime); if (FIRST_LIVE_FEATURES.notifications) await service.notificationReconcile?.(runtime); return result; },
  'command-center.v1.attention.plan-confirm': (service, params, runtime) => service.attentionPlanConfirm(params, runtime),
  'command-center.v1.attention.organization-preview': (service, params, runtime) => service.attentionOrganizationPreview(params, runtime),
  'command-center.v1.attention.organization-confirm': (service, params, runtime) => service.attentionOrganizationConfirm(params, runtime),
  'command-center.v1.attention.plan-reminders-stop': (service, params, runtime) => service.attentionPlanRemindersStop(params, runtime),
  'command-center.v1.attention.plan-preview': (service, params, runtime) => service.attentionPlanPreview(params, runtime),
  'command-center.v1.attention.plan-reminder-status': (service, params, runtime) => service.attentionPlanReminderStatus(params, runtime),
  'command-center.v1.attention.plan-reminder-reschedule': (service, params, runtime) => service.attentionPlanReminderReschedule(params, runtime),
  'command-center.v1.attention.plan-reminder-skip': (service, params, runtime) => service.attentionPlanReminderSkip(params, runtime),
  'command-center.v1.attention.plan-reminder-repair': (service, params, runtime) => service.attentionPlanReminderRepair(params, runtime),
  'command-center.v1.attention.plan-outcome-draft': (service, params, runtime) => service.attentionPlanOutcomeDraft(params, runtime),
  'command-center.v1.attention.plan-outcome': (service, params, runtime) => service.attentionPlanOutcome(params, runtime),
  'command-center.v1.attention.plan-outcome-note-recovery': (service, params, runtime) => service.attentionPlanOutcomeNoteRecovery(params, runtime),
  'command-center.v1.attention.list': (service, params) => service.attentionList(params),
  'command-center.v1.attention.get': (service, params) => service.attentionGet(params),
  'command-center.v1.activity.list': (service, params) => service.activityList(params),
  'command-center.v1.activity.get': (service, params) => service.activityGet(params),
  'command-center.v1.dashboard.get': (service, params, runtime) => service.dashboardGet(params, runtime),
  'command-center.v1.mailbox.bindings': (service, params, runtime) => service.mailboxBindings(params, runtime),
  'command-center.v1.mailbox.list': (service, params, runtime) => service.mailboxList(params, runtime),
  'command-center.v1.mailbox.review': (service, params, runtime) => service.mailboxReview(params, runtime),
  'command-center.v1.mailbox.record': (service, params, runtime) => service.mailboxRecord(params, runtime),
  'command-center.v1.supplier-outbound.inspect': (service, params, runtime) => service.supplierOutboundInspect(params, runtime),
  'command-center.v1.finance-plan.get': (service, params, runtime) => service.financePlanGet(params, runtime),
  'command-center.v1.finance-plan.statement-selections': (service, params, runtime) => service.financeStatementSelections(params, runtime),
  'command-center.v1.finance-plan.statement-selections-save': (service, params, runtime) => service.financeStatementSelectionsSave(params, runtime),
  'command-center.v1.finance-plan.bills': (service, params, runtime) => service.financePlanBills(params, runtime),
  'command-center.v1.finance-plan.save': (service, params, runtime) => service.financePlanSave(params, runtime),
  'command-center.v1.finance-plan.shopping-plans': (service, params, runtime) => service.financeShoppingPlans(params, runtime),
  'command-center.v1.finance-plan.shopping-plan-save': (service, params, runtime) => service.financeShoppingPlanSave(params, runtime),
  'command-center.v1.finance-plan.savings-watch': (service, params, runtime) => service.financeSavingsWatch(params, runtime),
  'command-center.v1.finance-plan.retailer-schedule-preview': (service, params, runtime) => service.financeRetailerSchedulePreview(params, runtime),
  'command-center.v1.finance-plan.insurance-schedule-preview': (service, params, runtime) => service.financeInsuranceSchedulePreview(params, runtime),
  'command-center.v1.finance-plan.insurance-schedule-stage': (service, params, runtime) => service.financeInsuranceScheduleStage(params, runtime),
  'command-center.v1.finance-plan.insurance-schedule-status': (service, params, runtime) => service.financeInsuranceScheduleStatus(params, runtime),
  'command-center.v1.finance-plan.savings-watch-save': (service, params, runtime) => service.financeSavingsWatchSave(params, runtime),
  'command-center.v1.finance-plan.savings-reminder': (service, params, runtime) => service.financeSavingsReminder(params, runtime),
  'command-center.v1.finance-plan.savings-reminder-save': (service, params, runtime) => service.financeSavingsReminderSave(params, runtime),
  'command-center.v1.finance-plan.subscription-reviews': (service, params, runtime) => service.financeSubscriptionReviews(params, runtime),
  'command-center.v1.finance-plan.subscription-save': (service, params, runtime) => service.financeSubscriptionSave(params, runtime),
  'command-center.v1.finance-plan.subscription-observe': (service, params, runtime) => service.financeSubscriptionObserve(params, runtime),
  'command-center.v1.supplier-outbound.purchases': (service, params, runtime) => service.supplierOutboundPurchases(params, runtime),
  'command-center.v1.research.equipment-links': (service, params, runtime) => service.researchEquipmentLinks(params, runtime),
  'command-center.v1.research.equipment-link-save': (service, params, runtime) => service.researchEquipmentLinkSave(params, runtime),
  'command-center.v1.supplier-outbound.review': (service, params, runtime) => service.supplierOutboundReview(params, runtime),
  'command-center.v1.supplier-outbound.act': (service, params, runtime) => service.supplierOutboundAct(params, runtime),
  'command-center.v1.intake-review.list': (service, params, runtime) => service.intakeReviewList(params, runtime),
  'command-center.v1.intake-review.get': (service, params, runtime) => service.intakeReviewGet(params, runtime),
  'command-center.v1.briefings.set-read': (service, params) => service.briefingSetRead(params),
  'command-center.v1.routines.decide': (service, params) => service.routineDecide(params),
  'command-center.v1.pool-log.edit': (service, params, runtime) => service.poolLogNativeEdit(params, runtime),
  'command-center.v1.pool-log.edit.reconcile': (service, params, runtime) => service.poolLogNativeEdit(params, runtime, { reconcileOnly: true }),
  'command-center.v1.pool-log.restock': (service, params, runtime) => service.poolLogRestock(params, runtime),
  'command-center.v1.open-loops.list': (service, params, runtime) => service.openLoopsList(params, runtime),
  'command-center.v1.open-loops.get': (service, params) => service.openLoopsGet(params),
  'command-center.v1.open-loops.capture': (service, params) => service.openLoopsCapture(params),
  'command-center.v1.open-loops.intake-selected': (service, params) => service.openLoopsIngestSelected(params),
  'command-center.v1.open-loops.decide': (service, params, runtime) => service.openLoopsDecide(params, runtime),
  'command-center.v1.open-loops.clarify': (service, params, runtime) => service.openLoopsClarify(params, runtime),
  'command-center.v1.open-loops.interpret-clarification': (service, params, runtime) => service.openLoopsInterpretClarification(params, { ...runtime, authenticatedRequesterId: params.authenticatedOperatorId, deferFollowUp: true }),
  'command-center.v1.open-loops.resume-follow-up': (service, params, runtime) => service.openLoopsResumeFollowUp(params, runtime),
  'command-center.v1.open-loops.payment-status': (service, params, runtime) => service.openLoopsPaymentStatus(params, runtime),
  'command-center.v1.open-loops.organize': (service, params, runtime) => service.openLoopsOrganize(params, runtime),
  'command-center.v1.open-loops.renovation-requirement': (service, params, runtime) => service.openLoopsRenovationRequirement(params, runtime),
  'command-center.v1.open-loops.renovation-purchase': (service, params, runtime) => service.openLoopsRenovationPurchase(params, runtime),
  'command-center.v1.open-loops.renovation-purchase-correction': (service, params, runtime) => service.openLoopsRenovationPurchaseCorrection(params, runtime),
  'command-center.v1.open-loops.renovation-replacement': (service, params, runtime) => service.openLoopsRenovationReplacement(params, runtime),
  'command-center.v1.open-loops.renovation-fulfilment': (service, params, runtime) => service.openLoopsRenovationFulfilment(params, runtime),
  'command-center.v1.open-loops.renovation-stage': (service, params) => service.openLoopsRenovationStage(params),
  'command-center.v1.open-loops.renovation-stage-prerequisites': (service, params) => service.openLoopsRenovationStagePrerequisites(params),
  'command-center.v1.open-loops.renovation-decision-conflict': (service, params) => service.openLoopsRenovationDecisionConflict(params),
  'command-center.v1.open-loops.renovation-decision-revise': (service, params) => service.openLoopsRenovationDecisionRevise(params),
  'command-center.v1.search.query': (service, params, runtime) => service.searchQuery(params, runtime),
  'command-center.v1.search.prepare-rebuild': (service, params) => service.searchPrepareRebuild(params)
});

export async function invokeBridgeMethod(service, method, params, requestId = null, authenticatedOperatorId = null, runtime = {}) {
  validateBridgeRequest(method, params, { mutation: WRITE_METHODS.includes(method) });
  const handler = handlerMap[method];
  if (!handler) throw new SourceServiceError('invalid-request', 'Unsupported Command Center method.');
  const result = sanitizeBridgeResult(method, await handler(service, { ...params, ...(requestId === null ? {} : { requestId }), ...(authenticatedOperatorId === null ? {} : { authenticatedOperatorId }) }, runtime));
  if (NOTE_PROPOSAL_METHODS.includes(method)) runtime.proposalAuthority.assertCurrent();
  return result;
}

export function registerBridgeMethods(api, service, { mutationsAllowed = true } = {}) {
  if (!api?.registerGatewayMethod) throw new TypeError('registerGatewayMethod is required');
  if (!service) throw new TypeError('authoritative source service is required');
  const registered = [];
  const nativeSessionRead = api.runtime?.gateway?.sessionReadMethodAdmissionVersion === 1;
  const handlerService = Object.prototype.hasOwnProperty.call(service ?? {}, 'source') && service?.topics
    ? new Proxy(service.source, { get(target, property) { return property === 'topics' ? service.topics : target[property]; } })
    : service;
  for (const method of [...READ_METHODS, ...WRITE_METHODS]) {
    const contract = BRIDGE_CONTRACTS[method];
    const handler = handlerMap[method];
    const scopedAttention = sessionScopedAttentionMethods.has(method);
    const scopedWrite = scopedAttention && WRITE_METHODS.includes(method);
    const scopedAdmin = scopedWrite && contract.scope === 'operator.admin';
    // The pinned predecessor only registers Session-bound writes at operator.write.
    // Keep the administrator check inside these handlers through that transition.
    const scope = scopedAdmin && !nativeSessionRead ? 'operator.write' : contract.scope;
    const optionalSessionRead = method === 'command-center.v1.open-loops.list';
    const sessionAccess = scopedWrite ? { mode: 'write' }
      : nativeSessionRead && (scopedAttention || optionalSessionRead) ? { mode: 'read', ...(optionalSessionRead ? { optional: true } : {}) }
        : undefined;
    api.registerGatewayMethod(method, async ({ req, params, client, context, respond, isWebchatConnect, sessionAccessAuthority, sessionMutationAuthorization, sessionMutationCommitGuard, hasCurrentClientAuthority, signal }) => {
      const requestId = req?.id ?? null;
      try {
        if (!context || context.authenticated === false) throw new SourceServiceError('unauthenticated', 'Authenticated Gateway request context is required.');
        if (scopedAdmin && !client?.connect?.scopes?.includes('operator.admin')) {
          throw new SourceServiceError('unauthenticated', 'Administrator authority is required to change the native Reminder.');
        }
        if (!scopedAttention &&
            !(method === 'command-center.v1.open-loops.list' && params?.sessionKey && params.sessionId)) {
          await assertWorkspaceAccess();
        }
        if (!mutationsAllowed && (WRITE_METHODS.includes(method) || CHAT_CAPTURE_METHODS.includes(method) || Object.hasOwn(CONVERSATION_RECOVERY_METHODS, method))) throw new SourceServiceError('capability-unavailable', 'Control UI mutation grant is unavailable.');
        const nativeGateway = api.runtime?.gateway;
        assertFirstLiveCommand('bridge', method, { nativePlanAdmission: nativeGateway?.authenticatedSessionTranscriptSourceAdmissionVersion === 1
          && nativeGateway.sessionTranscriptSourceAdmissionVersion === 1 });
        if (method === TOPIC_ATTACHMENT_ACTION_METHOD) {
          const authority = captureAuthenticatedConversationAuthority({ client, context, signal, sessionMutationAuthorization });
          const assertCurrent = () => {
            authority.assertCurrent();
            if (!client.connect.scopes?.some(scope => ['operator.write', 'operator.admin'].includes(scope))) throw new SourceServiceError('unauthenticated', 'Current attachment review write authority is required.');
            sessionMutationCommitGuard?.();
            if (hasCurrentClientAuthority?.() === false) throw new SourceServiceError('unauthenticated', 'The authenticated attachment request is no longer current.');
          };
          assertCurrent();
          const admitAttachment = await loadScopedAttachmentAdmission(assertCurrent);
          await dispatchTopicAttachmentAction(handlerService, params, { creationAuthority: { principalId: authority.principalId, assertCurrent }, admitAttachment }, envelope => respond(true, envelope));
          return;
        }
        if (FIRST_LIVE_FEATURES.notifications) service.notificationCaptureBinding?.();
        // The host profile is canonical across HTTP and WebSocket. An invalid
        // profile must not switch an approval to a login label or legacy owner.
        const principal = client?.authenticatedUserProfile !== undefined
          ? client.authenticatedUserProfile?.profileId
          : client?.authenticatedOperatorId ?? client?.authenticatedUserId;
        const authenticatedOperatorId = typeof principal === 'string' && principal.trim() !== '' ? principal : null;
        const operatorMutation = method === 'command-center.v1.attention.act' || method.startsWith('command-center.v1.open-loops.') && WRITE_METHODS.includes(method);
        if (operatorMutation && authenticatedOperatorId === null) throw new SourceServiceError('unauthenticated', 'Authenticated operator identity is required for this action.');
        const operatorId = method.startsWith('command-center.v1.attention.') || method.startsWith('command-center.v1.open-loops.') || intakeResumeMethods.has(method) ? authenticatedOperatorId : null;
        let runtime = {};
        const assertSessionCurrent = key => {
          if (!sessionAccess || sessionAccess.optional && params.sessionKey === undefined) return;
          const target = sessionAccessAuthority?.target;
          if (target?.sessionKey !== key || target?.sessionId !== params.sessionId || typeof sessionAccessAuthority?.assertCurrent !== 'function') {
            throw new SourceServiceError('unauthenticated', 'The exact native Conversation grant is unavailable.');
          }
          sessionAccessAuthority.assertCurrent();
        };
        const canReadConversation = () => client?.connect?.scopes?.some(scope => scope === 'operator.read' || scope === 'operator.admin' ||
          sessionAccess?.mode === 'read' && sessionAccessAuthority && ['operator.sessions.read', 'operator.sessions.write'].includes(scope));
        const canScheduleReminder = () => client.connect.scopes.includes('operator.admin') &&
          typeof context.getGatewayMethodRegistry?.()?.getHandler?.('cron.add') === 'function';
        function captureLifeAuthority() {
          const needed = WRITE_METHODS.includes(method) ? 'operator.write' : 'operator.read';
          const authority = captureAuthenticatedConversationAuthority({ client, context, signal, sessionMutationAuthorization });
          const assertCurrent = () => {
            authority.assertCurrent();
            if (!(needed === 'operator.read' && canReadConversation()) && !client.connect.scopes?.some(scope => scope === needed || scope === 'operator.admin')) {
              throw new SourceServiceError('unauthenticated', 'The authenticated operator cannot access this Life workflow.');
            }
            sessionMutationCommitGuard?.();
            assertSessionCurrent(params.sessionKey);
            if (hasCurrentClientAuthority?.() === false) throw new SourceServiceError('unauthenticated', 'The authenticated Life request is no longer current.');
          };
          assertCurrent();
          return { ...authority, assertCurrent };
        }
        function readConversation(assertCurrent) {
          const gateway = createAuthenticatedCoreGateway({ req, client, context, isWebchatConnect, signal, sessionMutationAuthorization });
          return async key => {
            assertCurrent();
            assertSessionCurrent(key);
            if (!canReadConversation()) {
              throw new SourceServiceError('unauthenticated', 'Current Conversation read authority is required.');
            }
            const response = await gateway.request('sessions.describe', {
              key, includeDerivedTitles: false, includeLastMessage: false, includeNativeSubagents: false
            });
            assertCurrent();
            return response?.session ?? null;
          };
        }
        const confirmPlan = method === 'command-center.v1.attention.plan-confirm';
        const stopPlanReminders = method === 'command-center.v1.attention.plan-reminders-stop';
        const reschedulePlanReminder = method === 'command-center.v1.attention.plan-reminder-reschedule';
        const skipPlanReminder = method === 'command-center.v1.attention.plan-reminder-skip';
        const repairPlanReminder = method === 'command-center.v1.attention.plan-reminder-repair';
        const recordPlanOutcome = method === 'command-center.v1.attention.plan-outcome';
        const recoverPlanOutcomeNote = method === 'command-center.v1.attention.plan-outcome-note-recovery';
        const organizationPreview = method === 'command-center.v1.attention.organization-preview';
        const organizationConfirm = method === 'command-center.v1.attention.organization-confirm';
        const inboxPlanAction = ['command-center.v1.open-loops.decide', 'command-center.v1.open-loops.resume-follow-up',
          'command-center.v1.open-loops.organize', 'command-center.v1.open-loops.clarify'].includes(method);
        const inboxReminderAction = ['command-center.v1.open-loops.decide', 'command-center.v1.open-loops.resume-follow-up'].includes(method) ||
          method === 'command-center.v1.open-loops.organize' && ['complete', 'drop'].includes(params.action);
        if (confirmPlan || stopPlanReminders || reschedulePlanReminder || skipPlanReminder || repairPlanReminder || recordPlanOutcome || recoverPlanOutcomeNote || organizationPreview || organizationConfirm ||
            inboxReminderAction && client.connect.scopes.includes('operator.admin')) {
          const authority = captureLifeAuthority();
          if (authority.principalId !== authenticatedOperatorId) throw new SourceServiceError('unauthenticated', 'The signed confirmation operator changed.');
          runtime = { ...authority, readSession: readConversation(authority.assertCurrent) };
          if (confirmPlan) runtime.canScheduleReminder = canScheduleReminder();
          if (client.connect.scopes.includes('operator.admin')) {
            runtime.reminderRequest = (nativeMethod, nativeParams, assertCardCurrent, options) => {
              const writeMethod = method === 'command-center.v1.attention.plan-confirm' || repairPlanReminder ? 'cron.add' : 'cron.update';
              if (nativeMethod !== 'cron.get' && nativeMethod !== writeMethod) {
                throw new SourceServiceError('invalid-request', 'Use the exact native Reminder owner.');
              }
              const guard = () => { authority.assertCurrent(); assertCardCurrent(); };
              guard();
              return createAuthenticatedCoreGateway({ req, client, context, isWebchatConnect, signal,
                sessionMutationAuthorization, sessionMutationCommitGuard: guard }).request(nativeMethod, nativeParams, options);
            };
            if (organizationConfirm) runtime.organizationReminderGateway = assertCurrent => {
              const gateway = createAuthenticatedCoreGateway({ req, client, context, isWebchatConnect, signal,
                sessionMutationAuthorization, sessionMutationCommitGuard: assertCurrent });
              return { request(nativeMethod, nativeParams, options) {
                assertCurrent();
                if (!['cron.get', 'cron.list', 'cron.add', 'cron.update'].includes(nativeMethod)) {
                  throw new SourceServiceError('invalid-request', 'Use the exact native Reminder owner.');
                }
                return gateway.request(nativeMethod, nativeParams, options);
              } };
            };
          }
        }
        function readLifeKnowledge(gateway, authority) {
          const assertKnowledgeCurrent = () => {
            authority.assertCurrent();
            if (!client?.connect?.scopes?.some(scope => scope === 'operator.read' || scope === 'operator.admin')) {
              throw new SourceServiceError('unauthenticated', 'The authenticated Knowledge reader is no longer current.');
            }
          };
          return async (nativeMethod, nativeParams) => {
            assertKnowledgeCurrent();
            if (nativeMethod !== 'plugins.sessionAction' || nativeParams?.pluginId !== 'knowledge' ||
                !['status', 'record_detail', 'attachment'].includes(nativeParams.actionId)) {
              throw new SourceServiceError('invalid-request', 'Use the exact Knowledge attachment reader.');
            }
            const result = await gateway.request(nativeMethod, nativeParams);
            assertKnowledgeCurrent();
            return result;
          };
        }
        if (method === 'command-center.v1.dashboard.get' && authenticatedOperatorId &&
            client?.connect?.role === 'operator' &&
            client?.connect?.scopes?.some(scope => scope === 'operator.read' || scope === 'operator.admin') &&
            client?.connId && typeof context.getClientConnIds === 'function') {
          const authority = captureLifeAuthority();
          if (authority.principalId === authenticatedOperatorId) runtime = { financePlanAuthority: authority };
        }
        if (method.startsWith('command-center.v1.finance-plan.')) {
          const scopes = client?.connect?.scopes ?? [];
          const authority = captureLifeAuthority();
          if (authority.principalId !== authenticatedOperatorId) {
            throw new SourceServiceError('unauthenticated', 'The authenticated Cash Plan owner is unavailable.');
          }
          runtime = { financePlanAuthority: authority };
          const previewsCollection = method === 'command-center.v1.finance-plan.retailer-schedule-preview';
          const stagesInsurance = method === 'command-center.v1.finance-plan.insurance-schedule-stage';
          if (stagesInsurance || method === 'command-center.v1.finance-plan.insurance-schedule-status') {
            runtime.insuranceScheduler = createAuthenticatedCoreGateway({ req, client, context, isWebchatConnect, signal });
          }
          const readsKnowledge = previewsCollection || stagesInsurance || method === 'command-center.v1.finance-plan.insurance-schedule-preview' ||
            method === 'command-center.v1.finance-plan.statement-selections-save' ||
            method === 'command-center.v1.finance-plan.subscription-observe' ||
            (method === 'command-center.v1.finance-plan.savings-watch-save' && ['collect-daily', 'replace'].includes(params.input?.action));
          if (readsKnowledge &&
              scopes.some(scope => scope === 'operator.read' || scope === 'operator.admin')) {
            const gateway = createAuthenticatedCoreGateway({ req, client, context, isWebchatConnect, signal });
            if (previewsCollection || (method === 'command-center.v1.finance-plan.savings-watch-save' && params.input?.action === 'collect-daily' &&
                params.input.collection?.nodeId !== undefined)) {
              runtime.listRetailerNodes = async () => {
                authority.assertCurrent();
                const nodes = await gateway.request('node.list', {});
                authority.assertCurrent();
                return nodes;
              };
            }
            runtime = { ...runtime, signal, requestFinanceKnowledge: readLifeKnowledge(gateway, authority) };
          }
        }
        if (method.startsWith('command-center.v1.mailbox.')) {
          const authority = captureLifeAuthority();
          if (authority.principalId !== authenticatedOperatorId) {
            throw new SourceServiceError('unauthenticated', 'The authenticated mailbox operator is unavailable.');
          }
          runtime = { mailboxAuthority: authority, signal };
        }
        if (method.startsWith('command-center.v1.supplier-outbound.') || method.startsWith('command-center.v1.research.')) {
          const authority = captureLifeAuthority();
          runtime = { supplierAuthority: authority, signal };
          if (method === 'command-center.v1.research.equipment-link-save' &&
              client?.connect?.scopes?.some(scope => scope === 'operator.read' || scope === 'operator.admin')) {
            const gateway = createAuthenticatedCoreGateway({ req, client, context, isWebchatConnect, signal });
            runtime.requestResearchKnowledge = readLifeKnowledge(gateway, authority);
          }
        }
        if (CHAT_CAPTURE_METHODS.includes(method)) {
          const authority = captureAuthenticatedConversationAuthority({ client, context, signal, sessionMutationAuthorization });
          const assertCurrent = () => {
            authority.assertCurrent();
            if (!client.connect.scopes?.some(scope => ['operator.write', 'operator.admin'].includes(scope))) throw new SourceServiceError('unauthenticated', 'Current capture write authority is required.');
            sessionMutationCommitGuard?.();
            if (hasCurrentClientAuthority?.() === false) throw new SourceServiceError('unauthenticated', 'The authenticated capture request is no longer current.');
          };
          assertCurrent();
          runtime = { principalId: authority.principalId, assertCurrent };
        }
        if (NOTE_PROPOSAL_METHODS.includes(method)) {
          const authority = captureAuthenticatedConversationAuthority({ client, context, signal, sessionMutationAuthorization });
          runtime = { proposalAuthority: { principalId: authority.principalId, role: 'operator',
            canWrite: client.connect.scopes.some(scope => ['operator.write', 'operator.admin'].includes(scope)),
            assertCurrent: () => { authority.assertCurrent(); sessionMutationCommitGuard?.();
              if (hasCurrentClientAuthority?.() === false) throw new SourceServiceError('unauthenticated', 'Note proposal authority is no longer current.'); } } };
        }
        if (method.startsWith('command-center.v1.pool-log.edit')) {
          const authority = captureAuthenticatedConversationAuthority({ client, context, signal, sessionMutationAuthorization });
          runtime = { assertCurrent: () => {
            authority.assertCurrent();
            sessionMutationCommitGuard?.();
            if (!client.connect.scopes?.some(scope => ['operator.write', 'operator.admin'].includes(scope)) ||
                hasCurrentClientAuthority?.() === false) throw new SourceServiceError('unauthenticated', 'The Pool Log write authority is no longer current.');
          } };
        }
        if (method === 'command-center.v1.pool-log.restock' || method.startsWith('command-center.v1.bill-actions.') || method.startsWith('command-center.v1.conversation-plans.') || method === 'command-center.v1.dashboard.get' && FIRST_LIVE_FEATURES.billActions) {
          const authority = captureAuthenticatedConversationAuthority({ client, context, signal, sessionMutationAuthorization });
          const assertCurrent = () => {
            authority.assertCurrent();
            sessionMutationCommitGuard?.();
            if (hasCurrentClientAuthority?.() === false) throw new SourceServiceError('unauthenticated', 'The authenticated bill-action request is no longer current.');
          };
          const nativeMethods = new Set(['workboard.cards.list', ...guardedWorkboardWrites, ...(method.startsWith('command-center.v1.conversation-plans.') ? ['question.list', 'question.get', 'exec.approval.list', 'workboard.resultReviews.list', 'workboard.resultReviews.get'] : [])]);
          runtime = { ...runtime, assertCurrent, principalId: authority.principalId, sourceBoundGateway: method.startsWith('command-center.v1.conversation-plans.') ? api.runtime?.gateway : undefined, canWrite: client.connect.scopes.some(scope => ['operator.write', 'operator.admin'].includes(scope)),
            ...(FIRST_LIVE_FEATURES.notifications && method === 'command-center.v1.bill-actions.admit' && typeof api.runtime?.gateway?.sendPrivateWebPush === 'function' ? {
              sendPrivateWebPush: (target, publication) => {
                assertCurrent();
                return api.runtime.gateway.sendPrivateWebPush(target, publication);
              }
            } : {}),
            nativeRequest: (nativeMethod, nativeParams, options = {}) => {
              if (!nativeMethods.has(nativeMethod)) throw new SourceServiceError('invalid-request', 'Unsupported native bill-action method.');
              const requestScope = ['question.list', 'question.get'].includes(nativeMethod) ? 'operator.questions' : nativeMethod === 'exec.approval.list' ? 'operator.approvals' : null;
              if (requestScope && !client.connect.scopes.some(scope => scope === requestScope || scope === 'operator.admin')) throw new SourceServiceError('read-only', 'Native human-request scope is required.');
              if (Object.keys(options).some(key => key !== 'assertCurrent') || options.assertCurrent !== undefined && typeof options.assertCurrent !== 'function') throw new SourceServiceError('invalid-request', 'Bill-action dispatch options are closed.');
              if (guardedWorkboardWrites.has(nativeMethod) && runtime.canWrite !== true) throw new SourceServiceError('read-only', 'Current Workboard write authority is required.');
              const guard = () => { assertCurrent(); options.assertCurrent?.(); };
              guard();
              const gateway = createAuthenticatedCoreGateway({ req, client, context, isWebchatConnect, signal,
                sessionMutationAuthorization, sessionMutationCommitGuard: guard });
              return gateway.request(nativeMethod, nativeParams);
            } };
        }
        const changingConversation = method === 'command-center.v1.topics.replace-primary-session' || method === 'command-center.v1.sessions.reopen';
        if (changingConversation && (!params?.referenceId || !params.expectedSessionId ||
            !Number.isInteger(method.endsWith('.reopen') ? params.expectedTopicRevision : params.expectedRevision))) {
          throw new SourceServiceError('invalid-request', 'Select an existing conversation in the current Topic.');
        }
        if (Object.hasOwn(CONVERSATION_RECOVERY_METHODS, method) || changingConversation) {
          const authority = captureAuthenticatedConversationAuthority({ client, context, signal, sessionMutationAuthorization });
          const assertCurrent = () => {
            authority.assertCurrent();
            if (!client.connect.scopes?.some(scope => ['operator.write', 'operator.admin'].includes(scope))) throw new SourceServiceError('unauthenticated', 'Current Conversation write authority is required.');
            sessionMutationCommitGuard?.();
            if (hasCurrentClientAuthority?.() === false) throw new SourceServiceError('unauthenticated', 'The authenticated Conversation request is no longer current.');
          };
          assertCurrent();
          runtime = { creationAuthority: { principalId: authority.principalId, assertCurrent } };
          if (changingConversation) {
            const { getGatewayRequestAuthorityV1 } = await import('openclaw/plugin-sdk/gateway-request-authority');
            const grant = getGatewayRequestAuthorityV1();
            if (!grant?.withSessionManagement) throw new SourceServiceError('capability-unavailable', 'Native conversation management is unavailable.');
            runtime.withManagement = (target, use) => grant.withSessionManagement(target, check => {
              const guard = () => { assertCurrent(); check(); };
              guard();
              return use(guard);
            });
          }
        }
        if (method === 'command-center.v1.sessions.create') {
          if (client && context) {
            const authority = captureAuthenticatedConversationAuthority({ client, context, signal, sessionMutationAuthorization });
            const gateway = createAuthenticatedCoreGateway({ req, client, context, isWebchatConnect, signal, sessionMutationAuthorization, sessionMutationCommitGuard: sessionMutationAuthorization?.assertCurrent });
            runtime = { creationAuthority: authority, gatewayRequest: gateway.request };
          } else {
            // Native Control UI requests retain their authenticated operator in
            // the published plugin-runtime request scope even when the plugin
            // handler is invoked without a transport client object.
            runtime = await createRequestScopedConversationRuntime();
          }
        }
        if (method === 'command-center.v1.sessions.group' || method === 'command-center.v1.sessions.assign-topic') {
          // A nested host dispatch consumes the outer mutation grant. Check it
          // before grouping, then retain the authenticated connection and the
          // host-published request scope as the ongoing authority fences.
          if (method === 'command-center.v1.sessions.group') sessionMutationAuthorization?.assertCurrent?.();
          const authority = captureAuthenticatedConversationAuthority({ client, context, signal,
            ...(method === 'command-center.v1.sessions.assign-topic' ? { sessionMutationAuthorization } : {}) });
          if (method === 'command-center.v1.sessions.assign-topic') {
            runtime = { creationAuthority: authority };
          } else {
            // Retain the exact authenticated handler inputs supplied by the
            // host. The method-closed catalogue below can invoke only the two
            // native group methods and awaits their response acknowledgement.
            const gateway = createAuthenticatedCoreGateway({
              req, client, context, isWebchatConnect, signal,
              sessionMutationCommitGuard: authority.assertCurrent
            });
            runtime = {
              creationAuthority: authority,
              nativeGroupCatalog: createAuthenticatedNativeGroupCatalog({ authority, gatewayRequest: gateway.request, assertDispatchCurrent: authority.assertCurrent })
            };
          }
        }
        const conversationInventory = method === 'command-center.v1.open-loops.list' && params.sessionKey !== undefined;
        const attentionPreview = method === 'command-center.v1.attention.plan-preview';
        const planReminderStatus = method === 'command-center.v1.attention.plan-reminder-status';
        const planOutcomeDraft = method === 'command-center.v1.attention.plan-outcome-draft';
        const conversationRead = conversationInventory || attentionPreview || planReminderStatus || planOutcomeDraft;
        const manualAnalysis = method === 'command-center.v1.analysis.run';
        const topicRequest = manualAnalysis || method === 'command-center.v1.analysis.read' || method === 'command-center.v1.search.query';
        const requiresCurrentRead = topicRequest || conversationRead || method.startsWith('command-center.v1.histories.') || method.startsWith('command-center.v1.intake-review.') ||
          ['command-center.v1.sessions.topic-context', 'command-center.v1.sessions.group-preview'].includes(method);
        const currentRead = requiresCurrentRead ? captureOperatorReadAuthority({ client, context, signal,
          scopedSession: sessionAccess?.mode === 'read' && !!sessionAccessAuthority }) : null;
        const assertRead = conversationRead || topicRequest ? () => {
          currentRead();
          if (manualAnalysis) {
            if (!client.connect.scopes.some(scope => scope === 'operator.write' || scope === 'operator.admin')) {
              throw new SourceServiceError('unauthenticated', 'Topic Analysis requires write authority.');
            }
            sessionMutationCommitGuard?.();
          }
          assertSessionCurrent(params.sessionKey);
          if (hasCurrentClientAuthority?.() === false) throw new SourceServiceError('unauthenticated', 'The authenticated inventory request is no longer current.');
        } : currentRead;
        if (topicRequest) assertRead();
        if (assertRead) runtime = { assertCurrent: assertRead };
        if (planOutcomeDraft) {
          const authority = captureLifeAuthority();
          runtime = { ...authority, assertCurrent() { authority.assertCurrent(); assertRead(); } };
        }
        if (conversationRead) runtime.readSession = readConversation(assertRead);
        if (attentionPreview) runtime.canScheduleReminder = canScheduleReminder();
        if (planReminderStatus) {
          const gateway = createAuthenticatedCoreGateway({ req, client, context, isWebchatConnect, signal, sessionMutationAuthorization });
          runtime.readReminderJob = id => { assertRead(); return gateway.request('cron.get', { id }); };
          runtime.readReminderRunChat = (id, runAtMs) => { assertRead(); return gateway.request('cron.history', { id, runAtMs, limit: 20 }); };
        }
        if (planOutcomeDraft || planReminderStatus && params.fromChat || attentionPreview && params.draft === undefined ||
            organizationPreview && params.selection === undefined) {
          const gateway = createAuthenticatedCoreGateway({ req, client, context, isWebchatConnect, signal, sessionMutationAuthorization });
          const assertHistory = organizationPreview ? runtime.assertCurrent : assertRead;
          runtime.readPlanHistory = async sessionKey => {
            assertHistory();
            const history = await gateway.request('chat.history', { sessionKey, limit: 30 });
            assertHistory();
            return history;
          };
        }
        if (schedulerRuntimeMethods.has(method) && client?.connect) {
          runtime = { ...runtime, gateway: createAuthenticatedCoreGateway({ req, client, context, isWebchatConnect, signal }) };
        }
        if (method === 'command-center.v1.finance-plan.savings-reminder' || method === 'command-center.v1.finance-plan.savings-reminder-save') {
          runtime = { ...runtime, savingsReminderGateway: assertCurrent => createAuthenticatedCoreGateway({
            req, client, context, isWebchatConnect, signal, sessionMutationAuthorization, sessionMutationCommitGuard: assertCurrent
          }) };
        }
        if (method === 'command-center.v1.open-loops.interpret-clarification') {
          const authority = captureAuthenticatedConversationAuthority({ client, context, signal });
          if (authority.principalId !== authenticatedOperatorId) throw new SourceServiceError('unauthenticated', 'Interpretation operator identity changed.');
          runtime = { ...runtime, assertCurrent: authority.assertCurrent };
        }
        if (intakeResumeMethods.has(method)) {
          const authority = captureAuthenticatedConversationAuthority({ client, context, signal, sessionMutationAuthorization });
          if (authority.principalId !== authenticatedOperatorId) throw new SourceServiceError('unauthenticated', 'Intake resume operator identity changed.');
          runtime = { ...runtime, intakeResumeAuthority: authority };
        }
        const coreSessionSend = method === 'command-center.v1.sessions.send' ? context.getGatewayMethodRegistry?.()?.getHandler?.('sessions.send') : null;
        if (method === 'command-center.v1.sessions.send' && client && typeof coreSessionSend === 'function') {
          runtime = {
            agentTurnDispatch: ({ sessionKey, message, runId }) => new Promise((resolve, reject) => {
              let settled = false;
              const params = { key: sessionKey, agentId: 'main', message, idempotencyKey: runId };
              const finish = (ok, payload, error) => {
                if (settled) return;
                settled = true;
                if (ok) resolve(payload);
                else reject(new SourceServiceError('unavailable', error?.message || 'The authenticated Session turn was refused.'));
              };
              Promise.resolve(coreSessionSend({ req: { ...req, method: 'sessions.send', params }, params, client, context, isWebchatConnect, respond: finish, ...(signal ? { signal } : {}) }))
                .then(() => { if (!settled) finish(false, null, { message: 'The authenticated Session turn completed without an acknowledgement.' }); }, reject);
            })
          };
        } else if (method === 'command-center.v1.sessions.send' && client && typeof context.createAgentTurnFacade === 'function') {
          const agentTurn = await context.createAgentTurnFacade({ client, isWebchatConnect, assertContextCurrent: sessionMutationAuthorization?.assertCurrent });
          runtime = { agentTurnDispatch: ({ sessionKey, sessionId, message, runId }) => agentTurn.dispatch({ message, agentId: 'main', sessionKey, sessionId, expectedExistingSessionId: sessionId, channel: 'webchat', deliver: false, idempotencyKey: runId }, { signal }) };
        }
        if (inboxPlanAction) {
          runtime.withPlanInboxWrite = async ({ sessionKey, sessionId }, use) => {
            const authority = captureLifeAuthority();
            if (authority.principalId !== authenticatedOperatorId) throw new SourceServiceError('unauthenticated', 'The signed Inbox operator changed.');
            const { getGatewayRequestAuthorityV1 } = await import('openclaw/plugin-sdk/gateway-request-authority');
            const requestAuthority = getGatewayRequestAuthorityV1();
            if (typeof requestAuthority?.withSessionManagement !== 'function') {
              throw new SourceServiceError('capability-unavailable', 'Native Conversation management admission is unavailable.');
            }
            return requestAuthority.withSessionManagement({ sessionKey, sessionId }, assertManagement => {
              const assertCurrent = () => { authority.assertCurrent(); assertManagement(); };
              assertCurrent();
              return use({ ...runtime, ...authority, assertCurrent, readSession: readConversation(assertCurrent) });
            });
          };
        }
        const sourceResult = await invokeBridgeMethod(handlerService, method, params, requestId, operatorId, runtime);
        // Keep durable migration failures visible without offering commands
        // that this release refuses. The migration owner's full contract stays
        // unchanged for future releases and bootstrap recovery.
        const result = ['command-center.v1.migration.status', 'command-center.v1.migration.review-failures'].includes(method)
          ? { ...sourceResult, actions: (sourceResult.actions ?? []).filter(action => FIRST_LIVE_COMMANDS.bridge.includes(action.method)) }
          : sourceResult;
        const logicalOperationId = params.logicalOperationId ?? null;
        if (assertRead) {
          if (Buffer.byteLength(JSON.stringify({ schemaVersion: 1, status: 'applied', requestId, logicalOperationId, result })) > 786_432) throw new SourceServiceError('source-recovery', 'The read response exceeds the bounded page size.');
          assertRead();
        }
        if (method === 'command-center.v1.sessions.group' || method === 'command-center.v1.sessions.assign-topic') runtime.creationAuthority.assertCurrent();
        if (method.startsWith('command-center.v1.bill-actions.') || (method === 'command-center.v1.dashboard.get' && FIRST_LIVE_FEATURES.billActions)) runtime.assertCurrent();
        if (CHAT_CAPTURE_METHODS.includes(method) || method.startsWith('command-center.v1.pool-log.')) runtime.assertCurrent();
        if (method === 'command-center.v1.attention.plan-confirm' || stopPlanReminders || recordPlanOutcome || organizationPreview || organizationConfirm) runtime.assertCurrent();
        if (NOTE_PROPOSAL_METHODS.includes(method)) runtime.proposalAuthority.assertCurrent();
        if (changingConversation || Object.hasOwn(CONVERSATION_RECOVERY_METHODS, method)) runtime.creationAuthority.assertCurrent();
        (runtime.financePlanAuthority ?? runtime.mailboxAuthority ?? runtime.supplierAuthority)?.assertCurrent();
        respond(true, { schemaVersion: 1, status: result?.status ?? 'applied', requestId, logicalOperationId, result });
      } catch (error) {
        respond(false, null, errorResult(error, { requestId, logicalOperationId: params?.logicalOperationId ?? null }));
      }
    }, { scope, ...(sessionAccess ? { sessionAccess } : {}) });
    registered.push(method);
  }
  return Object.freeze(registered);
}

export const registerCommandCenterBridge = registerBridgeMethods;

/** Native host resolvers have a flat target contract, unlike the versioned service envelopes. */
export function registerNativeSessionNavigation(api, service, { mutationsAllowed = true } = {}) {
  api.registerGatewayMethod('command-center.v1.sessions.resolve-native', async ({ req, params, context, respond }) => {
    try {
      if (!context || context.authenticated === false) throw new SourceServiceError('unauthenticated', 'Authenticated Gateway request context is required.');
      await assertWorkspaceAccess();
      if (!mutationsAllowed) throw new SourceServiceError('capability-unavailable', 'Control UI mutation grant is unavailable.');
      assertNoUnexpectedKeys(params, ['schemaVersion', 'topicId', 'referenceId', 'expectedSessionId'], 'Native Chat target');
      nonBlank(params.expectedSessionId, 'expectedSessionId');
      const { expectedSessionId, ...input } = params;
      // The caller cannot downgrade this to history-only resolution. The source
      // owner checks archive/close/recovery and the exact persisted link afresh.
      const target = await invokeBridgeMethod(service, 'command-center.v1.sessions.navigate', { ...input, nativeChat: true }, req?.id ?? null);
      if (target.sessionId !== expectedSessionId) throw new SourceServiceError('conflict', 'The authoritative Conversation changed before native Chat navigation.');
      respond(true, { sessionKey: target.sessionKey });
    } catch (error) {
      respond(false, null, errorResult(error, { requestId: req?.id ?? null }));
    }
  }, { scope: 'operator.read' });
}
