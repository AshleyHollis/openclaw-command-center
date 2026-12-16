import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sanitizeBridgeResult } from '../src/bridge/contracts.mjs';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { createSessionAdapter } from '../src/sources/sessions.mjs';
import { createMutationCoordinator } from '../src/sources/mutation-coordinator.mjs';

function metadataFixture() {
  const refs = [];
  const states = new Map();
  return {
    refs,
    listSourceReferences: () => refs,
    createSourceReference: (reference) => { refs.push(reference); return reference; },
    getSourceReference: (id) => refs.find((reference) => reference.referenceId === id) ?? null,
    setSessionState: (value) => { states.set(value.referenceId, value); return value; },
    getSessionState: (id) => states.get(id) ?? null
  };
}

function pluginSessionBoundary({ completions, onDeferred, keyPrefix = 'agent:main:dashboard:command-center-' } = {}) {
  const entries = new Map();
  const keysByIdempotency = new Map();
  let ordinal = 0;
  const gateway = { request: async (method, params) => {
    if (method === 'sessions.create') {
      const create = () => {
        const existingKey = keysByIdempotency.get(params.idempotencyKey);
        if (existingKey) return { key: existingKey, entry: entries.get(existingKey) };
        const key = keyPrefix.includes('dashboard:bridge-') ? `${keyPrefix}${params.idempotencyKey}` : `${keyPrefix}${++ordinal}`;
        const entry = { sessionId: randomUUID(), updatedAt: Date.now(), label: params.label, category: null, pluginOwnerId: 'command-center' };
        entries.set(key, entry);
        keysByIdempotency.set(params.idempotencyKey, key);
        return { key, entry };
      };
      if (completions) return new Promise((resolve) => { completions.push(() => resolve(create())); onDeferred?.(completions.length); });
      return create();
    }
    if (method === 'sessions.list') return { sessions: [...entries].map(([sessionKey, entry]) => {
      const { pluginOwnerId: _privateOwner, ...projected } = entry;
      return { sessionKey, ...projected };
    }) };
    if (method === 'chat.history') return { messages: ['authoritative'] };
    return { runId: params.idempotencyKey };
  } };
  const sessionStore = {
    listSessionEntries: () => [...entries].map(([sessionKey, entry]) => ({ sessionKey, entry })),
    getSessionEntry: ({ sessionKey }) => entries.get(sessionKey)
  };
  return { entries, gateway, sessionStore };
}

function deferredGate(expected, timeoutMs = 1_000) {
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  const timer = setTimeout(() => resolveReady(false), timeoutMs);
  return {
    ready: ready.finally(() => clearTimeout(timer)),
    observe(count) { if (count === expected) resolveReady(true); }
  };
}

function pinnedSanitizedSessionBoundary() {
  const key = 'agent:main:dashboard:command-center-sanitized';
  const entry = { sessionId: 'fictional-pinned-session', updatedAt: 47, category: null };
  let idempotencyKey;
  return {
    gateway: { async request(method, params) {
      if (method === 'sessions.create') {
        idempotencyKey = params.idempotencyKey;
        return { key };
      }
      if (method === 'sessions.list') return { sessions: [{ key, sessionId: entry.sessionId, updatedAt: entry.updatedAt, category: entry.category }] };
      throw new Error(`Unexpected ${method}`);
    } },
    entry,
    get idempotencyKey() { return idempotencyKey; },
    key
  };
}

test('Session navigation accepts the host transport request identity without exposing it', async () => {
  const metadata = metadataFixture();
  const reference = { version: 1, referenceId: 'session:navigate', topicId: 'topic-session', sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: 'agent:main:command-center:navigate', observedRevision: null };
  metadata.refs.push(reference);
  metadata.setSessionState({ referenceId: reference.referenceId, sessionId: 'fictional-navigation-session', status: 'open', isPrimary: false });
  const adapter = createSessionAdapter({
    topicId: 'topic-session',
    metadata,
    gateway: { request: async () => ({}) },
    sessionStore: { listSessionEntries: () => [{ sessionKey: reference.externalSourceId, entry: { sessionId: 'fictional-navigation-session' } }] }
  });
  assert.deepEqual(await adapter.navigate({ schemaVersion: 1, referenceId: reference.referenceId, requestId: 'transport-request' }), {
    schemaVersion: 1,
    status: 'applied',
    sessionKey: reference.externalSourceId,
    sessionId: 'fictional-navigation-session',
    sourceReference: reference
  });
});

test('a native retention archive remains visible in the catalog and cannot open native Chat', async () => {
  const metadata = metadataFixture();
  const boundary = pluginSessionBoundary();
  const adapter = createSessionAdapter({ topicId: 'topic-session', metadata, ...boundary });
  const primary = (await adapter.create({ logicalOperationId: randomUUID(), isPrimary: true })).value.sourceReference;
  const linked = (await adapter.create({ logicalOperationId: randomUUID() })).value.sourceReference;
  const nativePrimary = boundary.entries.get(primary.externalSourceId);
  const state = metadata.getSessionState(primary.referenceId);
  metadata.setSessionState({ ...state, displayName: 'Custom name' });
  assert.equal((await adapter.list()).conversations.find(row => row.isPrimary).displayName, 'Custom name');
  metadata.setSessionState({ ...state, displayName: '' });
  assert.equal((await adapter.list()).conversations.find(row => row.isPrimary).displayName, 'Main');
  nativePrimary.archivedAt = Date.now();

  const catalog = await adapter.list();
  const { conversations } = sanitizeBridgeResult('command-center.v1.sessions.browse', {
    schemaVersion: catalog.schemaVersion, topicId: catalog.topicId, conversations: catalog.conversations
  });
  assert.equal(conversations.find(row => row.isPrimary).displayName, 'Main');
  assert.equal(conversations.find(row => row.referenceId === primary.referenceId).availability, 'native-archived');
  assert.equal(conversations.find(row => row.referenceId === linked.referenceId).availability, undefined);
  await assert.rejects(adapter.navigate({ referenceId: primary.referenceId, nativeChat: true }), /archived/i);
  assert.equal((await adapter.navigate({ referenceId: primary.referenceId })).sessionKey, primary.externalSourceId);
  assert.equal((await adapter.navigate({ referenceId: linked.referenceId, nativeChat: true })).sessionKey, linked.externalSourceId);

  delete nativePrimary.archivedAt;
  assert.equal((await adapter.list()).conversations.find(row => row.isPrimary).availability, undefined);
  assert.equal((await adapter.navigate({ referenceId: primary.referenceId, nativeChat: true })).sessionKey, primary.externalSourceId);
});

