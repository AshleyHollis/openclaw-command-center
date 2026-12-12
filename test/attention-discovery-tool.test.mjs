import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { withFixtureGatewayAuthority } from './support/gateway-request-authority.mjs';
import { attentionDiscoveryToolFactory } from '../src/attention/discovery-tool.mjs';
import { previewAttentionPlan } from '../src/attention/plan-preview-tool.mjs';
import { registerBridgeMethods } from '../src/bridge/register.mjs';
import { createMetadataService } from '../src/plugin-service.mjs';
import { sourceError } from '../src/sources/errors.mjs';

const identity = { profileId: 'signed-fixture', sessionKey: 'agent:main:fixture', sessionId: 'fixture-incarnation' };
const context = readCurrentConversationIdentity => ({ runtimeContext: { readCurrentConversationIdentity } });

test('discovery requires the host grant and takes no model-authored scope', async () => {
  const requests = [];
  const create = attentionDiscoveryToolFactory({
    discover(input, runtime) {
      runtime.assertCurrent();
      requests.push({ input, topicSession: runtime.sessionId });
      return { cards: [] };
    }
  });
  assert.equal(create({ requesterProfile: { id: identity.profileId }, ...identity }), null);
  const tool = create(context(() => identity));
  for (const forged of [{ topicId: 'other' }, { profileId: 'other' }, { sessionId: 'other' }, { filters: { topicId: 'other' } }]) {
    await assert.rejects(tool.execute('call', { kind: 'cards', ...forged }), { code: 'invalid-request' });
  }
  assert.deepEqual(requests, []);
  const result = await tool.execute('call', { kind: 'cards', offset: 20, filters: { state: 'confirmed' } });
  assert.deepEqual(result.details, { cards: [] });
  assert.deepEqual(requests, [{ input: { kind: 'cards', offset: 20, limit: 20, filters: { state: 'confirmed' } }, topicSession: identity.sessionId }]);
});

test('discovery discards loaded content if the profile or Session changes', async () => {
  for (const changed of [{ profileId: 'other' }, { sessionId: 'other' }]) {
    let current = identity;
    const create = attentionDiscoveryToolFactory({
      async discover() {
        current = { ...identity, ...changed };
        return { notes: [{ name: 'private fixture' }] };
      }
    });
    await assert.rejects(create(context(() => current)).execute('call', { kind: 'notes' }),
      { code: 'unauthenticated' });
  }
});

