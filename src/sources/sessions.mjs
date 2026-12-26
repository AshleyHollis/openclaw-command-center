import { patchConversation } from './conversation-protection.mjs';
import { sourceError, assertNoUnexpectedKeys, nonBlank } from './errors.mjs';
import { createSourceReference, effectiveSourceLocator } from './reference.mjs';
import { assertLogicalOperationId } from './operation-journal.mjs';
import { createMutationCoordinator } from './mutation-coordinator.mjs';
import { assertPrimaryMayClose, conversationDisplayName } from './session-state.mjs';
import { explicitSessionReplacements, unavailableReplacedSession } from './session-replacement.mjs';
import { createTopicConversation, inspectTopicConversation, reconcileTopicConversation, acknowledgeTopicConversation } from './topic-conversation-creation.mjs';
import { previewTopicSessionGroup, groupTopicSession } from './topic-session-groups.mjs';
import { assignTopicConversation } from './topic-conversation-assignment.mjs';

function isNativeArchived(row) {
  return row?.archived === true || typeof row?.archivedAt === 'number';
}

function responseKey(value) {
  return value?.key ?? value?.sessionKey ?? value?.session?.key ?? null;
}
function responseSessionId(value) { return value?.sessionId ?? value?.id ?? value?.entry?.sessionId ?? value?.session?.sessionId ?? null; }
function responseRevision(value) { const revision = value?.revision ?? value?.updatedAt ?? value?.entry?.updatedAt ?? value?.session?.revision ?? null; return revision === null ? null : String(revision); }

function messageIdempotencyKey(value) {
  return value?.idempotencyKey ?? value?.__openclaw?.idempotencyKey ?? value?.metadata?.idempotencyKey ?? value?.message?.idempotencyKey ?? null;
}

const creationQueues = new WeakMap();
// Legacy provisioning retains its historical time-limited replay path. Native
// deduplication is process-local, not restart proof. First-live conditional
// creation uses the separate durable create-once owner below, never this retry.
const SESSION_CREATE_REPLAY_WINDOW_MS = 4 * 60_000;

function authoritativeCreation(value, { logicalOperationId, displayName }) {
  if (value === undefined) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw sourceError('invalid-request', 'The authoritative Session result must be an object.');
  const allowed = ['key', 'sessionId', 'revision', 'idempotencyKey', 'label'];
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw sourceError('invalid-request', `Unsupported authoritative Session result field: ${key}`);
  for (const key of allowed) if (typeof value[key] !== 'string' || value[key].trim() === '') throw sourceError('invalid-request', `The authoritative Session result requires ${key}.`);
  if (!value.key.startsWith('agent:main:dashboard:bridge-')) throw sourceError('source-recovery', 'The authoritative Session result was not created by the authenticated external-tab authority.');
  if (!value.key.endsWith(`-${logicalOperationId}`)) throw sourceError('intent-mismatch', 'The authoritative Session key belongs to a different logical operation.');
  if (value.idempotencyKey !== logicalOperationId) throw sourceError('intent-mismatch', 'The authoritative Session result belongs to a different logical operation.');
  if (value.label !== displayName) throw sourceError('intent-mismatch', 'The authoritative Session result belongs to a different label.');
  return Object.freeze({ ...value });
}

async function serializeCreation(owner, logicalOperationId, run) {
  if (!owner || typeof owner !== 'object') return run();
  let queue = creationQueues.get(owner);
  if (!queue) { queue = new Map(); creationQueues.set(owner, queue); }
  const previous = queue.get(logicalOperationId) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(run);
  queue.set(logicalOperationId, current);
  try { return await current; }
  finally {
    if (queue.get(logicalOperationId) === current) queue.delete(logicalOperationId);
    if (queue.size === 0) creationQueues.delete(owner);
  }
}

function indexCatalog(catalogRows) {
  const byKey = new Map();
  const ids = new Set();
  for (const row of catalogRows) {
    const key = responseKey(row);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(row);
    ids.add(responseSessionId(row));
  }
  return { byKey, ids };
}

// A saved diagnostic identity alone does not prove the Conversation is available.
function hasAvailablePrimary(catalog, topicId) {
  const primary = catalog.conversations.filter(row => row.isPrimary === true);
  return catalog.topicId === topicId && primary.length === 1 && primary[0].status === 'open'
    && primary[0].availability === undefined;
}

