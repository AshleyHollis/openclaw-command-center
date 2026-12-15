import assert from 'node:assert/strict';
import test from 'node:test';
import { ADMIN_METHODS, BRIDGE_CONTRACTS, READ_METHODS, WRITE_METHODS, sanitizeBridgeResult, validateBridgeRequest } from '../src/bridge/contracts.mjs';
import { invokeBridgeMethod, createAuthenticatedCoreGateway, createAuthenticatedNativeGroupCatalog } from '../src/bridge/register.mjs';
import { registerBridgeMethods, registerNativeSessionNavigation } from './support/gateway-request-authority.mjs';
import { randomUUID } from 'node:crypto';
import { AuthoritativeSourceService } from '../src/sources/service.mjs';

test('registers the complete closed versioned bridge inventory with least-privilege scopes', () => {
  const registrations = [];
  const api = { runtime: { gateway: { sessionReadMethodAdmissionVersion: 1 } }, registerGatewayMethod: (...args) => registrations.push(args) };
  const service = Object.fromEntries([...READ_METHODS, ...WRITE_METHODS].map((method) => [method, async () => ({ status: 'applied' })]));
  const registered = registerBridgeMethods(api, service);
  assert.deepEqual(registered, [...READ_METHODS, ...WRITE_METHODS]);
  assert.deepEqual(registrations.map(([method, , options]) => [method, options.scope]), [
    // Saved Chat plan reads require fresh capture write authority, even though
    // load itself creates no effect and accepts no mutation operation UUID.
    ...READ_METHODS.map((method) => [method, ['command-center.v1.chat-capture.load', 'command-center.v1.sessions.creation.inspect'].includes(method) ? 'operator.write' : 'operator.read']),
    ...WRITE_METHODS.map((method) => [method, ADMIN_METHODS.includes(method) ? 'operator.admin' : 'operator.write'])
  ]);
  for (const [, , options] of registrations) assert.equal(options.gatewayMethodDispatchMethods, undefined);
  for (const method of registered) {
    assert.equal(BRIDGE_CONTRACTS[method].closed, true);
    assert.equal(BRIDGE_CONTRACTS[method].paramsSchema.additionalProperties, false);
    assert.equal(BRIDGE_CONTRACTS[method].resultSchema.additionalProperties, false);
    for (const property of Object.values(BRIDGE_CONTRACTS[method].paramsSchema.properties)) {
      assert.equal(typeof property.type === 'string' || Array.isArray(property.type) && property.type.every(type => ['string', 'null'].includes(type)) || property.const !== undefined, true);
    }
    assert.equal(BRIDGE_CONTRACTS[method].resultSchema.properties.result.additionalProperties, false);
  }
  for (const method of ['command-center.v1.sessions.history', 'command-center.v1.sessions.navigate', 'command-center.v1.sessions.close', 'command-center.v1.sessions.reopen']) {
    assert.equal(BRIDGE_CONTRACTS[method].paramsSchema.required.includes('referenceId'), true);
  }
});

