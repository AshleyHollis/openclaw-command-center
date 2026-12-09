import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { projectFinanceCash } from '../src/native-ui/finance-cash-projection.mjs';
import { projectFinanceSpending } from '../src/native-ui/finance-knowledge-source.mjs';
import { projectSubscriptionReviews } from '../src/native-ui/subscription-review.mjs';

const basis = {
  id: JSON.stringify(['fictional-account', 'example music']), name: 'Example Music', cents: 7500,
  annual: false, monthEnd: false, ambiguous: false, lastSeen: '2026-10-08',
  evidence: { recordId: 'fictional-statement', sha256: 'a'.repeat(64), row: 4 },
  choice: 'keep', revisitOn: null, effectiveOn: null, includedInMonthlyCash: false
};
const cancelled = { ...basis, choice: 'cancelled', effectiveOn: '2026-11-08', includedInMonthlyCash: true };
const opportunity = { id: basis.id, cents: 7500, annual: false, lastSeen: '2026-11-06' };
const current = () => {};

test('keeps reviewed charges private and retries only the original revision', async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'life-subscription-reviews-'));
  const open = () => openCommandCenterMetadataService({ stateDir });
  let store = open();
  try {
    const topic = store.createTopic({ topicId: 'fictional-finances', paraCategory: 'area', lifecycle: 'active' });
    const owner = { topicId: topic.topicId, principalId: 'fictional-operator' };
    const keep = { ...owner, expectedTopicRevision: topic.revision, expectedRevision: 0, logicalOperationId: randomUUID(), input: basis };
    let checks = 0;
    assert.throws(() => store.saveSubscriptionReview(keep, () => { if (++checks === 2) throw new Error('Fixture authority revoked'); }), /revoked/);
    assert.deepEqual(store.listSubscriptionReviews(owner, current), { reviews: [] });
    assert.equal(store.getOperation(keep.logicalOperationId), null);
    const receipt = store.saveSubscriptionReview(keep, current);
    assert.equal(receipt.revision, 1);
    assert.deepEqual(store.listSubscriptionReviews({ ...owner, principalId: 'fictional-other' }, current), { reviews: [] });
    assert.ok(!JSON.stringify(store.listOperations()).includes('Example Music'));
    store.close();
    store = open();
    const later = { ...keep, input: cancelled, expectedRevision: 1, logicalOperationId: randomUUID() };
    assert.equal(store.saveSubscriptionReview(later, current).revision, 2);
    assert.deepEqual(store.saveSubscriptionReview(keep, current), receipt);
    assert.equal(store.listSubscriptionReviews(owner, current).reviews[0].choice, 'cancelled');
    assert.throws(() => store.saveSubscriptionReview({ ...keep, logicalOperationId: randomUUID() }, current), { code: 'conflict' });
    assert.throws(() => store.saveSubscriptionReview({ ...keep, input: cancelled }, current), { code: 'conflict' });
    assert.throws(() => store.saveSubscriptionReview({ ...later, input: { ...cancelled, ambiguous: true } }, current), { code: 'invalid-request' });
    const observation = { ...keep, expectedRevision: 2, logicalOperationId: randomUUID(),
      input: { id: basis.id, date: '2026-11-10', cents: 8200, evidence: basis.evidence } };
    const observed = store.observeSubscriptionCharge(observation, current);
    store.close();
    store = open();
    assert.deepEqual(store.observeSubscriptionCharge(observation, current), observed);
    const review = store.listSubscriptionReviews(owner, current).reviews[0];
    assert.equal(review.choice, 'cancelled');
    assert.equal(review.laterCharge.cents, 8200);
    assert.throws(() => store.saveSubscriptionReview({ ...later, expectedRevision: 3, logicalOperationId: randomUUID() }, current), { code: 'not-applied' });
  } finally {
    store.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('hides unchanged choices and brings back changed or due suggestions', () => {
  const project = (review, candidate = opportunity) => projectSubscriptionReviews({
    reviews: [review], opportunities: [candidate], latestDebits: new Map(), today: '2026-11-10'
  });
  assert.deepEqual(project(basis).opportunities, []);
  assert.deepEqual(project({ ...basis, choice: 'revisit', revisitOn: '2026-11-11' }).opportunities, []);
  assert.deepEqual(project({ ...basis, choice: 'revisit', revisitOn: '2026-11-10' }).opportunities, [opportunity]);
  assert.deepEqual(project({ ...basis, choice: 'act' }).confirmed, []);
  const changed = project(basis, { ...opportunity, cents: 8000 });
  assert.equal(changed.opportunities.length, 1);
  assert.equal(changed.states.get(basis.id).kind, 'terms-changed');
});

test('counts only eligible confirmed changes, anchors future months, and pauses on a later debit', () => {
  const project = (review, debit) => projectSubscriptionReviews({
    reviews: [review], opportunities: [], latestDebits: new Map(debit ? [[basis.id, debit]] : []), today: '2026-12-20'
  });
  const expected = projectFinanceCash({ asOf: '2026-12-20', cashCents: 0, monthlyCashCents: 0,
    goal: { savedCents: 0, targetCents: 15000, monthlyCents: 0 }, confirmedCancellations: project(cancelled).confirmed });
  assert.equal(expected.fundedOn, '2027-02-08');
  assert.deepEqual(project({ ...cancelled, includedInMonthlyCash: false }).confirmed, []);
  const contradiction = project(cancelled, { date: '2026-11-10', cents: 8200 });
  assert.equal(contradiction.states.get(basis.id).kind, 'continued-charge');
  assert.deepEqual(contradiction.confirmed, []);
  assert.deepEqual(project({ ...cancelled, laterCharge: { date: '2026-11-10', cents: 8200 } }).confirmed, []);
});

test('checks a later posting in selected coverage even when viewing an older spending month', () => {
  const accountId = 'fictional-account';
  const spending = projectFinanceSpending({ month: '2026-10', through: '2026-10-20', sources: [{
    accounts: [{ accountId, coverage: [{ from: '2026-07-01', through: '2026-11-30' }] }],
    records: [{ id: 'fictional-later', accountId, date: '2026-11-10', kind: 'expense', amountCents: -8200,
      description: 'Example Music', sourceReference: { export: { id: 'fictional-statement', sha256: 'a'.repeat(64) }, record: 4 } }]
  }] });
  assert.equal(spending.recurring.length, 0);
  const result = projectSubscriptionReviews({ reviews: [cancelled], opportunities: spending.recurring,
    latestDebits: spending.latestDebits, today: '2026-11-15' });
  assert.deepEqual(result.confirmed, []);
  assert.equal(result.states.get(cancelled.id).debit.date, '2026-11-10');
});