test('native Chat reads only the persisted key and rechecks its exact generation and archive state', async () => {
  const metadata = metadataFixture();
  const reference = { referenceId: 'session:exact', topicId: 'topic-session', sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: 'agent:main:original' };
  const sessionKey = 'agent:main:linked';
  const sessionId = 'linked-generation';
  metadata.refs.push(reference);
  let locator = sessionKey;
  metadata.getSourceLocator = () => ({ locator });
  const openState = { referenceId: reference.referenceId, sessionId, status: 'open' };
  metadata.setSessionState(openState);
  let entries = [{ sessionKey, entry: { sessionId } }];
  let afterRead = () => {};
  const adapter = createSessionAdapter({
    topicId: reference.topicId,
    metadata,
    sessionStore: {
      resolveStorePath(_pattern, { agentId }) {
        assert.equal(agentId, 'main');
        return 'fictional.sqlite';
      },
      listSessionEntries() { assert.fail('Native Chat should not scan the Session roster.'); },
      async withSessionEntriesAsync(params, consume) {
        assert.deepEqual(params, { stores: [{ agentId: 'main', storePath: 'fictional.sqlite', sessionKeys: [sessionKey] }] });
        const result = consume(entries);
        afterRead();
        return result;
      }
    }
  });
  const navigate = () => adapter.navigate({ referenceId: reference.referenceId, nativeChat: true });
  assert.equal((await navigate()).sessionKey, sessionKey);
  entries = [{ sessionKey, entry: { sessionId, archivedAt: 47 } }];
  await assert.rejects(navigate(), /archived/i);
  entries = [{ sessionKey, entry: { sessionId: 'replacement-generation' } }];
  await assert.rejects(navigate(), /missing or replaced/i);
  entries = [{ sessionKey, entry: { sessionId } }];
  afterRead = () => metadata.setSessionState({ ...openState, status: 'closed' });
  await assert.rejects(navigate(), /closed/i);
  metadata.setSessionState(openState);
  afterRead = () => { locator = 'agent:main:replacement'; };
  await assert.rejects(navigate(), /identity changed/i);
});

test('Session create/history/send use exact linked keys without transcript inheritance', async () => {
  const metadata = metadataFixture();
  const calls = [];
  const boundary = pluginSessionBoundary();
  const gateway = { request: async (...args) => { calls.push({ method: args[0], params: args[1] }); return boundary.gateway.request(...args); } };
  const adapter = createSessionAdapter({ topicId: 'topic-session', metadata, gateway });
  const logicalOperationId = randomUUID();
  const created = await adapter.create({ logicalOperationId, isPrimary: true });
  assert.match(created.value.sourceReference.externalSourceId, /^agent:main:dashboard:command-center-/u);
  assert.equal(calls[0].params.idempotencyKey, logicalOperationId);
  assert.equal(calls[0].params.category, undefined);
  assert.equal(calls[0].params.key, undefined);
  assert.equal(calls[0].params.parentSessionKey, undefined);
  assert.equal(calls[0].params.fork, undefined);
  const history = await adapter.history({ referenceId: created.value.sourceReference.referenceId });
  assert.deepEqual(history.messages, ['authoritative']);
  const callsBeforeForeignHistory = calls.length;
  await assert.rejects(
    () => adapter.history({ referenceId: created.value.sourceReference.referenceId, sessionId: 'foreign-session-id' }),
    /unsupported.*sessionId/i
  );
  assert.equal(calls.length, callsBeforeForeignHistory);
  await adapter.send({ referenceId: created.value.sourceReference.referenceId, message: 'hello', logicalOperationId: randomUUID() });
  assert.equal(calls.at(-1).params.sessionKey, created.value.sourceReference.externalSourceId);
  assert.equal(calls.at(-1).params.idempotencyKey.length > 0, true);
  const callsBeforeAttachment = calls.length;
  await assert.rejects(() => adapter.send({ referenceId: created.value.sourceReference.referenceId, message: 'unsafe', attachments: [{ path: '/fictional/private.md' }], logicalOperationId: randomUUID() }), /unsupported.*attachments/i);
  assert.equal(calls.length, callsBeforeAttachment);
  await assert.rejects(() => adapter.history({ referenceId: 'missing' }), /exact linked Session/i);
});

test('Session create reads the exact latest entry even when it is outside the first catalog page', async () => {
  const metadata = metadataFixture();
  const boundary = pluginSessionBoundary();
  const firstPage = Array.from({ length: 200 }, (_, index) => ({ sessionKey: `agent:main:dashboard:other-${index}`, sessionId: `other-${index}`, updatedAt: 1 }));
  const gateway = { request: (method, params) => method === 'sessions.list' ? { sessions: firstPage } : boundary.gateway.request(method, params) };
  const sessionStore = { ...boundary.sessionStore, getSessionEntry(params) { assert.equal(params.readConsistency, 'latest'); return boundary.sessionStore.getSessionEntry(params); } };
  const adapter = createSessionAdapter({ metadata, gateway, sessionStore, topicId: 'topic-entry-shape' });
  const created = await adapter.create({ logicalOperationId: randomUUID(), label: 'Entry Shape', isPrimary: true });
  const entry = boundary.entries.get(created.value.key);
  assert.equal(created.value.sessionId, entry.sessionId);
  assert.equal(created.value.creationRevision, String(entry.updatedAt));
  assert.equal(metadata.getSessionState(created.value.sourceReference.referenceId).sessionId, entry.sessionId);
});

test('Session create accepts the pinned sanitized response and proves identity through plugin-scoped catalog readback', async () => {
  const metadata = metadataFixture();
  const boundary = pinnedSanitizedSessionBoundary();
  const logicalOperationId = randomUUID();
  const adapter = createSessionAdapter({ metadata, gateway: boundary.gateway, topicId: 'topic-sanitized-shape' });
  const created = await adapter.create({ logicalOperationId, label: 'Sanitized Host Shape' });
  assert.equal(created.value.key, boundary.key);
  assert.equal(created.value.sessionId, boundary.entry.sessionId);
  assert.equal(created.value.creationRevision, String(boundary.entry.updatedAt));
  assert.equal(boundary.idempotencyKey, logicalOperationId);
  assert.equal(boundary.entry.category, null);
});

test('Session creation uses authenticated request-scoped dispatch when the detached plugin Gateway is unavailable', async () => {
  const metadata = metadataFixture();
  const boundary = pinnedSanitizedSessionBoundary();
  const calls = [];
  const adapter = createSessionAdapter({
    api: { runtime: { gateway: { async request() { throw Object.assign(new Error('detached unavailable'), { code: 'unavailable' }); } } } },
    metadata,
    topicId: 'topic-plugin-scoped'
  });
  const created = await adapter.create(
    { logicalOperationId: randomUUID(), label: 'Plugin Scoped' },
    { gatewayRequest: async (method, params) => { calls.push(method); return boundary.gateway.request(method, params); } }
  );
  assert.equal(created.value.key, boundary.key);
  assert.deepEqual(calls, ['sessions.create', 'sessions.list']);
});