test('closed bridge validation rejects unversioned, extra-field, and non-UUID mutation requests', () => {
  assert.throws(() => validateBridgeRequest('command-center.v1.notes.read', { topicId: 'topic', referenceId: 'note:a', path: 'a.md' }), /schemaVersion/);
  assert.throws(() => validateBridgeRequest('command-center.v1.notes.read', { schemaVersion: 1, topicId: 'topic', referenceId: 'note:a', path: 'a.md', extra: true }), /unsupported.*field/i);
  assert.throws(() => validateBridgeRequest('command-center.v1.notes.read', { schemaVersion: 1, topicId: 'topic', path: 'a.md' }), /referenceId/i);
  assert.throws(() => validateBridgeRequest('command-center.v1.notes.read', { schemaVersion: 1, topicId: 'topic', referenceId: 'note:a', path: 'a.md' }), /offset/i);
  assert.doesNotThrow(() => validateBridgeRequest('command-center.v1.notes.read', { schemaVersion: 1, topicId: 'topic', referenceId: 'note:a', path: 'a.md', offset: 0 }));
  assert.throws(() => validateBridgeRequest('command-center.v1.notes.edit', { schemaVersion: 1, topicId: 'topic', referenceId: 'note:a', path: 'a.md', expectedRevision: 'sha256:x', text: 'x', logicalOperationId: 'not-a-uuid' }), /canonical.*logical/i);
  assert.doesNotThrow(() => validateBridgeRequest('command-center.v1.notes.edit', { schemaVersion: 1, topicId: 'topic', referenceId: 'note:a', path: 'a.md', expectedRevision: 'sha256:x', text: 'x', logicalOperationId: randomUUID() }));
  assert.throws(() => validateBridgeRequest('command-center.v1.notes.edit', { schemaVersion: 1, topicId: 'topic', path: 'a.md', expectedRevision: 'sha256:x', text: 'x', logicalOperationId: randomUUID() }), /referenceId/i);
  assert.throws(() => validateBridgeRequest('command-center.v1.reminders.complete', { schemaVersion: 1, topicId: 'topic', referenceId: 'reminder', expectedConfigRevision: 'revision', patch: { payload: {} }, logicalOperationId: randomUUID() }), /unsupported.*patch/i);
  assert.doesNotThrow(() => validateBridgeRequest('command-center.v1.reminders.create', { schemaVersion: 1, topicId: 'topic', declaration: { name: 'Fictional reminder', schedule: { kind: 'at', at: '2026-08-30T00:00:00.000Z' }, payload: { kind: 'systemEvent', text: 'Fictional reminder' } }, logicalOperationId: randomUUID() }));
  assert.throws(() => validateBridgeRequest('command-center.v1.schedules.set-enabled', { schemaVersion: 1, topicId: 'topic', referenceId: 'schedule', expectedConfigRevision: 'revision', enabled: false, patch: { schedule: {} }, logicalOperationId: randomUUID() }), /unsupported.*patch/i);
  assert.throws(() => validateBridgeRequest('command-center.v1.sessions.send', { schemaVersion: 1, topicId: 'topic', message: 'fictional', logicalOperationId: randomUUID() }), /exact Source Reference/i);
  assert.throws(() => validateBridgeRequest('command-center.v1.schedules.run', { schemaVersion: 1, topicId: 'topic', logicalOperationId: randomUUID() }), /exact Source Reference/i);
  assert.throws(() => validateBridgeRequest('command-center.v1.notes.edit', { schemaVersion: 1, topicId: 'topic', referenceId: 'note:a', path: 'a.md', text: 'x', logicalOperationId: randomUUID() }), /expectedRevision/i);
  assert.throws(() => validateBridgeRequest('command-center.v1.notes.read', { schemaVersion: 1, topicId: 42, referenceId: 'note:a', path: 'a.md', offset: 0 }), /topicId.*string/i);
  assert.throws(() => validateBridgeRequest('command-center.v1.schedules.set-enabled', { schemaVersion: 1, topicId: 'topic', referenceId: 'schedule', expectedConfigRevision: 'revision', enabled: 'false', logicalOperationId: randomUUID() }), /enabled.*boolean/i);
  assert.throws(() => validateBridgeRequest('command-center.v1.search.query', { schemaVersion: 1, topicId: 'topic', query: 'fictional', limit: 0 }), /limit/i);
  assert.doesNotThrow(() => validateBridgeRequest('command-center.v1.search.prepare-rebuild', { schemaVersion: 1, topicId: randomUUID(), logicalOperationId: randomUUID() }));
  assert.throws(() => validateBridgeRequest('command-center.v1.search.prepare-rebuild', { schemaVersion: 1, topicId: randomUUID(), logicalOperationId: randomUUID(), credential: 'forbidden' }), /unsupported.*credential/i);
  assert.throws(() => validateBridgeRequest('command-center.v1.metadata.read', { schemaVersion: 1, referenceId: 'foreign-reference' }), /topicId/i);
  assert.throws(() => validateBridgeRequest('command-center.v1.sessions.history', { schemaVersion: 1, topicId: 'topic', referenceId: 'session', sessionId: 'foreign-session' }), /unsupported.*sessionId/i);
  assert.doesNotThrow(() => validateBridgeRequest('command-center.v1.sessions.browse', { schemaVersion: 1, topicId: 'topic' }));
  assert.doesNotThrow(() => validateBridgeRequest('command-center.v1.sessions.browse', { schemaVersion: 1, topicId: 'topic', includeClosed: true }));
  assert.doesNotThrow(() => validateBridgeRequest('command-center.v1.notes.browse', { schemaVersion: 1, topicId: 'topic', limit: 100, offset: 0, cursor: 'opaque-snapshot' }));
  assert.doesNotThrow(() => validateBridgeRequest('command-center.v1.notes.browse', { schemaVersion: 1, topicId: 'topic', limit: 100, offset: 0, includeDocuments: true }));
  assert.doesNotThrow(() => validateBridgeRequest('command-center.v1.notes.read', { schemaVersion: 1, topicId: 'topic', referenceId: 'document:a', path: 'Documents/a.pdf', offset: 0, sourceKind: 'document' }));
  assert.throws(() => validateBridgeRequest('command-center.v1.notes.read', { schemaVersion: 1, topicId: 'topic', referenceId: 'document:a', path: 'Documents/a.pdf', offset: 0, sourceKind: 'foreign' }), /sourceKind/i);
  assert.throws(() => validateBridgeRequest('command-center.v1.notes.browse', { schemaVersion: 1, topicId: 'topic', limit: 101, offset: 0 }), /limit/i);
  assert.throws(() => validateBridgeRequest('command-center.v1.sessions.create', { schemaVersion: 1, topicId: 'topic', label: 'Authenticated Conversation', isPrimary: false, logicalOperationId: randomUUID() }), /original Topic revision/i);
  assert.doesNotThrow(() => validateBridgeRequest('command-center.v1.sessions.create', { schemaVersion: 1, topicId: 'topic', label: 'Authenticated Conversation', isPrimary: false, expectedRevision: 4, logicalOperationId: randomUUID() }));
  assert.doesNotThrow(() => validateBridgeRequest('command-center.v1.sessions.assign-topic', { schemaVersion: 1, logicalOperationId: randomUUID(), topicId: 'topic', expectedTopicRevision: 4, sessionKey: 'agent:main:unassigned', expectedSessionId: 'native-id', expectedSessionRevision: '42', expectedMembership: 'unassigned' }));
  assert.throws(() => validateBridgeRequest('command-center.v1.sessions.assign-topic', { schemaVersion: 1, logicalOperationId: randomUUID(), topicId: 'topic', expectedTopicRevision: 4, sessionKey: 'agent:main:unassigned', expectedSessionId: 'native-id', expectedSessionRevision: '42', expectedMembership: 'bound' }), /expectedMembership/i);
  assert.throws(() => validateBridgeRequest('command-center.v1.sessions.assign-topic', { schemaVersion: 1, logicalOperationId: randomUUID(), topicId: 'topic', expectedTopicRevision: 4, sessionKey: 'agent:main:unassigned', expectedSessionId: 'native-id', expectedSessionRevision: '42', expectedMembership: 'unassigned', requestId: 'caller-supplied' }), /unsupported.*requestId/i);
  assert.doesNotThrow(() => validateBridgeRequest('command-center.v1.topics.create', { schemaVersion: 1, topicId: randomUUID(), name: 'Authenticated Topic', paraCategory: 'project', logicalOperationId: randomUUID() }));
  assert.throws(() => validateBridgeRequest('command-center.v1.sessions.browse', { schemaVersion: 1, topicId: 'topic', includeClosed: 'true' }), /includeClosed.*boolean/i);
  assert.throws(() => validateBridgeRequest('command-center.v1.sessions.list', { schemaVersion: 1, topicId: 'topic' }), /unsupported.*bridge method/i);
  assert.doesNotThrow(() => validateBridgeRequest('command-center.v1.topics.structural-change.confirm', { schemaVersion: 1, topicId: randomUUID(), structuralChangeId: randomUUID(), paraCategory: 'area', previewDigest: 'sha256:preview', expectedRevision: 4, expectedRevisions: [], logicalOperationId: randomUUID() }));
  for (const method of ['command-center.v1.topics.structural-change.confirm', 'command-center.v1.topics.archive.confirm', 'command-center.v1.topics.restore.confirm']) {
    const confirmation = { schemaVersion: 1, topicId: randomUUID(), structuralChangeId: randomUUID(), ...(method.includes('structural-change') || method.includes('restore') ? { paraCategory: 'area' } : {}), previewDigest: 'sha256:preview', expectedRevision: 4, logicalOperationId: randomUUID() };
    assert.throws(() => validateBridgeRequest(method, confirmation), /expectedRevisions/i);
    assert.throws(() => validateBridgeRequest(method, { ...confirmation, expectedRevisions: [{ source: 'reference', id: 'note-folder:exact' }] }), /expectedRevisions/i);
    assert.throws(() => validateBridgeRequest(method, { ...confirmation, expectedRevisions: [{ source: 'reference', id: 'note-folder:exact', revision: null }] }), /expectedRevisions/i);
    assert.throws(() => validateBridgeRequest(method, { ...confirmation, expectedRevisions: [{ source: 'reference', id: 'note-folder:exact', revision: 'r1', extra: true }] }), /expectedRevisions/i);
  }
  assert.throws(() => validateBridgeRequest('command-center.v1.topics.rename', { schemaVersion: 1, topicId: randomUUID(), name: 'Fictional rename', logicalOperationId: randomUUID() }), /expectedRevision/i);
  assert.doesNotThrow(() => validateBridgeRequest('command-center.v1.topics.recovery.verify', { schemaVersion: 1, topicId: randomUUID(), referenceId: 'note-folder:fictional', expectedRevision: 4, expectedSourceRevision: 'fs:1:2:3', logicalOperationId: randomUUID() }));
  for (const attachment of [{ path: '/fictional/private.md' }, { url: 'https://fictional.invalid/private' }]) {
    assert.throws(() => validateBridgeRequest('command-center.v1.sessions.send', { schemaVersion: 1, topicId: 'topic', referenceId: 'session', message: 'fictional', attachments: [attachment], logicalOperationId: randomUUID() }), /unsupported.*attachments/i);
  }
});

