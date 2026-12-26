import { gzipSync } from 'node:zlib';
import { prepareDocumentOriginal, prepareEntityHistoryOriginal } from './entity-originals.mjs';
import { createEntityHistoryOwner } from './entity-history-owner.mjs';
import { readBoundEntityHistory } from './entity-history.mjs';
import { FIRST_LIVE_FEATURES } from '../release-scope.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { assertAcceptedChatNote } from '../open-loops/accepted-chat-scope.mjs';
import { lstat, realpath } from 'node:fs/promises';
import { createActivityService } from '../activity/service.mjs';
import { createAnalysisAdapter } from './analysis.mjs';
import { createAttentionAdapter } from './attention.mjs';
import { capabilityDiagnostics, normalizeSourceCapabilities, requireCapability } from './capabilities.mjs';
import { sourceError, assertNoUnexpectedKeys } from './errors.mjs';
import { effectiveSourceLocator, intentDigest as digestIntent, revisionForBytes } from './reference.mjs';
import { createMutationCoordinator } from './mutation-coordinator.mjs';
import { createNoteAdapter } from './notes.mjs';
import { readNoteFolderIdentity } from './note-folder-identity.mjs';
import { createReminderAdapter } from './reminders.mjs';
import { reconcileReminderAttention } from './reminder-lifecycle.mjs';
import { isAttentionPlanReminder } from '../open-loops/attention-plan-reminders.mjs';
import { createSearchAdapter } from './search.mjs';
import { countAvailablePrimaries, createSessionAdapter, SessionAdapter } from './sessions.mjs';
import { bindSessionInventory, readSessionInventory } from './session-inventory.mjs';
import { createSchedulerAdapter } from './scheduler.mjs';
import { createTopicDocumentFilingService } from '../documents/filing.mjs';
import { createTopicMaintenanceSchedule } from '../maintenance/schedule.mjs';
import { NoteProposalService } from '../maintenance/proposals.mjs';
import { getSessionEntry as readPublishedSessionEntry } from 'openclaw/plugin-sdk/session-store-runtime';
import { readPoolLog, writePoolLogEntry } from '../native-ui/pool-log-format.mjs';

function adapterInput(input = {}) {
  const { topicId: _topicId, ...rest } = input;
  return rest;
}

// Each call owns one descriptive worker read. The host reader releases its
// worker before returning; it retains only a physical-source fence, not a
// disposable handle or authority to replace Topic/Session identity checks.
export async function readPublishedSessionRows(store, params) {
  const usesReader = typeof store?.createSessionEntryListReader === 'function';
  if (!usesReader && params.storePath === undefined && typeof store.resolveStorePath !== 'function') return store.listSessionEntries(params);
  const scope = { agentId: params.agentId, ...(params.env ? { env: params.env } : {}) };
  if (params.storePath === undefined && typeof store.resolveStorePath !== 'function') {
    throw sourceError('capability-unavailable', 'The host Session store locator is unavailable.', { capability: 'sessions' });
  }
  const storePath = params.storePath !== undefined ? params.storePath : store.resolveStorePath(undefined, scope);
  if (typeof storePath !== 'string' || storePath.trim() === '') {
    throw sourceError('capability-unavailable', 'The host Session store locator is unavailable.', { capability: 'sessions' });
  }
  if (!usesReader) return store.listSessionEntries({ ...params, storePath });
  const reader = await store.createSessionEntryListReader({ ...scope, storePath });
  const result = await reader();
  result.assertCurrent();
  return result.entries;
}

function sessionStoreWithPublishedReadback(api, store) {
  if (!store || typeof store.listSessionEntries !== 'function' || api?.runtime?.agent?.session !== store) return store;
  const storePath = typeof store.resolveStorePath === 'function' ? store.resolveStorePath(undefined, { agentId: 'main' }) : undefined;
  return Object.freeze({ ...store,
    listSessionEntries: params => readPublishedSessionRows(store, params),
    // Publication and mutation fences require the SDK's synchronous exact reader.
    // Keep getSessionEntryAsync separate under its published name from ...store.
    getSessionEntry: params => typeof store.getSessionEntry === 'function' ? store.getSessionEntry(params)
      : readPublishedSessionEntry({ ...params, ...(storePath ? { storePath } : {}) })
  });
}

export class AuthoritativeSourceService {
  #startupInventory;
  constructor(options = {}) {
    this.metadata = options.metadata;
    if (!this.metadata) throw sourceError('recovery-only', 'Authoritative-source metadata is unavailable.');
    this.api = options.api;
    this.gateway = options.gateway ?? options.api?.runtime?.gateway;
    this.schedulerGatewayContext = new AsyncLocalStorage();
    this.capabilities = normalizeSourceCapabilities(options.capabilities ?? {});
    if (this.capabilities.sessions.available) this.#startupInventory = bindSessionInventory(options);
    this.searchProvider = options.searchProvider;
    this.analysisProvider = options.analysisProvider;
    this.migration = options.migration;
    this.attentionService = options.attentionService ?? null;
    this.defaults = options;
    this.entityHistory = createEntityHistoryOwner({ config: options.api?.pluginConfig?.entityHistorySource,
      prepareOriginal: (source, assertCurrent) => prepareEntityHistoryOriginal(this, source, assertCurrent), getOpenLoop: loopId => this.metadata.getOpenLoop?.(loopId) });
    this.coordinator = options.coordinator ?? createMutationCoordinator({ metadata: this.metadata });
    this.topicServices = new Map();
    this.activity = options.activity ?? createActivityService({ metadata: this.metadata });
    this.maintenanceSchedule = options.maintenanceSchedule ?? (typeof options.api?.session?.workflow?.scheduleSessionTurn === 'function' && typeof options.api?.session?.workflow?.unscheduleSessionTurnsByTag === 'function'
      ? createTopicMaintenanceSchedule({ sourceService: this, metadata: this.metadata, scheduleSessionTurn: options.api.session.workflow.scheduleSessionTurn.bind(options.api.session.workflow), unscheduleSessionTurnsByTag: options.api.session.workflow.unscheduleSessionTurnsByTag.bind(options.api.session.workflow) })
      : null);
    this.documents = options.documents ?? createTopicDocumentFilingService({
      sourceService: this,
      metadata: this.metadata,
      noteRoot: options.api?.pluginConfig?.topics?.noteRoot,
      mediaLoader: options.api?.runtime?.media?.loadWebMedia ?? (async () => {
        throw sourceError('capability-unavailable', 'The host managed-media capability is unavailable.');
      }),
    });
    this.searchRefresh = Promise.resolve();
  }

  status() {
    const metadataStatus = this.metadata.getOperatingStatus?.() ?? { mode: 'recovery-only', schemaVersion: null, diagnostics: [] };
    const sourceDiagnostics = capabilityDiagnostics(this.capabilities);
    const unavailableCapabilities = [...new Set([...(metadataStatus.unavailableCapabilities ?? []), ...sourceDiagnostics.map((item) => item.capability)])];
    return Object.freeze({ schemaVersion: 1, mode: metadataStatus.mode === 'recovery-only' ? 'recovery-only' : unavailableCapabilities.length > 0 ? 'degraded' : metadataStatus.mode, metadataSchemaVersion: metadataStatus.schemaVersion, diagnostics: [...(metadataStatus.diagnostics ?? []), ...sourceDiagnostics], unavailableCapabilities });
  }

  forTopic(topicId, extra = {}) {
    const id = String(topicId ?? '').trim();
    if (!id) throw sourceError('invalid-request', 'topicId must be a non-blank string.');
    const contextualSchedulerGateway = extra.schedulerGateway ?? this.schedulerGatewayContext.getStore();
    const dynamic = Object.keys(extra).length > 0 || Boolean(contextualSchedulerGateway);
    if (!this.topicServices.has(id) || dynamic) {
      const options = { ...this.defaults, ...extra, metadata: this.metadata, api: this.api, gateway: this.gateway, topicId: id, coordinator: this.coordinator };
      const notes = this.capabilities.notes?.available === false ? null : createNoteAdapter(options);
      const sessionGateway = extra.sessionGateway ?? this.gateway;
      const sessionStore = sessionStoreWithPublishedReadback(this.api, options.sessionStore ?? this.api?.runtime?.agent?.session);
      const sessions = this.capabilities.sessions?.available === false || (!sessionGateway?.request && !sessionStore?.listSessionEntries) ? null : createSessionAdapter({ ...options, gateway: sessionGateway, sessionStore });
      const schedulerGateway = contextualSchedulerGateway ?? this.gateway;
      const schedulerOptions = { ...options, gateway: schedulerGateway };
      const scheduler = this.capabilities.scheduler?.available === false || !schedulerGateway?.request ? null : createSchedulerAdapter(schedulerOptions);
      const search = this.capabilities.search?.available === false || !this.searchProvider ? null : createSearchAdapter({ provider: this.searchProvider });
      const service = Object.freeze({
        notes,
        sessions,
        scheduler,
        reminders: scheduler ? createReminderAdapter({ ...schedulerOptions, metadata: this.metadata, api: this.api, topicId: id, coordinator: this.coordinator }) : null,
        search,
        activity: this.activity,
        analysis: this.capabilities.analysis?.available === false || !this.analysisProvider ? null : createAnalysisAdapter({ provider: this.analysisProvider, topicId: id }),
        attention: this.capabilities.attention?.available === false ? null : createAttentionAdapter({
          ...options,
          act: this.attentionService?.act?.bind(this.attentionService),
          ingest: this.attentionService?.ingest?.bind(this.attentionService),
          list: this.attentionService?.list?.bind(this.attentionService),
          get: (input) => this.attentionService?.get?.(input?.episodeId),
          listActions: async (episodeId) => this.attentionService?.get?.(episodeId)?.episode?.actions?.map((action) => action.actionId) ?? []
        })
      });
      if (!dynamic) this.topicServices.set(id, service);
      return service;
    }
    return this.topicServices.get(id);
  }

