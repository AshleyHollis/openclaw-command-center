import test from 'node:test';
import assert from 'node:assert/strict';
import { validateBridgeRequest, sanitizeBridgeResult, BRIDGE_CONTRACTS } from '../src/bridge/contracts.mjs';
import { invokeBridgeMethod, createAuthenticatedCoreGateway } from '../src/bridge/register.mjs';
import { registerBridgeMethods } from './support/gateway-request-authority.mjs';
import { FIRST_LIVE_FEATURES } from '../src/release-scope.mjs';

const logicalOperationId = '10000000-0000-4000-8000-000000000101';
const loopId = 'fictional-BILL-101';
const method = action => `command-center.v1.bill-actions.${action}`;

test('bill actions preserve original native CAS and immutable operation identity through the bridge', async () => {
  const input = { schemaVersion: 1, loopId, logicalOperationId, expectedUpdatedAt: 1791234000000.125 };
  const runtime = { principalId: 'fictional-operator', assertCurrent() {} };
  const service = { billActionsHandle(params, authority) {
    assert.equal(authority, runtime);
    assert.equal(params.expectedUpdatedAt, input.expectedUpdatedAt);
    assert.equal(params.logicalOperationId, logicalOperationId);
    return { ...input, action: 'handle', state: 'applied', outcome: 'handled-observed', actorId: 'private-actor', cardId: 'private-native-id' };
  } };
  const value = await invokeBridgeMethod(service, method('handle'), input, 'transport-101', null, runtime);
  assert.equal(value.outcome, 'handled-observed');
  assert.equal(value.action, 'handle');
  assert.equal(value.actorId, undefined);
  assert.equal(value.cardId, undefined);
});

test('read envelope retains exact source, saved nullable eligibility and supported native history only', () => {
  const value = sanitizeBridgeResult(method('read'), { schemaVersion: 1, loopId, native: { status: 'done', updatedAt: 100,
    events: [{ id: 'event-101', kind: 'status_changed', at: 100, fromStatus: 'todo', toStatus: 'done', sessionKey: 'private-session', runId: 'private-run' }] },
    eligibility: { revision: 0, reviewAt: null, timeZone: null, offsetMinutes: null, eligible: false },
    source: { kind: 'note', topicId: 'fictional-topic', referenceId: 'note-101', path: 'bills/BILL-101.md', revision: 'note-v1' } });
  assert.equal(value.native.events.length, 1);
  assert.equal(value.native.events[0].sessionKey, undefined);
  assert.equal(value.eligibility.reviewAt, null);
});

test('closed requests refuse serialized authority and malformed native revisions', () => {
  assert.throws(() => validateBridgeRequest(method('handle'), { schemaVersion: 1, loopId, logicalOperationId, expectedUpdatedAt: 100, assertCurrent: true }), /Unsupported/);
  assert.throws(() => validateBridgeRequest(method('handle'), { schemaVersion: 1, loopId, logicalOperationId, expectedUpdatedAt: '100' }), /number/);
  assert.equal(BRIDGE_CONTRACTS[method('defer')].scope, 'operator.write');
});

test('bill reads accept a private alert record as an exclusive exact target', () => {
  const notificationRecord = 'b33dad95-b733-437e-9db2-aa087bf83dcb';
  assert.doesNotThrow(() => validateBridgeRequest(method('read'), { schemaVersion: 1, notificationRecord }));
  assert.throws(() => validateBridgeRequest(method('read'), { schemaVersion: 1, loopId, notificationRecord }), /one exact/);
  assert.throws(() => validateBridgeRequest(method('read'), { schemaVersion: 1 }), /one exact/);
});

test('predecessor projection retains exact evidence without private binding or authority', () => {
  const value = sanitizeBridgeResult(method('read'), { schemaVersion: 1, loopId,
    predecessor: { loopId: 'fictional-BILL-100', observationId: 'accepted-original-100', explanation: 'A separately accepted new request.',
      title: 'Prior request', actorId: 'private-actor', binding: { cardId: 'private-card' },
      source: { kind: 'note', topicId: 'fictional-topic', referenceId: 'note-100', path: 'bills/BILL-100.md', revision: 'note-v1', internalActorId: 'fictional-actor' },
      native: { availability: 'available', status: 'done', updatedAt: 100, sessionKey: 'private-session', paid: true } } });
  assert.equal(value.predecessor.observationId, 'accepted-original-100');
  assert.equal(value.predecessor.source.revision, 'note-v1');
  assert.equal(value.predecessor.native.status, 'done');
  assert.equal(value.predecessor.actorId, undefined);
  assert.equal(value.predecessor.binding, undefined);
  assert.equal(value.predecessor.source.internalActorId, undefined);
  assert.equal(value.predecessor.native.sessionKey, undefined);
  assert.equal(value.predecessor.native.paid, undefined);
  const unavailable = sanitizeBridgeResult(method('read'), { schemaVersion: 1, loopId,
    predecessor: { loopId: 'fictional-BILL-100', observationId: 'accepted-original-100', native: { availability: 'unavailable' } } });
  assert.deepEqual(unavailable.predecessor.native, { availability: 'unavailable' });
});

