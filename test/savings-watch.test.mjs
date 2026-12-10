import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { savedSavingsReviewDue } from '../src/native-ui/savings-comparison.mjs';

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