test('Session creation preserves the pinned ownership refusal without inventing catalog state', async () => {
  const metadata = metadataFixture();
  const adapter = createSessionAdapter({
    metadata,
    topicId: 'topic-pinned-refusal',
    gateway: { async request(method) {
      if (method === 'sessions.create') throw Object.assign(new Error('Plugin cannot request this Session mutation.'), { code: 'unavailable' });
      if (method === 'sessions.list') return { sessions: [] };
      throw new Error(`Unexpected ${method}`);
    } }
  });
  await assert.rejects(() => adapter.create({ logicalOperationId: randomUUID(), label: 'Refused Session' }), (error) => error.code === 'unavailable');
  assert.deepEqual(metadata.refs, []);
});

test('Session adoption accepts the pinned create envelope only after exact catalog readback', async () => {
  const metadata = metadataFixture();
  const boundary = pluginSessionBoundary({ keyPrefix: 'agent:main:dashboard:bridge-fictional-' });
  const logicalOperationId = randomUUID();
  const created = await boundary.gateway.request('sessions.create', { agentId: 'main', label: 'Adopted Session', idempotencyKey: logicalOperationId });
  const adapter = createSessionAdapter({ metadata, gateway: { async request(method, params) {
    assert.equal(method, 'sessions.list');
    return boundary.gateway.request(method, params);
  } }, topicId: 'topic-adopted-session' });
  const result = await adapter.create({ logicalOperationId, label: 'Adopted Session' }, { authoritativeSession: { key: created.key, sessionId: created.entry.sessionId, revision: String(created.entry.updatedAt), idempotencyKey: logicalOperationId, label: 'Adopted Session' } });
  assert.equal(result.value.key, created.key);
  assert.equal(result.value.sessionId, created.entry.sessionId);
  assert.equal(metadata.refs.length, 1);
});

test('Session adoption refuses mismatched operation, label, and catalog identity without persistence', async () => {
  const metadata = metadataFixture();
  const boundary = pluginSessionBoundary({ keyPrefix: 'agent:main:dashboard:bridge-fictional-' });
  const logicalOperationId = randomUUID();
  const created = await boundary.gateway.request('sessions.create', { agentId: 'main', label: 'Exact Label', idempotencyKey: logicalOperationId });
  const adapter = createSessionAdapter({ metadata, gateway: boundary.gateway, topicId: 'topic-refused-adoption' });
  const envelope = { key: created.key, sessionId: created.entry.sessionId, revision: String(created.entry.updatedAt), idempotencyKey: logicalOperationId, label: 'Exact Label' };
  await assert.rejects(() => adapter.create({ logicalOperationId: randomUUID(), label: 'Exact Label' }, { authoritativeSession: envelope }), (error) => error.code === 'intent-mismatch');
  await assert.rejects(() => adapter.create({ logicalOperationId, label: 'Changed Label' }, { authoritativeSession: envelope }), (error) => error.code === 'intent-mismatch');
  await assert.rejects(() => adapter.create({ logicalOperationId, label: 'Exact Label' }, { authoritativeSession: { ...envelope, sessionId: 'different-session' } }), (error) => error.code === 'conflict');
  await assert.rejects(() => adapter.create({ logicalOperationId, label: 'Exact Label' }, { authoritativeSession: { ...envelope, key: 'agent:main:operator-owned' } }), (error) => error.code === 'source-recovery');
  await assert.rejects(() => adapter.create({ logicalOperationId, label: 'Exact Label' }, { authoritativeSession: { ...envelope, key: 'agent:main:dashboard:bridge-fictional-different-operation' } }), (error) => error.code === 'intent-mismatch');
  assert.deepEqual(metadata.refs, []);
});

test('Session creation uses the plugin-scoped Gateway and authoritative catalog without agent harness ownership', async () => {
  const metadata = metadataFixture();
  const boundary = pluginSessionBoundary();
  const transcriptReader = async ({ sessionKey, sessionId, maxMessages }) => ({
    kind: 'page',
    cursor: 'fictional-cursor',
    hasMore: false,
    serializedBytes: 20,
    entries: [{ entryId: 'message-1', parentId: null, seq: 1, role: 'user', message: { role: 'user', content: 'Fictional history' } }],
    sessionKey,
    sessionId,
    maxMessages
  });
  const logicalOperationId = randomUUID();
  const adapter = createSessionAdapter({ metadata, gateway: boundary.gateway, sessionStore: boundary.sessionStore, transcriptReader, topicId: 'topic-runtime-store' });
  const beforeCreate = Date.now();
  const created = await adapter.create({ logicalOperationId, label: 'Runtime Store', isPrimary: true });
  const afterCreate = Date.now();
  const sessionKey = created.value.key;

  assert.equal(created.value.sourceReference.externalSourceId, sessionKey);
  assert.equal(boundary.entries.get(sessionKey).label, 'Runtime Store');
  assert.equal(boundary.entries.get(sessionKey).category, null);
  assert.equal(boundary.entries.get(sessionKey).pluginOwnerId, 'command-center');
  assert.equal(boundary.entries.get(sessionKey).updatedAt >= beforeCreate && boundary.entries.get(sessionKey).updatedAt <= afterCreate, true);
  assert.match(created.value.sessionId, /^[0-9a-f-]{36}$/u);
  assert.equal(created.value.creationRevision, String(boundary.entries.get(sessionKey).updatedAt));
  const replay = await adapter.create({ logicalOperationId, label: 'Runtime Store', isPrimary: true });
  assert.equal(replay.value.creationRevision, created.value.creationRevision);
  await adapter.resolveExact({ referenceId: created.value.sourceReference.referenceId });
  const history = await adapter.history({ referenceId: created.value.sourceReference.referenceId, limit: 10 });
  assert.deepEqual(history.messages, [{ role: 'user', content: 'Fictional history' }]);
});