test('Session browse bridge invokes the closed exact Topic listing without a Session locator', async () => {
  const calls = [];
  const conversation = { referenceId: 'session:fictional', topicId: 'topic-fictional', sessionId: 'session-id', displayName: 'Fictional Conversation', status: 'open', isPrimary: true, wasPrimary: false, updatedAt: '2026-08-27T00:00:00.000Z' };
  const result = await invokeBridgeMethod({ sessionsList: async (input) => { calls.push(input); return { schemaVersion: 1, topicId: input.topicId, conversations: [conversation] }; } }, 'command-center.v1.sessions.browse', { schemaVersion: 1, topicId: 'topic-fictional', includeClosed: true });
  assert.deepEqual(calls, [{ schemaVersion: 1, topicId: 'topic-fictional', includeClosed: true }]);
  assert.deepEqual(result, { schemaVersion: 1, topicId: 'topic-fictional', conversations: [{ referenceId: conversation.referenceId, sessionId: conversation.sessionId, displayName: conversation.displayName, status: conversation.status, isPrimary: true, wasPrimary: false, updatedAt: conversation.updatedAt }] });
  await assert.rejects(
    () => invokeBridgeMethod({ sessionsList: async () => ({ schemaVersion: 1, topicId: 'topic-fictional', conversations: [{ ...conversation, displayName: undefined, name: 'Legacy label' }] }) }, 'command-center.v1.sessions.browse', { schemaVersion: 1, topicId: 'topic-fictional' }),
    /displayName|unsupported.*name/i
  );
  assert.equal('sessionKey' in result.conversations[0], false);
});

test('handlers preserve authenticated request context and echo request and logical IDs', async () => {
  const registrations = [];
  const api = { registerGatewayMethod: (...args) => registrations.push(args) };
  const service = { status: () => ({ mode: 'ready' }) };
  registerBridgeMethods(api, service);
  const statusHandler = registrations.find(([method]) => method === 'command-center.v1.sources.status')[1];
  let response;
  await statusHandler({ req: { id: 'gateway-frame-1' }, params: { schemaVersion: 1 }, context: { authenticated: true }, respond: (...args) => { response = args; } });
  assert.equal(response[0], true);
  assert.deepEqual(response[1], { schemaVersion: 1, status: 'applied', requestId: 'gateway-frame-1', logicalOperationId: null, result: { mode: 'ready' } });
});

test('Cash Plan access binds the current authenticated operator and rejects invalid profiles and read-only writers', async () => {
  const methods = new Map();
  const calls = [];
  registerBridgeMethods({ registerGatewayMethod: (name, handler) => methods.set(name, handler) }, {
    financePlanGet: (_params, { financePlanAuthority }) => {
      financePlanAuthority.assertCurrent();
      calls.push(financePlanAuthority.principalId);
      return { saved: null };
    }
  });
  const base = { connId: 'fictional-connection', authenticatedOperatorId: 'fictional-legacy',
    connect: { role: 'operator', scopes: ['operator.read'] } };
  async function call(method, client, params, active = true) {
    let reply;
    await methods.get(`command-center.v1.finance-plan.${method}`)({ client, params,
      context: { authenticated: true, getClientConnIds: predicate => new Set(active && predicate(client) ? [client.connId] : []) },
      respond: (...args) => { reply = args; } });
    return reply;
  }
  const params = { schemaVersion: 1, topicId: 'fictional-topic' };
  const signed = { ...base, authenticatedUserProfile: { profileId: 'fictional-current' } };
  assert.equal((await call('get', signed, params))[0], true);
  assert.equal((await call('get', { ...base, authenticatedUserProfile: {} }, params))[2].code, 'unauthenticated');
  assert.equal((await call('get', signed, params, false))[2].code, 'unauthenticated');
  assert.equal((await call('save', signed, params))[2].code, 'unauthenticated');
  assert.deepEqual(calls, ['fictional-current']);
});

test('Life routes refuse an expired host request even when the operator connection remains current', async () => {
  const methods = new Map();
  const client = { connId: 'fictional-connection', authenticatedUserProfile: { profileId: 'fictional-operator' },
    connect: { role: 'operator', scopes: ['operator.read'] } };
  let current = true;
  registerBridgeMethods({ registerGatewayMethod: (name, handler) => methods.set(name, handler) }, {
    async financePlanGet(_params, { financePlanAuthority }) {
      financePlanAuthority.assertCurrent();
      await Promise.resolve();
      current = false;
      return { saved: null };
    }
  });
  let reply;
  await methods.get('command-center.v1.finance-plan.get')({
    client, params: { schemaVersion: 1, topicId: 'fictional-topic' },
    context: { authenticated: true, getClientConnIds: predicate => new Set(predicate(client) ? [client.connId] : []) },
    hasCurrentClientAuthority: () => current,
    respond: (...args) => { reply = args; }
  });
  assert.equal(reply[0], false);
  assert.equal(reply[2].code, 'unauthenticated');
});

test('native Chat navigation intent is an optional boolean on the closed resolver contract', () => {
  const method = 'command-center.v1.sessions.navigate';
  const params = { schemaVersion: 1, topicId: 'fictional-topic', referenceId: 'fictional-session', nativeChat: true };
  assert.doesNotThrow(() => validateBridgeRequest(method, params));
  assert.throws(() => validateBridgeRequest(method, { ...params, nativeChat: 'true' }));
  assert.throws(() => validateBridgeRequest(method, { ...params, url: 'https://example.invalid/chat' }));
});