test('the activated inventory derives its Topic from SQLite and rejects a Note changed during discovery', async t => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'cc-attention-discovery-'));
  const service = createMetadataService({ runtime: {
    state: { resolveStateDir: () => stateDir },
    agent: { session: { listSessionEntries: async () => assert.fail('Discovery must use the admitted Session, not a service catalog.') } }
  }, pluginConfig: {}, logger: {} });
  t.after(async () => { await service.stop(); await rm(stateDir, { recursive: true, force: true }); });
  await service.start();
  const { metadata } = service.getTopicMaintenanceOwners();
  const draft = { planId: 'fixture-plan', timeZone: 'Australia/Brisbane', steps: [{
    stepId: 'inspect', title: 'Inspect equipment', completionCondition: 'Record the condition.',
    due: { kind: 'none' }, reminder: { kind: 'none' }
  }] };
  const now = Date.parse('2032-02-27T00:00:00Z');
  function createCard(topicId, sessionKey, sessionId, planId = draft.planId) {
    const referenceId = `${sessionId}-session`;
    const isPrimary = !metadata.getTopic(topicId);
    if (isPrimary) metadata.createTopic({ topicId, name: 'Fictional Topic', paraCategory: 'project', lifecycle: 'active' });
    metadata.createSourceReference({ version: 1, referenceId, topicId, sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: sessionKey });
    metadata.setSessionState({ referenceId, sessionId, status: 'open', isPrimary });
    const plan = { ...draft, planId };
    const receipt = metadata.confirmAttentionPlanCards({
      logicalOperationId: `${sessionId}-approval`, draft: plan, previewDigest: previewAttentionPlan(plan, now).previewDigest
    }, { topicId, referenceId, sessionId, principalId: identity.profileId, expectedTopicRevision: 0, assertCurrent() {} }, { clock: () => now });
    return receipt.steps[0].loopId;
  }
  const ownCard = createCard('fixture-topic', identity.sessionKey, identity.sessionId);
  createCard('other-topic', 'agent:main:other', 'other-incarnation');
  const otherSession = { profileId: 'another-signed-fixture', sessionKey: 'agent:main:same-topic-other', sessionId: 'same-topic-other-incarnation' };
  const otherCard = createCard('fixture-topic', otherSession.sessionKey, otherSession.sessionId, 'another-fictional-plan');
  const create = attentionDiscoveryToolFactory({ discover: (input, authority) => service.attentionDiscover(input, authority) });
  const result = await create(context(() => identity)).execute('call', { kind: 'cards' });
  assert.equal(result.details.topic.topicId, 'fixture-topic');
  assert.deepEqual(result.details.cards.map(({ loopId, plan }) => ({ loopId, plan })), [
    { loopId: ownCard, plan: { planId: draft.planId, stepId: draft.steps[0].stepId } }
  ]);
  const otherResult = await create(context(() => otherSession)).execute('call', { kind: 'cards' });
  assert.deepEqual(otherResult.details.cards.map(card => card.loopId), [otherCard]);
  const tool = create(context(() => identity));
  assert.deepEqual((await tool.execute('call', { kind: 'topics' })).details,
    { schemaVersion: 1, topics: [result.details.topic], nextOffset: null });
  assert.deepEqual((await tool.execute('call', { kind: 'plans', planId: draft.planId })).details.plans,
    [{ planId: draft.planId, cardCount: 1, unfinishedCount: 1 }]);
  assert.deepEqual((await tool.execute('call', { kind: 'plans', planId: 'another-fictional-plan' })).details.plans, []);
  assert.deepEqual((await tool.execute('call', { kind: 'plans', offset: 1 })).details.plans, []);
  await assert.rejects(tool.execute('call', { kind: 'plans', topicId: 'other-topic' }), { code: 'invalid-request' });
  assert.equal(metadata.listOpenLoops().length, 3);
  const stale = create(context(() => ({ ...identity, sessionId: 'other-incarnation' })));
  await assert.rejects(stale.execute('call', { kind: 'cards' }), { code: 'unavailable' });

  const handlers = new Map();
  registerBridgeMethods({ registerGatewayMethod: (method, handler) => handlers.set(method, handler) }, service);
  const client = { authenticatedUserProfile: { profileId: otherSession.profileId }, connId: 'fictional-guest-connection',
    connect: { role: 'operator', scopes: ['operator.read', 'operator.write'] } };
  let allowManagement = false;
  const gatewayContext = { authenticated: true, getClientConnIds: predicate => new Set(predicate(client) ? [client.connId] : []),
    getGatewayMethodRegistry: () => ({ getHandler(method) {
      assert.equal(method, 'sessions.describe');
      return ({ client: caller, params, respond }) => {
        assert.equal(caller, client);
        assert.equal(params.key, identity.sessionKey);
        respond(true, { session: { key: identity.sessionKey, sessionId: identity.sessionId, sendDisabledReason: 'Fictional send policy denial' } });
      };
    } }) };
  const oldCard = metadata.getOpenLoop(ownCard);
  const organize = handlers.get('command-center.v1.open-loops.organize');
  const request = { schemaVersion: 1, loopId: ownCard, expectedRevision: oldCard.revision,
    action: 'set-priority', importance: 'high', logicalOperationId: '806bc288-419b-4a13-9f42-85a49e098281' };
  const invoke = async () => {
    let response;
    await withFixtureGatewayAuthority(() => organize({ client, context: gatewayContext, params: request,
      respond: (ok, result, error) => { response = { ok, result, error }; } }), { client, authority: {
      scopes: client.connect.scopes, requiresSessionReadTarget: false, assertCurrent() {},
      async withSessionManagement(target, use) {
        assert.deepEqual(target, { sessionKey: identity.sessionKey, sessionId: identity.sessionId });
        const assertCurrent = () => {
          if (!allowManagement) throw sourceError('unauthenticated', 'Fictional Conversation management grant denied.');
        };
        assertCurrent();
        return use(assertCurrent);
      }
    } });
    return response;
  };
  const denied = await invoke();
  assert.equal(denied.error?.code, 'unauthenticated');
  assert.deepEqual(metadata.getOpenLoop(ownCard), oldCard);
  allowManagement = true;
  assert.equal((await invoke()).ok, true);
  assert.equal(metadata.getOpenLoop(ownCard).attention.importance, 'high');

  const source = { version: 1, referenceId: 'fixture-note', topicId: 'fixture-topic',
    sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: 'fixture-note-locator' };
  metadata.createSourceReference(source);
  const sourceService = service.sourceService;
  sourceService.notesBrowse = async () => ({
    notes: [{ sourceReference: source, revision: 'read-revision', path: 'Fixture Note.md' }], nextOffset: null
  });
  const notePage = await tool.execute('call', { kind: 'notes' });
  assert.deepEqual(notePage.details.notes, [{ referenceId: source.referenceId, observedRevision: 'read-revision', name: 'Fixture Note.md' }]);

  const resolveBinding = sourceService.resolveAdmittedSessionTopic.bind(sourceService);
  let bindings = 0;
  sourceService.resolveAdmittedSessionTopic = input => {
    if (++bindings === 2) metadata.observeSourceReference({ referenceId: source.referenceId, observedRevision: 'later-revision' });
    return resolveBinding(input);
  };
  await assert.rejects(tool.execute('call', { kind: 'notes' }), { code: 'conflict' });
});