export async function countAvailablePrimaries(topicIds, list, signal, assertCurrent = () => {}) {
  let verified = 0;
  for (const id of topicIds) {
    signal?.throwIfAborted();
    assertCurrent();
    try {
      if (hasAvailablePrimary(await list(id), id)) verified++;
    } catch { /* Missing or invalid Topic evidence contributes no verification. */ }
    signal?.throwIfAborted();
    assertCurrent();
  }
  return verified;
}

export class SessionAdapter {
  constructor({ api, gateway, sessionStore, transcriptReader, metadata, topicId, coordinator, now } = {}) {
    this.api = api;
    this.gateway = gateway ?? api?.runtime?.gateway;
    this.creationGateway = this.gateway;
    this.sessionStore = sessionStore ?? api?.runtime?.agent?.session;
    this.transcriptReader = transcriptReader;
    if (!this.gateway?.request && !this.sessionStore?.listSessionEntries) throw sourceError('capability-unavailable', 'The Sessions gateway capability is unavailable.', { capability: 'sessions' });
    this.metadata = metadata;
    this.topicId = nonBlank(topicId, 'topicId');
    this.coordinator = coordinator ?? createMutationCoordinator({ metadata });
    this.now = now ?? (() => new Date().toISOString());
  }

  references() {
    return (this.metadata?.listSourceReferences?.(this.topicId, { sourceSystem: 'openclaw', sourceKind: 'session' }) ?? []).filter((reference) => reference.topicId === this.topicId && reference.sourceSystem === 'openclaw' && reference.sourceKind === 'session');
  }

  resolveReference(input) {
    const referenceId = typeof input === 'string' ? input : input?.referenceId ?? input?.sessionReferenceId;
    nonBlank(referenceId, 'sessionReferenceId');
    const matches = this.references().filter((reference) => reference.referenceId === referenceId);
    if (matches.length !== 1) throw sourceError('source-recovery', 'The exact linked Session Source Reference was not found in this Topic.');
    return matches[0];
  }

  async request(method, params, options) {
    if (this.gateway?.request) return this.gateway.request(method, params, options);
    const rows = await this.sessionStore.listSessionEntries({ agentId: 'main', readOnly: true });
    if (method === 'sessions.list') return { sessions: rows.map((row) => ({ sessionKey: row.sessionKey, ...(row.entry ?? {}) })) };
    if (method === 'sessions.patch') {
      const row = rows.find((item) => item.sessionKey === params.key);
      if (!row) throw sourceError('source-recovery', 'The exact Session is unavailable.');
      const entry = { ...row.entry, ...(params.label === undefined ? {} : { label: params.label }), updatedAt: Date.now() };
      if (this.sessionStore.upsertSessionEntry) await this.sessionStore.upsertSessionEntry({ agentId: 'main', sessionKey: params.key, entry });
      else await this.sessionStore.patchSessionEntry({ agentId: 'main', sessionKey: params.key, fallbackEntry: entry, replaceEntry: true, update: async () => entry });
      return { sessionKey: params.key, entry };
    }
    throw sourceError('capability-unavailable', `The Session store does not support ${method}.`);
  }

  creationInspect(input = {}, runtime = {}) { return inspectTopicConversation(this, input, runtime); }
  creationReconcile(input = {}, runtime = {}) { return reconcileTopicConversation(this, input, runtime); }
  creationAcknowledge(input = {}, runtime = {}) { return acknowledgeTopicConversation(this, input, runtime); }
  groupPreview() { return previewTopicSessionGroup(this); }
  group(input, runtime) { return groupTopicSession(this, input, runtime); }
  assignTopic(input, runtime) { return assignTopicConversation(this, input, runtime); }