test('host navigation resolver always enforces native Chat policy and exact Session identity', async () => {
  let handler; const observed = [];
  registerNativeSessionNavigation({ registerGatewayMethod(method, callback, options) {
    assert.equal(method, 'command-center.v1.sessions.resolve-native');
    assert.equal(options.scope, 'operator.read'); handler = callback;
  } }, { sessionsNavigate(input) { observed.push(input); return { sessionKey: 'agent:main:fictional', sessionId: 'fictional-id' }; } });
  const input = { schemaVersion: 1, topicId: 'fictional-topic', referenceId: 'fictional-reference', expectedSessionId: 'fictional-id' };
  const call = async (params, context = {}) => { let response; await handler({ params, context, req: { id: 'fictional-request' }, respond: (...args) => { response = args; } }); return response; };
  assert.deepEqual(await call(input), [true, { sessionKey: 'agent:main:fictional' }]);
  assert.equal(observed[0].nativeChat, true);
  assert.equal((await call({ ...input, nativeChat: false }))[0], false);
  assert.equal((await call({ ...input, expectedSessionId: 'replacement-id' }))[0], false);
  assert.equal((await call(input, { authenticated: false }))[0], false);
  assert.equal(observed.length, 2);
});

test('Note browse bridge exposes only one bounded opaque catalog page', async () => {
  const reference = { version: 1, referenceId: 'note:page', topicId: 'topic-page', sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: '/vault/page.md', observedRevision: 'sha256:page', createdAt: '2026-09-05T00:00:00.000Z', updatedAt: '2026-09-05T00:00:00.000Z' };
  const result = await invokeBridgeMethod({
    notesBrowse: async () => ({ schemaVersion: 1, notes: [{ schemaVersion: 1, path: 'page.md', revision: 'sha256:page', modifiedAt: '2026-09-04T10:01:00.000Z', sourceKind: 'note', sourceReference: reference, privateField: 'withheld' }], total: 5_001, offset: 0, nextOffset: 100, hasMore: true, cursor: 'opaque-page-snapshot', privateField: 'withheld' })
  }, 'command-center.v1.notes.browse', { schemaVersion: 1, topicId: 'topic-page', limit: 100, offset: 0 });
  assert.deepEqual(result, { schemaVersion: 1, notes: [{ schemaVersion: 1, path: 'page.md', revision: 'sha256:page', modifiedAt: '2026-09-04T10:01:00.000Z', sourceKind: 'note', sourceReference: reference }], total: 5_001, offset: 0, nextOffset: 100, hasMore: true, cursor: 'opaque-page-snapshot' });
});

test('registered deferred Session send refuses before reaching a host turn', async () => {
  const registrations = [];
  const dispatched = [];
  const logicalOperationId = randomUUID();
  registerBridgeMethods({ registerGatewayMethod: (...args) => registrations.push(args) }, {
    sessionsSend: async (input, runtime) => ({
      schemaVersion: 1,
      status: 'applied',
      logicalOperationId: input.logicalOperationId,
      value: await runtime.agentTurnDispatch({
        sessionKey: 'agent:main:dashboard:bridge-fictional',
        sessionId: 'fictional-session-id',
        message: input.message,
        runId: input.logicalOperationId
      })
    })
  });
  const handler = registrations.find(([method]) => method === 'command-center.v1.sessions.send')[1];
  let response;
  const client = { authenticatedUserId: 'fictional-operator' };
  const isWebchatConnect = () => false;
  await handler({
    req: { id: 'gateway-send-1' },
    params: { schemaVersion: 1, topicId: 'fictional-topic', referenceId: 'session:fictional', message: 'Fictional authenticated message', logicalOperationId },
    client,
    isWebchatConnect,
    context: {
      authenticated: true,
      getGatewayMethodRegistry: () => ({
        getHandler: (method) => {
          assert.equal(method, 'sessions.send');
          return async (request) => {
            assert.equal(request.client, client);
            assert.equal(request.isWebchatConnect, isWebchatConnect);
            dispatched.push(request);
            request.respond(true, { runId: logicalOperationId, status: 'started' });
          };
        }
      })
    },
    respond: (...args) => { response = args; }
  });
  assert.equal(response[0], false);
  assert.equal(response[2].code, 'feature-unavailable');
  assert.deepEqual(dispatched, []);
});

test('authenticated Search rebuild preparation exposes only bounded operation evidence', async () => {
  const logicalOperationId = randomUUID();
  const result = await invokeBridgeMethod({
    searchPrepareRebuild: async () => ({ schemaVersion: 1, status: 'prepared', topicIds: ['fictional-topic'] })
  }, 'command-center.v1.search.prepare-rebuild', { schemaVersion: 1, topicId: 'fictional-topic', logicalOperationId });
  assert.deepEqual(result, { schemaVersion: 1, status: 'prepared', topicIds: ['fictional-topic'] });
});

test('direct Session create contract preserves independent durable identities under reversed completion', async () => {
  const completions = [];
  let releaseReady;
  const ready = Promise.race([
    new Promise((resolve) => { releaseReady = resolve; }),
    new Promise((resolve) => setTimeout(() => resolve(false), 1_000))
  ]);
  const durable = new Map();
  const service = {
    sessionsCreate: ({ topicId, logicalOperationId }) => new Promise((resolve) => { completions.push(() => {
      const ordinal = durable.size + 1;
      const value = { key: `agent:main:dashboard:bridge-${ordinal}`, sessionId: `fictional-bridge-session-${ordinal}`, creationRevision: String(ordinal), sourceReference: { version: 1, referenceId: `session:${topicId}:bridge-${ordinal}`, topicId, sourceSystem: 'openclaw', sourceKind: 'session' } };
      durable.set(logicalOperationId, value);
      resolve({ schemaVersion: 1, status: 'applied', logicalOperationId, value });
    }); if (completions.length === 3) releaseReady(true); })
  };
    const operations = Array.from({ length: 3 }, () => randomUUID());
    const responses = [];
  const pending = operations.map((logicalOperationId, index) => invokeBridgeMethod(service, 'command-center.v1.sessions.create', { schemaVersion: 1, topicId: 'topic-bridge-interleaving', label: `Bridge ${index}`, isPrimary: false, logicalOperationId, authoritativeSession: { key: `agent:main:dashboard:${index}`, sessionId: `session-${index}`, revision: String(index + 1), idempotencyKey: logicalOperationId, label: `Bridge ${index}` } }, `bridge-create-${index}`).then(result => { responses[index] = result; }));
  assert.equal(await ready, true, 'Direct Session creates did not reach the controlled completion barrier');
  for (const complete of completions.reverse()) complete();
  await Promise.all(pending);
    assert.equal(responses.every(result => result.status === 'applied'), true);
    assert.equal(new Set(responses.map(result => result.value.key)).size, operations.length);
  for (const operationId of operations) assert.ok(durable.has(operationId));
});