test('nested native dispatch retains the host-prepared commit guard rather than serialized params', async () => {
  let current = true;
  const guard = () => { if (!current) throw new Error('revoked'); };
  const gateway = createAuthenticatedCoreGateway({ req: { id: 'transport-101' }, client: { connect: { scopes: ['operator.write'] } },
    sessionMutationAuthorization: { assertCurrent() {} },
    sessionMutationCommitGuard: guard,
    context: { getGatewayMethodRegistry: () => ({ getHandler: () => async request => {
      assert.equal(request.params.assertCurrent, undefined);
      current = false;
      request.sessionMutationAuthorization.assertCurrent();
      request.respond(true, { card: {} });
    } }) } });
  await assert.rejects(gateway.request('workboard.cards.move', { id: 'fictional-card', status: 'done', expectedUpdatedAt: 100 }), /revoked/);
});

test('nested Workboard write retains original host authority and CAS at native admission', async () => {
  let hostCurrent = true, sourceCurrent = true, calls = 0;
  const original = { owner: 'fictional-host-owner', assertCurrent() { calls += 1; if (!hostCurrent) throw new Error('host revoked'); } };
  const originalAssertCurrent = original.assertCurrent;
  const params = { id: 'fictional-card', patch: { status: 'done' }, expectedUpdatedAt: 100.25 };
  let request;
  const gateway = createAuthenticatedCoreGateway({ req: { id: 'fictional-transport' },
    sessionMutationAuthorization: original,
    sessionMutationCommitGuard() { if (!sourceCurrent) throw new Error('source revoked'); },
    context: { getGatewayMethodRegistry: () => ({ getHandler: () => async value => {
      request = value;
      assert.equal(value.params, params);
      assert.equal(value.sessionMutationAuthorization.owner, original.owner);
      value.sessionMutationAuthorization.assertCurrent();
      value.respond(true, { card: {} });
    } }) } });
  await gateway.request('workboard.cards.move', params);
  assert.equal(calls, 1);
  sourceCurrent = false;
  assert.throws(() => request.sessionMutationAuthorization.assertCurrent(), /source revoked/);
  sourceCurrent = true; hostCurrent = false;
  assert.throws(() => request.sessionMutationAuthorization.assertCurrent(), /host revoked/);
  assert.equal(original.assertCurrent, originalAssertCurrent);
});

test('nested Workboard write cannot fabricate missing host mutation authority', () => {
  const gateway = createAuthenticatedCoreGateway({ req: {}, sessionMutationCommitGuard() {},
    context: { getGatewayMethodRegistry: () => ({ getHandler: () => async () => {} }) } });
  assert.throws(() => gateway.request('workboard.cards.create', {}), error => error.code === 'unauthenticated');
});

test('enabled bill writes still require an authenticated caller before reaching Workboard', async () => {
  assert.equal(FIRST_LIVE_FEATURES.billActions, true);
  assert.equal(FIRST_LIVE_FEATURES.notifications, false);
  const registered = new Map();
  const api = { registerGatewayMethod: (name, handle) => registered.set(name, handle) };
  const service = new Proxy({}, { get() { assert.fail('Guarded requests must stop before reaching a domain owner'); } });
  registerBridgeMethods(api, service);
  for (const [name, params] of [
    [method('admit'), { schemaVersion: 1, loopId, logicalOperationId, tenantId: 'fixture', boardId: 'default' }],
    [method('handle'), { schemaVersion: 1, loopId, logicalOperationId, expectedUpdatedAt: 100 }]
  ]) {
    let response;
    await registered.get(name)({
      context: { authenticated: true },
      params,
      respond: (...args) => { response = args; }
    });
    assert.equal(response[0], false);
    assert.equal(response[2].code, 'unauthenticated');
  }
});