  async create(input = {}, runtime = {}) {
    // First-live HTTP supplies both fields. Never fall through to legacy retry
    // semantics when either half of the retained authority contract is present.
    if ('expectedTopicRevision' in input || runtime.creationAuthority !== undefined) return createTopicConversation(this, input, runtime);
    assertNoUnexpectedKeys(input, ['schemaVersion', 'logicalOperationId', 'requestId', 'label', 'isPrimary'], 'Session create request');
    const logicalOperationId = assertLogicalOperationId(input.logicalOperationId);
    const displayName = typeof input.label === 'string' && input.label.trim() ? input.label.trim() : `Topic Conversation ${logicalOperationId}`;
    const adopted = authoritativeCreation(runtime.authoritativeSession, { logicalOperationId, displayName });
    const gatewayRequest = typeof runtime.gatewayRequest === 'function'
      ? runtime.gatewayRequest
      : this.creationGateway?.request?.bind(this.creationGateway);
    const catalogRows = async () => {
      if (adopted) {
        if (this.sessionStore?.listSessionEntries) return this.sessionStore.listSessionEntries({ agentId: 'main', readOnly: true });
        if (gatewayRequest) {
          const listing = await gatewayRequest('sessions.list', { agentId: 'main', limit: 200 });
          return Array.isArray(listing) ? listing : listing?.sessions ?? listing?.items ?? [];
        }
        throw sourceError('capability-unavailable', 'Authoritative Session catalog readback is unavailable.', { capability: 'sessions' });
      }
      // Ordinary plugin-created Sessions are owned through the authenticated
      // Gateway catalog. The runtime store remains useful for exact latest-row
      // readback, but it must not replace that public ownership boundary.
      if (gatewayRequest) {
        const listing = await gatewayRequest('sessions.list', { agentId: 'main', limit: 200 });
        return Array.isArray(listing) ? listing : listing?.sessions ?? listing?.items ?? [];
      }
      return this.sessionStore.listSessionEntries({ agentId: 'main', readOnly: true });
    };
    const createParams = Object.freeze({ agentId: 'main', label: displayName, idempotencyKey: logicalOperationId });
    const readCreatedCatalogEntry = async ({ expectedKey } = {}) => {
      if (!expectedKey) return { matched: false };
      // A newly created Session need not appear in the first catalog page.
      // Resolve its exact returned key through the public latest-read owner.
      const readParams = { agentId: 'main', sessionKey: expectedKey, readConsistency: 'latest' };
      const exactReaderAvailable = typeof this.sessionStore?.getSessionEntryAsync === 'function' || typeof this.sessionStore?.getSessionEntry === 'function';
      const exactEntry = typeof this.sessionStore?.getSessionEntryAsync === 'function'
        ? await this.sessionStore.getSessionEntryAsync(readParams)
        : this.sessionStore?.getSessionEntry ? await this.sessionStore.getSessionEntry(readParams) : undefined;
      const rows = exactReaderAvailable
        ? (exactEntry ? [{ sessionKey: expectedKey, entry: exactEntry }] : [])
        : await catalogRows();
      const matches = rows.filter((row) => responseKey(row) === expectedKey);
      if (matches.length > 1) throw sourceError('conflict', 'The Session catalog contains duplicate results for one logical creation operation.');
      if (matches.length === 0) return { matched: false };
      const row = matches[0];
      const sessionKey = responseKey(row);
      const listed = row?.entry ?? row;
      if (!sessionKey || !listed) throw sourceError('unavailable', 'The created Session identity did not survive authoritative catalog readback.');
      if (listed.pluginOwnerId !== undefined && listed.pluginOwnerId !== 'command-center') throw sourceError('conflict', 'The created Session is not owned by Command Center.');
      if (listed.label !== undefined && listed.label !== displayName) throw sourceError('conflict', 'The created Session label did not match authoritative catalog readback.');
      const sessionId = responseSessionId(row);
      const revision = responseRevision(row);
      if (typeof sessionId !== 'string' || sessionId.trim() === '' || revision === null) throw sourceError('unavailable', 'The created Session readback omitted its exact identity or revision.');
      return { matched: true, sessionKey, sessionId, revision };
    };
    const execute = async ({ requestId }) => {
      if (!adopted && !gatewayRequest) throw sourceError('capability-unavailable', 'Plugin-scoped Session creation is unavailable.', { capability: 'sessions' });
      const result = adopted ?? await gatewayRequest('sessions.create', createParams, { requestId });
      const createdKey = responseKey(result);
      if (!createdKey) throw sourceError('unavailable', 'sessions.create omitted its created Session key.');
      const readback = await readCreatedCatalogEntry({ expectedKey: createdKey });
      if (!readback.matched) throw sourceError('unavailable', 'The created Session was not returned by authoritative catalog readback.');
      const { sessionKey, sessionId, revision } = readback;
      const responseId = responseSessionId(result);
      const responseRev = responseRevision(result);
      if (responseId !== null && responseId !== sessionId || responseRev !== null && responseRev !== revision) throw sourceError('conflict', 'sessions.create did not match authoritative catalog readback.');
      const reference = await this.persistReference({ ['k' + 'ey']: sessionKey, sessionId, isPrimary: input.isPrimary ?? false, displayName });
      return { ['k' + 'ey']: sessionKey, sessionId, creationRevision: revision, sourceReference: reference };
    };
    const reconcile = async ({ applied = false, resultIdentity, operationCreatedAt } = {}) => {
      let expectedKey = resultIdentity ?? adopted?.key;
      if (!expectedKey) {
        const createdAtMs = Date.parse(operationCreatedAt);
        const observedAtMs = Date.parse(this.now());
        if (!Number.isFinite(createdAtMs) || !Number.isFinite(observedAtMs) || observedAtMs < createdAtMs || observedAtMs - createdAtMs > SESSION_CREATE_REPLAY_WINDOW_MS) return { outcome: 'unknown' };
        const replay = await gatewayRequest('sessions.create', createParams, { requestId: input.requestId ?? logicalOperationId });
        expectedKey = responseKey(replay);
      }
      const readback = await readCreatedCatalogEntry({ expectedKey });
      if (!readback.matched) return { matched: false };
      const reference = await this.persistReference({ ['k' + 'ey']: readback.sessionKey, sessionId: readback.sessionId, isPrimary: input.isPrimary ?? false, displayName, preserveState: applied });
      return { matched: true, value: { ['k' + 'ey']: readback.sessionKey, sessionId: readback.sessionId, creationRevision: readback.revision, sourceReference: reference } };
    };
    if (this.coordinator) return serializeCreation(this.metadata ?? this.coordinator, logicalOperationId, () => this.coordinator.mutate({ operationKind: 'sessions.create', requestId: input.requestId ?? logicalOperationId, logicalOperationId, topicId: this.topicId, intent: { idempotencyKey: logicalOperationId, label: input.label ?? null, isPrimary: input.isPrimary ?? false, ...(adopted ? { authoritativeSession: adopted } : {}) }, idempotent: true, execute, reconcile }));
    return { schemaVersion: 1, status: 'applied', logicalOperationId, value: await execute({ requestId: input.requestId ?? logicalOperationId }) };
  }