  requireTopicService(input, { write = false, requiredSourceKinds = [], schedulerGateway, sessionGateway } = {}) {
    const topicId = String(input?.topicId ?? '').trim();
    if (!topicId) throw sourceError('invalid-request', 'topicId must be a non-blank string.');
    if (typeof this.metadata.getTopic !== 'function') throw sourceError('recovery-only', 'Topic ownership metadata is unavailable.');
    const topic = this.metadata.getTopic(topicId);
    if (!topic) throw sourceError('source-recovery', 'The requested Topic does not exist.');
    if (topic.lifecycle !== 'active') throw sourceError('source-recovery', 'The requested Topic is still provisioning and is not available for normal use.');
    if (write && topic.paraCategory === 'archive') throw sourceError('read-only', 'Archived Topics are read-only.');
    if (requiredSourceKinds.length > 0 && (this.metadata.listSourceRecovery?.(topicId) ?? []).some((recovery) => recovery.state === 'required' && requiredSourceKinds.includes(recovery.sourceKind))) {
      throw sourceError('source-recovery', 'The requested Topic has unresolved authoritative Source Recovery.');
    }
    this.assertTopicReadiness(topic);
    return this.forTopic(topicId, { ...(schedulerGateway ? { schedulerGateway } : {}), ...(sessionGateway ? { sessionGateway } : {}) });
  }

  withSchedulerGateway(runtime, operation) {
    const gateway = runtime?.gateway;
    return gateway?.request ? this.schedulerGatewayContext.run(gateway, operation) : operation();
  }

  getTopicSourceReference({ topicId, referenceId, sourceKind } = {}) {
    const topic = this.metadata.getTopic?.(String(topicId ?? '').trim());
    if (!topic) throw sourceError('source-recovery', 'The requested Topic does not exist.');
    const reference = this.metadata.getSourceReference?.(String(referenceId ?? '').trim());
    if (!reference || reference.topicId !== topic.topicId || (sourceKind && reference.sourceKind !== sourceKind)) throw sourceError('source-recovery', 'The exact Topic-owned Source Reference was not found.');
    return reference;
  }

  listTopicSourceReferences(topicId, filter) {
    const id = String(topicId ?? '').trim();
    if (!this.metadata.getTopic?.(id)) throw sourceError('source-recovery', 'The requested Topic does not exist.');
    const references = this.metadata.listSourceReferences?.(id, filter) ?? [];
    if (references.some((reference) => reference.topicId !== id)) throw sourceError('source-recovery', 'Topic ownership metadata returned a foreign Source Reference.');
    return references;
  }

  assertExactNoteReference(input, { create = false, read = false } = {}) {
    if (input.referenceId === undefined) return;
    const topicId = String(input.topicId ?? '').trim();
    const reference = this.getTopicSourceReference({ topicId, referenceId: input.referenceId });
    const folders = this.listTopicSourceReferences(topicId, { sourceSystem: 'obsidian', sourceKind: 'note_folder' }).filter((source) => source.sourceSystem === 'obsidian' && source.sourceKind === 'note_folder');
    if (folders.length > 1) throw sourceError('source-recovery', 'The Topic Note Folder binding is ambiguous.');
    const folder = folders[0];
    if (create) {
      if (!folder) throw sourceError('source-recovery', 'The Topic Note Folder binding is missing.');
      if (reference.sourceSystem !== 'obsidian' || reference.sourceKind !== 'note_folder' || reference.referenceId !== folder.referenceId) throw sourceError('source-recovery', 'Note creation requires the exact Topic Note Folder Source Reference.');
      return reference;
    }
    const notePath = input.path ?? input.notePath ?? input.sourcePath;
    const folderRoot = folder && (this.metadata.getSourceLocator?.(folder.referenceId)?.locator ?? folder.externalSourceId);
    const expectedExternalId = folderRoot ? `${String(folderRoot).replace(/\/+$/u, '')}/${notePath}` : null;
    const sourceKind = input.sourceKind ?? 'note';
    if (!['note', 'document'].includes(sourceKind) || reference.sourceSystem !== 'obsidian' || reference.sourceKind !== sourceKind || (expectedExternalId && effectiveSourceLocator(this.metadata, reference) !== expectedExternalId)) throw sourceError('source-recovery', 'The exact Topic-owned Topic-file Source Reference does not match the requested path.');
    const expectedRevision = read ? input.observedRevision : input.expectedRevision;
    const replay = input.logicalOperationId ? this.metadata.getOperation?.(input.logicalOperationId) : null;
    if (expectedRevision !== undefined && reference.observedRevision !== expectedRevision && !replay) throw sourceError('conflict', 'The Note Source Reference revision is stale.');
    return reference;
  }

  assertTopicReadiness(topic) {
    if (topic?.lifecycle !== 'active') throw sourceError('source-recovery', 'The requested Topic is still provisioning and is not available for normal use.');
    if (!this.migration) return;
    if (this.metadata.getMigrationCompletion?.()) return;
    const durableRow = (this.metadata.listMigrationChannels?.() ?? []).find((channel) => channel.topicId === topic.topicId);
    const durableOwner = Boolean(durableRow);
    let configured = false;
    try { configured = this.migration.normalizedConfig?.()?.channels?.some((channel) => channel.topicId === topic.topicId) === true; }
    catch {
      if (durableOwner) throw sourceError('source-recovery', 'The migration configuration requires review before Topic use.');
      return;
    }
    if (!configured && !durableOwner) return;
    const references = this.metadata.listSourceReferences?.(topic.topicId) ?? [];
    const folders = references.filter((reference) => reference.sourceSystem === 'obsidian' && reference.sourceKind === 'note_folder');
    const sessions = references.filter((reference) => reference.sourceSystem === 'openclaw' && reference.sourceKind === 'session');
    const primary = sessions.filter((reference) => {
      const state = this.metadata.getSessionState?.(reference.referenceId);
      return state?.status === 'open' && state.isPrimary === true && typeof state.sessionId === 'string' && state.sessionId.trim() !== '';
    });
    if (durableRow?.phase === 'complete') {
      if (durableRow.failureCode) throw sourceError('source-recovery', 'The completed migration binding requires integrity review before Topic use.');
      const importedFolder = references.find((reference) => reference.referenceId === durableRow.noteFolderReferenceId && reference.sourceSystem === 'obsidian' && reference.sourceKind === 'note_folder');
      const importedSession = references.find((reference) => reference.referenceId === durableRow.sessionReferenceId && reference.sourceSystem === 'openclaw' && reference.sourceKind === 'session');
      const importedState = importedSession ? this.metadata.getSessionState?.(importedSession.referenceId) : null;
      if (!importedFolder || !importedSession || importedState?.sessionId !== durableRow.sessionId || importedState.status !== 'open' || importedState.isPrimary !== true) throw sourceError('source-recovery', 'The verified migration bindings are unavailable or rebound.');
      return;
    }
    if (folders.length !== 1 || sessions.length !== 1 || primary.length !== 1) throw sourceError('source-recovery', 'The Topic authoritative bindings are incomplete or ambiguous.');
    if (configured && durableRow?.phase !== 'complete') throw sourceError('source-recovery', 'The migrated Topic has not completed destination verification.');
  }

  commitWithExactNoteRevision(input, commit) {
    const service = this.requireTopicService(input, { write: true, requiredSourceKinds: ['note_folder'] });
    requireCapability(this.capabilities, 'notes');
    this.assertExactNoteReference(input, { read: true });
    return service.notes.commitWithExactNoteRevision(adapterInput(input), commit);
  }

