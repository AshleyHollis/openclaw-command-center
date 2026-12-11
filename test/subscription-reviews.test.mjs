import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifySubscriptionChargeEvidence } from '../src/open-loops/finance-subscription-evidence.mjs';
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
      input: { id: basis.id, date: '2026-11-10', cents: 8200, evidence: basis.evidence,
        scope: { agent: 'fictional-agent', vault: 'fictional-vault' } } };
    const { scope: _scope, ...legacyInput } = observation.input;
    await assert.rejects(store.observeSubscriptionCharge({ ...observation, input: legacyInput }, current), { code: 'invalid-request' });
    await assert.rejects(store.observeSubscriptionCharge(observation, current), { code: 'capability-unavailable' });
    await assert.rejects(store.observeSubscriptionCharge(observation, current, async () => { throw new Error('The original was replaced.'); }), /replaced/);
    assert.equal(store.getOperation(observation.logicalOperationId), null);
    assert.equal(store.listSubscriptionReviews(owner, current).reviews[0].revision, 2);
    let allowed = true;
    await assert.rejects(store.observeSubscriptionCharge(observation, () => {
      if (!allowed) throw new Error('Fixture authority revoked during evidence read');
    }, async () => { allowed = false; }), /revoked during evidence read/);
    assert.equal(store.getOperation(observation.logicalOperationId), null);
    const observed = await store.observeSubscriptionCharge(observation, current, async exact => assert.deepEqual(exact, observation.input));
    store.close();
    store = open();
    assert.deepEqual(await store.observeSubscriptionCharge(observation, current), observed);
    const review = store.listSubscriptionReviews(owner, current).reviews[0];
    assert.equal(review.choice, 'cancelled');
    assert.equal(review.laterCharge.cents, 8200);
    assert.throws(() => store.saveSubscriptionReview({ ...later, expectedRevision: 3, logicalOperationId: randomUUID() }, current), { code: 'not-applied' });
  } finally {
    store.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('verifies the current original debit through Knowledge and preserves undecided identities', async () => {
  const scope = { agent: 'fictional-agent', vault: 'fictional-vault' };
  let active = scope;
  let source;
  let removeAfterRead = false;
  function evidence(text) {
    const bytes = Buffer.from(text);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    source = { sha256, verified: true, path: 'fictional.csv', filename: 'fictional.csv', bytes };
    return { recordId: 'fictional-statement', sha256, row: 1 };
  }
  const header = 'transaction_id,date,account,amount,description,direction,kind,payee';
  const input = { id: basis.id, date: '2026-11-10', cents: 8200, scope, evidence: evidence(header +
    '\nlater,2026-11-10,fictional-account,-82.00,Example Older Description,debit,expense,Example Music') };
  const verify = item => verifySubscriptionChargeEvidence(item, { assertCurrent: current, async request(method, { pluginId, actionId, payload }) {
    assert.equal(method, 'plugins.sessionAction');
    assert.equal(pluginId, 'knowledge');
    if (actionId === 'status') return { ok: true, result: { store: 'ready', ...active } };
    assert.equal(payload.id, 'fictional-statement');
    if (actionId === 'record_detail') return { ok: true, result: { record: { id: payload.id }, sourceFiles: source ? [{ evidence: source }] : [] } };
    assert.equal(actionId, 'attachment');
    assert.equal(payload.path, source.path);
    assert.equal(payload.sha256, source.sha256);
    const result = { sha256: source.sha256, offset: 0, size: source.bytes.length, nextOffset: null,
      data: source.bytes.toString('base64') };
    if (removeAfterRead) source = undefined;
    return { ok: true, result };
  } });
  assert.deepEqual(await verify(input), scope);
  active = { ...scope, vault: 'fictional-other' };
  await assert.rejects(verify(input), { code: 'not-applied' });
  active = scope;
  removeAfterRead = true;
  await assert.rejects(verify(input), { code: 'not-applied' });
  removeAfterRead = false;
  const reviewOnly = evidence('10/11/2026,-82.00,Example Music');
  await assert.rejects(verify(input), { code: 'not-applied' });
  await assert.rejects(verify({ ...input, evidence: reviewOnly }), /does not identify an exact account debit/);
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

test('surfaces a changed debit before the new price has an established cadence', () => {
  const sourceReference = { export: { id: 'fictional-new-statement', sha256: 'b'.repeat(64) }, record: 3 };
  const debit = { date: '2026-11-08', cents: 8200, sourceReference };
  const project = (currentDebit, candidates = []) => projectSubscriptionReviews({
    reviews: [basis], opportunities: candidates, latestDebits: new Map([[basis.id, currentDebit]]), today: '2026-11-10'
  });
  for (const candidates of [[], [opportunity]]) {
    const changed = project(debit, candidates);
    assert.deepEqual(changed.states.get(basis.id), { kind: 'amount-changed', debit });
    assert.deepEqual(changed.opportunities, []);
    assert.deepEqual(changed.confirmed, []);
  }
  assert.equal(project({ ...debit, cents: basis.cents }).states.has(basis.id), false);
  assert.equal(project({ ...debit, date: basis.lastSeen }).states.has(basis.id), false);
  assert.equal(project({ ...debit, sourceReference: undefined }).states.has(basis.id), false);
  const newCadence = { ...opportunity, cents: debit.cents, lastSeen: debit.date };
  const recurring = project(debit, [newCadence]);
  assert.equal(recurring.states.get(basis.id).kind, 'terms-changed');
  assert.deepEqual(recurring.opportunities, [newCadence]);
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