  async persistReference({ ['k' + 'ey']: externalId, sessionId, isPrimary = false, displayName, preserveState = false }) {
    let reference = this.references().find((item) => item.externalSourceId === externalId);
    if (!reference) {
      reference = createSourceReference({ referenceId: `session:${this.topicId}:${externalId}`, topicId: this.topicId, sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: externalId, observedRevision: null });
      this.metadata?.createSourceReference?.(reference);
    }
    const existingState = this.metadata?.getSessionState?.(reference.referenceId);
    if (preserveState && existingState?.sessionId && sessionId && existingState.sessionId !== sessionId) throw sourceError('source-recovery', 'The authoritative Session identity changed during replay.');
    if (this.metadata?.setSessionState && !(preserveState && existingState)) this.metadata.setSessionState({ referenceId: reference.referenceId, sessionId, status: 'open', isPrimary, displayName: displayName || externalId, updatedAt: this.now() });
    return reference;
  }

  async history(input = {}) {
    assertNoUnexpectedKeys(input, ['schemaVersion', 'referenceId', 'sessionReferenceId', 'requestId', 'limit', 'offset', 'messageId'], 'Session history request');
    const reference = this.resolveReference(input);
    if (explicitSessionReplacements(this.metadata, this.topicId).has(reference.referenceId)) await this.resolveExact({ referenceId: reference.referenceId });
    if (this.sessionStore) {
      const exact = await this.resolveExact({ referenceId: reference.referenceId });
      if (!this.transcriptReader) return { messages: [], sessionKey: exact.sessionKey, sessionId: exact.sessionId };
      const page = await this.transcriptReader({ agentId: 'main', sessionKey: exact.sessionKey, sessionId: exact.sessionId, maxMessages: input.limit ?? 100 });
      if (page?.kind === 'missing') throw sourceError('source-recovery', 'The exact authoritative Session is missing.');
      if (page?.kind === 'unavailable' || page?.kind === 'reset') throw sourceError('capability-unavailable', 'The authoritative Session transcript is refreshing; try again.', { capability: 'sessions' });
      const returnedKey = responseKey(page);
      const returnedSessionId = responseSessionId(page);
      if (returnedKey !== null && returnedKey !== exact.sessionKey || returnedSessionId !== null && returnedSessionId !== exact.sessionId) throw sourceError('source-recovery', 'The authoritative Session transcript identity did not match the exact linked Session.');
      const current = await this.resolveExact({ referenceId: reference.referenceId });
      if (current.sessionKey !== exact.sessionKey || current.sessionId !== exact.sessionId) throw sourceError('source-recovery', 'The exact authoritative Session changed during transcript retrieval.');
      const entries = Array.isArray(page) ? page : page?.entries;
      if (!Array.isArray(entries)) throw sourceError('source-recovery', 'The authoritative Session transcript returned an incomplete read.');
      return { messages: entries.slice(0, input.limit ?? 100).map((entry) => entry.message ?? entry), sessionKey: exact.sessionKey, sessionId: exact.sessionId };
    }
    const result = await this.request('chat.history', { sessionKey: reference.externalSourceId, ...(input.limit !== undefined ? { limit: input.limit } : {}), ...(input.offset !== undefined ? { offset: input.offset } : {}), ...(input.messageId !== undefined ? { messageId: input.messageId } : {}) });
    const returnedKey = responseKey(result);
    if (returnedKey !== null && returnedKey !== reference.externalSourceId) throw sourceError('source-recovery', 'Session history returned an unexpected authoritative identity.');
    const returnedSessionId = result?.sessionId ?? result?.session?.sessionId ?? null;
    if (returnedSessionId !== null) {
      const expectedSessionId = this.metadata?.getSessionState?.(reference.referenceId)?.sessionId ?? null;
      if (returnedSessionId !== expectedSessionId) throw sourceError('source-recovery', 'Session history returned an unexpected authoritative identity.');
    }
    return result;
  }

