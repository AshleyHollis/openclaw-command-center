import assert from 'node:assert/strict';
import test from 'node:test';
import plugin from '../src/plugin.mjs';
import { FIRST_LIVE_COMMANDS, FIRST_LIVE_FEATURES } from '../src/release-scope.mjs';
import { READ_METHODS, WRITE_METHODS } from '../src/bridge/contracts.mjs';
import { fixtureGatewayApi, registerBridgeMethods } from './support/gateway-request-authority.mjs';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

async function http(h, routePath, body) {
  const route = h.routes.find(value => value.path === routePath);
  assert.ok(route, routePath);
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  req.method = 'POST'; req.url = routePath; req.headers = { 'content-type': 'application/json' };
  let payload;
  const res = { setHeader() {}, end(value) { payload = JSON.parse(value); } };
  await route.handler(req, res);
  return { status: res.statusCode, ...payload };
}

function host({ flatAgentEvents = false, nativeWorkflow = false } = {}) {
  const routes = []; const methods = new Map(); const services = []; const tools = []; const toolFactories = new Map(); const agentEventSubscriptions = [];
  const api = {
    pluginConfig: {},
    get notifications() { throw new Error('Optional notifications must not be acquired.'); },
    registerHttpRoute: value => routes.push(value),
    registerGatewayMethod: (name, handler) => methods.set(name, handler),
    registerService: value => services.push(value),
    registerTool: (factory, declaration) => { tools.push(declaration.name); toolFactories.set(declaration.name, factory); },
    ...(nativeWorkflow ? {
      session: {
        workflow: {
          scheduleSessionTurn: async () => ({ id: 'fictional-native-job' }),
          unscheduleSessionTurnsByTag: async () => ({ removed: 0, failed: 0 })
        }
      }
    } : {}),
    ...(flatAgentEvents
      ? { registerAgentEventSubscription: value => agentEventSubscriptions.push(value) }
      : { agent: { events: { registerAgentEventSubscription: value => agentEventSubscriptions.push(value) } } })
  };
  return { api: fixtureGatewayApi(api), routes, methods, services, tools, toolFactories, agentEventSubscriptions };
}

test('native plan registration uses V2 but cannot mint a canonical operator binding', async () => {
  const h = host(); plugin.register(h.api);
  const factory = h.toolFactories.get('command_center_plan_intake_source');
  assert.equal(factory.contextVersion, 2);
  const tool = factory.create({ sessionKey: 'fictional', sessionId: 'fictional', senderIsOwner: true, requesterSenderId: 'fictional-client', assertInvocationCurrent() {} });
  await assert.rejects(() => tool.execute('fictional', { sourceKind: 'chat', chatCommand: 'load', planId: 'fictional-plan' }), error => error.code === 'unauthenticated' && /canonical operator profile/u.test(error.message));
});

test('first-live registration needs no notification authority and preserves core native entry points', () => {
  const h = host();
  plugin.register(h.api);
  assert.equal(h.services.length, 1);
  for (const method of ['topics.list', 'topics.get', 'notes.browse', 'notes.read', 'sessions.browse', 'sessions.navigate', 'sessions.create', 'sessions.resolve-native', 'histories.list', 'histories.read', 'histories.attachment-read', 'reminders.list', 'reminders.create', 'reminders.snooze', 'reminders.complete', 'schedules.list', 'schedules.get', 'schedules.create', 'schedules.update', 'schedules.set-enabled', 'schedules.run', 'attention.list', 'attention.get', 'attention.act', 'activity.list', 'activity.get', 'dashboard.get']) {
    assert.ok(h.methods.has(`command-center.v1.${method}`), method);
  }
  assert.ok(h.routes.some(route => route.path === '/plugins/command-center/api/topic/actions' && route.auth === 'gateway'));
  assert.ok(!h.tools.includes('command_center_topic_analysis'));
});

test('registered commands outside the build-owned admission set are refused before a service or optional binding is acquired', async () => {
  const h = host(); plugin.register(h.api);
  const retained = new Set(FIRST_LIVE_COMMANDS.bridge);
  if (FIRST_LIVE_FEATURES.noteProposals) for (const action of ['prepare', 'context', 'publish', 'inspect', 'discard']) retained.add(`command-center.v1.notes.proposals.${action}`);
  if (FIRST_LIVE_FEATURES.acceptedChatCapture) {
    for (const action of ['accept', 'load', 'replay']) retained.add(`command-center.v1.chat-capture.${action}`);
  }
  for (const method of [...READ_METHODS, ...WRITE_METHODS].filter(name => !retained.has(name))) {
    let response;
    await h.methods.get(method)({ req: { id: 'fixture-request' }, params: {}, context: { authenticated: true },
      respond: (ok, result, error) => { response = { ok, result, error }; } });
    assert.equal(response.ok, false, method);
    assert.equal(response.error.code, 'feature-unavailable', method);
    assert.equal(response.error.details.retryable, false, method);
  }
});