test('overlapping Session creates preserve every distinct plugin-owned key regardless of completion order', async () => {
  const metadata = metadataFixture();
  const completions = [];
  const operations = [randomUUID(), randomUUID(), randomUUID()];
  const gate = deferredGate(operations.length);
  const boundary = pluginSessionBoundary({ completions, onDeferred: (count) => gate.observe(count) });
  const adapter = createSessionAdapter({ metadata, gateway: boundary.gateway, sessionStore: boundary.sessionStore, topicId: 'topic-overlap' });
  const pending = operations.map((logicalOperationId, index) => adapter.create({ logicalOperationId, label: `Overlap ${index}`, isPrimary: false }));
  assert.equal(await gate.ready, true, 'distinct Session creates did not reach the controlled completion barrier');
  for (const complete of completions.reverse()) complete();
  const created = await Promise.all(pending);
  assert.equal(new Set(created.map((item) => item.value.sourceReference.externalSourceId)).size, operations.length);
  for (const item of created) {
    const key = item.value.sourceReference.externalSourceId;
    assert.equal(metadata.getSessionState(item.value.sourceReference.referenceId).sessionId, boundary.entries.get(key).sessionId);
    assert.equal(item.value.creationRevision, String(boundary.entries.get(key).updatedAt));
  }
});

test('overlapping equivalent Session create replays serialize to one authoritative Session', async () => {
  const metadata = metadataFixture();
  const completions = [];
  const gate = deferredGate(1);
  const boundary = pluginSessionBoundary({ completions, onDeferred: (count) => gate.observe(count) });
  const logicalOperationId = randomUUID();
  const coordinator = createMutationCoordinator({ metadata });
  const first = createSessionAdapter({ metadata, coordinator, gateway: boundary.gateway, sessionStore: boundary.sessionStore, topicId: 'topic-equivalent-overlap' });
  const second = createSessionAdapter({ metadata, coordinator, gateway: boundary.gateway, sessionStore: boundary.sessionStore, topicId: 'topic-equivalent-overlap' });
  const pending = [first, second].map((adapter) => adapter.create({ logicalOperationId, label: 'Equivalent overlap' }));
  assert.equal(await gate.ready, true, 'equivalent Session create did not reach the controlled completion barrier');
  assert.equal(completions.length, 1);
  completions[0]();
  const created = await Promise.all(pending);
  assert.equal(boundary.entries.size, 1);
  assert.equal(created[0].value.key, created[1].value.key);
  assert.equal(created[0].value.sessionId, created[1].value.sessionId);
});

test('Session-store reads and lifecycle writes refuse a missing exact authoritative row', async () => {
  const metadata = metadataFixture();
  const reference = {
    version: 1,
    referenceId: 'session:missing-runtime-row',
    topicId: 'topic-missing-runtime-row',
    sourceSystem: 'openclaw',
    sourceKind: 'session',
    externalSourceId: 'agent:main:command-center:missing-runtime-row',
    observedRevision: null
  };
  metadata.refs.push(reference);
  metadata.setSessionState({ referenceId: reference.referenceId, sessionId: 'missing-runtime-session-id', status: 'open', isPrimary: false });
  let transcriptReads = 0;
  const adapter = createSessionAdapter({
    topicId: reference.topicId,
    metadata,
    sessionStore: { listSessionEntries: () => [], async patchSessionEntry() {} },
    transcriptReader: async () => { transcriptReads += 1; return { kind: 'missing' }; }
  });

  for (const action of [
    () => adapter.history({ referenceId: reference.referenceId }),
    () => adapter.send({ referenceId: reference.referenceId, message: 'must not dispatch', logicalOperationId: randomUUID() }),
    () => adapter.close({ referenceId: reference.referenceId, logicalOperationId: randomUUID() }),
    () => adapter.reopen({ referenceId: reference.referenceId, logicalOperationId: randomUUID() })
  ]) await assert.rejects(action, (error) => error.code === 'source-recovery');
  assert.equal(transcriptReads, 0);
  assert.equal(metadata.getSessionState(reference.referenceId).status, 'open');
});

test('Session-store history refuses transcript and post-read catalog identity mismatches without disclosure', async () => {
  const metadata = metadataFixture();
  const reference = {
    version: 1,
    referenceId: 'session:stable-history',
    topicId: 'topic-stable-history',
    sourceSystem: 'openclaw',
    sourceKind: 'session',
    externalSourceId: 'agent:main:command-center:stable-history',
    observedRevision: null
  };
  metadata.refs.push(reference);
  metadata.setSessionState({ referenceId: reference.referenceId, sessionId: 'stable-session-id', status: 'open', isPrimary: false });
  let rows = [{ sessionKey: reference.externalSourceId, entry: { sessionId: 'stable-session-id' } }];
  let transcriptPage;
  let holdRead = false;
  let releaseRead;
  let markReadStarted;
  const adapter = createSessionAdapter({
    topicId: reference.topicId,
    metadata,
    sessionStore: { listSessionEntries: () => rows },
    transcriptReader: async () => {
      if (holdRead) {
        markReadStarted();
        await new Promise((resolve) => { releaseRead = resolve; });
      }
      return transcriptPage;
    }
  });

  for (const page of [
    { kind: 'page', sessionKey: 'agent:main:command-center:foreign', sessionId: 'stable-session-id', entries: [{ message: 'private mismatched key transcript' }] },
    { kind: 'page', sessionKey: reference.externalSourceId, sessionId: 'foreign-session-id', entries: [{ message: 'private mismatched ID transcript' }] }
  ]) {
    transcriptPage = page;
    let caught;
    try { await adapter.history({ referenceId: reference.referenceId }); } catch (error) { caught = error; }
    assert.equal(caught?.code, 'source-recovery');
    assert.equal(String(caught?.message).includes('private'), false);
  }

  transcriptPage = { kind: 'page', sessionKey: reference.externalSourceId, sessionId: 'stable-session-id', entries: [{ message: 'private replaced transcript' }] };
  holdRead = true;
  const readStarted = new Promise((resolve) => { markReadStarted = resolve; });
  const pending = adapter.history({ referenceId: reference.referenceId });
  await readStarted;
  rows = [{ sessionKey: reference.externalSourceId, entry: { sessionId: 'replacement-session-id' } }];
  releaseRead();
  let caught;
  try { await pending; } catch (error) { caught = error; }
  assert.equal(caught?.code, 'source-recovery');
  assert.equal(String(caught?.message).includes('private'), false);
});