  async notesBrowse(input = {}) { const service = this.requireTopicService(input, { requiredSourceKinds: ['note_folder'] }); requireCapability(this.capabilities, 'notes'); return service.notes.browsePage(adapterInput(input)); }
  notesProposalPrepare(input, runtime) { return new NoteProposalService({ sourceService: this, metadata: this.metadata }).prepare(input, runtime); }
  notesProposalContext(input, runtime) { return new NoteProposalService({ sourceService: this, metadata: this.metadata }).context(input, runtime); }
  notesProposalPublish(input, runtime) { return new NoteProposalService({ sourceService: this, metadata: this.metadata }).publish(input, runtime); }
  notesProposalInspect(input, runtime) { return new NoteProposalService({ sourceService: this, metadata: this.metadata }).inspect(input, runtime); }
  notesProposalDiscard(input, runtime) { return new NoteProposalService({ sourceService: this, metadata: this.metadata }).discard(input, runtime); }
  assertDocumentReviewConversation(binding) {
    this.requireTopicService({ topicId: binding.topicId }, { write: true, requiredSourceKinds: ['note_folder', 'session'] });
    const store = sessionStoreWithPublishedReadback(this.api, this.defaults.sessionStore ?? this.api?.runtime?.agent?.session);
    if (typeof store?.getSessionEntry !== 'function') throw sourceError('capability-unavailable', 'The synchronous native Conversation read owner is unavailable.');
    const entry = store.getSessionEntry({ agentId: binding.sessionKey.split(':')[1], sessionKey: binding.sessionKey, readConsistency: 'latest' });
    if (entry?.then) throw sourceError('capability-unavailable', 'The native Conversation review fence requires synchronous readback.');
    if (entry?.sessionId !== binding.sessionId) throw sourceError('source-recovery', 'The Conversation was replaced before attachment review delivery.');
  }
  async documentsListAttachments(input = {}, runtime) {
    const { schemaVersion: _version, topicId, ...selection } = input;
    const result = await this.documents.listAttachments({ topicId, ...selection }, runtime);
    if (result.topicId !== topicId) throw sourceError('cross-topic', 'Attachment selection requires the exact linked Topic.');
    return result;
  }
  async documentsReviewAttachment(input = {}, runtime) {
    const { schemaVersion: _version, topicId, ...selection } = input;
    const result = await this.documents.reviewAttachment({ topicId, ...selection }, runtime);
    if (result.topicId !== topicId) throw sourceError('cross-topic', 'Attachment review requires the exact linked Topic.');
    return result;
  }
  async documentsPrepareAttachment({ schemaVersion: _version, ...input }, runtime) { return this.documents.prepareAttachment(input, runtime); }
  async documentsPublishAttachment({ schemaVersion: _version, ...input }, runtime) { return this.documents.filePreparedAttachment(input, runtime); }
  async documentsCheckAttachment({ schemaVersion: _version, ...input }, runtime) { return this.documents.checkPreparedAttachment(input, runtime, true); }
  async documentsReopenAttachment({ schemaVersion: _version, ...input }, runtime) { return this.documents.reopenPreparedAttachment(input, runtime); }
  async documentsFileAttachment(input = {}) {
    const result = await this.documents.file(input);
    // Filing is the durable source-of-truth phase. Only an applied/reconciled
    // result may make a native maintenance turn pending; a retry reaches this
    // point after the filing owner has recovered its exact receipt.
    if (FIRST_LIVE_FEATURES.noteMaintenance && this.maintenanceSchedule && ['applied', 'reconciled'].includes(result?.status)) {
      await this.maintenanceSchedule.schedule({ sessionKey: input.sessionKey, reason: 'a permanently filed attachment' });
    }
    return result;
  }
  maintenanceStatus(topicId) {
    const operations = (this.metadata.listTopicOperations?.(topicId) ?? []).filter((row) => row.operationKind === 'notes.maintenance.schedule');
    const scheduled = operations.at(-1) ?? null;
    const activity = (this.metadata.listActivity?.(topicId) ?? []).filter((row) => row.operationKind === 'notes.maintenance').at(-1) ?? null;
    if (activity && (!scheduled || activity.updatedAt >= scheduled.updatedAt)) {
      if (activity.outcome === 'applied') return { state: 'saved', updatedAt: activity.updatedAt };
      if (['conflict', 'unknown', 'failed'].includes(activity.outcome)) return { state: 'needs-attention', updatedAt: activity.updatedAt };
    }
    if (!scheduled) return { state: 'idle', updatedAt: null };
    if (scheduled.state === 'unknown') return { state: 'needs-attention', updatedAt: scheduled.updatedAt };
    return { state: 'pending', updatedAt: scheduled.updatedAt };
  }
  async readImportedHistory(action, input, runtime) {
    const { requestId: _requestId, ...command } = input;
    const assertCurrent = () => {
      if (this.closed || typeof runtime?.assertCurrent !== 'function' || runtime.assertCurrent()?.then) throw sourceError('unauthenticated', 'Current history read authority is required.');
      requireCapability(this.capabilities, 'sessions');
      if (this.metadata.getOperatingStatus().mode === 'recovery-only') throw sourceError('recovery-only', 'Imported History is unavailable during recovery.');
    };
    assertCurrent();
    if (typeof this.defaults.historyReader !== 'function') throw sourceError('capability-unavailable', 'The preserved history source is not configured.');
    const reader = await this.defaults.historyReader();
    assertCurrent();
    return reader[action](command, assertCurrent);
  }
  historiesList(input, runtime) { return this.readImportedHistory('list', input, runtime); }
  historiesRead(input, runtime) { return this.readImportedHistory('read', input, runtime); }
  historiesAttachmentRead(input, runtime) { return this.readImportedHistory('attachmentRead', input, runtime); }
  entityHistoryList(runtime) {
    return this.entityHistory.list(this.entityHistoryRuntime(runtime));
  }
  entityHistoryRuntime(runtime) {
    return { ...runtime, assertCurrent: () => {
      if (this.closed || typeof runtime?.assertCurrent !== 'function' || runtime.assertCurrent()?.then) {
        throw sourceError('unauthenticated', 'Current Entity history read authority is required.');
      }
    } };
  }
  entityHistoryRead(input, runtime) {
    if (runtime?.readKnowledge) return this.entityHistory.read(input, this.entityHistoryRuntime(runtime));
    const assertCurrent = () => {
      if (this.closed || typeof runtime?.assertCurrent !== 'function' || runtime.assertCurrent()?.then) {
        throw sourceError('unauthenticated', 'Current Entity history read authority is required.');
      }
    };
    assertCurrent();
    if (typeof this.defaults.entityHistoryBindings !== 'function' || typeof this.defaults.entityHistoryKnowledgeRead !== 'function') {
      throw sourceError('capability-unavailable', 'Entity history bindings are unavailable.');
    }
    return readBoundEntityHistory({
      input, assertCurrent, loadBindings: this.defaults.entityHistoryBindings,
      readKnowledge: this.defaults.entityHistoryKnowledgeRead,
      prepareOriginal: source => this.prepareNotesRecall(source)
    });
  }
  assertNotesRecallAuthority(topicId) {
    if (this.closed) throw sourceError('capability-unavailable', 'The Note source activation ended.');
    requireCapability(this.capabilities, 'notes');
    this.requireTopicService({ topicId }, { requiredSourceKinds: ['note_folder'] });
  }
  async browseRecallNotes(topicId, admitFile) {
    this.assertNotesRecallAuthority(topicId);
    const service = this.requireTopicService({ topicId }, { requiredSourceKinds: ['note_folder'] });
    return service.notes.browse({ includeText: true, observe: false }, admitFile);
  }
  async prepareRecallOriginal(topicId, path, assertCurrent) {
    this.assertNotesRecallAuthority(topicId);
    const [folder] = this.listTopicSourceReferences(topicId, { sourceSystem: 'obsidian', sourceKind: 'note_folder' });
    const locator = effectiveSourceLocator(this.metadata, folder).replace(/\/+$/u, '') + '/' + path;
    const bindings = this.metadata.listTopicFileBindings(topicId, locator);
    if (bindings.length > 1) throw sourceError('source-recovery', 'The original source is ambiguous.');
    const input = { schemaVersion: 1, topicId, sourceKind: 'document', path, maxBytes: 16 * 1024 * 1024,
      ...(bindings.length ? { referenceId: bindings[0].reference.referenceId } : {}) };
    return prepareDocumentOriginal(this, input, async () => {
      // Directly synced files may not have been opened in Files yet. Only
      // observe the exact selected original, then hold it until publication.
      assertCurrent();
      const original = await this.notesRead(input, 'legacy');
      assertCurrent();
      const referenceId = original.sourceReference.referenceId;
      return this.prepareNotesRecall({ ...input, referenceId, observedRevision: original.revision });
    });
  }
  assertPrivateRecallSession({ sessionKey, sessionId }) {
    const store = sessionStoreWithPublishedReadback(this.api, this.defaults.sessionStore ?? this.api?.runtime?.agent?.session);
    const entry = store?.getSessionEntry?.({ agentId: 'main', sessionKey, readConsistency: 'latest' });
    if (!entry || entry.then || entry.sessionId !== sessionId || entry.publicShare || entry.archived || entry.closed) {
      throw sourceError('source-recovery', 'Recall requires the original private Conversation.');
    }
    return entry;
  }
  assertGeneralChild({ sessionKey, sessionId, mainKey }) {
    // The Dashboard's parallel New Session keeps the precise native parent.
    // A generated key alone, a fork or a replaced parent cannot grant General.
    const entry = this.assertPrivateRecallSession({ sessionKey, sessionId });
    if (entry.createdVia !== 'operator' || entry.incognito || entry.forkSource || entry.forkedFromParent || entry.spawnedBy ||
        entry.spawnDepth !== 0 || entry.parentSessionKey !== mainKey || !entry.parentSessionId) {
      throw sourceError('source-recovery', 'General recall requires a private chat opened from General.');
    }
    this.assertPrivateRecallSession({ sessionKey: mainKey, sessionId: entry.parentSessionId });
  }
  async prepareNotesRecall(input = {}) {
    const service = this.requireTopicService(input, { requiredSourceKinds: ['note_folder'] });
    requireCapability(this.capabilities, 'notes');
    this.assertExactNoteReference(input, { read: true });
    const lease = await service.notes.prepareRecallRead(adapterInput(input));
    return Object.freeze({ note: lease.note, close: lease.close, assertCurrent: () => {
      if (this.closed) throw sourceError('capability-unavailable', 'The Note source activation ended.');
      requireCapability(this.capabilities, 'notes');
      this.requireTopicService(input, { requiredSourceKinds: ['note_folder'] });
      this.assertExactNoteReference(input, { read: true });
      lease.assertCurrent();
    } });
  }
  async notesRead(input = {}, originalReadOwned = false) {
    if (input.sourceKind === 'document' && !originalReadOwned) return this.documents.readOriginalDocument(input, owned => this.notesRead(input, owned || 'legacy'));
    const service = this.requireTopicService(input, { requiredSourceKinds: ['note_folder'] });
    requireCapability(this.capabilities, 'notes');
    this.assertExactNoteReference(input, { read: true });
    const { offset: _offset, ...noteInput } = adapterInput(input);
    // Original attachments are opaque bytes, not UTF-8 Notes. This internal
    // option never crosses the public bridge boundary.
    const note = await service.notes.read({ ...noteInput, ...(input.sourceKind === 'document' ? { returnBytes: true } : {}), ...(originalReadOwned === true ? { observe: false } : {}) });
    if (input.offset === undefined) return note;
    if (!Number.isInteger(input.offset) || input.offset < 0) throw sourceError('invalid-request', 'A non-negative byte offset is required.');
    if (input.offset > 0 && (typeof input.observedRevision !== 'string' || input.observedRevision !== note.revision)) throw sourceError('conflict', 'The Note changed during chunk retrieval.');
    const bytes = Buffer.isBuffer(note.bytes) ? note.bytes : Buffer.from(note.text, 'utf8');
    const maximumBytes = input.sourceKind === 'document' ? 100 * 1024 * 1024 : 8_388_609;
    if (bytes.length > maximumBytes) throw sourceError('invalid-request', input.sourceKind === 'document' ? 'The authoritative original attachment exceeds the supported download size.' : 'The authoritative Note exceeds the bounded Topic Page size.');
    if (input.offset > bytes.length) throw sourceError('invalid-request', 'The Note byte offset exceeds its authoritative length.');
    const remaining = bytes.subarray(input.offset);
    const chunkLimit = 524_288;
    let compressed;
    if (remaining.length > 1_048_576) {
      // Stop as soon as gzip cannot fit in this response. Each following
      // chunk still reads and validates the current authoritative revision.
      try { compressed = gzipSync(remaining, { maxOutputLength: chunkLimit }); }
      catch (error) { if (error.code !== 'ERR_BUFFER_TOO_LARGE') throw error; }
    }
    const contentEncoding = compressed ? 'gzip' : 'identity';
    const contentBytes = compressed ?? remaining.subarray(0, chunkLimit);
    const nextOffset = contentEncoding === 'gzip' ? bytes.length : input.offset + contentBytes.length;
    return {
      schemaVersion: 1,
      path: note.path,
      contentBase64: contentBytes.toString('base64'),
      contentEncoding,
      byteOffset: input.offset,
      nextOffset,
      totalBytes: bytes.length,
      revision: note.revision,
      complete: nextOffset === bytes.length,
      sourceReference: note.sourceReference
    };
  }
  async readOutboundAttachment({ topicId, referenceId, revision, maxBytes }) {
    const reference = this.getTopicSourceReference({ topicId, referenceId });
    const folders = this.listTopicSourceReferences(topicId, { sourceSystem: 'obsidian', sourceKind: 'note_folder' }).filter(source => source.sourceSystem === 'obsidian' && source.sourceKind === 'note_folder');
    if (folders.length !== 1 || reference.sourceSystem !== 'obsidian' || !['note', 'document'].includes(reference.sourceKind) ||
        reference.observedRevision !== revision) {
      throw sourceError('conflict', 'The reviewed attachment is unavailable or has changed.');
    }
    const root = effectiveSourceLocator(this.metadata, folders[0]);
    const location = effectiveSourceLocator(this.metadata, reference);
    const prefix = `${String(root).replace(/\/+$/u, '')}/`;
    if (!root || !location?.startsWith(prefix)) throw sourceError('source-recovery', 'The attachment moved outside its Topic folder.');
    const note = await this.notesRead({ schemaVersion: 1, topicId, referenceId, path: location.slice(prefix.length),
      sourceKind: reference.sourceKind, observedRevision: revision, observe: false, returnBytes: true, maxBytes });
    return note.bytes;
  }
  async guardedNoteMutation(input, operationKind, method, { reconcileOnly = false, recoveryChecked = false, assertCurrent } = {}) {
    if (method === 'create') assertAcceptedChatNote(this.metadata, input);
    const service = this.requireTopicService(input, { write: !reconcileOnly, requiredSourceKinds: ['note_folder'] });
    requireCapability(this.capabilities, 'notes');
    const { requestId: _requestId, schemaVersion: _schemaVersion, ...intentInput } = input;
    const poolLog = operationKind === 'notes.pool-log.edit';
    assertCurrent?.();
    const priorPoolOperation = poolLog ? this.metadata.getOperation(input.logicalOperationId) : null;
    const assertPoolTopic = () => {
      assertCurrent?.();
      const topic = this.metadata.getTopic(input.topicId);
      if (topic?.revision !== input.expectedTopicRevision || topic?.lifecycle !== 'active' || topic.paraCategory === 'archive') throw sourceError('conflict', 'The Pool Log Topic changed before saving.');
    };
    if (priorPoolOperation && (priorPoolOperation.operationKind !== operationKind
      || priorPoolOperation.intentDigest !== digestIntent({ action: operationKind, topicId: null, referenceId: null, input: intentInput }))) {
      throw sourceError('intent-mismatch', 'The Pool Log operation identity belongs to different work.');
    }
    // Re-enter policy validation after obtaining cross-process ownership, and
    // keep it through coordinator reconciliation and the durable result receipt.
    if (reconcileOnly && !recoveryChecked && service.notes.recovery && input.logicalOperationId && (!poolLog || priorPoolOperation)) {
      this.assertExactNoteReference(input, { create: method === 'create' });
      return service.notes.recovery.runExactReconciliation(adapterInput(input), method,
        () => this.guardedNoteMutation(input, operationKind, method, { reconcileOnly, recoveryChecked: true, assertCurrent }), { assertCurrent });
    }
    if (service.notes.recovery && !service.notes.recovery.owned) return service.notes.recovery.run(() => this.guardedNoteMutation(input, operationKind, method, { reconcileOnly, recoveryChecked, assertCurrent }));
    this.assertExactNoteReference(input, { create: method === 'create' });
    const poolText = async () => {
      const current = await service.notes.read({ path: input.path });
      if (current.revision !== input.expectedRevision) {
        throw sourceError('conflict', 'The Pool Log or its Topic changed before saving.');
      }
      assertPoolTopic();
      this.assertExactNoteReference(input);
      try {
        const compact = input.poolLogEntry !== undefined;
        const entry = compact ? input.poolLogEntry : readPoolLog(input.text)?.entries.find(item => item.id === input.poolLogEntryId);
        if (!entry) throw new Error();
        const after = writePoolLogEntry(current.text, entry);
        if (compact ? revisionForBytes(Buffer.from(after)) !== input.contentRevision : after !== input.text) throw new Error();
        return after;
      } catch {
        throw sourceError('invalid-request', 'Only one entry in an existing Pool Log can be changed.');
      }
    };
    const verifiedText = poolLog && !reconcileOnly && !priorPoolOperation ? await poolText() : undefined;
    const execute = async () => {
      if (method === 'create') assertAcceptedChatNote(this.metadata, input);
      const compact = poolLog && input.poolLogEntry !== undefined;
      return service.notes[method]({ ...adapterInput(input), ...(compact ? { text: verifiedText ?? await poolText() } : {}),
        ...(poolLog ? { assertPublication: assertPoolTopic } : {}) });
    };
    if (!this.coordinator) {
      if (reconcileOnly) throw sourceError('unknown', 'The durable mutation coordinator is unavailable.');
      return execute();
    }
    const logicalOperationId = input.logicalOperationId;
    return this.coordinator[reconcileOnly ? 'reconcile' : 'mutate']({
      operationKind,
      requestId: input.requestId ?? logicalOperationId,
      logicalOperationId,
      intent: intentInput,
      execute,
      reconcile: async ({ applied = false, resultIdentity = null, observedRevision = null } = {}) => {
        if (method === 'create') assertAcceptedChatNote(this.metadata, input);
        if (service.notes.recovery?.enabled) {
          const recovered = await service.notes.recovery.reconcile(adapterInput(input), method);
          if (method === 'create') assertAcceptedChatNote(this.metadata, input);
          if (recovered) return recovered;
          if (method === 'create') return { outcome: 'unknown' };
          // Without an inode-proven effect receipt, equal bytes are not evidence
          // that this logical operation published an externally replaced file.
          try {
            const source = await service.notes.read({ path: input.path ?? input.sourcePath ?? input.notePath });
            return { outcome: source.revision === input.expectedRevision ? 'not-applied' : 'conflict' };
          } catch (error) { return { outcome: error.code === 'not-found' || error.code === 'ENOENT' ? 'unknown' : 'conflict' }; }
        }
        if (reconcileOnly || method === 'create') return { outcome: 'unknown' };
        const targetPath = input.destinationPath ?? input.newPath ?? input.path ?? input.notePath;
        if (!targetPath) return { matched: false };
        const relocation = method === 'rename' || method === 'move';
        const readIfPresent = async (path) => {
          try { return await service.notes.read({ path }); }
          catch (error) {
            if (error?.code === 'not-found' || error?.code === 'ENOENT') return null;
            throw error;
          }
        };
        try {
          if (relocation) {
            const sourcePath = input.path ?? input.sourcePath ?? input.notePath;
            if (!sourcePath) return { outcome: 'conflict' };
            const source = await readIfPresent(sourcePath);
            const destination = await readIfPresent(targetPath);
            if (source) return { outcome: destination ? 'conflict' : source.revision === input.expectedRevision ? 'not-applied' : 'conflict' };
            if (!destination || destination.revision !== input.expectedRevision) return { outcome: 'conflict' };
            const destinationIdentity = destination.sourceReference?.externalSourceId ?? destination.sourceReference?.referenceId ?? null;
            if (!applied || !resultIdentity) return { outcome: 'unknown' };
            if (destinationIdentity !== resultIdentity || (observedRevision && destination.revision !== observedRevision)) return { outcome: 'conflict' };
            return { outcome: 'applied', value: { schemaVersion: 1, status: 'reconciled', note: destination, logicalOperationId } };
          }
          const current = await service.notes.read({ path: targetPath });
          const desiredText = input.text ?? input.content;
          const matches = desiredText !== undefined ? current.text === desiredText : current.revision === input.expectedRevision;
          return matches
            ? { matched: true, value: { schemaVersion: 1, status: 'reconciled', note: current, logicalOperationId } }
            : { matched: false };
        } catch { return { matched: false }; }
      }
    });
  }
  async noteMutationWithRecovery(input, operationKind, method, options = {}) {
    try { return await this.guardedNoteMutation(input, operationKind, method, options); }
    catch (error) {
      try {
        if (['source-recovery', 'unsafe-path', 'not-found', 'ENOENT', 'unknown', 'conflict'].includes(error?.code)) {
          const folders = this.metadata.listSourceReferences?.(input.topicId)?.filter((reference) => reference.sourceSystem === 'obsidian' && reference.sourceKind === 'note_folder') ?? [];
          if (folders.length === 1) {
            const folder = folders[0];
            const locator = this.metadata.getSourceLocator?.(folder.referenceId);
            const root = locator?.locator;
            const stat = root ? await lstat(root).catch(() => null) : null;
            const canonical = stat?.isDirectory() && !stat.isSymbolicLink() ? await realpath(root).catch(() => null) : null;
            const identity = canonical === root ? await readNoteFolderIdentity(root).catch(() => null) : null;
            if (!root || !stat?.isDirectory() || stat.isSymbolicLink() || canonical !== root || !locator?.observedRevision || identity !== locator.observedRevision) {
              await this.metadata.recordSourceRecovery?.({
                recoveryId: `recovery:${folder.referenceId}`, topicId: input.topicId, referenceId: folder.referenceId,
                sourceKind: 'note_folder', state: 'required', lastLocator: root ?? null,
                lastIdentity: locator?.observedRevision ?? folder.lastObservedRevision ?? null,
                failure: 'The exact Topic Note Folder is missing or unsafe.',
                diagnostics: [{ topicId: input.topicId, referenceId: folder.referenceId, sourceKind: 'note_folder', check: 'exact-folder-identity', status: 'recovery-required', routes: ['verify-exact', 'authorized-replacement'] }],
                updatedAt: new Date().toISOString()
              });
            }
          }
        }
      } catch { /* Preserve the original bounded mutation error if diagnostics cannot be persisted. */ }
      throw error;
    }
  }
  async invalidateSearch(input = {}) {
    if (typeof this.searchProvider?.rebuild !== 'function') return;
    try {
      if (typeof this.searchProvider.invalidate === 'function') await this.searchProvider.invalidate(input);
    } catch { /* Durable source writes are not failed by disposable projection maintenance. */ }
  }
  async refreshSearchAfterMutation(_topicId) {
    await this.invalidateSearch({ preserveCommittedProjection: true });
  }
  async sessionTranscriptUpdated(update, { signal } = {}) {
    if (signal?.aborted || !this.capabilities.search.available || !this.capabilities.sessions.available) return;
    const target = update?.target;
    if (!target || typeof target.sessionKey !== 'string' || !target.sessionKey.startsWith('agent:main:') || typeof target.sessionId !== 'string' || !target.sessionId || target.agentId !== 'main') return;
    const references = this.metadata.listSourceReferences().filter((reference) => reference.sourceSystem === 'openclaw' && reference.sourceKind === 'session' && effectiveSourceLocator(this.metadata, reference) === target.sessionKey);
    if (!references.length) return;
    const exactIdentity = references.length === 1 && this.metadata.getSessionState(references[0].referenceId)?.sessionId === target.sessionId;
    const refreshed = exactIdentity ? this.searchProvider.reconcile({ signal }) : this.invalidateSearch({ preserveCommittedProjection: true });
    this.searchRefresh = Promise.all([this.searchRefresh, refreshed]).then(() => {}, () => {});
    return refreshed;
  }
  async refreshSearch(_topicId) {
    const rebuild = async () => {
      await this.invalidateSearch();
      try { return await this.searchProvider.rebuild({}); }
      catch { /* Authored source mutations remain authoritative when a disposable rebuild is unavailable. */ }
    };
    const queued = this.searchRefresh.then(rebuild, rebuild);
    this.searchRefresh = queued.catch(() => {});
    return queued;
  }
  async settleSearchRefresh() {
    await this.searchRefresh;
  }
  async notesCreate(input = {}) { const result = await this.noteMutationWithRecovery(input, 'notes.create', 'create'); await this.refreshSearchAfterMutation(input.topicId); return result; }
  async notesCreateReconcile(input = {}) { return this.noteMutationWithRecovery(input, 'notes.create', 'create', { reconcileOnly: true }); }
  async notesEdit(input = {}) { const result = await this.noteMutationWithRecovery(input, 'notes.edit', 'edit'); await this.refreshSearchAfterMutation(input.topicId); return result; }
  async notesEditReconcile(input = {}) { return this.noteMutationWithRecovery(input, 'notes.edit', 'edit', { reconcileOnly: true }); }
  async poolLogRestock(input, runtime) {
    const { topicId, referenceId, path, expectedRevision, poolLogEntryId, sourceUrl } = input;
    if (!FIRST_LIVE_FEATURES.poolLogWrite || runtime?.canWrite !== true || typeof runtime?.assertCurrent !== 'function' || typeof runtime?.nativeRequest !== 'function') throw sourceError('unauthenticated', 'Workboard write authority is required.');
    runtime.assertCurrent();
    const source = { topicId, referenceId, path, observedRevision: expectedRevision };
    const lease = await this.prepareNotesRecall(source);
    try {
      const entry = readPoolLog(lease.note.text)?.entries.find(row => row.id === poolLogEntryId && row.additions.length);
      if (!entry || lease.note.revision !== expectedRevision) throw sourceError('conflict', 'The exact Pool Log treatment is unavailable.');
      const canonicalPath = '/plugin?' + new URLSearchParams({ plugin: 'command-center', id: 'topic',
        'p.topicId': topicId, 'p.poolLogSourceReferenceId': referenceId, 'p.poolLogEntryId': entry.id });
      let link;
      try { link = new URL(sourceUrl); } catch { throw sourceError('invalid-request', 'The Pool Log source link is invalid.'); }
      if (!['http:', 'https:'].includes(link.protocol) || link.username || link.password || link.hash || sourceUrl.length > 2048
        || link.pathname !== '/plugin' || [...link.searchParams].length !== 5
        || [...new URLSearchParams(canonicalPath.split('?')[1])].some(([key, value]) => link.searchParams.get(key) !== value)) {
        throw sourceError('invalid-request', 'The Pool Log source link does not match the exact entry.');
      }
      const assertCurrent = () => {
        runtime.assertCurrent();
        this.requireTopicService(source, { write: true, requiredSourceKinds: ['note_folder'] });
        lease.assertCurrent();
      };
      const key = digestIntent([topicId, referenceId, entry.id]);
      const { card } = await runtime.nativeRequest('workboard.cards.create', {
        title: 'Restock pool supplies', status: 'todo', sourceUrl: canonicalPath, idempotencyKey: `command-center:pool-restock:${key}`
      }, { assertCurrent });
      if (typeof card?.id !== 'string' || !card.id || card.sourceUrl !== canonicalPath) {
        throw sourceError('unknown', 'The exact Workboard card could not be confirmed.');
      }
      return { cardId: card.id };
    } finally { lease.close(); }
  }
  async poolLogNativeEdit(input, { assertCurrent } = {}, { reconcileOnly = false } = {}) {
    if (typeof assertCurrent !== 'function') throw sourceError('unauthenticated', 'Pool Log write authority is required.');
    assertCurrent();
    const { poolLogEntry, contentRevision, topicId, path, referenceId } = input;
    try { writePoolLogEntry('```pool-log\n```\n', poolLogEntry); }
    catch { throw sourceError('invalid-request', 'The Pool Log entry is invalid.'); }
    if (!/^sha256:[a-f0-9]{64}$/u.test(contentRevision)) throw sourceError('invalid-request', 'The Pool Log content revision is invalid.');
    const receipt = await this.notesPoolLogEdit(input, { reconcileOnly, assertCurrent });
    assertCurrent();
    const note = receipt.value?.note ?? receipt.note;
    if (receipt.status === 'applied' && (note?.sourceReference?.referenceId !== referenceId || note.path !== path || note.revision !== contentRevision)) {
      throw sourceError('unknown', 'The exact Pool Log save could not be confirmed.');
    }
    return { status: receipt.status, action: reconcileOnly ? 'notes.pool-log.edit.reconcile' : 'notes.pool-log.edit',
      topicId, path, referenceId, ...(note?.revision ? { revision: note.revision } : {}) };
  }
  async notesPoolLogEdit(input = {}, { reconcileOnly = false, assertCurrent } = {}) {
    const result = await this.noteMutationWithRecovery(input, 'notes.pool-log.edit', 'edit', { reconcileOnly, assertCurrent });
    if (!reconcileOnly) await this.refreshSearchAfterMutation(input.topicId);
    return result;
  }
  async notesRename(input = {}) { const result = await this.noteMutationWithRecovery(input, 'notes.rename', 'rename'); await this.refreshSearchAfterMutation(input.topicId); return result; }
  async notesMove(input = {}) { const result = await this.noteMutationWithRecovery(input, 'notes.move', 'move'); await this.refreshSearchAfterMutation(input.topicId); return result; }
  async sessionsHistory(input = {}) { const service = this.requireTopicService(input); requireCapability(this.capabilities, 'sessions'); if (!service.sessions) throw sourceError('capability-unavailable', 'The Sessions gateway capability is unavailable.', { capability: 'sessions' }); return service.sessions.history(adapterInput(input)); }
  // Return an aggregate, never the worker snapshot or an authority to write.
  async countStartupPrimaries(topicIds, signal) {
    const source = this.#startupInventory;
    const allowed = () => !this.closed && this.capabilities.sessions?.available === true &&
      this.api?.pluginConfig?.sourceCapabilities?.sessions !== false;
    if (!topicIds.length || !source || !allowed()) return 0;
    const assertCurrent = () => {
      signal?.throwIfAborted();
      this.defaults.assertStartupActive?.();
      if (!allowed() || !source.isCurrent()) throw sourceError('capability-unavailable', 'The startup Session source changed.');
    };
    assertCurrent();
    if (this.defaults.sessionStore || typeof source.store?.createSessionEntryListReader !== 'function' ||
        typeof source.store.listSessionEntries !== 'function') {
      return countAvailablePrimaries(topicIds, topicId => this.sessionsList({ schemaVersion: 1, topicId, includeClosed: false }), signal, assertCurrent);
    }
    const { rows, check } = await readSessionInventory(source, () => { assertCurrent(); return true; });
    const count = await SessionAdapter.countStartupPrimaries({
      rows, topicIds, signal, assertCurrent, resolve: topicId => this.requireTopicService({ topicId }).sessions
    });
    check();
    return count;
  }