test('first live retains only the authenticated, conditional Note Folder recovery command', async () => {
  const methods = new Map(); const calls = [];
  registerBridgeMethods({ registerGatewayMethod: (name, handler) => methods.set(name, handler) }, {
    topics: { recoveryVerify: async input => { calls.push(input); return { status: 'replaced', recovery: { state: 'replaced' } }; } }
  });
  const params = { schemaVersion: 1, topicId: randomUUID(), referenceId: 'note-folder:fictional', replacementLocator: '/fictional/vault/Cooking', expectedRevision: 0, expectedSourceRevision: 'note-folder:1:fictional', logicalOperationId: randomUUID() };
  let response;
  await methods.get('command-center.v1.topics.recovery.verify')({ req: { id: 'fixture-recovery' }, params, context: { authenticated: true }, respond: (ok, result, error) => { response = { ok, result, error }; } });
  assert.equal(response.ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { ...params, requestId: 'fixture-recovery' });
  let blocked;
  await methods.get('command-center.v1.topics.recovery.replace')({ req: { id: 'fixture-recovery-replace' }, params: {}, context: { authenticated: true }, respond: (ok, result, error) => { blocked = { ok, result, error }; } });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'feature-unavailable');
});

test('first-live opens native-backed Reminder, Schedule, and exact Attention commands', async () => {
  const methods = new Map();
  const calls = [];
  const nativeCron = Object.freeze([{ id: 'fictional-native-cron', enabled: true, schedule: Object.freeze({ kind: 'every', everyMs: 60_000 }) }]);
  const before = JSON.stringify(nativeCron);
  const owner = {
    remindersList: async input => { calls.push(['reminders.list', input]); return []; },
    schedulesList: async input => { calls.push(['schedules.list', input]); return []; },
    attentionAct: async (input, runtime) => {
      calls.push(['attention.act', input, runtime]);
      return { schemaVersion: 1, status: 'applied' };
    }
  };
  registerBridgeMethods({ registerGatewayMethod: (name, handler) => methods.set(name, handler) }, owner);
  for (const method of ['command-center.v1.reminders.list', 'command-center.v1.schedules.list']) {
    let response;
    await methods.get(method)({ req: { id: 'fictional-native-scheduler-read' }, params: { schemaVersion: 1, topicId: 'fictional-topic' }, context: { authenticated: true }, respond: (ok, result, error) => { response = { ok, result, error }; } });
    assert.equal(response.ok, true, method);
  }
  assert.deepEqual(calls.map(([method]) => method), ['reminders.list', 'schedules.list']);
  const logicalOperationId = randomUUID();
  const params = { schemaVersion: 1, topicId: 'fictional-topic', sourceReferenceId: 'fictional-source', episodeId: 'fictional-episode', expectedEpisodeRevision: 1, expectedSourceRevision: 'revision-1', actionId: 'monitor.retry', input: {}, logicalOperationId };
  let attention;
  await methods.get('command-center.v1.attention.act')({ req: { id: logicalOperationId }, params, client: { authenticatedUserProfile: { profileId: 'fictional-operator' } }, context: { authenticated: true }, respond: (ok, result, error) => { attention = { ok, result, error }; } });
  assert.equal(attention.ok, true);
  assert.equal(calls.at(-1)[0], 'attention.act');
  assert.equal(calls.at(-1)[1].authenticatedOperatorId, 'fictional-operator');
  assert.equal(JSON.stringify(nativeCron), before);
});