test('Direct Reminder contract accepts a scheduler declaration without a pre-existing reference', async () => {
  const calls = [];
  const service = {
    remindersCreate: async (input) => { calls.push(input); return { schemaVersion: 1, status: 'applied', logicalOperationId: input.logicalOperationId, value: { job: { id: 'fictional-reminder', enabled: true, schedule: { kind: 'at', at: '2026-08-30T00:00:00.000Z' }, payload: { kind: 'systemEvent', text: 'Fictional reminder' } } } }; }
  };
  const logicalOperationId = randomUUID();
  const response = await invokeBridgeMethod(service, 'command-center.v1.reminders.create', { schemaVersion: 1, topicId: 'topic-fictional', declaration: { name: 'Fictional reminder', enabled: true, schedule: { kind: 'at', at: '2026-08-30T00:00:00.000Z' }, payload: { kind: 'systemEvent', text: 'Fictional reminder' } }, logicalOperationId }, 'gateway-reminder-create');
  assert.equal(calls[0].topicId, 'topic-fictional');
  assert.equal(response.value.job.id, 'fictional-reminder');
});

test('direct Reminder contract forwards authenticated core gateway principal and operation identity', async () => {
  const dispatched = [];
  const logicalOperationId = randomUUID();
  const service = {
    remindersCreate: async (input, runtime) => ({ schemaVersion: 1, status: 'applied', logicalOperationId, value: await runtime.gateway.request('cron.add', input.declaration, { requestId: input.logicalOperationId }) })
  };
  const client = { authenticatedUserId: 'fictional-operator' };
  const gateway = createAuthenticatedCoreGateway({
    req: { id: 'gateway-reminder-create' },
    client,
    context: { authenticated: true, getGatewayMethodRegistry: () => ({ getHandler: (method) => async (request) => { dispatched.push({ method, request }); request.respond(true, { job: { id: 'fictional-reminder' } }); } }) }
  });
  const response = await invokeBridgeMethod(service, 'command-center.v1.reminders.create', { schemaVersion: 1, topicId: 'topic-fictional', declaration: { name: 'Fictional reminder', enabled: true, schedule: { kind: 'at', at: '2026-08-30T00:00:00.000Z' }, payload: { kind: 'systemEvent', text: 'Fictional reminder' } }, logicalOperationId }, 'gateway-reminder-create', null, { gateway });
  assert.equal(dispatched[0].method, 'cron.add');
  assert.equal(dispatched[0].request.client, client);
  assert.equal(dispatched[0].request.req.id, logicalOperationId);
  assert.equal(response.value.job.id, 'fictional-reminder');
});

test('native Topic grouping catalogue exposes only an idempotent exact-name operation', async () => {
  const dispatched = [];
  let groups = [{ name: 'Existing group' }];
  let current = true;
  const authority = { assertCurrent() { if (!current) throw Object.assign(new Error('retired'), { code: 'unauthenticated' }); } };
  const catalogue = createAuthenticatedNativeGroupCatalog({
    authority,
    assertDispatchCurrent: () => authority.assertCurrent(),
    gatewayRequest: async (method, params) => {
      dispatched.push({ method, params });
      if (method === 'sessions.groups.list') return { groups };
      if (method === 'sessions.groups.put') { groups = params.names.map(name => ({ name })); return { groups }; }
      throw new Error(`unexpected ${method}`);
    }
  });
  assert.deepEqual(await catalogue.ensureGroup('Finance'), { name: 'Finance', alreadyPresent: false });
  assert.deepEqual(dispatched.map(item => item.method), ['sessions.groups.list', 'sessions.groups.put', 'sessions.groups.list']);
  assert.deepEqual(dispatched[1].params, { names: ['Existing group', 'Finance'] });
  dispatched.length = 0;
  assert.deepEqual(await catalogue.ensureGroup('Finance'), { name: 'Finance', alreadyPresent: true });
  assert.deepEqual(dispatched.map(item => item.method), ['sessions.groups.list']);
  current = false;
  await assert.rejects(catalogue.ensureGroup('Blocked'), /retired/);
});

test('registered native Topic grouping retains the authenticated handler inputs for acknowledged core dispatch', async () => {
  const registrations = [];
  const calls = [];
  const logicalOperationId = randomUUID();
  let groups = [];
  registerBridgeMethods({ registerGatewayMethod: (...args) => registrations.push(args) }, {
    sessionGroup: async (input, runtime) => {
      const group = await runtime.nativeGroupCatalog.ensureGroup(input.name);
      return { schemaVersion: 1, status: 'applied', logicalOperationId: input.logicalOperationId, value: { schemaVersion: 1, status: 'applied', logicalOperationId: input.logicalOperationId, name: group.name } };
    }
  });
  const handler = registrations.find(([method]) => method === 'command-center.v1.sessions.group')[1];
  const client = {
    connId: 'fictional-connection',
    authenticatedUserId: 'fictional-operator',
    connect: { role: 'operator', scopes: ['operator.write'] }
  };
  const context = {
    authenticated: true,
    getClientConnIds: (predicate) => new Set(predicate(client) ? [client.connId] : []),
    getGatewayMethodRegistry: () => ({
      getHandler: (method) => async (request) => {
        calls.push({ method, request });
        if (method === 'sessions.groups.list') return request.respond(true, { groups });
        if (method === 'sessions.groups.put') {
          groups = request.params.names.map(name => ({ name }));
          return request.respond(true, { groups });
        }
        return request.respond(false, null, { code: 'INVALID_REQUEST', message: 'unexpected method' });
      }
    })
  };
  let response;
  await handler({
    req: { id: 'gateway-group-1' },
    params: { schemaVersion: 1, topicId: 'fictional-topic', referenceId: 'session:fictional', expectedSessionId: 'fictional-session', expectedLifecycleRevision: '1', expectedTopicRevision: 1, name: 'Finance', logicalOperationId },
    client,
    context,
    isWebchatConnect: () => false,
    respond: (...args) => { response = args; }
  });
  assert.equal(response[0], true, JSON.stringify(response));
  assert.deepEqual(calls.map(({ method }) => method), ['sessions.groups.list', 'sessions.groups.put', 'sessions.groups.list']);
  assert.equal(calls.every(({ request }) => request.client === client && request.context === context), true);
  assert.deepEqual(groups, [{ name: 'Finance' }]);
});

