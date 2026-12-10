import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { retailerActivationIntent } from '../src/metadata/savings-watch.mjs';
import { savedSavingsReviewDue } from '../src/native-ui/savings-comparison.mjs';
import { assertRunnableRetailerJob, enableRetailerSchedule, readStagedRetailerSchedule, registerRetailerActivationGate, retailerScheduleDeclaration, submitRetailerSchedule } from '../src/open-loops/retailer-activation.mjs';
import { createMutationCoordinator } from '../src/sources/mutation-coordinator.mjs';

const assertCurrent = () => {};
const source = { recordId: 'fictional-savings-source', sha256: 'a'.repeat(64), agent: 'fictional-agent', vault: 'fictional-vault' };

test('commits private watch and cadence settings atomically and retains exact retries after reopening SQLite', async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'life-savings-watch-'));
  const open = () => openCommandCenterMetadataService({ stateDir });
  let store = open();
  try {
    const topic = store.createTopic({ topicId: 'fictional-finances', paraCategory: 'area', lifecycle: 'active' });
    const owner = { topicId: topic.topicId, principalId: 'fictional-operator' };
    const read = () => store.getSavingsWatch(owner, assertCurrent);
    const command = (expectedRevision, input) => ({
      ...owner, expectedRevision, expectedTopicRevision: topic.revision, logicalOperationId: randomUUID(), input
    });
    const watch = command(0, { action: 'watch', source });
    let checks = 0;
    assert.throws(() => store.saveSavingsWatch(watch, () => {
      if (++checks === 2) throw new Error('Fixture authority revoked');
    }), /revoked/);
    assert.deepEqual(read(), { revision: 0, sources: [], cadence: null });
    assert.equal(store.getOperation(watch.logicalOperationId), null);
    const receipt = store.saveSavingsWatch(watch, assertCurrent);
    assert.equal(receipt.revision, 1);
    assert.equal(store.getSavingsWatch({ ...owner, principalId: 'fictional-other' }, assertCurrent).sources.length, 0);
    assert.doesNotMatch(JSON.stringify(store.listOperations()), /fictional-savings-source/);
    const cadence = { action: 'cadence', anchorOn: '2028-02-29', everyDays: 14 };
    assert.throws(() => store.saveSavingsWatch(command(0, cadence), assertCurrent), { code: 'conflict' });
    assert.throws(() => store.saveSavingsWatch({ ...command(1, cadence), expectedTopicRevision: topic.revision + 1 }, assertCurrent), { code: 'conflict' });
    assert.throws(() => store.saveSavingsWatch(command(1, { ...cadence, everyDays: 366 }), assertCurrent), { code: 'invalid-request' });
    assert.equal(store.saveSavingsWatch(command(1, cadence), assertCurrent).revision, 2);
    assert.equal(savedSavingsReviewDue(read().cadence), '2028-02-29');
    store.close();
    store = open();
    assert.deepEqual(store.saveSavingsWatch(watch, assertCurrent), receipt);
    assert.throws(() => store.saveSavingsWatch({ ...watch, input: { action: 'unwatch', source } }, assertCurrent), { code: 'conflict' });
    assert.throws(() => store.saveSavingsWatch(command(2, { action: 'reviewed', reviewedOn: '2028-02-28' }), assertCurrent), { code: 'not-applied' });
    assert.equal(store.saveSavingsWatch(command(2, { action: 'reviewed', reviewedOn: '2028-02-29' }), assertCurrent).revision, 3);
    assert.equal(savedSavingsReviewDue(read().cadence), '2028-03-14');
    const projection = { topicIds: [topic.topicId, 'fictional-missing-topic'], principalId: owner.principalId };
    assert.deepEqual(store.listSavingsReviewDates(projection, assertCurrent), [{ topicId: topic.topicId, dueOn: '2028-03-14' }]);
    assert.deepEqual(store.listSavingsReviewDates({ ...projection, principalId: 'fictional-other' }, assertCurrent), []);
    assert.deepEqual(read().sources, [source]);
    assert.throws(() => store.saveSavingsWatch(command(3, { action: 'unwatch', source: { ...source, sha256: 'b'.repeat(64) } }), assertCurrent),
      { code: 'not-applied' });
    for (let index = 1; index <= 5; index += 1) {
      store.saveSavingsWatch(command(2 + index, { action: 'watch', source: { ...source, recordId: `fictional-savings-${index}` } }), assertCurrent);
    }
    assert.throws(() => store.saveSavingsWatch(command(8, { action: 'watch', source: { ...source, recordId: 'fictional-extra-source' } }), assertCurrent),
      { code: 'not-applied' });
    store.saveSavingsWatch(command(8, { action: 'pause' }), assertCurrent);
    assert.equal(read().cadence, null);
    assert.deepEqual(store.listSavingsReviewDates(projection, assertCurrent), []);
    assert.equal(read().sources.length, 6);
    store.saveSavingsWatch(command(9, { action: 'unwatch', source }), assertCurrent);
    assert.equal(read().sources.length, 5);
    const previousSource = read().sources[0];
    const replacement = { ...previousSource, sha256: 'c'.repeat(64) };
    assert.throws(() => store.saveSavingsWatch(command(10, { action: 'replace', previousSource, source: { ...replacement, vault: 'another-vault' } }), assertCurrent),
      { code: 'invalid-request' });
    const replace = command(10, { action: 'replace', previousSource, source: replacement });
    const replaced = store.saveSavingsWatch(replace, assertCurrent);
    store.close();
    store = open();
    assert.deepEqual(store.saveSavingsWatch(replace, assertCurrent), replaced);
    assert.equal(read().sources.length, 5);
    assert.deepEqual(read().sources[0], replacement);
    assert.throws(() => store.saveSavingsWatch(command(11, { action: 'replace', previousSource, source: { ...replacement, sha256: 'd'.repeat(64) } }), assertCurrent),
      { code: 'conflict' });
  } finally {
    store.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('retailer collection preferences follow only the exact watched source and survive restart', async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'life-collection-settings-'));
  const open = () => openCommandCenterMetadataService({ stateDir });
  let store = open();
  try {
    const topic = store.createTopic({ topicId: 'fictional-shopping', paraCategory: 'area', lifecycle: 'active' });
    const owner = { topicId: topic.topicId, principalId: 'fictional-operator' };
    const read = (scope = owner) => store.getSavingsWatch(scope, assertCurrent);
    const command = (revision, input) => ({ ...owner, expectedTopicRevision: topic.revision, expectedRevision: revision,
      logicalOperationId: randomUUID(), input });
    const verify = async () => {};
    const save = (revision, input) => store.saveSavingsWatch(command(revision, input), assertCurrent, verify);
    const collection = { productId: 'fictional-soda', unit: 'ml', size: 250, count: 4,
      listingUrl: 'https://grocer.example.test/products/fictional-soda', area: 'Fictional North', store: 'Fictional shop',
      channel: 'pickup', localTime: '08:15', timeZone: 'Australia/Brisbane', nodeId: 'fictional-edge-node' };
    const collect = { action: 'collect-daily', source, collection };
    assert.throws(() => save(0, collect), { code: 'conflict' });
    save(0, { action: 'watch', source });
    assert.throws(() => save(1, { ...collect, collection: { ...collection, listingUrl: 'http://grocer.example.test/example' } }), { code: 'invalid-request' });
    assert.throws(() => save(1, { ...collect, collection: { ...collection, localTime: '24:00' } }), { code: 'invalid-request' });
    assert.throws(() => save(1, { ...collect, collection: { ...collection, nodeId: ' untrimmed node ' } }), { code: 'invalid-request' });
    const saveSettings = command(1, collect);
    let checks = 0;
    await assert.rejects(store.saveSavingsWatch(saveSettings, () => {
      if (++checks === 2) throw new Error('Fixture authority revoked');
    }, verify), /authority revoked/);
    assert.equal(read().retailerCollection, undefined);
    assert.equal(store.getOperation(saveSettings.logicalOperationId), null);
    const receipt = await store.saveSavingsWatch(saveSettings, assertCurrent, verify);
    const nextVersion = { ...source, sha256: 'b'.repeat(64) };
    const replacement = command(2, { action: 'replace', source: nextVersion, previousSource: source });
    assert.throws(() => store.saveSavingsWatch(replacement, assertCurrent), { code: 'capability-unavailable' });
    assert.deepEqual(read().retailerCollection, { ...collection, source });
    assert.equal(store.getOperation(replacement.logicalOperationId), null);
    let replacementAuthorized = true;
    await assert.rejects(store.saveSavingsWatch(replacement, () => {
      if (!replacementAuthorized) throw new Error('Fixture replacement authority revoked');
    }, async () => { replacementAuthorized = false; }), /authority revoked/);
    assert.deepEqual(read().sources, [source]);
    assert.equal(store.getOperation(replacement.logicalOperationId), null);
    const replaceReceipt = await store.saveSavingsWatch(replacement, assertCurrent, async check => {
      assert.deepEqual(check, { action: 'replace', source: nextVersion, collection: { ...collection, source } });
    });
    store.close();
    store = open();
    assert.deepEqual(store.saveSavingsWatch(replacement, assertCurrent), replaceReceipt);
    assert.deepEqual(store.saveSavingsWatch(saveSettings, assertCurrent), receipt);
    assert.throws(() => store.saveSavingsWatch({ ...saveSettings, input: { ...collect, collection: { ...collection, localTime: '09:00' } } }, assertCurrent), { code: 'conflict' });
    assert.deepEqual(read().retailerCollection, { ...collection, source: nextVersion });
    assert.equal(read({ ...owner, principalId: 'fictional-other' }).retailerCollection, undefined);
    assert.throws(() => save(3, collect), { code: 'conflict' });
    save(3, { action: 'cadence', anchorOn: '2028-01-01', everyDays: 14 });
    save(4, { action: 'remove-collection' });
    assert.equal(read().retailerCollection, undefined);
    assert.deepEqual(read().sources, [nextVersion]);
    assert.equal(read().cadence.everyDays, 14);
    const changed = store.saveSavingsWatch(command(5, { ...collect, source: nextVersion }), assertCurrent, async () => {
      save(5, { action: 'cadence', anchorOn: '2028-01-01', everyDays: 30 });
    });
    await assert.rejects(changed, { code: 'conflict' });
    assert.equal(read().retailerCollection, undefined);
    await save(6, { ...collect, source: nextVersion });
    save(7, { action: 'unwatch', source: nextVersion });
    assert.equal(read().retailerCollection, undefined);
  } finally {
    store.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('retailer activation approval survives restart and stays bound to the reviewed watch and native turn', async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'fictional-retailer-activation-'));
  const open = () => openCommandCenterMetadataService({ stateDir, capabilities: { sessions: true } });
  let store = open();
  try {
    const topicId = 'fictional-activation-topic';
    const principalId = 'fictional-operator';
    const parent = { referenceId: 'fictional-activation-parent', sessionId: 'fictional-native-incarnation',
      sessionKey: `agent:${source.agent}:dashboard:fictional-activation`, lifecycleRevision: 'fictional-lifecycle' };
    store.createTopic({ topicId, name: 'Fictional shopping', paraCategory: 'area', lifecycle: 'active' });
    store.createSessionBinding({ reference: { version: 1, referenceId: parent.referenceId, topicId,
      sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: parent.sessionKey },
      state: { referenceId: parent.referenceId, sessionId: parent.sessionId, isPrimary: true, status: 'open' } });
    const expectedTopicRevision = store.getTopic(topicId).revision;
    const save = (expectedRevision, input) => store.saveSavingsWatch({ principalId, topicId,
      expectedRevision, expectedTopicRevision, logicalOperationId: randomUUID(), input }, assertCurrent, async () => {});
    const collection = { productId: 'fictional-soda', unit: 'ml', size: 250, count: 4,
      listingUrl: 'https://retailer.example.test/fictional-soda', area: 'Fictional North', store: 'Fictional shop',
      channel: 'pickup', localTime: '08:15', timeZone: 'Australia/Brisbane', nodeId: 'fictional-edge-node' };
    save(0, { action: 'watch', source });
    await save(1, { action: 'collect-daily', collection, source });
    const command = { topicId, principalId, expectedRevision: 2, expectedTopicRevision,
      logicalOperationId: randomUUID(), parent };
    const currentRun = { runId: command.logicalOperationId, sessionId: parent.sessionId, sessionKey: parent.sessionKey };
    const read = (identity = currentRun) => store.getCurrentRetailerActivation(identity, assertCurrent);
    const prepare = (request, verify = async () => {}) => store.prepareRetailerActivation(request, assertCurrent, verify);
    assert.equal(read(), null);
    assert.throws(() => store.recordOperation({ logicalOperationId: command.logicalOperationId,
      transportRequestId: command.logicalOperationId, operationKind: retailerActivationIntent,
      intentDigest: 'fictional-forged-intent', state: 'applied', resultIdentity: '{}' }), { code: 'finance-plan-owner-required' });
    await assert.rejects(prepare({ ...command, expectedRevision: 1 }), { code: 'conflict' });
    await assert.rejects(prepare({ ...command, parent: { ...parent, sessionId: 'fictional-rebound' } }), { code: 'conflict' });
    let current = true;
    await assert.rejects(store.prepareRetailerActivation(command, () => {
      if (!current) throw new Error('Fictional authority revoked');
    }, async () => { current = false; }), /authority revoked/);
    assert.equal(read(), null);

    let finishRead;
    const inFlight = prepare(command, async ({ collection: saved, parent: exact }) => {
      assert.deepEqual(saved, { ...collection, source });
      assert.deepEqual(exact, parent);
      await new Promise(resolve => { finishRead = resolve; });
    });
    const competitor = { ...command, logicalOperationId: randomUUID() };
    const won = await prepare(competitor);
    finishRead();
    await assert.rejects(inFlight, { code: 'conflict' });
    assert.equal(read(), null);

    store.close();
    store = open();
    assert.deepEqual(await prepare(competitor, () => assert.fail('A replay may not reverify or replace its intent.')), won);
    assert.deepEqual(store.findPreparedRetailerActivation({ topicId, principalId }, assertCurrent), won);
    assert.equal(store.findPreparedRetailerActivation({ topicId, principalId: 'fictional-other' }, assertCurrent), null);
    const admitted = { ...currentRun, runId: competitor.logicalOperationId };
    assert.deepEqual(read(admitted), won);
    let lifecycleRevision = parent.lifecycleRevision;
    const verifyParent = async () => {
      if (lifecycleRevision !== won.parent.lifecycleRevision) {
        throw Object.assign(new Error('The fictional Conversation was reset.'), { code: 'conflict' });
      }
    };
    let beforeTool;
    let afterTool;
    const nativeReceipts = [];
    registerRetailerActivationGate({ on(name, handler, options) {
      assert.deepEqual(options.matcher, ['automations', 'cron']);
      if (name === 'before_tool_call') beforeTool = handler;
      else if (name === 'after_tool_call') afterTool = handler;
      else assert.fail(name);
    } }, async identity => {
      const approval = read(identity);
      if (approval) await verifyParent();
      return approval;
    }, (identity, receipt) => {
      nativeReceipts.push(receipt);
      return store.recordRetailerScheduleReceipt(identity, receipt, assertCurrent);
    });
    const job = retailerScheduleDeclaration(won);
    assert.equal(job.enabled, false);
    assert.equal(job.id, won.runId);
    assert.equal(job.declarationKey, undefined);
    const legacyJob = retailerScheduleDeclaration({ ...won, workflowVersion: 2 });
    assert.equal(legacyJob.id, undefined);
    assert.equal(legacyJob.declarationKey, 'command-center:retailer:' + won.runId);
    assert.deepEqual(job.schedule, { kind: 'cron', expr: '15 8 * * *', tz: 'Australia/Brisbane', staggerMs: 0 });
    const plan = { params: { action: 'plan', names: [job.name] } };
    const add = { params: { action: 'add', position: 1, job } };
    assert.equal(await beforeTool(plan, admitted), undefined);
    assert.equal(await beforeTool(add, admitted), undefined);
    assert.equal((await beforeTool({ params: { ...add.params, job: { ...job, enabled: true } } }, admitted))?.block, true);
    assert.equal((await beforeTool({ params: { ...add.params, job: { ...job, sessionKey: 'agent:main:other' } } }, admitted))?.block, true);
    assert.equal((await beforeTool(add, currentRun))?.block, true);
    assert.equal((await beforeTool(add, { ...admitted, sessionId: 'fictional-rebound' }))?.block, true);
    assert.equal(await beforeTool({ params: { action: 'plan', names: ['Unrelated fictional agenda'] } }, currentRun), undefined);
    const fence = () => read(admitted);
    const dispatches = [];
    const dispatch = async (method, params) => {
      dispatches.push({ method, params });
      return { ok: true, payload: { runId: won.runId } };
    };
    await submitRetailerSchedule(won, fence, dispatch);
    await submitRetailerSchedule(won, fence, dispatch);
    assert.deepEqual(dispatches[0], dispatches[1]);
    assert.equal(dispatches[0].method, 'chat.send');
    assert.equal(dispatches[0].params.sessionKey, parent.sessionKey);
    assert.equal(dispatches[0].params.idempotencyKey, won.runId);
    await assert.rejects(submitRetailerSchedule(won, fence, async () => ({ ok: true, payload: { runId: 'unrelated' } })), { code: 'unknown' });

    const createdAtMs = Date.parse(won.preparedAt);
    const receipt = { ...job, configRevision: 'fictional-schedule-revision',
      owner: { sessionKey: parent.sessionKey }, createdAtMs, updatedAtMs: createdAtMs };
    const exactReceipt = () => store.getRetailerScheduleReceipt(won, assertCurrent);
    let listed = [];
    let actual = receipt;
    const gateway = { async request(method, params) {
      if (method === 'cron.list') {
        assert.deepEqual(params, { includeDisabled: true, query: job.id });
        return { jobs: listed, hasMore: false };
      }
      assert.equal(method, 'cron.get');
      assert.deepEqual(params, { id: receipt.id });
      return actual;
    } };
    const operation = id => store.getOperation(id);
    const status = () => readStagedRetailerSchedule(won, gateway, fence, exactReceipt, operation);
    assert.deepEqual(await status(), { status: 'pending' });
    listed = [receipt];
    assert.deepEqual(await status(), { status: 'stage-recovery' });
    assert.equal(exactReceipt(), null);
    const recover = () => readStagedRetailerSchedule(won, gateway, fence, exactReceipt, operation,
      result => store.recordRetailerScheduleReceipt(admitted, result, fence));
    actual = { ...receipt, updatedAtMs: createdAtMs + 1 };
    await assert.rejects(recover(), { code: 'unknown' });
    actual = { ...receipt, createdAtMs: createdAtMs - 1, updatedAtMs: createdAtMs - 1 };
    await assert.rejects(recover(), { code: 'unknown' });
    actual = { ...receipt, owner: { sessionKey: 'agent:main:unrelated' } };
    await assert.rejects(recover(), { code: 'conflict' });
    actual = { ...receipt, enabled: true };
    await assert.rejects(recover(), { code: 'unknown' });
    actual = receipt;
    const result = details => ({ ...add, toolName: 'automations', toolCallId: 'fictional-add', runId: won.runId, result: { details } });
    lifecycleRevision = 'fictional-reset';
    assert.equal((await beforeTool(add, admitted))?.block, true);
    await afterTool(result(receipt), admitted);
    assert.equal(exactReceipt(), null);
    lifecycleRevision = parent.lifecycleRevision;
    await afterTool(result({ created: false, job: receipt }), admitted);
    await afterTool(result({ ...receipt, owner: { sessionKey: 'agent:main:unrelated' } }), admitted);
    await afterTool(result({ ...receipt, updatedAtMs: createdAtMs + 1 }), admitted);
    assert.deepEqual(nativeReceipts, []);
    assert.equal(exactReceipt(), null);
    store.close();
    store = open();
    assert.deepEqual(await recover(), { status: 'staged', configRevision: receipt.configRevision });
    await afterTool(result(receipt), admitted);
    assert.deepEqual(nativeReceipts, [{ jobId: receipt.id, configRevision: receipt.configRevision }]);
    store.close();
    store = open();
    assert.deepEqual(exactReceipt(), { jobId: receipt.id, configRevision: receipt.configRevision, runId: won.runId });
    assert.deepEqual(store.getRetailerScheduleBinding(receipt.id, assertCurrent), { approval: won, receipt: exactReceipt() });
    assert.equal(store.isRetailerScheduleJob(receipt.id), true);
    assert.equal(store.getRetailerScheduleBinding('fictional-unrelated-job', assertCurrent), null);
    assert.equal(store.isRetailerScheduleJob('fictional-unrelated-job'), false);
    assert.deepEqual(await status(), { status: 'staged', configRevision: receipt.configRevision });
    listed = [];
    await assert.rejects(status(), { code: 'conflict' });
    listed = [receipt];
    actual = { ...receipt, configRevision: 'fictional-changed-revision' };
    await assert.rejects(status(), { code: 'conflict' });
    actual = { ...receipt, enabled: true };
    await assert.rejects(status(), { code: 'unauthenticated' });
    listed.push({ ...receipt, id: 'fictional-competing-job' });
    await assert.rejects(status(), { code: 'conflict' });
    listed.pop();
    actual = receipt;
    const activationOperation = randomUUID();
    let coordinator = createMutationCoordinator({ metadata: store });
    let authority = true;
    let updates = 0;
    const checkAuthority = () => {
      if (!authority) throw Object.assign(new Error('Fictional operator disconnected.'), { code: 'unauthenticated' });
      fence();
    };
    const updateGateway = { async request(method, params) {
      if (method !== 'cron.update') return gateway.request(method, params);
      checkAuthority();
      assert.equal(params.expectedConfigRevision, receipt.configRevision);
      assert.deepEqual(params.patch, { enabled: true, description: 'Life retailer enable ' + activationOperation });
      assert.equal(actual.enabled, false);
      updates++;
      actual = { ...actual, ...params.patch, configRevision: 'fictional-enabled-revision' };
      authority = false;
      return actual;
    } };
    const enable = (expectedConfigRevision = receipt.configRevision, logicalOperationId = activationOperation) =>
      enableRetailerSchedule({ approval: won, receipt: exactReceipt(), expectedConfigRevision, logicalOperationId, coordinator,
        gateway: updateGateway, assertCurrent: checkAuthority, verifyParent });
    lifecycleRevision = 'fictional-reset-before-enable';
    await assert.rejects(enable(receipt.configRevision, randomUUID()), { code: 'conflict' });
    lifecycleRevision = parent.lifecycleRevision;
    await assert.rejects(enable('fictional-stale-config'), { code: 'conflict' });
    assert.equal(updates, 0);
    await assert.rejects(enable(), { code: 'unauthenticated' });
    assert.equal(updates, 1);
    store.close();
    store = open();
    coordinator = createMutationCoordinator({ metadata: store });
    const binding = store.getRetailerScheduleBinding(receipt.id, assertCurrent);
    assert.throws(() => assertRunnableRetailerJob(actual, binding, operation), { code: 'unauthenticated' });
    assert.deepEqual(await status(), { status: 'enable-recovery', logicalOperationId: activationOperation, configRevision: receipt.configRevision });
    authority = true;
    assert.deepEqual(await enable(), { status: 'active' });
    assert.deepEqual(await enable(), { status: 'active' });
    assert.equal(updates, 1);
    assert.doesNotThrow(() => assertRunnableRetailerJob(actual, binding, operation));
    assert.deepEqual(await status(), { status: 'active' });
    assert.throws(() => assertRunnableRetailerJob({ ...actual, configRevision: 'fictional-replaced' }, binding, operation), { code: 'unauthenticated' });
    await assert.rejects(enable(receipt.configRevision, randomUUID()), { code: 'conflict' });
    assert.throws(() => read({ ...admitted, sessionKey: 'agent:main:dashboard:fictional-other' }), { code: 'unauthenticated' });
    assert.throws(() => read({ ...admitted, sessionId: 'fictional-rebound' }), { code: 'unauthenticated' });
    await assert.rejects(prepare({ ...competitor, principalId: 'fictional-other' }), { code: 'conflict' });

    await save(2, { action: 'collect-daily', collection: { ...collection, localTime: '09:10' }, source });
    assert.throws(() => read(admitted), { code: 'conflict' });
    assert.equal(store.findPreparedRetailerActivation({ topicId, principalId }, assertCurrent), null);
    assert.throws(() => store.getRetailerScheduleBinding(receipt.id, assertCurrent), { code: 'conflict' });
    assert.equal((await beforeTool(add, admitted))?.block, true);
    assert.deepEqual(await prepare(competitor), won, 'A stale replay still describes its original intent.');
    const replaced = await prepare({ ...command, expectedRevision: 3 });
    assert.equal(replaced.collection.localTime, '09:10');
    store.setSessionState({ referenceId: parent.referenceId, isPrimary: true, status: 'open', sessionId: 'fictional-rebound' });
    assert.throws(() => read(), { code: 'conflict' });
    assert.throws(() => store.findPreparedRetailerActivation({ topicId, principalId }, assertCurrent), { code: 'conflict' });
  } finally {
    store.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});