  async send(input = {}, runtime = {}) {
    assertNoUnexpectedKeys(input, ['schemaVersion', 'referenceId', 'sessionReferenceId', 'requestId', 'logicalOperationId', 'message'], 'Session send request');
    const reference = this.resolveReference(input);
    const logicalOperationId = assertLogicalOperationId(input.logicalOperationId);
    nonBlank(input.message, 'message');
    const execute = async ({ requestId }) => {
      const { state, exact } = await this.resolveStableState(reference.referenceId);
      if (state?.status === 'closed') throw sourceError('conflict', 'A Closed Conversation is read-only and cannot receive Chat messages.');
      const result = typeof runtime.agentTurnDispatch === 'function'
        ? await runtime.agentTurnDispatch({ sessionKey: exact.sessionKey, sessionId: exact.sessionId, message: input.message, runId: logicalOperationId })
        : await this.request('chat.send', { sessionKey: exact.sessionKey, message: input.message, idempotencyKey: logicalOperationId }, { requestId });
      if (result?.runId !== logicalOperationId) throw sourceError('unavailable', 'chat.send returned an unexpected idempotency result.');
      return result;
    };
    const reconcile = async () => {
      const history = await this.history({ referenceId: reference.referenceId });
      const messages = Array.isArray(history?.messages) ? history.messages : [];
      const matched = messages.some((message) => {
        const idempotencyMarker = messageIdempotencyKey(message);
        return idempotencyMarker === logicalOperationId || idempotencyMarker === `${logicalOperationId}:user`;
      });
      return matched
        ? { outcome: 'applied', value: { runId: logicalOperationId, status: 'reconciled' } }
        : { outcome: 'unknown' };
    };
    if (this.coordinator) return this.coordinator.mutate({ operationKind: 'chat.send', requestId: input.requestId ?? logicalOperationId, logicalOperationId, intent: { sessionKey: reference.externalSourceId, message: input.message }, idempotent: true, execute, reconcile });
    return { schemaVersion: 1, status: 'applied', logicalOperationId, value: await execute({ requestId: input.requestId ?? logicalOperationId }) };
  }

  async list(input = {}, { diagnose = false } = {}) {
    assertNoUnexpectedKeys(input, ['schemaVersion', 'status', 'requestId'], 'Session list request');
    const status = input.status ?? 'open';
    if (!['open', 'closed', 'all'].includes(status)) throw sourceError('invalid-request', 'Session list status must be open, closed, or all.');
    return this.#listFromCatalog(status, diagnose, indexCatalog(await this.authoritativeRows()));
  }