test('Dashboard transport identity stays outside the closed read projection', async () => {
  const methods = new Map();
  let dashboardInput;
  registerBridgeMethods({ registerGatewayMethod: (name, handler) => methods.set(name, handler) }, {
    dashboardGet: async (input) => {
      dashboardInput = { ...input };
      delete dashboardInput.requestId;
      return { schemaVersion: 1, serverTime: '2026-09-18T19:00:00.000Z', attention: [], attentionBadgeCount: 0, inProgress: [], comingUp: [], topics: [], activity: { schemaVersion: 1, records: [], nextOffset: null, hasMore: false }, activityOffset: 0, activityLimit: 50 };
    }
  });
  let response;
  const client = { connId: 'fictional-dashboard-connection', authenticatedOperatorId: 'fictional-dashboard-operator', connect: { role: 'operator', scopes: ['operator.read'] } };
  const context = { authenticated: true, getClientConnIds: predicate => new Set(predicate(client) ? [client.connId] : []) };
  await methods.get('command-center.v1.dashboard.get')({ req: { id: 'fictional-dashboard-transport' }, params: { schemaVersion: 1, activityOffset: 0, activityLimit: 50 }, client, context, respond: (ok, result, error) => { response = { ok, result, error }; } });
  assert.equal(response.ok, true, JSON.stringify(response));
  assert.deepEqual(dashboardInput, { schemaVersion: 1, activityOffset: 0, activityLimit: 50 });
  assert.equal(response.result.requestId, 'fictional-dashboard-transport');
});

test('Reminder and Attention mutations return their native result without acquiring deferred notification authority', async () => {
  const methods = new Map();
  let notificationAcquisitions = 0;
  const owner = {
    remindersSnooze: async input => ({ schemaVersion: 1, status: 'applied', logicalOperationId: input.logicalOperationId, value: { job: { id: 'fictional-job', enabled: true, configRevision: 'revision-2' } } }),
    remindersComplete: async input => ({ schemaVersion: 1, status: 'applied', logicalOperationId: input.logicalOperationId, value: { job: { id: 'fictional-job', enabled: false, configRevision: 'revision-3' } } }),
    attentionAct: async input => ({ schemaVersion: 1, status: 'applied', logicalOperationId: input.logicalOperationId, episode: { episodeId: input.episodeId, state: 'Resolved' } }),
    notificationReconcile() { notificationAcquisitions += 1; throw new Error('Deferred notification owner was acquired.'); }
  };
  registerBridgeMethods({ registerGatewayMethod: (name, handler) => methods.set(name, handler) }, owner);
  const common = { schemaVersion: 1, topicId: 'fictional-topic', referenceId: 'fictional-reference', scheduleReferenceId: 'fictional-job', expectedConfigRevision: 'revision-1' };
  for (const [method, params] of [
    ['command-center.v1.reminders.snooze', { ...common, patch: { schedule: { kind: 'at', at: '2035-09-20T04:30:00.000Z' } }, logicalOperationId: randomUUID() }],
    ['command-center.v1.reminders.complete', { ...common, logicalOperationId: randomUUID() }]
  ]) {
    let response;
    await methods.get(method)({ req: { id: randomUUID() }, params, context: { authenticated: true }, respond: (ok, result, error) => { response = { ok, result, error }; } });
    assert.equal(response.ok, true, method);
  }
  const attentionParams = { schemaVersion: 1, topicId: 'fictional-topic', sourceReferenceId: 'fictional-reference', sourceCapabilityId: 'reminders', stableSubjectId: 'fictional-job', episodeId: 'fictional-episode', expectedEpisodeRevision: 1, expectedSourceRevision: 'revision-1', actionId: 'reminder.complete', input: { expectedConfigRevision: 'revision-1' }, logicalOperationId: randomUUID() };
  let attentionResponse;
  await methods.get('command-center.v1.attention.act')({ req: { id: randomUUID() }, params: attentionParams, client: { authenticatedUserProfile: { profileId: 'fictional-operator' } }, context: { authenticated: true }, respond: (ok, result, error) => { attentionResponse = { ok, result, error }; } });
  assert.equal(attentionResponse.ok, true, JSON.stringify(attentionResponse));
  assert.equal(notificationAcquisitions, 0);
});

test('first-live admission names the exact source-backed Attention surface', () => {
  const admitted = FIRST_LIVE_COMMANDS.bridge.filter(method => method.startsWith('command-center.v1.open-loops.'));
  assert.deepEqual(admitted, [
    'command-center.v1.open-loops.list',
    'command-center.v1.open-loops.get',
    'command-center.v1.open-loops.capture',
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
    'command-center.v1.open-loops.renovation-fulfilment',
    'command-center.v1.open-loops.renovation-stage',
    'command-center.v1.open-loops.renovation-stage-prerequisites',
    'command-center.v1.open-loops.renovation-decision-conflict',
    'command-center.v1.open-loops.renovation-decision-revise'
  ]);
  assert.equal(FIRST_LIVE_FEATURES.notifications, false);
  assert.equal(FIRST_LIVE_FEATURES.analysisAutomation, false);
  assert.equal(FIRST_LIVE_FEATURES.noteMaintenance, false);
});