test('Direct Topic mutation contracts await the public service and return sanitized durable results', async () => {
  const service = {
    topics: {
      create: async () => ({ status: 'applied', logicalOperationId: 'logical-topic-create', topic: { topicId: 'topic-fictional', name: 'Fictional Topic', activatedAt: '2026-08-30T12:00:00.000Z', sourceReferences: [{ version: 1, referenceId: 'session:fictional', topicId: 'topic-fictional', sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: 'agent:main:private-session' }], locators: [{ referenceId: 'note-folder:fictional', locatorVersion: 1, locator: '/fictional/private/Topics/Fictional Topic', observedRevision: 'fs:1:2:3' }], privateField: 'withheld' } })
    }
  };
  const logicalOperationId = randomUUID();
  const response = await invokeBridgeMethod(service, 'command-center.v1.topics.create', { schemaVersion: 1, topicId: randomUUID(), name: 'Fictional Topic', paraCategory: 'project', logicalOperationId, authoritativeSession: { key: 'agent:main:dashboard:topic', sessionId: 'session-topic', revision: '1', idempotencyKey: logicalOperationId, label: 'Fictional Topic' } }, 'gateway-frame-topic');
  assert.equal(response.value.status, 'applied');
  assert.equal(response.value.topic.topicId, 'topic-fictional');
  assert.equal(response.value.topic.activatedAt, '2026-08-30T12:00:00.000Z');
  assert.equal(response.value.topic.privateField, undefined);
  assert.equal(response.value.topic.sourceReferences[0].externalSourceId, undefined);
  assert.equal(response.value.topic.locators[0].locator, undefined);
  assert.doesNotMatch(JSON.stringify(response), /private-session|fictional\/private/);
});

test('envelope-free WebSocket Topic creation fails before entering provisioning', async () => {
  const handlers = new Map();
  let provisions = 0;
  let response;
  registerBridgeMethods({ registerGatewayMethod(method, handler) { handlers.set(method, handler); } }, {
    topics: { async create() { provisions += 1; return { status: 'applied' }; } }
  });
  await handlers.get('command-center.v1.topics.create')({
    req: { id: 'native-websocket-create' }, context: { authenticated: true },
    params: { schemaVersion: 1, topicId: randomUUID(), name: 'Requires HTTP', paraCategory: 'project', logicalOperationId: randomUUID() },
    respond: (...args) => { response = args; }
  });
  assert.equal(provisions, 0);
  assert.equal(response[0], false);
  assert.equal(response[2].code, 'feature-unavailable');
  await assert.rejects(invokeBridgeMethod({ topics: { create: () => { provisions++; } } }, 'command-center.v1.topics.create', {
    schemaVersion: 1, topicId: randomUUID(), name: 'Requires HTTP', paraCategory: 'project', logicalOperationId: randomUUID()
  }), { code: 'capability-unavailable' });
  assert.equal(provisions, 0);
});

test('Topic get withholds raw locators and external source identities', async () => {
  const topicId = randomUUID();
  const topic = {
    topicId,
    name: 'Fictional Topic',
    revision: 4,
    paraCategory: 'project',
    lifecycle: 'active',
    activatedAt: '2026-08-30T12:00:00.000Z',
    sourceReferences: [{ version: 1, referenceId: 'note-folder:fictional', topicId, sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: '/fictional/private/Topics/Fictional Topic', observedRevision: 'fs:1:2:3' }],
    locators: [{ referenceId: 'note-folder:fictional', locatorVersion: 2, locator: '/fictional/private/Topics/Fictional Topic', ownership: 'managed', observedRevision: 'fs:1:2:3' }]
  };
  const result = await invokeBridgeMethod({ topics: { getVerified: async () => topic } }, 'command-center.v1.topics.get', { schemaVersion: 1, topicId });
  assert.equal(result.topic.activatedAt, topic.activatedAt);
  assert.equal(result.topic.sourceReferences[0].externalSourceId, undefined);
  assert.equal(result.topic.locators[0].locator, undefined);
  assert.equal(result.topic.locators[0].observedRevision, 'fs:1:2:3');
  assert.doesNotMatch(JSON.stringify(result), /fictional\/private/);
});

test('handlers bound raw provider failures without exposing their messages', async () => {
  const registrations = [];
  registerBridgeMethods({ registerGatewayMethod: (...args) => registrations.push(args) }, { status: () => { throw new Error('fictional-secret /private/path'); } });
  const handler = registrations.find(([method]) => method === 'command-center.v1.sources.status')[1];
  let response;
  await handler({ req: { id: 'gateway-frame-raw' }, params: { schemaVersion: 1 }, context: { authenticated: true }, respond: (...args) => { response = args; } });
  assert.equal(response[0], false);
  assert.equal(response[2].code, 'unavailable');
  assert.doesNotMatch(JSON.stringify(response[2]), /fictional-secret|private\/path/);
});

test('direct deferred contracts enforce closed result schemas and withhold unexpected provider fields', async () => {
  const service = {
    sessionsHistory: async () => ({ sessionKey: 'fictional-session', messages: [], unexpectedPrivateField: '/fictional/private/path' }),
    schedulesCreate: async () => ({ status: 'applied', value: { job: { id: 'fictional-job', configRevision: 'revision', sessionKey: 'agent:main:foreign', lastRunError: 'secret /fictional/private', schedule: { kind: 'every', everyMs: 1000, privatePath: '/fictional/private' }, payload: { kind: 'systemEvent', text: 'fictional', secretUrl: 'https://fictional.invalid' }, providerSecret: 'private' }, sourceReference: { version: 1, referenceId: 'schedule:new', topicId: 'topic', sourceSystem: 'scheduler', sourceKind: 'schedule', externalSourceId: 'fictional-job', observedRevision: 'revision', createdAt: '2026-08-22T00:00:00.000Z', updatedAt: '2026-08-22T00:00:00.000Z', ['sec' + 'ret']: 'private' }, unexpectedNested: 'private' } })
  };
  let response = await invokeBridgeMethod(service, 'command-center.v1.sessions.history', { schemaVersion: 1, topicId: 'topic', referenceId: 'session' }, 'gateway-frame-history');
  assert.deepEqual(response, { sessionKey: 'fictional-session', messages: [] });
  assert.doesNotMatch(JSON.stringify(response), /unexpectedPrivateField|private\/path/);

  const logicalOperationId = randomUUID();
  response = await invokeBridgeMethod(service, 'command-center.v1.schedules.create', { schemaVersion: 1, topicId: 'topic', referenceId: 'schedule:new', logicalOperationId, declaration: { name: 'fictional', schedule: { kind: 'every', everyMs: 1000 }, payload: { kind: 'systemEvent', text: 'fictional' } } }, 'gateway-frame-schedule');
  assert.doesNotMatch(JSON.stringify(response), /privatePath|secretUrl|providerSecret|unexpectedNested|lastRunError|sessionKey|foreign|fictional\/private|"secret"/);
});

