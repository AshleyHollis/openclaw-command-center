import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';

const current = () => {};
const confirm = { action: 'confirm', name: 'Fictional weekly groceries', shopOn: '2026-10-18',
  lines: [{ name: 'Rice', packs: 2, cents: 600 }, { name: 'Beans', packs: null, cents: null }], allowanceCents: 350 };

test('confirms a scoped estimate, links it once, and reconciles one exact plan without changing the estimate', async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'life-shopping-plans-'));
  const open = () => openCommandCenterMetadataService({ stateDir });
  let store = open();
  try {
    const kitchen = store.createTopic({ topicId: 'fictional-kitchen', paraCategory: 'area', lifecycle: 'active' });
    const finance = store.createTopic({ topicId: 'fictional-finance', paraCategory: 'area', lifecycle: 'active' });
    const owner = { topicId: kitchen.topicId, principalId: 'fictional-operator' };
    const at = topicId => store.listShoppingPlans({ ...owner, topicId }, current).plans;
    const command = (expectedRevision, input) => ({ ...owner, expectedRevision, input,
      expectedTopicRevision: kitchen.revision, logicalOperationId: randomUUID() });
    const first = command(0, confirm);
    let checks = 0;
    assert.throws(() => store.saveShoppingPlan(first, () => {
      if (++checks === 2) throw new Error('Fixture authority revoked');
    }), /revoked/);
    assert.equal(store.getOperation(first.logicalOperationId), null);
    assert.equal(at(kitchen.topicId).length, 0);
    assert.throws(() => store.saveShoppingPlan(command(0, { ...confirm, allowanceCents: null }), current), { code: 'invalid-request' });
    const confirmed = store.saveShoppingPlan(first, current);
    const id = confirmed.id;
    assert.equal(at(kitchen.topicId)[0].estimateCents, 950);
    assert.equal(at(finance.topicId).length, 0);
    assert.throws(() => store.saveShoppingPlan(command(0, { ...confirm, name: ' FICTIONAL  weekly groceries ' }), current), { code: 'conflict' });
    const link = { action: 'link', id, financeTopicId: finance.topicId, financeRevision: finance.revision };
    assert.throws(() => store.saveShoppingPlan(command(1, { ...link, financeRevision: finance.revision + 1 }), current), { code: 'conflict' });
    assert.equal(store.saveShoppingPlan(command(1, link), current).revision, 2);
    assert.throws(() => store.saveShoppingPlan(command(2, link), current), { code: 'not-applied' });
    assert.equal(at(finance.topicId).length, 1);
    assert.deepEqual(store.listShoppingPlans({ topicId: finance.topicId, principalId: 'fictional-other' }, current), { plans: [] });
    assert.doesNotMatch(JSON.stringify(store.listOperations()), /Fictional weekly groceries/);
    const actual = { action: 'record-actual', id, paidOn: '2026-10-20', cents: 1115, reason: 'Fictional receipt total' };
    const settle = command(2, actual);
    assert.throws(() => store.saveShoppingPlan(command(2, { ...actual, paidOn: '2999-07-05' }), current), { code: 'not-applied' });
    const settled = store.saveShoppingPlan(settle, current);
    store.close();
    store = open();
    assert.deepEqual(store.saveShoppingPlan(settle, current), settled);
    assert.deepEqual(store.saveShoppingPlan(first, current), confirmed);
    assert.throws(() => store.saveShoppingPlan({ ...settle, input: { ...actual, cents: 1180 } }, current), { code: 'conflict' });
    assert.throws(() => store.saveShoppingPlan(command(2, { ...actual, cents: 1180 }), current), { code: 'conflict' });
    const correction = store.saveShoppingPlan(command(3, { ...actual, cents: 1180, reason: 'Fictional receipt included a second item' }), current);
    assert.equal(correction.revision, 4);
    const result = at(finance.topicId);
    assert.equal(result.length, 1);
    assert.equal(result[0].estimateCents, 950);
    assert.equal(result[0].status, 'settled');
    assert.equal(result[0].actual.cents, 1180);
    assert.throws(() => store.saveShoppingPlan(command(4, { action: 'withdraw', id }), current), { code: 'not-applied' });
  } finally {
    store.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});