  async sessionsList(input = {}) {
    const service = this.requireTopicService(input);
    requireCapability(this.capabilities, 'sessions');
    if (!service.sessions) throw sourceError('capability-unavailable', 'The Sessions gateway capability is unavailable.', { capability: 'sessions' });
    const { includeClosed: _includeClosed, ...adapterRequest } = adapterInput(input);
    const value = await service.sessions.list({ ...adapterRequest, status: input.includeClosed === true ? 'all' : 'open' }, { diagnose: true });
    return { schemaVersion: 1, topicId: input.topicId, conversations: value.conversations };
  }
  async sessionsNavigate(input = {}, lifecycleOptions) {
    // Native Chat exposes a composer: resolving that destination must obey the
    // same Topic archive and source-recovery policy as sending a message.
    const service = this.requireTopicService(input, { write: input.nativeChat === true, requiredSourceKinds: ['session'] });
    requireCapability(this.capabilities, 'sessions');
    if (!service.sessions) throw sourceError('capability-unavailable', 'The Sessions gateway capability is unavailable.', { capability: 'sessions' });
    const navigation = await service.sessions.navigate(adapterInput(input), lifecycleOptions);
    this.requireTopicService(input, { write: input.nativeChat === true, requiredSourceKinds: ['session'] });
    return navigation;
  }
  assertAcceptedChatBinding(binding) {
    if (this.closed || !binding || binding.version !== 1) throw sourceError('source-recovery', 'Accepted Chat source ownership is unavailable.');
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    this.requireTopicService({ topicId: binding.topicId }, { write: true, requiredSourceKinds: ['session'] });
    const reference = this.metadata.getSourceReference(binding.referenceId);
    const topic = this.metadata.getTopic(binding.topicId);
    const matches = this.metadata.listSourceReferences().filter(item => item.sourceSystem === 'openclaw' && item.sourceKind === 'session' && effectiveSourceLocator(this.metadata, item) === binding.sessionKey);
    if (matches.length !== 1 || matches[0].referenceId !== binding.referenceId || !same(reference, binding.sessionReference) || !same(this.metadata.getSessionState(binding.referenceId), binding.sessionState) || !same(this.metadata.getSourceLocator(binding.referenceId), binding.sessionLocator) || topic?.revision !== binding.topicRevision) throw sourceError('conflict', 'The accepted Chat Conversation or Topic binding changed.');
    const store = this.defaults.sessionStore ?? this.api?.runtime?.agent?.session;
    let exact;
    if (store && this.api?.runtime?.agent?.session === store) {
      // This final mutation fence cannot await a descriptive worker list. Read
      // the exact current incarnation through the public synchronous SDK owner
      // and the host's locator; never infer a private storage path.
      const storePath = store.resolveStorePath?.(undefined, { agentId: 'main' });
      if (typeof storePath !== 'string' || storePath.trim() === '') throw sourceError('capability-unavailable', 'The host Session store locator is unavailable.', { capability: 'sessions' });
      const entry = readPublishedSessionEntry({ agentId: 'main', sessionKey: binding.sessionKey, storePath, readConsistency: 'latest' });
      exact = !entry?.then && entry?.sessionId === binding.sessionId;
    } else {
      const rows = store?.listSessionEntries?.({ agentId: 'main', readOnly: true });
      exact = Array.isArray(rows) && rows.filter(row => row.sessionKey === binding.sessionKey && (row.entry?.sessionId ?? row.sessionId) === binding.sessionId).length === 1;
    }
    if (!exact) throw sourceError('source-recovery', 'The exact accepted native Conversation is unavailable.');
    if (binding.noteFolderReferenceId && (!same(this.metadata.getSourceReference(binding.noteFolderReferenceId), binding.noteFolderReference) || !same(this.metadata.getSourceLocator(binding.noteFolderReferenceId), binding.noteFolderLocator))) throw sourceError('conflict', 'The accepted Chat Note Folder binding changed.');
  }
  async verifyAcceptedChatBinding(binding) {
    this.assertAcceptedChatBinding(binding);
    if (binding.noteFolderReferenceId) {
      const service = this.requireTopicService({ topicId: binding.topicId }, { requiredSourceKinds: ['note_folder'] });
      if (!service.notes) throw sourceError('capability-unavailable', 'The accepted Chat Note owner is unavailable.');
      await service.notes.resolveRoot();
      this.assertAcceptedChatBinding(binding);
    }
  }
  // The caller-scoped host snapshot already admitted this exact incarnation.
  // Resolve only the retained Topic binding here, without opening another
  // Session catalogue through a background or service identity.
  resolveAdmittedSessionTopic({ sessionKey, sessionId }) {
    const unavailable = () => sourceError('unavailable', 'The current Topic Conversation is unavailable.');
    if (this.closed || (this.metadata.listImportedHistories?.() ?? []).some(history => history.phase === 'verified' && history.target?.sessionKey === sessionKey)) throw unavailable();
    const references = this.metadata.listSourceReferences().filter(reference => reference.sourceSystem === 'openclaw' &&
      reference.sourceKind === 'session' && effectiveSourceLocator(this.metadata, reference) === sessionKey);
    if (references.length !== 1) throw unavailable();
    const reference = references[0];
    const state = this.metadata.getSessionState(reference.referenceId);
    const topic = this.metadata.getTopic(reference.topicId);
    if (state?.sessionId !== sessionId || state.status !== 'open' || topic?.lifecycle !== 'active' || topic.paraCategory === 'archive') throw unavailable();
    this.assertTopicReadiness(topic);
    return { status: 'bound', sessionKey, sessionId, topicId: topic.topicId, referenceId: reference.referenceId };
  }
  async sessionTopicContext(input = {}) {
    assertNoUnexpectedKeys(input, ['schemaVersion', 'sessionKey', 'requestId'], 'Session Topic context request');
    if (typeof input.sessionKey !== 'string' || !/^agent:[^:]+:.+$/u.test(input.sessionKey)) throw sourceError('invalid-request', 'An exact native Session key is required.');
    requireCapability(this.capabilities, 'sessions');
    // Native groups are presentation only. Resolve existing durable bindings,
    // never adopt a Session by group name, label, or a reused key.
    const find = () => this.metadata.listTopics().flatMap((topic) => this.listTopicSourceReferences(topic.topicId)
      .filter((reference) => reference.sourceSystem === 'openclaw' && reference.sourceKind === 'session' && effectiveSourceLocator(this.metadata, reference) === input.sessionKey));
    const matches = find();
    // Imported History owns a distinct, read-only native Session. It is never
    // an assignment candidate, even though it deliberately has no ordinary
    // Topic Session reference. Report that protected ownership explicitly so
    // presentation callers cannot misclassify it as a newly-created Inbox
    // Conversation or offer a destructive reassignment.
    const history = (this.metadata.listImportedHistories?.() ?? []).find((row) => row?.phase === 'verified' && row?.target?.sessionKey === input.sessionKey);
    if (history) {
      // A preserved transcript is protected by its durable native identity,
      // not merely its reusable session key. A missing or replaced target
      // must remain non-assignable until the history owner repairs it; it
      // must never fall through to Inbox as a fresh Conversation.
      const target = history.target;
      const sessionStore = sessionStoreWithPublishedReadback(this.api, this.defaults.sessionStore ?? this.api?.runtime?.agent?.session);
      const rows = sessionStore?.listSessionEntries
        ? await sessionStore.listSessionEntries({ agentId: 'main', readOnly: true })
        : [];
      const exact = Array.isArray(rows) && target?.agentId === 'main' && typeof target.sessionId === 'string'
        && target.sessionKey === input.sessionKey && input.sessionKey.startsWith('agent:main:')
        && rows.filter((row) => row?.sessionKey === input.sessionKey && (row?.entry?.sessionId ?? row?.sessionId) === target.sessionId).length === 1;
      if (!exact) return {
        schemaVersion: 1, status: 'protected-unavailable', sessionKey: input.sessionKey,
        topicId: history.intent?.topicId ?? null, name: 'Imported History'
      };
      return {
        schemaVersion: 1, status: 'protected', sessionKey: input.sessionKey,
        sessionId: target.sessionId, topicId: history.intent?.topicId ?? null, name: 'Imported History'
      };
    }
    if (matches.length === 0) return { schemaVersion: 1, status: 'unbound', sessionKey: input.sessionKey };
    if (matches.length !== 1) throw sourceError('source-recovery', 'The native Session has ambiguous Topic ownership.');
    const reference = matches[0];
    const service = this.requireTopicService({ topicId: reference.topicId });
    if (!service.sessions) throw sourceError('capability-unavailable', 'The Sessions gateway capability is unavailable.');
    const { exact } = await service.sessions.resolveStableState(reference.referenceId, { selectExactKey: true });
    const current = find();
    this.requireTopicService({ topicId: reference.topicId });
    if (current.length !== 1 || current[0].referenceId !== reference.referenceId || current[0].topicId !== reference.topicId || exact.sessionKey !== input.sessionKey || this.metadata.getSessionState(reference.referenceId)?.sessionId !== exact.sessionId) throw sourceError('source-recovery', 'Topic membership changed during Session resolution.');
    return { schemaVersion: 1, status: 'bound', sessionKey: exact.sessionKey, sessionId: exact.sessionId,
      topicId: reference.topicId, referenceId: reference.referenceId, name: this.metadata.getTopic(reference.topicId).name };
  }
  async sessionGroupPreview(input) {
    const service = this.requireTopicService(input, { write: true, requiredSourceKinds: ['session'] });
    requireCapability(this.capabilities, 'sessions');
    if (!service.sessions) throw sourceError('capability-unavailable', 'The Sessions gateway capability is unavailable.');
    return service.sessions.groupPreview();
  }
  async sessionGroup(input, runtime) {
    const service = this.requireTopicService(input, { write: true, requiredSourceKinds: ['session'] });
    requireCapability(this.capabilities, 'sessions');
    if (!service.sessions) throw sourceError('capability-unavailable', 'The Sessions gateway capability is unavailable.');
    return service.sessions.group(adapterInput(input), runtime);
  }
  async sessionsAssignTopic(input = {}, runtime = {}) {
    const service = this.requireTopicService(input, { write: true, requiredSourceKinds: ['session'] });
    requireCapability(this.capabilities, 'sessions');
    if (!service.sessions) throw sourceError('capability-unavailable', 'The Sessions gateway capability is unavailable.', { capability: 'sessions' });
    return service.sessions.assignTopic(adapterInput(input), runtime);
  }
  async verifyPrimarySessionForCreate(topicId, sessions) {
    const primary = (this.metadata.listSourceReferences?.(topicId) ?? []).filter((reference) => reference.topicId === topicId && reference.sourceSystem === 'openclaw' && reference.sourceKind === 'session' && this.metadata.getSessionState?.(reference.referenceId)?.isPrimary === true);
    if (primary.length !== 1) throw sourceError('source-recovery', 'Conversation creation requires exactly one persisted Primary Session identity.');
    const reference = primary[0];
    const state = this.metadata.getSessionState?.(reference.referenceId);
    try {
      if (state?.status !== 'open' || typeof state.sessionId !== 'string' || !state.sessionId.trim()) throw sourceError('source-recovery', 'The persisted Primary Session identity is incomplete.');
      await sessions.resolveExact({ referenceId: reference.referenceId });
    } catch {
      await this.metadata.recordSourceRecovery?.({
        recoveryId: `recovery:${reference.referenceId}`,
        topicId,
        referenceId: reference.referenceId,
        sourceKind: 'session',
        state: 'required',
        failure: 'exact Primary Session verification failed',
        diagnostics: [{ topicId, referenceId: reference.referenceId, sourceKind: 'session', check: 'exact-session-resolution' }]
      });
      throw sourceError('source-recovery', 'The exact Primary Session is unavailable; Source Recovery is required before creating a conversation.');
    }
  }
  async sessionsCreationInspect(input = {}, runtime = {}) {
    const service = this.requireTopicService(input, { write: true, requiredSourceKinds: ['session'] });
    requireCapability(this.capabilities, 'sessions');
    if (!service.sessions) throw sourceError('capability-unavailable', 'The Sessions gateway capability is unavailable.', { capability: 'sessions' });
    return service.sessions.creationInspect(adapterInput(input), runtime);
  }
  async sessionsCreationReconcile(input = {}, runtime = {}) {
    const service = this.requireTopicService(input, { write: true, requiredSourceKinds: ['session'] });
    requireCapability(this.capabilities, 'sessions');
    if (!service.sessions) throw sourceError('capability-unavailable', 'The Sessions gateway capability is unavailable.', { capability: 'sessions' });
    return service.sessions.creationReconcile(adapterInput(input), runtime);
  }
  async sessionsCreationAcknowledge(input = {}, runtime = {}) {
    const service = this.requireTopicService(input, { write: true, requiredSourceKinds: ['session'] });
    requireCapability(this.capabilities, 'sessions');
    if (!service.sessions) throw sourceError('capability-unavailable', 'The Sessions gateway capability is unavailable.', { capability: 'sessions' });
    return service.sessions.creationAcknowledge(adapterInput(input), runtime);
  }
  async sessionsCreate(input = {}, runtime = {}) {
    const sessionGateway = typeof runtime.gatewayRequest === 'function' ? { request: runtime.gatewayRequest } : undefined;
    const service = this.requireTopicService(input, { write: true, requiredSourceKinds: ['session'], sessionGateway });
    requireCapability(this.capabilities, 'sessions');
    if (!service.sessions) throw sourceError('capability-unavailable', 'The Sessions gateway capability is unavailable.', { capability: 'sessions' });
    if ('expectedTopicRevision' in input || runtime.creationAuthority !== undefined) {
      // The retained owner captures and verifies its original Primary, owns the
      // dispatch claim, and gates publication after every external await.
      return service.sessions.create(adapterInput(input), runtime);
    }
    // Legacy provisioning/structural callers are not first-live entrypoints.
    await this.verifyPrimarySessionForCreate(input.topicId, service.sessions);
    const result = await service.sessions.create(adapterInput(input), runtime);
    await this.refreshSearchAfterMutation(input.topicId);
    return result;
  }
  async sessionsSend(input = {}, runtime = {}) { const service = this.requireTopicService(input, { write: true, requiredSourceKinds: ['session'] }); requireCapability(this.capabilities, 'sessions'); if (!service.sessions) throw sourceError('capability-unavailable', 'The Sessions gateway capability is unavailable.', { capability: 'sessions' }); const result = await service.sessions.send(adapterInput(input), runtime); await this.refreshSearchAfterMutation(input.topicId); return result; }
  async sessionsClose(input = {}) { const service = this.requireTopicService(input, { write: true, requiredSourceKinds: ['session'] }); requireCapability(this.capabilities, 'sessions'); if (!service.sessions) throw sourceError('capability-unavailable', 'The Sessions gateway capability is unavailable.', { capability: 'sessions' }); const result = await service.sessions.close(adapterInput(input)); await this.refreshSearchAfterMutation(input.topicId); return result; }
  async sessionsReopen(input = {}, runtime = {}) { const service = this.requireTopicService(input, { write: true, requiredSourceKinds: ['session'] }); requireCapability(this.capabilities, 'sessions'); if (!service.sessions) throw sourceError('capability-unavailable', 'The Sessions gateway capability is unavailable.', { capability: 'sessions' }); const result = await service.sessions.reopen(adapterInput(input), runtime); await this.refreshSearchAfterMutation(input.topicId); return result; }
  async migrationStatus() { return this.migration ? this.migration.status() : { schemaVersion: 1, enabled: false, phase: 'disabled', complete: true, actions: [], channels: [], failures: [] }; }
  async migrationReview() { return this.migration ? this.migration.review() : this.migrationStatus(); }
  async migrationResume(input = {}) {
    if (!this.migration) throw sourceError('source-recovery', 'Legacy Discord migration is not configured.');
    return this.migration.resume(input);
  }
  async ingestReminderRows(topicId, rows, { completeInventory = true, assertCurrent } = {}) {
    if (assertCurrent !== undefined) {
      if (typeof assertCurrent !== 'function' || completeInventory !== false || rows.length !== 1) {
        throw sourceError('invalid-request', 'A guarded Reminder read must identify one job only.');
      }
      assertCurrent();
    }
    const attention = this.attentionService;
    // Partial startup reads retain their source and activation guard through
    // the Attention owner's existing transaction boundary.
    const guarded = assertCurrent ? {
      sourceOccurrenceContext: input => attention.sourceOccurrenceContext?.(input),
      ingest: input => attention.ingest(input, { assertCurrent })
    } : attention;
    await reconcileReminderAttention({ topicId, rows: rows.filter(row => !isAttentionPlanReminder(row, this.metadata)),
      attention: guarded, now: this.defaults.now, completeInventory });
    return rows;
  }
  async remindersList(input = {}, runtime = {}) {
    const service = this.requireTopicService(input, { schedulerGateway: runtime.gateway });
    requireCapability(this.capabilities, 'scheduler');
    if (!service.reminders) throw sourceError('capability-unavailable', 'The scheduler gateway capability is unavailable.', { capability: 'scheduler' });
    return this.ingestReminderRows(input.topicId, await service.reminders.list(adapterInput(input)));
  }
  async remindersCreate(input = {}, runtime = {}) {
    const service = this.requireTopicService(input, { write: true, schedulerGateway: runtime.gateway });
    requireCapability(this.capabilities, 'scheduler');
    if (!service.scheduler) throw sourceError('capability-unavailable', 'The scheduler gateway capability is unavailable.', { capability: 'scheduler' });
    const result = await service.scheduler.createReminder({ ...adapterInput(input), logicalOperationId: input.logicalOperationId });
    if (!result?.value?.job || !result?.value?.sourceReference) throw sourceError('unavailable', 'Reminder creation returned no authoritative scheduler result.');
    await this.ingestReminderRows(input.topicId, [result.value], { completeInventory: false });
    return result;
  }
  async refreshReminderAttention() {
    for (const topic of this.metadata.listUsableTopics?.() ?? []) await this.remindersList({ schemaVersion: 1, topicId: topic.topicId });
  }
  async remindersSnooze(input = {}, runtime = {}) { const service = this.requireTopicService(input, { write: true, schedulerGateway: runtime.gateway }); requireCapability(this.capabilities, 'scheduler'); if (!service.reminders) throw sourceError('capability-unavailable', 'The scheduler gateway capability is unavailable.', { capability: 'scheduler' }); return service.reminders.snooze(adapterInput(input)); }
  async remindersComplete(input = {}, runtime = {}) { const service = this.requireTopicService(input, { write: true, schedulerGateway: runtime.gateway }); requireCapability(this.capabilities, 'scheduler'); if (!service.reminders) throw sourceError('capability-unavailable', 'The scheduler gateway capability is unavailable.', { capability: 'scheduler' }); return service.reminders.complete(adapterInput(input)); }
  async schedulesGet(input = {}, runtime = {}) { const service = this.requireTopicService(input, { schedulerGateway: runtime.gateway }); requireCapability(this.capabilities, 'scheduler'); if (!service.scheduler) throw sourceError('capability-unavailable', 'The scheduler gateway capability is unavailable.', { capability: 'scheduler' }); return service.scheduler.read(adapterInput(input)); }
  async schedulesList(input = {}, runtime = {}) { const service = this.requireTopicService(input, { schedulerGateway: runtime.gateway }); requireCapability(this.capabilities, 'scheduler'); if (!service.scheduler) throw sourceError('capability-unavailable', 'The scheduler gateway capability is unavailable.', { capability: 'scheduler' }); return service.scheduler.list(adapterInput(input)); }
  async schedulesCreate(input = {}, runtime = {}) { const service = this.requireTopicService(input, { write: true, schedulerGateway: runtime.gateway }); requireCapability(this.capabilities, 'scheduler'); if (!service.scheduler) throw sourceError('capability-unavailable', 'The scheduler gateway capability is unavailable.', { capability: 'scheduler' }); return service.scheduler.create(adapterInput(input)); }
  async schedulesUpdate(input = {}, runtime = {}) { const service = this.requireTopicService(input, { write: true, schedulerGateway: runtime.gateway }); requireCapability(this.capabilities, 'scheduler'); if (!service.scheduler) throw sourceError('capability-unavailable', 'The scheduler gateway capability is unavailable.', { capability: 'scheduler' }); return service.scheduler.updateSchedule(adapterInput(input)); }
  async schedulesSetEnabled(input = {}, runtime = {}) { const service = this.requireTopicService(input, { write: true, schedulerGateway: runtime.gateway }); requireCapability(this.capabilities, 'scheduler'); if (!service.scheduler) throw sourceError('capability-unavailable', 'The scheduler gateway capability is unavailable.', { capability: 'scheduler' }); return service.scheduler.setEnabled(adapterInput(input)); }
  async schedulesRun(input = {}, runtime = {}) { const service = this.requireTopicService(input, { write: true, schedulerGateway: runtime.gateway }); requireCapability(this.capabilities, 'scheduler'); if (!service.scheduler) throw sourceError('capability-unavailable', 'The scheduler gateway capability is unavailable.', { capability: 'scheduler' }); return service.scheduler.run(adapterInput(input)); }
  metadataRead(input = {}) {
    assertNoUnexpectedKeys(input, ['schemaVersion', 'requestId', 'topicId', 'referenceId'], 'metadata read request');
    if (input.referenceId) {
      const topicId = String(input.topicId ?? '').trim();
      const topic = topicId ? this.metadata.getTopic?.(topicId) : null;
      if (!topic) throw sourceError('source-recovery', 'The requested Topic does not exist.');
      this.assertTopicReadiness(topic);
      const reference = this.metadata.getSourceReference(input.referenceId);
      if (!reference || reference.topicId !== topicId) throw sourceError('source-recovery', 'The exact Topic-owned Source Reference was not found.');
      return reference;
    }
    if (input.topicId) {
      const topic = this.metadata.getTopic(input.topicId);
      if (topic) this.assertTopicReadiness(topic);
      return { topic, sourceReferences: this.metadata.listSourceReferences(input.topicId), preferences: this.metadata.getPresentationPreferences(input.topicId), activity: this.metadata.listActivity(input.topicId), maintenance: this.maintenanceStatus(input.topicId) };
    }
    const activeTopics = this.metadata.listUsableTopics?.() ?? this.metadata.listTopics().filter((topic) => topic.lifecycle === 'active');
    const topics = activeTopics.filter((topic) => {
      try { this.assertTopicReadiness(topic); return true; }
      catch (error) { if (error?.code === 'source-recovery') return false; throw error; }
    });
    const usableTopicIds = new Set(topics.map((topic) => topic.topicId));
    return { topics, sourceReferences: this.metadata.listSourceReferences().filter((reference) => usableTopicIds.has(reference.topicId)), activity: this.metadata.listActivity().filter((activity) => activity.topicId === null || usableTopicIds.has(activity.topicId)) };
  }
  async metadataWrite(input = {}) {
    assertNoUnexpectedKeys(input, ['schemaVersion', 'requestId', 'logicalOperationId', 'topicId', 'operation', 'value'], 'metadata write request');
    const operations = { preferences: 'setPresentationPreferences', convention: 'setSourceConventionState', policy: 'setPolicyVersion', proposal: 'setProposalState' };
    const method = operations[input.operation];
    if (!method || typeof this.metadata[method] !== 'function') throw sourceError('invalid-request', 'Unsupported metadata operation.');
    const value = input.value ?? {};
    const envelopeTopicId = String(input.topicId ?? '').trim();
    const valueTopicId = String(value.topicId ?? '').trim();
    if (envelopeTopicId && valueTopicId && envelopeTopicId !== valueTopicId) throw sourceError('invalid-request', 'Metadata request Topic identity does not match its value.');
    let topicId = envelopeTopicId || valueTopicId;
    if (!topicId && value.referenceId) topicId = this.metadata.getSourceReference?.(value.referenceId)?.topicId ?? '';
    if (topicId) {
      const topic = this.metadata.getTopic?.(topicId);
      if (topic) this.assertTopicReadiness(topic);
      if (topic?.paraCategory === 'archive') throw sourceError('read-only', 'Archived Topics are read-only.');
    }
    if (!input.logicalOperationId) return this.metadata[method](input.value);
    return this.coordinator.mutate({
      operationKind: `metadata.${input.operation}`,
      requestId: input.requestId ?? input.logicalOperationId,
      logicalOperationId: input.logicalOperationId,
      intent: { operation: input.operation, value: input.value },
      execute: () => this.metadata[method](input.value),
      reconcile: async () => {
        let current = null;
        if (input.operation === 'topic') current = this.metadata.getTopic?.(value.topicId);
        if (input.operation === 'preferences') current = this.metadata.getPresentationPreferences?.(value.topicId);
        if (input.operation === 'convention') current = this.metadata.getSourceConventionState?.(value.referenceId)?.find((entry) => entry.aspect === value.aspect);
        if (input.operation === 'policy') current = this.metadata.getPolicyVersion?.(value.policyId);
        if (input.operation === 'proposal') current = this.metadata.getProposalState?.(value.proposalId);
        if (!current) return { matched: false };
        const comparable = Object.fromEntries(Object.keys(value).filter((key) => key !== 'createdAt' && key !== 'updatedAt').map((key) => [key, value[key]]));
        const matches = Object.entries(comparable).every(([key, expected]) => current[key] === expected);
        return matches ? { matched: true, value: current } : { matched: false };
      }
    });
  }
  async searchQuery(input = {}, { assertCurrent } = {}) {
    requireCapability(this.capabilities, 'search');
    const service = this.requireTopicService(input);
    if (!service.search) throw sourceError('capability-unavailable', 'Derived search capability is unavailable.', { capability: 'search' });
    const { requestId: _requestId, ...request } = input;
    return service.search.query(request, { assertCurrent });
  }
  analysisRead(input, { assertCurrent } = {}) {
    requireCapability(this.capabilities, 'analysis');
    const analysis = this.requireTopicService(input, { requiredSourceKinds: ['note_folder'] }).analysis;
    if (!analysis) throw sourceError('capability-unavailable', 'Topic Analysis capability is unavailable.', { capability: 'analysis' });
    return analysis.status({ ...adapterInput(input), assertCurrent });
  }
  assertMutationAllowed() {
    if (this.metadata.getOperatingStatus?.().mode === 'recovery-only') throw sourceError('recovery-only', 'Authoritative-source mutations are blocked in Recovery-only mode.');
  }
  analysisRun(input, { assertCurrent } = {}) {
    requireCapability(this.capabilities, 'analysis');
    this.assertMutationAllowed();
    const analysis = this.requireTopicService(input, { write: true, requiredSourceKinds: ['note_folder'] }).analysis;
    if (!analysis) throw sourceError('capability-unavailable', 'Topic Analysis capability is unavailable.', { capability: 'analysis' });
    const receipt = this.coordinator.mutate({
      operationKind: 'analysis.run',
      requestId: input.requestId ?? input.logicalOperationId,
      logicalOperationId: input.logicalOperationId,
      topicId: input.topicId,
      intent: { input: input.input },
      execute: ({ logicalOperationId }) => analysis.run({ ...input, logicalOperationId, assertCurrent }),
      reconcile: ({ resultIdentity, logicalOperationId, applied }) => {
        const value = (resultIdentity && this.analysisProvider?.read?.(resultIdentity)) ||
          this.analysisProvider?.reconcile?.(logicalOperationId, { topicId: input.topicId, resultIdentity, applied, assertCurrent });
        if (value?.outcome === 'not-applied') return value;
        return value ? { matched: true, value } : { matched: false };
      }
    });
    // Coalesced callers retain their own request authority.
    return receipt.then(value => {
      if (assertCurrent?.()?.then) throw sourceError('unauthenticated', 'Topic Analysis requires current authority.');
      return value;
    });
  }
  attentionAct(input, runtime = {}) {
    requireCapability(this.capabilities, 'attention');
    this.assertMutationAllowed();
    this.requireTopicService(input, { write: true });
    if (!this.attentionService) throw sourceError('capability-unavailable', 'Attention capability is unavailable.', { capability: 'attention' });
    return this.withSchedulerGateway(runtime, () => this.attentionService.act(input));
  }
  async attentionList(input = {}) { requireCapability(this.capabilities, 'attention'); await this.attentionService?.refreshApprovals({ topicId: input.topicId, authenticatedOperatorId: input.authenticatedOperatorId }); const request = { ...input }; delete request.authenticatedOperatorId; delete request.requestId; return this.attentionService?.list(request) ?? { schemaVersion: 1, revision: 0, buckets: [[], [], [], []], episodes: [], inProgress: [] }; }
  async attentionGet(input = {}) { requireCapability(this.capabilities, 'attention'); await this.attentionService?.refreshApprovals({ episodeId: input.episodeId, authenticatedOperatorId: input.authenticatedOperatorId }); return this.attentionService?.get(input.episodeId) ?? { schemaVersion: 1, revision: 0, episode: null }; }
  activityList(input = {}) { requireCapability(this.capabilities, 'activity'); const request = { ...input }; delete request.requestId; return this.attentionService?.listActivity(request) ?? { schemaVersion: 1, records: [], nextOffset: null, hasMore: false }; }
  activityGet(input = {}) { requireCapability(this.capabilities, 'activity'); return { schemaVersion: 1, record: this.attentionService?.getActivity(input.activityId) ?? null }; }
  close() {
    this.closed = true;
    for (const service of this.topicServices.values()) service.notes?.close?.();
    this.topicServices.clear();
  }
}

export function createAuthoritativeSourceService(options) {
  return new AuthoritativeSourceService(options);
}

export const createSourceService = createAuthoritativeSourceService;