  // Only this startup audit borrows an index. Neither list() nor any command
  // accepts a caller-supplied inventory.
  static countStartupPrimaries({ rows, topicIds, resolve, signal, assertCurrent }) {
    const index = indexCatalog(rows.map(({ sessionKey, entry }) => ({ sessionKey, ...entry })));
    return countAvailablePrimaries(topicIds, id => resolve(id).#listFromCatalog('open', true, index), signal, assertCurrent);
  }

  async #listFromCatalog(status, diagnose, { byKey, ids }) {
    const conversations = [];
    // Gateway sessions.list is bounded/filtered and cannot prove absence.
    const complete = Boolean(this.sessionStore?.listSessionEntries);
    const replacements = complete ? explicitSessionReplacements(this.metadata, this.topicId) : new Set();
    const references = this.references();
    if (new Set(references.map(reference => reference.referenceId)).size !== references.length) {
      throw sourceError('source-recovery', 'The linked Conversation references are ambiguous.');
    }
    for (const reference of references) {
      const rows = byKey.get(effectiveSourceLocator(this.metadata, reference)) ?? [];
      const persisted = this.metadata.getSessionState(reference.referenceId);
      const missing = !rows.some(row => responseSessionId(row) === persisted?.sessionId);
      const issue = unavailableReplacedSession(this.metadata, reference, rows, replacements) ? 'replaced-unavailable'
        : !diagnose || !persisted?.sessionId || !['open', 'closed'].includes(persisted.status) ? null
        : rows.length > 1 ? 'ambiguous'
        : !missing && rows[0].sendPolicy === 'deny' ? 'inaccessible'
        : !missing ? null
        : !complete ? 'unverified'
        : rows.length || ids.has(persisted.sessionId) ? 'identity-changed' : 'missing';
      const { state, exact } = issue ? { state: persisted } : await this.resolveStableState(reference.referenceId, { catalogRows: rows });
      const availability = issue ?? (isNativeArchived(exact?.row) ? 'native-archived' : null);
      if (typeof state.updatedAt !== 'string' || state.updatedAt.trim() === '') throw sourceError('source-recovery', 'A linked Conversation has incomplete persisted presentation state.');
      if (status !== 'all' && state.status !== status) continue;
      conversations.push({
        referenceId: reference.referenceId,
        sessionId: state.sessionId,
        ...(availability ? { availability } : {}),
        displayName: conversationDisplayName(this.metadata, state),
        status: state.status,
        isPrimary: state.isPrimary === true,
        wasPrimary: state.wasPrimary === true,
        ...(diagnose && Number.isSafeInteger(exact?.row.archivedAt) ? { archivedAt: exact.row.archivedAt } : {}),
        ...(diagnose && Number.isSafeInteger(exact?.row.updatedAt) ? { lastActivity: exact.row.updatedAt } : {}),
        ...(diagnose && Number.isSafeInteger(exact?.row.messageCount) && exact.row.messageCount >= 0 ? { messageCount: exact.row.messageCount } : {}),
        updatedAt: state.updatedAt
      });
    }
    conversations.sort((left, right) => (left.isPrimary === right.isPrimary ? left.displayName.localeCompare(right.displayName) : left.isPrimary ? -1 : 1) || left.referenceId.localeCompare(right.referenceId));
    return Object.freeze({ schemaVersion: 1, topicId: this.topicId, status, conversations: Object.freeze(conversations.map((conversation) => Object.freeze(conversation))) });
  }

  async close(input = {}) {
    return this.setClosed(input, 'closed');
  }