test('bridge rejects path, URL, and unsupported nested scheduler provider inputs', () => {
  const base = { schemaVersion: 1, topicId: 'topic', referenceId: 'schedule:new', logicalOperationId: randomUUID() };
  for (const declaration of [
    { name: 'fictional', schedule: { kind: 'every', everyMs: 1000 }, payload: { kind: 'systemEvent', text: 'fictional' }, path: '/fictional/private' },
    { name: 'fictional', schedule: { kind: 'every', everyMs: 1000 }, payload: { kind: 'systemEvent', text: 'fictional', url: 'https://fictional.invalid' } },
    { name: 'fictional', schedule: { kind: 'stream', command: ['fictional'] }, payload: { kind: 'systemEvent', text: 'fictional' } }
  ]) assert.throws(() => validateBridgeRequest('command-center.v1.schedules.create', { ...base, declaration }), /unsupported/i);
  assert.throws(() => validateBridgeRequest('command-center.v1.schedules.update', { ...base, expectedConfigRevision: 'revision', patch: { delivery: { mode: 'webhook', to: 'https://fictional.invalid' } } }), /unsupported/i);
  assert.throws(() => validateBridgeRequest('command-center.v1.analysis.run', { schemaVersion: 1, topicId: 'topic', logicalOperationId: randomUUID(), input: { url: 'https://fictional.invalid' } }), /does not support/i);
});

test('generic metadata writes cannot bypass Topic provisioning', async () => {
  const service = new AuthoritativeSourceService({ metadata: { createTopic() { throw new Error('must not dispatch'); } }, capabilities: {} });
  await assert.rejects(service.metadataWrite({ schemaVersion: 1, operation: 'topic', value: { topicId: 'corrupt', lifecycle: 'active' }, logicalOperationId: randomUUID() }), /Unsupported metadata operation/);
});

test('generic Topic-owned metadata writes honor archived read-only policy', async () => {
  let dispatched = false;
  const service = new AuthoritativeSourceService({
    metadata: {
      getTopic() { return { topicId: 'archived-topic', lifecycle: 'active', paraCategory: 'archive' }; },
      setPresentationPreferences() { dispatched = true; }
    },
    capabilities: {}
  });
  await assert.rejects(service.metadataWrite({ schemaVersion: 1, operation: 'preferences', value: { topicId: 'archived-topic', displayLabel: 'Forbidden' }, logicalOperationId: randomUUID() }), /read-only/i);
  assert.equal(dispatched, false);
});

test('Topics list sanitizes active, provisioning, recovery, archived, and retired collections', async () => {
  const topic = { topicId: 'topic-list', name: 'Fictional', revision: 'r1', paraCategory: 'project', lifecycle: 'active', activatedAt: '2026-08-30T12:00:00.000Z', usable: true, noteFolderReferenceId: 'note-folder:fictional', recovery: [], sourceReferences: [], locators: [], privateField: 'withheld' };
  const result = await invokeBridgeMethod({ topics: { listDestination: () => ({ activeGroups: { project: [topic], area: [], resource: [] }, provisioning: [topic], recovery: [topic], archived: [topic], retired: [topic] }) } }, 'command-center.v1.topics.list', { schemaVersion: 1 });
  assert.deepEqual(Object.keys(result).sort(), ['activeGroups', 'archived', 'provisioning', 'recovery', 'retired']);
  for (const publicTopic of [result.activeGroups.project[0], result.provisioning[0], result.recovery[0], result.archived[0], result.retired[0]]) {
    assert.equal(publicTopic.activatedAt, topic.activatedAt);
    assert.equal(publicTopic.noteFolderReferenceId, topic.noteFolderReferenceId);
  }
  assert.equal(result.archived[0].privateField, undefined);
  assert.equal(result.retired[0].privateField, undefined);
});

test('Source Recovery status is bounded and omits authoritative identities', async () => {
  const registrations = [];
  const topicId = randomUUID();
  registerBridgeMethods({ registerGatewayMethod: (...args) => registrations.push(args) }, { topics: {
    async inspectSourceRecovery() {
      return { recoveryId: 'recovery:fictional', topicId, referenceId: 'note-folder:fictional', sourceKind: 'note_folder', state: 'required', lastLocator: '/fictional/private', lastIdentity: 'private-identity', failure: 'private failure', diagnostics: [{ check: 'exact-folder-resolution', lastLocator: '/fictional/private' }] };
    }
  } });
  const handler = registrations.find(([method]) => method === 'command-center.v1.topics.recovery.status')[1];
  let response;
  await handler({ req: { id: 'gateway-recovery-status' }, params: { schemaVersion: 1, topicId, referenceId: 'note-folder:fictional' }, context: { authenticated: true }, respond: (...args) => { response = args; } });
  assert.equal(response[0], true);
  const serialized = JSON.stringify(response[1]);
  assert.doesNotMatch(serialized, /fictional\/private|private-identity|private failure/);
  assert.deepEqual(response[1].result.recovery.diagnostics[0], { topicId, referenceId: 'note-folder:fictional', sourceKind: 'note_folder', expectedIdentity: 'exact Note Folder identity', check: 'exact-folder-resolution', status: 'recovery-required', retryable: true });
});

test('Session recovery replacement exposes only the durable replacement reference identity', async () => {
  const topicId = randomUUID();
  const replacementReferenceId = `session:${topicId}:replacement`;
  const result = await invokeBridgeMethod({ topics: { recoveryReplace: async () => ({ schemaVersion: 1, status: 'replaced', replacementReferenceId, privateLocator: 'agent:main:private' }) } }, 'command-center.v1.topics.recovery.replace', {
    schemaVersion: 1, topicId, referenceId: `session:${topicId}:revoked`, sessionKey: 'agent:main:dashboard:replacement', sessionId: 'fictional-replacement-session', expectedRevision: 4, expectedSourceRevision: 'fictional-revoked-session', logicalOperationId: randomUUID()
  });
  assert.deepEqual(result, { schemaVersion: 1, status: 'replaced', replacementReferenceId });
});