test('Session creation refuses the rejected runtime store and agent-harness ownership path', async () => {
  const metadata = metadataFixture();
  let storeMutationAttempted = false;
  const sessionStore = {
    listSessionEntries: () => [],
    createSessionEntry: async () => { storeMutationAttempted = true; },
    patchSessionEntry: async () => { storeMutationAttempted = true; },
    upsertSessionEntry: async () => { storeMutationAttempted = true; }
  };
  const adapter = createSessionAdapter({ metadata, sessionStore, topicId: 'topic-no-harness' });
  await assert.rejects(adapter.create({ logicalOperationId: randomUUID(), label: 'Forbidden Harness' }), (error) => error.code === 'capability-unavailable');
  assert.equal(storeMutationAttempted, false);
  assert.deepEqual(metadata.refs, []);
  const production = await readFile(new URL('../src/sources/sessions.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(production, /createSessionEntry|agentHarnessId/u);
  assert.match(production, /this\.creationGateway/u);
  assert.doesNotMatch(production, /runtime\?\.gatewayRequest/u);
});

test('Session history withholds an explicitly mismatched authoritative identity', async () => {
  const metadata = metadataFixture();
  const reference = {
    version: 1,
    referenceId: 'session:owned',
    topicId: 'topic-session',
    sourceSystem: 'openclaw',
    sourceKind: 'session',
    externalSourceId: 'agent:main:command-center:owned',
    observedRevision: null
  };
  metadata.refs.push(reference);
  metadata.setSessionState({ referenceId: reference.referenceId, sessionId: 'owned-session-id', status: 'open', isPrimary: false });
  let response = { sessionKey: 'agent:main:command-center:foreign', sessionId: 'foreign-session-id', messages: ['private foreign transcript'] };
  const gateway = { request: async () => response };
  const adapter = createSessionAdapter({ topicId: 'topic-session', metadata, gateway });

  for (const providerResponse of [
    response,
    { sessionKey: reference.externalSourceId, sessionId: 'foreign-session-id', messages: ['another private transcript'] }
  ]) {
    response = providerResponse;
    let caught;
    try { await adapter.history({ referenceId: reference.referenceId }); } catch (error) { caught = error; }
    assert.equal(caught?.code, 'source-recovery');
    assert.equal(String(caught?.message).includes('private transcript'), false);
  }
});

test('Session send uses the authenticated host turn dispatcher for an exact Conversation', async () => {
  const metadata = metadataFixture();
  const reference = { version: 1, referenceId: 'session:embedded', topicId: 'topic-embedded', sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: 'agent:main:dashboard:bridge-fictional-embedded', observedRevision: null };
  metadata.refs.push(reference);
  metadata.setSessionState({ referenceId: reference.referenceId, sessionId: 'embedded-session-id', status: 'open', isPrimary: true, displayName: 'Primary', updatedAt: '2026-09-04T00:00:00.000Z' });
  const calls = [];
  const sessionStore = {
    listSessionEntries: () => [{ sessionKey: reference.externalSourceId, entry: { sessionId: 'embedded-session-id', updatedAt: 1 } }]
  };
  const adapter = createSessionAdapter({ gateway: { request: async () => { throw new Error('detached gateway must not be used'); } }, sessionStore, metadata, topicId: 'topic-embedded', coordinator: null });
  const logicalOperationId = randomUUID();
  const result = await adapter.send({ referenceId: reference.referenceId, message: 'Hello from the authenticated frame', logicalOperationId }, {
    agentTurnDispatch: async (params) => { calls.push(params); return { runId: params.runId, status: 'accepted' }; }
  });
  assert.equal(result.value.runId, logicalOperationId);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { sessionKey: reference.externalSourceId, sessionId: 'embedded-session-id', message: 'Hello from the authenticated frame', runId: logicalOperationId });
});

test('Session list scans the mixed Topic once, rechecks exact ownership and never reuses a prior catalog', async () => {
  const topicId = 'garden';
  const metadata = metadataFixture();
  const rows = [];
  for (let i = 0; i < 100; i++) {
    const referenceId = 'session:' + i, sessionId = 'fictional-' + i, sessionKey = 'agent:main:garden-' + i;
    metadata.refs.push({ referenceId, topicId, sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: sessionKey });
    metadata.setSessionState({ referenceId, sessionId, isPrimary: i === 0, status: 'open',
      displayName: 'Garden ' + i, updatedAt: '2026-08-27T00:00:00.000Z' });
    rows.push({ sessionKey, entry: { sessionId } });
  }
  for (let i = 0; i < 5000; i++) {
    metadata.refs.push({ referenceId: 'note:' + i, topicId, sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: 'garden-' + i + '.md' });
  }
  let scans = 0;
  metadata.listSourceReferences = id => { assert.equal(id, topicId); scans++; return metadata.refs; };
  const adapter = createSessionAdapter({ topicId, metadata, sessionStore: { listSessionEntries: () => rows } });
  const result = await adapter.list({}, { diagnose: true });
  assert.equal(result.conversations.length, 100);
  assert.equal(result.conversations[0].referenceId, 'session:0');
  assert.equal(scans, 1);

  rows[0].entry.archivedAt = 123;
  const next = await adapter.list({}, { diagnose: true });
  assert.equal(next.conversations[0].availability, 'native-archived');
  assert.equal(scans, 2);

  const first = metadata.refs[0];
  const original = metadata.getSourceReference;
  const refused = () => assert.rejects(() => adapter.list({}, { diagnose: true }), error => error.code === 'source-recovery');
  for (const changed of [null, { ...first, topicId: 'foreign' }, { ...first, sourceKind: 'note' },
    { ...first, sourceSystem: 'obsidian' }, { ...first, referenceId: 'other' }, { ...first, externalSourceId: 'replaced' }]) {
    metadata.getSourceReference = id => id === first.referenceId ? changed : original(id);
    await refused();
  }
  let reads = 0;
  metadata.getSourceReference = id => id === first.referenceId && ++reads === 2 ? { ...first, topicId: 'foreign' } : original(id);
  await refused();
  assert.equal(reads, 2);
  metadata.getSourceReference = original;
  metadata.refs[0] = { ...first, referenceId: ' ' };
  await assert.rejects(() => adapter.list(), error => error.code === 'invalid-request');
  metadata.refs[0] = first;
  metadata.refs.push({ ...first });
  await refused();
});

test('Session list returns exact Topic-linked records with open default and explicit Closed filters', async () => {
  const metadata = metadataFixture();
  const primary = { version: 1, referenceId: 'session:list-primary', topicId: 'topic-list', sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: 'agent:main:primary', observedRevision: null };
  const secondary = { version: 1, referenceId: 'session:list-secondary', topicId: 'topic-list', sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: 'agent:main:secondary', observedRevision: null };
  const closed = { version: 1, referenceId: 'session:list-closed', topicId: 'topic-list', sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: 'agent:main:closed', observedRevision: null };
  const foreign = { ...closed, referenceId: 'session:list-foreign', topicId: 'other-topic', externalSourceId: 'agent:main:foreign' };
  metadata.refs.push(primary, secondary, closed, foreign);
  metadata.setSessionState({ referenceId: primary.referenceId, sessionId: 'primary-id', status: 'open', isPrimary: true, displayName: 'Primary', updatedAt: '2026-08-27T00:00:00.000Z' });
  metadata.setSessionState({ referenceId: secondary.referenceId, sessionId: 'secondary-id', status: 'open', isPrimary: false, displayName: 'Secondary', updatedAt: '2026-08-27T00:00:00.000Z' });
  metadata.setSessionState({ referenceId: closed.referenceId, sessionId: 'closed-id', status: 'closed', isPrimary: false, wasPrimary: false, displayName: 'Closed', updatedAt: '2026-08-27T00:00:00.000Z' });
  metadata.setSessionState({ referenceId: foreign.referenceId, sessionId: 'foreign-id', status: 'open', isPrimary: false, displayName: 'Foreign', updatedAt: '2026-08-27T00:00:00.000Z' });
  const entries = [
    { sessionKey: primary.externalSourceId, entry: { sessionId: 'primary-id' } },
    { sessionKey: secondary.externalSourceId, entry: { sessionId: 'secondary-id' } },
    { sessionKey: closed.externalSourceId, entry: { sessionId: 'closed-id' } },
    { sessionKey: foreign.externalSourceId, entry: { sessionId: 'foreign-id' } }
  ];
  let catalogReads = 0;
  const adapter = createSessionAdapter({ topicId: 'topic-list', metadata, sessionStore: { listSessionEntries: () => { catalogReads += 1; return entries; } } });
  const open = await adapter.list({ schemaVersion: 1 });
  assert.equal(catalogReads, 1);
  assert.deepEqual(open.conversations.map((item) => item.referenceId), [primary.referenceId, secondary.referenceId]);
  const closedView = await adapter.list({ schemaVersion: 1, status: 'closed' });
  assert.equal(catalogReads, 2);
  assert.deepEqual(closedView.conversations.map((item) => item.referenceId), [closed.referenceId]);
  const all = await adapter.list({ schemaVersion: 1, status: 'all' });
  assert.equal(catalogReads, 3);
  assert.deepEqual(all.conversations.map((item) => item.referenceId), [primary.referenceId, closed.referenceId, secondary.referenceId]);
  assert.deepEqual(all.conversations.map((item) => item.displayName), ['Primary', 'Closed', 'Secondary']);
  assert.equal(all.conversations.every((item) => !('name' in item)), true);
  assert.deepEqual(all.conversations.map((item) => item.sessionId), ['primary-id', 'closed-id', 'secondary-id']);
  assert.equal(all.conversations.every((item) => !('topicId' in item) && !('sessionKey' in item)), true);
  metadata.setSessionState({ referenceId: closed.referenceId, sessionId: 'closed-id', status: 'invalid', isPrimary: false, displayName: 'Closed', updatedAt: '2026-08-27T00:00:00.000Z' });
  await assert.rejects(() => adapter.list({ schemaVersion: 1, status: 'all' }), (error) => error.code === 'source-recovery');
});

test('Session send, list, and lifecycle mutations revalidate state after authoritative resolution', async () => {
  const metadata = metadataFixture();
  const reference = { version: 1, referenceId: 'session:resolution-race', topicId: 'topic-resolution-race', sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: 'agent:main:resolution-race', observedRevision: null };
  metadata.refs.push(reference);
  const openState = { referenceId: reference.referenceId, sessionId: 'stable-session-id', status: 'open', isPrimary: false, displayName: 'Resolution Race', updatedAt: '2026-08-27T00:00:00.000Z' };
  metadata.setSessionState(openState);
  let race = 'close';
  let sends = 0;
  const gateway = {
    async request(method, params) {
      if (method === 'sessions.list') {
        if (race === 'close') metadata.setSessionState({ ...openState, status: 'closed' });
        if (race === 'replace') metadata.setSessionState({ ...openState, sessionId: 'replacement-session-id' });
        return { sessions: [{ sessionKey: reference.externalSourceId, sessionId: 'stable-session-id' }] };
      }
      if (method === 'chat.send') { sends += 1; return { runId: params.idempotencyKey }; }
      throw new Error(`Unexpected ${method}`);
    }
  };
  const adapter = createSessionAdapter({ topicId: reference.topicId, metadata, gateway });
  await assert.rejects(() => adapter.send({ referenceId: reference.referenceId, message: 'must remain isolated', logicalOperationId: randomUUID() }), (error) => error.code === 'conflict');
  assert.equal(sends, 0);

  metadata.setSessionState(openState); race = 'replace';
  await assert.rejects(() => adapter.list({ schemaVersion: 1, status: 'all' }), (error) => error.code === 'source-recovery');
  assert.equal(metadata.getSessionState(reference.referenceId).sessionId, 'replacement-session-id');

  metadata.setSessionState(openState);
  await assert.rejects(() => adapter.close({ referenceId: reference.referenceId, logicalOperationId: randomUUID() }), (error) => error.code === 'source-recovery');
  assert.equal(metadata.getSessionState(reference.referenceId).sessionId, 'replacement-session-id');
});

test('Gateway close and reopen refuse a missing persisted Session state before mutation', async () => {
  const metadata = metadataFixture();
  const reference = { version: 1, referenceId: 'session:missing-state', topicId: 'topic-missing-state', sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: 'agent:main:missing-state', observedRevision: null };
  metadata.refs.push(reference);
  let gatewayCalls = 0;
  const adapter = createSessionAdapter({ topicId: reference.topicId, metadata, gateway: { request: async () => { gatewayCalls += 1; return { sessions: [{ sessionKey: reference.externalSourceId, sessionId: 'missing-state-id' }] }; } } });
  await assert.rejects(() => adapter.close({ referenceId: reference.referenceId, logicalOperationId: randomUUID() }), (error) => error.code === 'source-recovery');
  await assert.rejects(() => adapter.reopen({ referenceId: reference.referenceId, logicalOperationId: randomUUID() }), (error) => error.code === 'source-recovery');
  assert.equal(gatewayCalls, 0);
});

test('Primary close is rejected and ambiguous create reconciles through the pinned idempotency key', async () => {
  const metadata = metadataFixture();
  let createCalls = 0;
  const entries = new Map();
  const gateway = { request: async (method, params) => {
    if (method === 'sessions.create') {
      createCalls += 1;
      assert.equal(params.idempotencyKey, operationId);
      entries.set('agent:main:dashboard:reconciled', { sessionId: 'reconciled-id', updatedAt: 10, category: null, pluginOwnerId: 'command-center' });
      if (createCalls === 1) { const error = new Error('delivery unknown'); error.code = 'timeout'; error.ambiguous = true; throw error; }
      return { key: 'agent:main:dashboard:reconciled' };
    }
    if (method === 'sessions.list') return { sessions: [...entries].map(([sessionKey, entry]) => ({ sessionKey, ...entry })) };
    return {};
  } };
  const operationId = randomUUID();
  const adapter = createSessionAdapter({ topicId: 'topic-session', metadata, gateway });
  const created = await adapter.create({ logicalOperationId: operationId, isPrimary: true });
  assert.equal(created.status, 'applied');
  assert.equal(createCalls, 2);
  assert.equal(entries.size, 1);
  await assert.rejects(() => adapter.close({ referenceId: created.value.sourceReference.referenceId, logicalOperationId: randomUUID() }), /another Main conversation/i);
});

test('expired Session creation recovery remains unknown without replaying beyond the pinned retry window', async () => {
  const metadata = metadataFixture();
  let gatewayCalls = 0;
  const now = '2026-08-31T12:10:00.000Z';
  const coordinator = {
    async mutate({ reconcile }) {
      return reconcile({ operationCreatedAt: '2026-08-31T12:00:00.000Z' });
    }
  };
  const adapter = createSessionAdapter({
    topicId: 'topic-expired-create', metadata, coordinator, now: () => now,
    gateway: { async request() { gatewayCalls += 1; throw new Error('expired idempotency replay must not be sent'); } }
  });
  assert.deepEqual(await adapter.create({ logicalOperationId: randomUUID(), label: 'Expired Create' }), { outcome: 'unknown' });
  assert.equal(gatewayCalls, 0);
  assert.deepEqual(metadata.refs, []);
});

test('creating a replacement Primary atomically demotes and permits closing the former Primary', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-primary-transfer-'));
  let metadata;
  try {
    metadata = openCommandCenterMetadataService({ stateDir, capabilities: { sessions: true } });
    metadata.createTopic({ topicId: 'topic-primary-transfer', paraCategory: 'project', lifecycle: 'active' });
    const boundary = pluginSessionBoundary();
    const gateway = boundary.gateway;
    const adapter = createSessionAdapter({ topicId: 'topic-primary-transfer', metadata, gateway, sessionStore: boundary.sessionStore });
    const first = await adapter.create({ logicalOperationId: randomUUID(), isPrimary: true });
    const second = await adapter.create({ logicalOperationId: randomUUID(), isPrimary: true });
    assert.equal(metadata.getSessionState(first.value.sourceReference.referenceId).isPrimary, false);
    assert.equal(metadata.getSessionState(second.value.sourceReference.referenceId).isPrimary, true);
    assert.equal(metadata.listSessionStates().filter((state) => state.isPrimary).length, 1);
    const closed = await adapter.close({ referenceId: first.value.sourceReference.referenceId, logicalOperationId: randomUUID() });
    assert.equal(closed.value.status, 'closed');
    let dispatched = false;
    gateway.request = async (method) => { if (method === 'chat.send') dispatched = true; if (method === 'sessions.list') return { sessions: [{ ['k' + 'ey']: first.value.sourceReference.externalSourceId, sessionId: metadata.getSessionState(first.value.sourceReference.referenceId).sessionId }] }; return {}; };
    await assert.rejects(
      () => adapter.send({ referenceId: first.value.sourceReference.referenceId, message: '   ', logicalOperationId: randomUUID() }),
      (error) => error.code === 'invalid-request' && /non-blank/i.test(error.message)
    );
    await assert.rejects(
      () => adapter.send({ referenceId: first.value.sourceReference.referenceId, message: 'must not dispatch', logicalOperationId: randomUUID() }),
      (error) => error.code === 'conflict' && /Closed Conversation/i.test(error.message)
    );
    assert.equal(dispatched, false);
  } finally {
    metadata?.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('close and reopen are journaled and replay without repeating metadata effects', async () => {
  const metadata = metadataFixture();
  const reference = {
    version: 1,
    referenceId: 'session:journaled',
    topicId: 'topic-session',
    sourceSystem: 'openclaw',
    sourceKind: 'session',
    externalSourceId: 'agent:main:command-center:journaled',
    observedRevision: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  metadata.refs.push(reference);
  let writes = 0;
  const originalSet = metadata.setSessionState;
  metadata.setSessionState = (value) => { writes += 1; return originalSet(value); };
  const operations = new Map();
  metadata.getOperation = (id) => operations.get(id) ?? null;
  metadata.recordOperation = (value) => { const row = { ...operations.get(value.logicalOperationId), ...value }; operations.set(value.logicalOperationId, row); return row; };
  metadata.setSessionState({ referenceId: reference.referenceId, sessionId: 'fictional-session', status: 'open', isPrimary: false, updatedAt: new Date().toISOString() });
  writes = 0;
  const adapter = createSessionAdapter({ topicId: 'topic-session', metadata, gateway: { request: async (method) => method === 'sessions.list' ? { sessions: [{ ['k' + 'ey']: reference.externalSourceId, sessionId: 'fictional-session' }] } : ({}) } });
  const closeId = randomUUID();
  const first = await adapter.close({ referenceId: reference.referenceId, logicalOperationId: closeId, requestId: 'transport-close-1' });
  assert.equal(first.value.status, 'closed');
  assert.equal(operations.get(closeId).state, 'applied');
  await adapter.close({ referenceId: reference.referenceId, logicalOperationId: closeId, requestId: 'transport-close-2' });
  assert.equal(writes, 1);
  const reopenId = randomUUID();
  const reopened = await adapter.reopen({ referenceId: reference.referenceId, logicalOperationId: reopenId, requestId: 'transport-open-1' });
  assert.equal(reopened.value.status, 'open');
  assert.equal(operations.get(reopenId).state, 'applied');
});

test('applied Session send replay reconciles history without redispatch', async () => {
  const metadata = metadataFixture();
  const reference = { version: 1, referenceId: 'session:send-replay', topicId: 'topic-session', sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: 'agent:main:command-center:send-replay', observedRevision: null };
  metadata.refs.push(reference);
  metadata.setSessionState({ referenceId: reference.referenceId, sessionId: 'send-replay-id', status: 'open', isPrimary: false });
  const calls = [];
  const gateway = { request: async (method, params) => {
    calls.push({ method, params });
    if (method === 'chat.send') return { runId: params.idempotencyKey, status: 'started' };
    if (method === 'sessions.list') return { sessions: [{ ['k' + 'ey']: reference.externalSourceId, sessionId: 'send-replay-id' }] };
    if (method === 'chat.history') return { sessionId: 'send-replay-id', messages: [{ role: 'user', __openclaw: { idempotencyKey: `${operationId}:user` } }] };
    throw new Error(`Unexpected method ${method}`);
  } };
  const operationId = randomUUID();
  const adapter = createSessionAdapter({ topicId: 'topic-session', metadata, gateway });
  await adapter.send({ referenceId: reference.referenceId, message: 'fictional', logicalOperationId: operationId, requestId: 'send-first' });
  metadata.setSessionState({ referenceId: reference.referenceId, sessionId: 'send-replay-id', status: 'closed', isPrimary: false });
  const replay = await adapter.send({ referenceId: reference.referenceId, message: 'fictional', logicalOperationId: operationId, requestId: 'send-replay' });
  assert.equal(replay.value.runId, operationId);
  assert.equal(calls.filter((call) => call.method === 'chat.send').length, 1);
  assert.equal(calls.filter((call) => call.method === 'chat.history').length, 1);
  await assert.rejects(
    () => adapter.send({ referenceId: reference.referenceId, message: 'changed intent', logicalOperationId: operationId, requestId: 'send-changed-intent' }),
    (error) => error.code === 'intent-mismatch'
  );
});

test('applied Session create replay preserves a later Closed state', async () => {
  const metadata = metadataFixture();
  const calls = [];
  const operationId = randomUUID();
  const boundary = pluginSessionBoundary();
  const gateway = { request: async (...args) => { calls.push({ method: args[0], params: args[1] }); return boundary.gateway.request(...args); } };
  const adapter = createSessionAdapter({ topicId: 'topic-session', metadata, gateway, sessionStore: boundary.sessionStore });
  const created = await adapter.create({ logicalOperationId: operationId, requestId: 'create-first' });
  metadata.setSessionState({ referenceId: created.value.sourceReference.referenceId, sessionId: created.value.sessionId, status: 'closed', isPrimary: false });
  await adapter.create({ logicalOperationId: operationId, requestId: 'create-replay' });
  assert.equal(metadata.getSessionState(created.value.sourceReference.referenceId).status, 'closed');
  assert.equal(calls.filter((call) => call.method === 'sessions.create').length, 1);
});

test('Session create rejects logical operation reuse with changed primary or Topic intent', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-session-intent-'));
  let metadata;
  try {
    metadata = openCommandCenterMetadataService({ stateDir, capabilities: { sessions: true } });
    metadata.createTopic({ topicId: 'topic-one', paraCategory: 'project', lifecycle: 'active' });
    metadata.createTopic({ topicId: 'topic-two', paraCategory: 'project', lifecycle: 'active' });
    const boundary = pluginSessionBoundary();
    const gateway = boundary.gateway;
    const operationId = randomUUID();
    await createSessionAdapter({ topicId: 'topic-one', metadata, gateway, sessionStore: boundary.sessionStore }).create({ logicalOperationId: operationId, isPrimary: false });
    await assert.rejects(
      () => createSessionAdapter({ topicId: 'topic-one', metadata, gateway, sessionStore: boundary.sessionStore }).create({ logicalOperationId: operationId, isPrimary: true }),
      (error) => error.code === 'intent-mismatch'
    );
    await assert.rejects(
      () => createSessionAdapter({ topicId: 'topic-two', metadata, gateway, sessionStore: boundary.sessionStore }).create({ logicalOperationId: operationId, isPrimary: false }),
      (error) => error.code === 'intent-mismatch'
    );
  } finally {
    metadata?.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('Session reads select just the Topic Session references and preserve all-source callers', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'session-filter-'));
  const metadata = openCommandCenterMetadataService({ stateDir, capabilities: { sessions: true, notes: true } });
  try {
    const topicId = 'garden';
    for (const owner of [topicId, 'other']) {
      metadata.createTopic({ topicId: owner, lifecycle: 'active', paraCategory: 'project' });
      for (const suffix of ['b', 'a']) {
        metadata.createSourceReference({ version: 1, referenceId: owner + suffix, topicId: owner, sourceKind: 'session',
          sourceSystem: 'openclaw', externalSourceId: 'agent:main:' + owner + suffix });
      }
      metadata.createSourceReference({ version: 1, referenceId: owner + '-folder', topicId: owner,
        sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: '/' + owner });
    }
    const filter = { sourceSystem: 'openclaw', sourceKind: 'session' };
    const rows = metadata.listSourceReferences(topicId, filter);
    assert.deepEqual(rows.map(row => row.referenceId), ['gardena', 'gardenb']);
    assert.deepEqual(rows, metadata.listSourceReferences(topicId).filter(row => row.sourceKind === 'session'));
    assert.equal(metadata.listSourceReferences().length, 6);
    assert.equal(metadata.listSourceReferences(topicId, { ...filter, sourceSystem: 'obsidian' }).length, 0);
    assert.throws(() => metadata.listSourceReferences(undefined, filter));
    assert.throws(() => metadata.listSourceReferences(topicId, { sourceKind: 'session' }));
    const adapter = createSessionAdapter({ topicId, sessionStore: { listSessionEntries: () => [] }, metadata: {
      ...metadata,
      listSourceReferences(id, selection) {
        assert.equal(id, topicId);
        assert.deepEqual(selection, filter);
        // A legacy owner may return extra kinds and Topics even with a filter.
        return metadata.listSourceReferences();
      }
    } });
    assert.deepEqual(adapter.references(), rows);
  } finally { metadata.close(); await rm(stateDir, { recursive: true, force: true }); }
});

test('prepared Session readers observe peer commits and refuse reads after close', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'session-reader-'));
  const config = { stateDir, capabilities: { sessions: true } };
  const reader = openCommandCenterMetadataService(config);
  let writer;
  try {
    writer = openCommandCenterMetadataService(config);
    const referenceId = 'session-peer';
    const topicId = 'peer';
    writer.createTopic({ topicId, lifecycle: 'active', paraCategory: 'project' });
    const reads = [reader.getSourceReference, reader.getSourceLocator, reader.getSessionState];
    for (const read of reads) assert.equal(read(referenceId), null);
    writer.createSessionBinding({
      reference: { version: 1, referenceId, topicId, sourceKind: 'session', sourceSystem: 'openclaw', externalSourceId: 'agent:main:peer' },
      state: { referenceId, status: 'open', isPrimary: false, sessionId: 'peer-id', displayName: 'First' }
    });
    for (const version of ['first', 'second']) {
      writer.observeSourceReference({ referenceId, observedRevision: version });
      writer.setSourceLocator({ referenceId, locator: 'agent:main:' + version });
      writer.setSessionState({ referenceId, status: 'open', isPrimary: false, sessionId: 'peer-id', displayName: version });
      assert.equal(reader.getSourceReference(referenceId).observedRevision, version);
      assert.equal(reader.getSourceLocator(referenceId).locator, 'agent:main:' + version);
      assert.equal(reader.getSessionState(referenceId).displayName, version);
    }
    reader.close();
    for (const read of reads) assert.throws(() => read(referenceId), { code: 'service-closed' });
  } finally { writer?.close(); reader.close(); await rm(stateDir, { recursive: true, force: true }); }
});