test('deferred HTTP actions are non-retryable and cannot reach services before startup', async () => {
  const h = host(); plugin.register(h.api);
  for (const route of ['dashboard/actions', 'topics/actions', 'search/rebuild', 'topic-analysis', 'topic-analysis/actions']) {
    const result = await http(h, `/plugins/command-center/api/${route}`, {});
    assert.equal(result.code, 'feature-unavailable', route);
    assert.equal(result.retryable, false, route);
  }
  for (const action of ['notes.edit', 'notes.create', 'notes.move', 'notes.rename', 'notes.edit.reconcile', 'notes.create.reconcile', 'conversations.close', 'conversations.reopen', 'chat.send']) {
    const result = await http(h, '/plugins/command-center/api/topic/actions', { schemaVersion: 1, action, topicId: randomUUID(), logicalOperationId: randomUUID() });
    assert.equal(result.code, 'feature-unavailable', action);
    assert.equal(result.retryable, false, action);
    assert.doesNotMatch(result.message, /unknown|could not be confirmed/u);
  }
});

test('the milestone manifest admits scoped capture and capacity review while keeping filing/maintenance triggers unavailable', async () => {
  const manifest = JSON.parse(await readFile(new URL('../openclaw.plugin.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.contracts.tools, ['command_center_recall_topic_notes', 'command_center_capture_commitment', 'command_center_preview_attention_plan', 'command_center_discover_attention', 'command_center_open_capacity_review', 'command_center_resolve_source_topic', 'command_center_save_source_note', 'command_center_capture_source_commitment', 'command_center_plan_intake_source', 'command_center_get_intake_source_account', 'command_center_get_pending_clarification', 'command_center_interpret_clarification', 'command_center_record_intake_outcome', 'command_center_record_intake_receipt', 'command_center_publish_briefing', 'command_center_prepare_retailer_refresh', 'command_center_check_insurance_evidence']);
  assert.deepEqual(manifest.contracts.workspaceSessionTurnScheduling, []);
  const h = host(); plugin.register(h.api);
  assert.deepEqual(h.tools, ['command_center_recall_topic_notes', 'command_center_capture_commitment', 'command_center_preview_attention_plan', 'command_center_discover_attention', 'command_center_open_capacity_review', 'command_center_resolve_source_topic', 'command_center_save_source_note', 'command_center_capture_source_commitment', 'command_center_plan_intake_source', 'command_center_get_intake_source_account', 'command_center_get_pending_clarification', 'command_center_interpret_clarification', 'command_center_record_intake_outcome', 'command_center_record_intake_receipt', 'command_center_publish_briefing', 'command_center_prepare_retailer_refresh', 'command_center_check_insurance_evidence']);
  assert.equal(h.agentEventSubscriptions.length, 0);
  for (const suffix of ['', '/app.js', '/styles.css', '/markdown.js']) {
    const route = h.routes.find(value => value.path === `/plugins/command-center${suffix}`);
    assert.ok(route);
    let payload;
    const res = { setHeader() {}, end(value) { payload = JSON.parse(value); } };
    await route.handler({ method: 'GET', url: route.path }, res);
    assert.equal(payload.code, 'feature-unavailable');
    assert.equal(res.statusCode, 501);
  }
});

test('installed plugin forwards the admitted capacity organization owner', async () => {
  const source = await readFile(new URL('../src/plugin.mjs', import.meta.url), 'utf8');
  assert.match(source, /property === 'openLoopsOrganize'.*service\.openLoopsOrganize/u);
});

test('the reader MVP leaves the flat host maintenance subscription unavailable', () => {
  const h = host({ flatAgentEvents: true });
  plugin.register(h.api);
  assert.equal(h.agentEventSubscriptions.length, 0);
});

test('host workflow primitives admit capture and configured review without activating maintenance or analysis automation', () => {
  const h = host({ nativeWorkflow: true });
  plugin.register(h.api);
  assert.equal(FIRST_LIVE_FEATURES.noteMaintenance, false);
  assert.equal(FIRST_LIVE_FEATURES.analysisAutomation, false);
  assert.deepEqual(h.tools, ['command_center_recall_topic_notes', 'command_center_capture_commitment', 'command_center_preview_attention_plan', 'command_center_discover_attention', 'command_center_open_capacity_review', 'command_center_resolve_source_topic', 'command_center_save_source_note', 'command_center_capture_source_commitment', 'command_center_plan_intake_source', 'command_center_get_intake_source_account', 'command_center_get_pending_clarification', 'command_center_interpret_clarification', 'command_center_record_intake_outcome', 'command_center_record_intake_receipt', 'command_center_publish_briefing', 'command_center_prepare_retailer_refresh', 'command_center_check_insurance_evidence']);
  assert.equal(h.agentEventSubscriptions.length, 0);
});

test('first-live bootstrap status preserves failures without advertising a disabled recovery command', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'first-live-status-'));
  const h = host();
  h.api.runtime = { state: { resolveStateDir: () => stateDir } };
  h.api.logger = {};
  h.api.pluginConfig = { legacyDiscordMigration: { schemaVersion: 1, exportPath: path.join(stateDir, 'missing-fictional-export.json'), channels: [{ channelId: 'fictional-channel', topicId: randomUUID(), paraCategory: 'project', noteFolderPath: path.join(stateDir, 'fictional-notes') }] } };
  plugin.register(h.api);
  const read = async method => {
    let response;
    await h.methods.get(method)({ req: { id: 'fictional-status' }, params: { schemaVersion: 1 }, context: { authenticated: true }, respond: (ok, value, error) => { response = { ok, value, error }; } });
    return response;
  };
  try {
    const waiting = await read('command-center.v1.migration.status');
    assert.equal(waiting.ok, false);
    assert.equal(waiting.error.code, 'source-not-ready');
    assert.equal(waiting.error.message, 'Command Center source service is not ready.');
    await h.services[0].start();
    for (const method of ['command-center.v1.migration.status', 'command-center.v1.migration.review-failures']) {
      const response = await read(method);
      assert.equal(response.ok, true, JSON.stringify(response.error));
      const result = response.value.result;
      assert.equal(result.phase, 'review');
      assert.equal(result.complete, false);
      assert.ok(result.failures.length > 0);
      assert.deepEqual(result.actions, [{ id: 'review-failures', method: 'command-center.v1.migration.review-failures', scope: 'operator.read' }]);
    }
    // The release projection must not alter the reusable migration owner.
    const unprojected = await h.services[0].sourceService.migrationStatus();
    assert.ok(unprojected.actions.some(action => action.method === 'command-center.v1.migration.resume'));
  } finally { await h.services[0].stop(); await rm(stateDir, { recursive: true, force: true }); }
});