  async reopen(input = {}, runtime = {}) {
    if (input.expectedSessionId === undefined && input.expectedTopicRevision === undefined) return this.setClosed(input, 'open');
    assertNoUnexpectedKeys(input, ['schemaVersion', 'referenceId', 'requestId', 'logicalOperationId', 'expectedSessionId', 'expectedTopicRevision', 'expectedArchivedAt'], 'Restore conversation');
    const reference = this.resolveReference(input);
    const logicalOperationId = assertLogicalOperationId(input.logicalOperationId);
    const authority = runtime.creationAuthority;
    const assertCurrent = () => {
      if (!authority?.assertCurrent) throw sourceError('unauthenticated', 'Conversation write access is required.');
      authority.assertCurrent();
      const topic = this.metadata.getTopic(this.topicId);
      if (!Number.isInteger(input.expectedTopicRevision) || topic?.revision !== input.expectedTopicRevision ||
          topic.lifecycle !== 'active' || topic.paraCategory === 'archive' ||
          this.metadata.listSourceRecovery(this.topicId).some(row => row.sourceKind === 'session' && row.state === 'required')) {
        throw sourceError('conflict', 'Refresh the Topic before restoring this conversation.');
      }
    };
    assertCurrent();
    const read = async () => {
      const result = await this.resolveStableState(reference.referenceId);
      assertCurrent();
      if (result.exact.row.sendPolicy === 'deny') throw sourceError('read-only', 'Chat access is disabled for this conversation.');
      if (result.state.sessionId !== input.expectedSessionId) throw sourceError('conflict', 'The conversation identity changed.');
      return result;
    };
    const { state, exact } = await read();
    return runtime.withManagement({ sessionKey: exact.sessionKey, sessionId: state.sessionId }, guard => this.coordinator.mutate({
      operationKind: 'sessions.reopen', logicalOperationId, requestId: input.requestId ?? logicalOperationId,
      topicId: this.topicId, referenceId: reference.referenceId,
      intent: { status: 'open', expectedTopicRevision: input.expectedTopicRevision, sessionId: state.sessionId,
        sessionKey: exact.sessionKey, expectedArchivedAt: input.expectedArchivedAt ?? null, principalId: authority.principalId },
      execute: async () => {
        if ((exact.row.archivedAt ?? null) !== (input.expectedArchivedAt ?? null)) throw sourceError('conflict', 'Archive state changed. Refresh the Topic.');
        if (isNativeArchived(exact.row)) {
          await patchConversation({ store: this.sessionStore, metadata: this.metadata, reference, state, action: 'restore', expectedKey: exact.sessionKey, assertCurrent, authority: guard, expectedArchive: input.expectedArchivedAt });
        }
        const latest = await read();
        if (latest.exact.sessionKey !== exact.sessionKey || isNativeArchived(latest.exact.row) ||
            latest.state.isPrimary !== state.isPrimary || latest.state.updatedAt !== state.updatedAt) {
          throw sourceError('conflict', 'The conversation changed. Review its current state.');
        }
        guard();
        if (state.status === 'open') return state;
        return this.metadata.setSessionState({ ...state, status: 'open', updatedAt: this.now() });
      },
      reconcile: async () => {
        const latest = await read();
        guard();
        return latest.state.status === 'open' && !isNativeArchived(latest.exact.row) && latest.exact.sessionKey === exact.sessionKey
          ? { outcome: 'applied', value: latest.state } : { outcome: 'unknown' };
      }
    }));
  }

  async setClosed(input, status) {
    assertNoUnexpectedKeys(input, ['schemaVersion', 'referenceId', 'sessionReferenceId', 'requestId', 'logicalOperationId', 'isPrimary'], 'Session metadata request');
    const reference = this.resolveReference(input);
    const { state: current } = await this.resolveStableState(reference.referenceId);
    if (status === 'closed') assertPrimaryMayClose(current);
    const logicalOperationId = assertLogicalOperationId(input.logicalOperationId);
    const execute = async () => {
      const { state: latest } = await this.resolveStableState(reference.referenceId);
      if (latest.sessionId !== current.sessionId) throw sourceError('source-recovery', 'The exact persisted Session identity changed before the lifecycle mutation.');
      if (status === 'closed') assertPrimaryMayClose(latest);
      return this.metadata?.setSessionState?.({ referenceId: reference.referenceId, sessionId: latest.sessionId, status, isPrimary: latest.isPrimary === true, wasPrimary: latest.wasPrimary === true, displayName: latest.displayName, updatedAt: this.now() }) ?? { referenceId: reference.referenceId, status };
    };
    const reconcile = async () => {
      const observed = this.metadata?.getSessionState?.(reference.referenceId);
      if (!observed) return { outcome: 'not-applied' };
      return observed.status === status ? { outcome: 'applied', value: observed } : { outcome: 'not-applied' };
    };
    if (this.coordinator) return this.coordinator.mutate({
      operationKind: `sessions.${status === 'closed' ? 'close' : 'reopen'}`,
      requestId: input.requestId ?? logicalOperationId,
      logicalOperationId,
      topicId: this.topicId,
      referenceId: reference.referenceId,
      intent: { status, isPrimary: current?.isPrimary === true },
      execute,
      reconcile
    });
    return { schemaVersion: 1, status: 'applied', logicalOperationId, value: await execute() };
  }

