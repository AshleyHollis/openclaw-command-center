import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { createMetadataService } from '../src/plugin-service.mjs';
import { retailerScheduleToolFactory } from '../src/open-loops/retailer-schedule-tool.mjs';

test('retailer schedule review reads the exact linked Topic and current owner settings', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'fictional-retailer-schedule-'));
  const topicId = 'fictional-shopping-topic';
  const sessionKey = 'agent:main:dashboard:fictional-retailer';
  const referenceId = 'fictional-shopping-chat';
  const sessionId = 'fictional-current-session';
  const source = { agent: 'main', vault: 'fictional-vault', recordId: 'fictional-record', sha256: 'a'.repeat(64) };
  const collection = { productId: 'fictional-soda', count: 4, unit: 'ml', size: 250, listingUrl: 'https://retailer.example.test/fictional-soda',
    area: 'Fictional area', store: 'Fictional shop', channel: 'pickup', localTime: '08:05', timeZone: 'Australia/Brisbane',
    nodeId: 'fictional-edge-node' };
  const seed = openCommandCenterMetadataService({ stateDir, capabilities: { sessions: true } });
  let service;
  let schedulerWrites = 0;
  try {
    seed.createTopic({ topicId, name: 'Fictional shopping', paraCategory: 'project', lifecycle: 'active' });
    seed.createSessionBinding({ reference: { version: 1, referenceId, topicId, sourceSystem: 'openclaw', sourceKind: 'session',
      externalSourceId: sessionKey }, state: { referenceId, sessionId, status: 'open', isPrimary: true } });
    const expectedTopicRevision = seed.getTopic(topicId).revision;
    const save = (expectedRevision, input) => seed.saveSavingsWatch({ topicId, principalId: 'fictional-owner',
      expectedRevision, expectedTopicRevision, logicalOperationId: randomUUID(), input }, () => {}, async () => {});
    save(0, { action: 'watch', source });
    await save(1, { action: 'collect-daily', source, collection });
    seed.close();

    let readAccess = true;
    let nativeSessionId = sessionId;
    let revokeDuringRead = false;
    const api = { runtime: { state: { resolveStateDir: () => stateDir },
      agent: { session: { listSessionEntries() {
        if (revokeDuringRead) readAccess = false;
        return [{ sessionKey, entry: { sessionId: nativeSessionId, updatedAt: 1 } }];
      } } }, gateway: { request(method) { if (['cron.add', 'cron.update', 'cron.run', 'cron.remove', 'cron.bind'].includes(method)) schedulerWrites++; } } },
    pluginConfig: { sourceCapabilities: { sessions: true } }, logger: { warn() {} } };
    service = createMetadataService(api);
    await service.start();
    const create = retailerScheduleToolFactory({ review: (input, authority) => service.financeRetailerScheduleReview(input, authority) });
    const context = { sessionKey, sessionId, memoryAudience: { kind: 'owner-private', agentId: 'main' },
      authenticatedOperator: { profileId: 'fictional-owner', scopes: ['operator.read'] },
      assertInvocationCurrent() { if (!readAccess) throw Object.assign(new Error('Fictional invocation revoked.'), { code: 'unauthenticated' }); } };
    const review = (ctx = context, params = {}) => create(ctx).execute('fictional-review', params);
    const plan = (await review()).details;
    assert.deepEqual(plan.schedule, { kind: 'cron', expr: '5 8 * * *', tz: 'Australia/Brisbane', staggerMs: 0 });
    assert.deepEqual(plan.source, source);
    assert.equal(plan.settingsRevision, 2);
    assert.equal(plan.nodeId, collection.nodeId);
    assert.equal(plan.listing.store, collection.store);
    await assert.rejects(review(context, { nodeId: 'outside-node' }), { code: 'invalid-request' });
    await assert.rejects(review({ ...context, memoryAudience: { kind: 'conversation', agentId: 'main' } }), { code: 'unauthenticated' });
    await assert.rejects(review({ ...context, authenticatedOperator: { profileId: 'fictional-visitor', scopes: ['operator.read'] } }),
      { code: 'not-applied' });
    await assert.rejects(review({ ...context, sessionId: 'fictional-replaced-session' }), { code: 'not-applied' });
    nativeSessionId = 'fictional-native-rebind';
    await assert.rejects(review(), { code: 'source-recovery' });
    nativeSessionId = sessionId;
    revokeDuringRead = true;
    await assert.rejects(review(), { code: 'unauthenticated' });
    assert.equal(schedulerWrites, 0);
  } finally {
    seed.close();
    await service?.stop();
    await rm(stateDir, { recursive: true, force: true });
  }
});