test('first-live Conversation creation cannot adopt a caller-supplied legacy Session result', async () => {
  const h = host(); plugin.register(h.api);
  const logicalOperationId = randomUUID();
  const result = await http(h, '/plugins/command-center/api/topic/actions', {
    schemaVersion: 1, action: 'conversations.create', topicId: randomUUID(), logicalOperationId, expectedRevision: 0, label: 'Fictional Conversation',
    authoritativeSession: { key: `agent:main:dashboard:bridge-fictional-${logicalOperationId}`, sessionId: 'fictional-session', revision: '1', idempotencyKey: logicalOperationId, label: 'Fictional Conversation' }
  });
  assert.equal(result.code, 'invalid-request');
  assert.equal(result.message, 'The Topic Page action was not applied.');
});

test('registered Conversation creation requires live native request authority before acquiring its owner', async () => {
  const h = host(); plugin.register(h.api);
  const result = await http(h, '/plugins/command-center/api/topic/actions', {
    schemaVersion: 1, action: 'conversations.create', topicId: randomUUID(), logicalOperationId: randomUUID(),
    expectedRevision: 0, label: 'Fictional Conversation'
  });
  assert.equal(result.code, 'unauthenticated');
});

test('a current connection ID cannot substitute for durable Conversation operator identity', async () => {
  const methods = new Map();
  let ownerAcquisitions = 0;
  const service = new Proxy({}, { get() { ownerAcquisitions += 1; throw new Error('Connection-only authority reached the Conversation owner.'); } });
  registerBridgeMethods({ registerGatewayMethod: (name, handler) => methods.set(name, handler) }, service);
  const client = { connId: 'fictional-current-connection', connect: { role: 'operator', scopes: ['operator.read', 'operator.write'] } };
  let response;
  await methods.get('command-center.v1.sessions.create')({
    req: { id: 'fictional-connection-only' },
    params: { schemaVersion: 1, topicId: randomUUID(), logicalOperationId: randomUUID(), expectedRevision: 1, label: 'Must not create', isPrimary: false },
    client,
    context: { authenticated: true, getClientConnIds: predicate => new Set(predicate(client) ? [client.connId] : []) },
    respond: (ok, result, error) => { response = { ok, result, error }; }
  });
  assert.equal(response.ok, false);
  assert.equal(response.error.code, 'unauthenticated');
  assert.equal(ownerAcquisitions, 0);
});