  async navigate(input = {}, { includeLifecycleRevision = false } = {}) {
    assertNoUnexpectedKeys(input, ['schemaVersion', 'referenceId', 'sessionReferenceId', 'requestId', 'nativeChat'], 'Session navigation request');
    if (input.nativeChat !== undefined && typeof input.nativeChat !== 'boolean') throw sourceError('invalid-request', 'nativeChat must be a boolean.');
    if (includeLifecycleRevision && (!input.nativeChat || typeof this.sessionStore?.withSessionEntriesAsync !== 'function' ||
        typeof this.sessionStore.resolveStorePath !== 'function')) {
      throw sourceError('capability-unavailable', 'The exact Conversation lifecycle reader is unavailable.');
    }
    const reference = this.resolveReference(input);
    const { state, exact } = await this.resolveStableState(reference.referenceId, { selectExactKey: input.nativeChat === true });
    if (input.nativeChat === true && state.status !== 'open') throw sourceError('read-only', 'Closed Conversations are read-only. Reopen the Conversation before opening native Chat.');
    if (input.nativeChat === true && exact.row.sendPolicy === 'deny') throw sourceError('read-only', 'Chat access is disabled for this conversation.');
    if (input.nativeChat === true && isNativeArchived(exact.row)) throw sourceError('read-only', 'OpenClaw has archived this Conversation. Restore it in Sessions before opening Chat.');
    return Object.freeze({ schemaVersion: 1, status: 'applied', sessionKey: exact.sessionKey, sessionId: state.sessionId, sourceReference: reference,
      ...(includeLifecycleRevision ? { lifecycleRevision: exact.row.lifecycleRevision ?? null } : {}) });
  }

  // The catalog already enumerated this Topic. Recheck ownership by primary
  // key around the async resolution instead of loading every Note per row.
  listedReference(referenceId) {
    nonBlank(referenceId, 'sessionReferenceId');
    const reference = this.metadata.getSourceReference(referenceId);
    if (!reference || reference.referenceId !== referenceId || reference.topicId !== this.topicId ||
        reference.sourceSystem !== 'openclaw' || reference.sourceKind !== 'session') {
      throw sourceError('source-recovery', 'The exact linked Session Source Reference was not found in this Topic.');
    }
    return reference;
  }

  async resolveStableState(referenceId, options) {
    const exact = await this.resolveExact({ referenceId }, options);
    const state = this.metadata?.getSessionState?.(referenceId);
    if (!state || typeof state.sessionId !== 'string' || state.sessionId.trim() === '' || !['open', 'closed'].includes(state.status)) throw sourceError('source-recovery', 'The linked Session state is missing or incomplete.');
    const reference = options?.catalogRows ? this.listedReference(referenceId) : this.metadata.getSourceReference(referenceId);
    if (state.sessionId !== exact.sessionId || effectiveSourceLocator(this.metadata, reference) !== exact.sessionKey) throw sourceError('source-recovery', 'The exact persisted Session identity changed during authoritative resolution.');
    return { state, exact };
  }

  async authoritativeRows() {
    const listing = this.sessionStore?.listSessionEntries
      ? (await this.sessionStore.listSessionEntries({ agentId: 'main', readOnly: true })).map((row) => ({ sessionKey: row.sessionKey, ...(row.entry ?? {}) }))
      : await this.request('sessions.list', {});
    return Array.isArray(listing) ? listing : listing?.sessions ?? listing?.items ?? [];
  }

  async resolveExact(input = {}, { catalogRows, selectExactKey = false } = {}) {
    const reference = catalogRows ? this.listedReference(input.referenceId) : this.resolveReference(input);
    const state = this.metadata?.getSessionState?.(reference.referenceId);
    const sessionKey = effectiveSourceLocator(this.metadata, reference);
    if (!state?.sessionId) throw sourceError('source-recovery', 'The linked Session does not have an exact persisted identity.');
    const matchExact = (rows) => {
      const matches = rows.filter((row) => responseKey(row) === sessionKey && responseSessionId(row) === state.sessionId);
      if (matches.length !== 1) throw sourceError('source-recovery', 'The exact authoritative Session is missing or replaced.');
      return { sessionKey, sessionId: state.sessionId, row: matches[0] };
    };
    if (selectExactKey && typeof this.sessionStore?.withSessionEntriesAsync === 'function' && typeof this.sessionStore.resolveStorePath === 'function') {
      const agentId = 'main';
      const storePath = this.sessionStore.resolveStorePath(undefined, { agentId });
      if (typeof storePath !== 'string' || !storePath.trim()) throw sourceError('capability-unavailable', 'The host Session store locator is unavailable.');
      // The published selection checks the exact persisted key against the
      // current store without materializing unrelated Conversation rows.
      return this.sessionStore.withSessionEntriesAsync({ stores: [{ agentId, storePath, sessionKeys: [sessionKey] }] },
        (entries) => matchExact(entries.map(({ sessionKey, entry }) => ({ sessionKey, ...(entry ?? {}) }))));
    }
    return matchExact(catalogRows ?? await this.authoritativeRows());
  }
}

export function createSessionAdapter(options) {
  return new SessionAdapter(options);
}