test('Structural Change bridge previews omit private Note Folder locators', async () => {
  const topicId = randomUUID();
  const preview = (kind, from, to) => ({
        kind, topicId, structuralChangeId: randomUUID(), from, to, digest: `sha256:fictional-${kind}-preview`,
        expectedRevisions: [{ source: 'topic', id: topicId, revision: 1 }],
        changes: [
          { aspect: 'category', from, to },
          { aspect: 'note-folder-location', from: `/fictional/private/${from}/Topic`, to: `/fictional/private/${to}/Topic`, managed: true }
        ]
      });
  const service = { topics: {
    recategorizationPreview: () => preview('recategorization', 'project', 'area'),
    archivePreview: async () => preview('archive', 'area', 'archive'),
    restorePreview: () => preview('restore', 'archive', 'resource')
  } };
  for (const [method, params] of [
    ['command-center.v1.topics.structural-change.preview', { paraCategory: 'area' }],
    ['command-center.v1.topics.archive.preview', {}],
    ['command-center.v1.topics.restore.preview', { paraCategory: 'resource' }]
  ]) {
    const result = await invokeBridgeMethod(service, method, { schemaVersion: 1, topicId, expectedRevision: 1, logicalOperationId: randomUUID(), ...params });
    const serialized = JSON.stringify(result);
    assert.doesNotMatch(serialized, /fictional\/private|\/(?:project|area|archive|resource)\/Topic/);
    assert.deepEqual(result.preview.changes[1], { aspect: 'note-folder-location', managed: true, fromConvention: 'current-managed', toConvention: 'target-conventional' });
  }
});

test('assignment bridge keeps transport request IDs internal and retains the exact receipt', async () => {
  const logicalOperationId = randomUUID();
  const params = { schemaVersion: 1, topicId: 'topic-fictional', sessionKey: 'agent:main:unassigned', expectedSessionId: 'session-fictional', expectedSessionRevision: '42', expectedMembership: 'unassigned', expectedTopicRevision: 4, logicalOperationId };
  let seen;
  const result = await invokeBridgeMethod({ sessionsAssignTopic: async (input) => {
    seen = input;
    return { schemaVersion: 1, status: 'applied', logicalOperationId: input.logicalOperationId, topicId: input.topicId, referenceId: 'conversation-assignment:fictional', sessionKey: input.sessionKey, sessionId: input.expectedSessionId, topicRevision: 5, privateField: 'withheld' };
  } }, 'command-center.v1.sessions.assign-topic', params, 'gateway-frame-1');
  assert.deepEqual(seen, { ...params, requestId: 'gateway-frame-1' });
  assert.deepEqual(result, { schemaVersion: 1, status: 'applied', logicalOperationId, topicId: params.topicId, referenceId: 'conversation-assignment:fictional', sessionKey: params.sessionKey, sessionId: params.expectedSessionId, topicRevision: 5 });
  await assert.rejects(() => invokeBridgeMethod({ sessionsAssignTopic: async (input) => ({ schemaVersion: 1, status: 'applied', logicalOperationId: input.logicalOperationId, sessionKey: input.sessionKey, sessionId: input.expectedSessionId, topicRevision: 5 }) }, 'command-center.v1.sessions.assign-topic', params, 'gateway-frame-2'), /omitted required result field topicId/i);
});

test('Intake assignment and reconciliation forward the same authenticated operator to their owner', async () => {
  const handlers = new Map();
  const received = [];
  const inspect = (input, runtime) => {
    runtime.intakeResumeAuthority.assertCurrent();
    received.push([input.authenticatedOperatorId, runtime.intakeResumeAuthority.principalId]);
  };
  registerBridgeMethods({ registerGatewayMethod(method, handler) { handlers.set(method, handler); } }, {
    intakeResumeApply(input, runtime) {
      inspect(input, runtime);
      return { schemaVersion: 1, status: 'not-applied', reason: 'selection-changed' };
    },
    intakeResumeReconcile(input, runtime) {
      inspect(input, runtime);
      return { schemaVersion: 1, status: 'unknown' };
    }
  });
  const client = { connId: 'fictional-intake-connection', authenticatedUserProfile: { profileId: 'fictional-intake-operator' },
    connect: { role: 'operator', scopes: ['operator.read', 'operator.write'] } };
  const context = { authenticated: true, getClientConnIds: matches => new Set(matches(client) ? [client.connId] : []) };
  const params = { schemaVersion: 1, sourceExternalId: 'fictional-email', sourceVersion: 'v1', outcomeId: 'reply',
    expectedOutcomeRevision: 'sha256:' + 'a'.repeat(64), topicId: 'fictional-existing-topic', expectedTopicRevision: 1,
    logicalOperationId: randomUUID() };
  for (const method of ['apply', 'reconcile']) {
    let response;
    await handlers.get('command-center.v1.intake-resume.' + method)({
      req: { id: 'fictional-intake-' + method }, params, client, context, respond: (...args) => { response = args; }
    });
    assert.equal(response[0], true, JSON.stringify(response));
  }
  assert.deepEqual(received, Array.from({ length: 2 }, () => ['fictional-intake-operator', 'fictional-intake-operator']));
});

test('Intake Gateway returns only exact applied receipts, reconciliations, or bounded refusals', () => {
  const apply = 'command-center.v1.intake-resume.apply';
  const reconcile = 'command-center.v1.intake-resume.reconcile';
  const receipt = { schemaVersion: 1, status: 'applied', topicId: 'fictional-topic', loopId: 'fictional-loop', outcomeId: 'fictional-outcome' };
  const refusal = { schemaVersion: 1, status: 'not-applied', reason: 'selection-changed' };
  const unknown = { schemaVersion: 1, status: 'unknown' };
  assert.deepEqual(sanitizeBridgeResult(apply, receipt), receipt);
  assert.deepEqual(sanitizeBridgeResult(reconcile, receipt), receipt);
  assert.deepEqual(sanitizeBridgeResult(apply, refusal), refusal);
  assert.deepEqual(sanitizeBridgeResult(reconcile, unknown), unknown);
  for (const [method, result] of [[apply, unknown], [reconcile, refusal], [apply, { ...refusal, loopId: receipt.loopId }],
    [apply, { schemaVersion: 1, status: 'applied' }], [reconcile, { ...unknown, status: 'invented' }]]) {
    assert.throws(() => sanitizeBridgeResult(method, result), { code: 'source-recovery' });
  }
});

test('Topics startup reports the same typed refusal as sources before an owner is published', async () => {
  await assert.rejects(invokeBridgeMethod({ topics: undefined }, 'command-center.v1.topics.list', { schemaVersion: 1 }),
    { name: 'SourceServiceError', code: 'source-not-ready' });
  await assert.rejects(invokeBridgeMethod({ topics: {} }, 'command-center.v1.topics.list', { schemaVersion: 1 }), TypeError);
});
