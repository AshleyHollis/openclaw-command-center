import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { savedSavingsReviewDue } from '../src/native-ui/savings-comparison.mjs';
import { insuranceCollectionStatusTool, insuranceScheduleDeclaration, readStagedInsuranceSchedule, registerInsuranceScheduleGate, submitInsuranceSchedule } from '../src/open-loops/insurance-schedule-stage.mjs';

const assertCurrent = () => {};
const source = { recordId: 'fictional-savings-source', sha256: 'a'.repeat(64), agent: 'fictional-agent', vault: 'fictional-vault' };

test('durably stages one disabled insurance job and reconciles only an exact native receipt', async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'life-insurance-stage-'));
  const open = () => openCommandCenterMetadataService({ stateDir });
  let store = open();
  try {
    const topic = store.createTopic({ topicId: 'fictional-finances', paraCategory: 'area', lifecycle: 'active' });
    const watch = { topicId: topic.topicId, principalId: 'fictional-owner', expectedTopicRevision: topic.revision,
      expectedRevision: 0, logicalOperationId: randomUUID(), input: { action: 'watch', source } };
    store.saveSavingsWatch(watch, assertCurrent);
    const request = { topicId: topic.topicId, principalId: watch.principalId, expectedTopicRevision: topic.revision,
      expectedRevision: 1, source, policyIndex: 0, runId: randomUUID(),
      preview: { checkAt: '2027-01-06T23:00:00.000Z', checkOn: '2027-01-07', timeZone: 'Australia/Brisbane' },
      parent: { referenceId: 'fictional-reference', sessionKey: 'agent:main:dashboard:fictional', sessionId: 'fictional-parent',
        lifecycleRevision: 'fictional-lifecycle' } };
    let checks = 0;
    assert.throws(() => store.prepareInsuranceSchedule(request, () => { if (++checks === 2) throw new Error('revoked'); }), /revoked/);
    assert.equal(store.getCurrentInsuranceSchedule(request.runId), null);
    const approval = store.prepareInsuranceSchedule(request, assertCurrent);
    assert.deepEqual(approval, { ...request, scheduleVersion: 2 });
    store.close();
    store = open();
    assert.deepEqual(store.prepareInsuranceSchedule({ ...request, runId: randomUUID() }, assertCurrent), approval);
    assert.throws(() => store.prepareInsuranceSchedule({ ...request, runId: randomUUID(),
      parent: { ...request.parent, lifecycleRevision: 'fictional-reset' } }, assertCurrent), { code: 'conflict' });
    assert.throws(() => store.prepareInsuranceSchedule({ ...request, preview: { ...request.preview, checkOn: '2027-01-08' } }, assertCurrent), { code: 'conflict' });
    assert.equal(store.getOperation(approval.runId), null);
    assert.doesNotMatch(JSON.stringify(store.listOperations()), /fictional-parent/);

    const job = insuranceScheduleDeclaration(approval);
    assert.equal(job.enabled, false);
    assert.deepEqual(job.schedule, { kind: 'cron', expr: '0 9 7 1 *', tz: 'Australia/Brisbane', staggerMs: 0 });
    assert.equal(job.trigger.once, true);
    const legacy = insuranceScheduleDeclaration(request);
    assert.deepEqual(legacy.schedule, { kind: 'at', at: request.preview.checkAt });
    assert.equal(legacy.trigger, undefined);
    const collection = insuranceCollectionStatusTool();
    assert.deepEqual(job.payload.toolsAllow, [collection.name]);
    assert.deepEqual((await collection.execute()).details, { outcome: 'collection-inactive' });
    const hook = {};
    const context = { ...approval.parent, runId: approval.runId };
    let nativeLifecycle = approval.parent.lifecycleRevision;
    registerInsuranceScheduleGate({ on: (name, callback) => { hook[name] = callback; } },
      async input => {
        if (input?.runId !== approval.runId || input.sessionId !== context.sessionId) return null;
        if (nativeLifecycle !== approval.parent.lifecycleRevision) throw new Error('Fictional Conversation reset.');
        return store.getCurrentInsuranceSchedule(input.runId);
      },
      (origin, receipt) => {
        assert.deepEqual(origin, context);
        store.recordInsuranceScheduleReceipt(origin.runId, receipt);
      });
    const input = { action: 'add', position: 1, job };
    assert.equal((await hook.before_tool_call({ params: input }, { ...context, sessionId: 'fictional-other-parent' })).block, true);
    assert.equal((await hook.before_tool_call({ params: { ...input, job: { ...job, enabled: true } } }, context)).block, true);
    assert.equal((await hook.before_tool_call({ params: { ...input, job: legacy } }, context)).block, true);
    assert.equal(await hook.before_tool_call({ params: input }, context), undefined);
    const sends = [];
    const dispatch = async (_method, request) => {
      sends.push(request.idempotencyKey);
      return sends.length === 1 ? { ok: false } : { ok: true, payload: { runId: request.idempotencyKey } };
    };
    await assert.rejects(submitInsuranceSchedule(approval, assertCurrent, dispatch), { code: 'unknown' });
    await submitInsuranceSchedule(approval, assertCurrent, dispatch);
    assert.deepEqual(sends, [approval.runId, approval.runId]);
    const actual = { ...job, id: 'fictional-native-job', configRevision: 'fictional-native-revision', owner: { sessionKey: job.sessionKey } };
    let catalogue = [];
    const gateway = { async request(method) { return method === 'cron.list' ? { jobs: catalogue } : actual; } };
    const status = () => readStagedInsuranceSchedule(approval, gateway, assertCurrent, () => store.getInsuranceScheduleReceipt(approval.runId));
    assert.deepEqual(await status(), { status: 'pending' });
    catalogue = [actual];
    await assert.rejects(status(), { code: 'unknown' });
    const after = { toolCallId: 'fixture-add', params: input, runId: approval.runId, result: { details: { created: true, job: actual } } };
    nativeLifecycle = 'fictional-reset';
    assert.equal((await hook.before_tool_call({ params: input }, context)).block, true);
    await hook.after_tool_call(after, context);
    assert.equal(store.getInsuranceScheduleReceipt(approval.runId), null);
    nativeLifecycle = approval.parent.lifecycleRevision;
    await hook.after_tool_call(after, context);
    await hook.after_tool_call(after, context);
    assert.deepEqual(await status(), { status: 'staged' });
    actual.trigger = { ...job.trigger, once: false };
    await assert.rejects(status(), { code: 'conflict' });
    actual.trigger = job.trigger;
    actual.configRevision = 'fictional-edited-revision';
    await assert.rejects(status(), { code: 'conflict' });
    store.saveSavingsWatch({ ...watch, expectedRevision: 1, logicalOperationId: randomUUID(), input: { action: 'unwatch', source } }, assertCurrent);
    assert.equal(store.getCurrentInsuranceSchedule(approval.runId), null);
    assert.equal((await hook.before_tool_call({ params: input }, context)).block, true);
  } finally {
    store.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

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
