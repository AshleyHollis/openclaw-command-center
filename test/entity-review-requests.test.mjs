import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAttentionService } from '../src/attention/service.mjs';
import { registerEntityHistoryBridge, registerEntityIdentityBridge } from '../src/bridge/entity-history.mjs';
import { ENTITY_REVIEW_CAPABILITY } from '../src/attention/source-policy.mjs';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { entityReviewPlanDigest } from '../src/sources/entity-review-contract.mjs';
import { createEntityReviewRequests } from '../src/sources/entity-review-requests.mjs';
import { entityReviewSlots as slots } from '../src/sources/entity-review-slots.mjs';
import { sourceError } from '../src/sources/errors.mjs';

const principalId = 'fictional-operator';
const version = { schemaVersion: 1 };
const hash = 'a'.repeat(64);
const notice = 'Fictional verified merge inventory changed.';
const receiptIntent = (requestId, requestRevision, planDigest, logicalOperationId) => ({
  ...version, action: 'answer-review', decision: 'reject', requestId, expectedRevision: requestRevision, planDigest, logicalOperationId
});
const requestIntent = (plan, logicalOperationId, original) => ({
  ...version, action: 'request-review', selection: plan.selection, planDigest: plan.planDigest, logicalOperationId,
  expectedRequestId: original?.requestId ?? null, expectedRequestRevision: original?.requestRevision ?? null
});
const recover = (requestId, expectedRevision, kind = 'review') =>
  ({ ...version, action: 'recover-review-publication', kind, requestId, expectedRevision });

async function fixture(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'fictional-entity-reviews-'));
  let metadata, attention, owner;
  let revision = 1;
  let current = true;
  let sourceAvailable = true;
  let beforePrepared;
  let interruptAllocationPublication = false;
  let sms;
  const runtime = { principalId, assertCurrent() { if (!current) throw sourceError('unauthenticated', 'Fictional authority ended.'); } };
  const planFor = selection => {
    const target = selection.action === 'preview-separation' && sms ? slots.sms(sms, 'sent')
      : { kind: 'source-role', id: 'fictional-email-sender', role: 'sender', revision };
    const effect = selection.action === 'preview-separation' ? {
      target, status: 'unresolved', reason: 'missing-identity-evidence',
      candidateEntityIds: [selection.survivor.entityId, selection.absorbed.entityId], witnessIds: ['fictional-witness']
    } : {
      target,
      status: 'resolve-to-survivor', entityId: selection.survivor.entityId, assertedEntityId: selection.absorbed.entityId,
      witnessIds: ['fictional-witness']
    };
    const draft = { ...version, action: 'review-plan', selection, effects: [effect], protectedDecisionIds: [] };
    return { ...draft, planDigest: entityReviewPlanDigest(draft) };
  };
  function reopen() {
    attention?.close();
    metadata?.close();
    metadata = openCommandCenterMetadataService({ stateDir });
    attention = createAttentionService({ metadata });
    const attentionPublisher = { ...attention, ingestOccurrence(occurrence, options) {
      if (interruptAllocationPublication && metadata.getEntitySeparationAllocation(occurrence.stableSubjectId)) {
        throw sourceError('unavailable', 'Fictional allocation publication interrupted.');
      }
      return attention.ingestOccurrence(occurrence, options);
    } };
    owner = createEntityReviewRequests({
      metadata, attention: attentionPublisher, async prepareAllocation() {
        return { ...(sms ? { source: { kind: 'sms', item: sms, entityId: sms.entityId } } : {}), assertCurrent() {
          runtime.assertCurrent();
          if (!sourceAvailable || sms && metadata.getSmsAssociation(sms)?.revision !== sms.revision) throw sourceError('conflict', notice);
        } };
      }, async prepareReview(selection) {
        const plan = planFor(selection);
        const captured = revision;
        await beforePrepared?.();
        return { plan, assertCurrent() {
          runtime.assertCurrent();
          if (!sourceAvailable || captured !== revision) throw sourceError('conflict', notice);
        } };
      }
    });
  }
  reopen();
  const establish = recordId => metadata.commitEntityIdentity({ ...version, action: 'establish', logicalOperationId: 'establish-' + recordId,
    knowledge: { kind: 'person', agentId: 'main', vaultId: 'fictional-vault', recordId, revision: 1, hash }
  }, runtime);
  const member = index => {
    const { entityId, entityRevision } = establish('fictional-person-' + index);
    return { entityId, entityRevision, topologyRevision: 0 };
  };
  const selection = { ...version, action: 'preview-merge', survivor: member(1), absorbed: member(2) };
  function addSms() {
    const { entityId, entityRevision } = selection.survivor;
    const source = { sourceId: 'b'.repeat(64), messageId: 'c'.repeat(64), messageRevision: 'd'.repeat(64) };
    metadata.commitEntityIdentity({ ...version, action: 'sms-correspondent', logicalOperationId: 'fixture-later-sms',
      ...source, entityId, entityRevision, expectedRevision: null }, { ...runtime, smsProof: source });
    sms = { ...source, entityId, revision: 1 };
    return sms;
  }
  const close = () => { attention?.close(); metadata?.close(); attention = null; metadata = null; };
  t.after(async () => { close(); await rm(stateDir, { recursive: true, force: true }); });
  return {
    stateDir, runtime, close, reopen, selection, member, addSms,
    plan: (selected = selection) => planFor(selected), advance: () => { revision++; }, setCurrent: value => { current = value; },
    setAvailable: value => { sourceAvailable = value; }, before: callback => { beforePrepared = callback; },
    interruptAllocation: value => { interruptAllocationPublication = value; },
    get attention() { return attention; }, get metadata() { return metadata; }, get owner() { return owner; },
    episodes: () => attention.ownerEpisodes(ENTITY_REVIEW_CAPABILITY, runtime.assertCurrent)
  };
}

test('one Entity review episode follows the exact owner revision and rejection is durable across refresh and restart', async t => {
  const f = await fixture(t);
  const { runtime } = f;
  const original = requestIntent(f.plan(), 'fictional-request-one');
  const competing = { ...original, logicalOperationId: 'fictional-competing-request' };
  const results = await Promise.allSettled([f.owner.request(original, runtime), f.owner.request(competing, runtime)]);
  const accepted = results.find(result => result.status === 'fulfilled').value;
  assert.equal(results.find(result => result.status === 'rejected').reason.code, 'conflict');
  const applied = f.owner.reconcile(original, runtime) ? original : competing;
  assert.deepEqual(await f.owner.request(applied, runtime), accepted);
  const first = await f.owner.read(accepted.requestId, runtime);
  assert.equal(first.requestRevision, 1);
  assert.equal(f.episodes().length, 1);
  assert.deepEqual(f.attention.allEpisodes(), []);
  const other = { ...runtime, principalId: 'fictional-other-operator' };
  assert.deepEqual((await f.owner.inbox({}, runtime)).items.map(item => ({ ...item })),
    [{ requestId: accepted.requestId, kind: 'preview-merge' }]);
  assert.deepEqual(await f.owner.inbox({}, other), { items: [] });
  await assert.rejects(f.owner.inbox({ requestId: accepted.requestId, kind: 'preview-merge' }, other), { code: 'not-found' });
  await assert.rejects(f.owner.read(accepted.requestId, other), { code: 'not-found' });
  assert.throws(() => f.owner.reconcile(applied, other), { code: 'conflict' });
  await assert.rejects(f.owner.request(requestIntent(f.plan(), 'fictional-other-request', accepted), other), { code: 'conflict' });
  await assert.rejects(f.owner.request(requestIntent(f.plan(), 'fictional-other-new-request'), other), { code: 'conflict' });
  const initialReject = receiptIntent(accepted.requestId, 1, accepted.planDigest, 'fictional-stale-reject');
  f.advance();
  await assert.rejects(f.owner.answer(initialReject, runtime), { code: 'conflict' });
  const changed = requestIntent(f.plan(), 'fictional-refresh-request', accepted);
  const refreshed = await f.owner.request(changed, runtime);
  assert.equal(refreshed.requestId, accepted.requestId);
  assert.equal(refreshed.requestRevision, 2);
  const second = await f.owner.read(refreshed.requestId, runtime);
  assert.equal(second.attentionEpisodeId, first.attentionEpisodeId);
  assert.equal(f.episodes()[0].evidenceFacts.requestRevision, 2);
  await assert.rejects(f.owner.answer(initialReject, runtime), { code: 'conflict' });
  const reject = receiptIntent(refreshed.requestId, 2, refreshed.planDigest, 'fictional-reject');
  const rejected = await f.owner.answer(reject, runtime);
  assert.equal(rejected.decision, 'reject');
  assert.equal(f.episodes()[0].state, 'Resolved');
  f.reopen();
  assert.deepEqual(f.attention.allEpisodes(), []);
  assert.deepEqual(f.owner.reconcile(reject, runtime), rejected);
  assert.deepEqual(await f.owner.answer(reject, runtime), rejected);
  assert.deepEqual(await f.owner.read(refreshed.requestId, runtime), { requestId: refreshed.requestId, state: 'rejected' });
  await assert.rejects(f.owner.request(requestIntent(f.plan(), 'fictional-attempt-to-reopen'), runtime), { code: 'conflict' });
  assert.equal(f.episodes().length, 1);
  assert.throws(() => f.owner.reconcile({ ...reject, expectedRevision: 1 }, runtime), { code: 'conflict' });
  assert.equal(f.metadata.getEntityKnowledgeLink(f.selection.absorbed.entityId).entityRevision, 1);
});

test('revocation, stale evidence and the generic journal cannot manufacture an Entity review receipt', async t => {
  const f = await fixture(t);
  const pending = requestIntent(f.plan(), 'fictional-revoked-review');
  f.before(() => f.setCurrent(false));
  await assert.rejects(f.owner.request(pending, f.runtime), { code: 'unauthenticated' });
  assert.equal(f.metadata.getOperation(pending.logicalOperationId), null);
  f.setCurrent(true);
  f.before(() => f.advance());
  await assert.rejects(f.owner.request(pending, f.runtime), { code: 'conflict' });
  f.before(undefined);
  assert.equal(f.owner.reconcile(pending, f.runtime), null);
  assert.throws(() => f.metadata.recordOperation({ logicalOperationId: pending.logicalOperationId, transportRequestId: pending.logicalOperationId,
    intentDigest: 'fictional-digest', operationKind: 'entity.review-request.v1', state: 'applied', createdAt: new Date().toISOString() }),
  { code: 'entity-review-owner-required' });
  await assert.rejects(f.attention.ingestOccurrence({ ...version, sourceCapabilityId: ENTITY_REVIEW_CAPABILITY,
    attentionReason: 'explicit-entity-review', stableSubjectId: 'fictional-injected-request', occurrenceId: 'fictional-injection',
    occurredAt: new Date().toISOString(), evidenceFacts: {} }, { assertCurrent: f.runtime.assertCurrent }), { code: 'not-found' });
});

test('competing merge approvals serialize and retain both Knowledge links', async t => {
  const f = await fixture(t);
  const overlapping = f.plan({ ...f.selection, survivor: f.member(3) });
  const requests = await Promise.all([f.owner.request(requestIntent(f.plan(), 'fictional-first-pair'), f.runtime),
    f.owner.request(requestIntent(overlapping, 'fictional-overlapping-pair'), f.runtime)]);
  const answers = requests.map(({ requestId, planDigest }, index) => ({
    ...receiptIntent(requestId, 1, planDigest, 'fictional-approve-' + index), decision: 'approve'
  }));
  f.before(() => f.setAvailable(false));
  await assert.rejects(f.owner.answer(answers[0], f.runtime), { code: 'conflict' });
  assert.equal(f.owner.reconcile(answers[0], f.runtime), null);
  assert.equal(f.metadata.getEntityTopology(f.selection.absorbed.entityId), null);
  f.before(undefined);
  f.setAvailable(true);
  const competing = await Promise.allSettled(answers.map(answer => f.owner.answer(answer, f.runtime)));
  assert.equal(competing.filter(result => result.status === 'fulfilled').length, 1);
  const index = competing.findIndex(result => result.status === 'fulfilled');
  assert.equal(competing[1 - index].reason.code, 'conflict');
  assert.equal(f.owner.reconcile(answers[1 - index], f.runtime), null);
  const { mergeId, mergeRevision } = competing[index].value;
  const { survivor, absorbed } = index === 0 ? f.selection : overlapping.selection;
  const resolution = { mergeId, mergeRevision, active: 1, topologyRevision: 1,
    survivorEntityId: survivor.entityId, absorbedEntityId: absorbed.entityId };
  for (const member of [survivor, absorbed]) {
    assert.deepEqual({ ...f.metadata.getEntityTopology(member.entityId) }, resolution);
    assert.equal(f.metadata.getEntityKnowledgeLink(member.entityId).entityRevision, 1);
  }
  const accepted = answers[index];
  assert.deepEqual(await f.owner.read(accepted.requestId, f.runtime), { requestId: accepted.requestId, state: 'approved' });
  f.reopen();
  assert.deepEqual(f.owner.reconcile(accepted, f.runtime), competing[index].value);
  assert.deepEqual(await f.owner.answer(accepted, f.runtime), competing[index].value);
  await assert.rejects(f.owner.answer({ ...accepted, decision: 'reject' }, f.runtime), { code: 'conflict' });
});

test('interrupted publication stays observational on reads and requires an exact write-authorized repair', async t => {
  const f = await fixture(t);
  const plan = f.plan();
  const intent = requestIntent(plan, 'fictional-interrupted-publication');
  f.close();
  const moduleUrl = relative => new URL(relative, import.meta.url).href;
  const script = `
    import { openCommandCenterMetadataService } from ${JSON.stringify(moduleUrl('../src/metadata/service.mjs'))};
    import { createAttentionService } from ${JSON.stringify(moduleUrl('../src/attention/service.mjs'))};
    import { createEntityReviewRequests } from ${JSON.stringify(moduleUrl('../src/sources/entity-review-requests.mjs'))};
    const metadata = openCommandCenterMetadataService({ stateDir: ${JSON.stringify(f.stateDir)} });
    const attention = { ...createAttentionService({ metadata }), ingestOccurrence: () => process.exit(76) };
    const owner = createEntityReviewRequests({ metadata, attention, async prepareReview() {
      return { plan: ${JSON.stringify(plan)}, assertCurrent() {} };
    } });
    await owner.request(${JSON.stringify(intent)}, { principalId: ${JSON.stringify(principalId)}, assertCurrent() {} });
    process.exit(77);
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(child.status, 76, child.stderr);

  f.reopen();
  const receipt = f.owner.reconcile(intent, f.runtime);
  assert.equal(receipt.requestRevision, 1);
  assert.deepEqual(await f.owner.request(intent, f.runtime), receipt);
  assert.deepEqual(f.episodes(), [], 'receipt reconciliation leaves publication pending');
  assert.deepEqual((await f.owner.inbox({}, f.runtime)).items.map(item => item.requestId), [receipt.requestId]);
  f.setAvailable(false);
  await assert.rejects(f.owner.read(receipt.requestId, f.runtime), { code: 'conflict' });
  assert.deepEqual(f.episodes(), []);
  f.setAvailable(true);

  const methods = new Map();
  const gateway = { registerGatewayMethod(method, handler) { methods.set(method, handler); } };
  registerEntityHistoryBridge(gateway, {
    entityReviewRead: ({ requestId }, runtime) => f.owner.read(requestId, runtime),
    entityReviewInbox: (input, runtime) => f.owner.inbox(input, runtime)
  });
  registerEntityIdentityBridge(gateway, { entityIdentityConfirm: (input, runtime) => f.owner.recoverPublication(input, runtime) },
    { mutationsAllowed: true });
  const client = { connId: 'fixture', authenticatedOperatorId: principalId, connect: { role: 'operator', scopes: ['operator.read'] } };
  let authorized = true;
  async function call(method, params) {
    let response;
    await methods.get('command-center.v1.entity-identity.' + method)({ client, context: {}, params,
      hasCurrentClientAuthority: () => authorized, respond(ok, result, error) { response = ok ? result.result : error; } });
    return response;
  }
  const repair = recover(receipt.requestId, receipt.requestRevision);
  assert.equal((await call('review.read', { ...version, requestId: receipt.requestId })).publication, 'pending');
  assert.equal((await call('review.inbox', { ...version, requestId: receipt.requestId, kind: 'preview-merge' })).publication, 'pending');
  assert.equal((await call('confirm', repair)).code, 'unauthenticated');
  assert.deepEqual(f.episodes(), []);
  client.connect.scopes = ['operator.write'];
  assert.equal((await call('confirm', { ...repair, expectedRevision: 2 })).code, 'conflict');
  authorized = false;
  assert.equal((await call('confirm', repair)).code, 'unauthenticated');
  assert.deepEqual(f.episodes(), []);
  authorized = true;
  const [first, replay] = await Promise.all([call('confirm', repair), call('confirm', repair)]);
  assert.deepEqual(first, replay);
  assert.equal(first.requestRevision, receipt.requestRevision);
  assert.equal(first.publication, 'available');
  assert.equal(f.episodes().length, 1);
  assert.equal(f.episodes()[0].episodeId, (await f.owner.read(receipt.requestId, f.runtime)).attentionEpisodeId);
  const reject = receiptIntent(receipt.requestId, receipt.requestRevision, receipt.planDigest, 'fictional-published-rejection');
  const rejected = await f.owner.answer(reject, f.runtime);
  f.reopen();
  assert.deepEqual(await f.owner.request(intent, f.runtime), receipt);
  assert.deepEqual(await f.owner.answer(reject, f.runtime), rejected);
  assert.equal(f.episodes()[0].state, 'Resolved');
  assert.deepEqual((await f.owner.inbox({}, f.runtime)).items, []);
});

test('merge interruption rolls back before commit and recovers after commit before Attention acknowledgement', async t => {
  const f = await fixture(t);
  const plan = f.plan();
  const accepted = await f.owner.request(requestIntent(plan, 'fictional-interrupted-request'), f.runtime);
  const approve = { ...receiptIntent(accepted.requestId, 1, accepted.planDigest, 'fictional-interrupted-approve'), decision: 'approve' };
  f.close();
  const module = path => new URL(path, import.meta.url).href;
  const script = boundary => `
    import { openCommandCenterMetadataService } from ${JSON.stringify(module('../src/metadata/service.mjs'))};
    import { createAttentionService } from ${JSON.stringify(module('../src/attention/service.mjs'))};
    import { createEntityReviewRequests } from ${JSON.stringify(module('../src/sources/entity-review-requests.mjs'))};
    const metadata = openCommandCenterMetadataService({ stateDir: ${JSON.stringify(f.stateDir)} });
    const attention = { ...createAttentionService({ metadata }), ingestOccurrence: () => process.exit(76) };
    const owner = createEntityReviewRequests({ metadata, attention, async prepareReview() {
      return { plan: ${JSON.stringify(plan)}, assertCurrent() {
        if (${JSON.stringify(boundary)} === 'before-commit' && metadata.getOperation(${JSON.stringify(approve.logicalOperationId)})) {
          process.exit(75);
        }
      } };
    } });
    await owner.answer(${JSON.stringify(approve)}, { principalId: ${JSON.stringify(principalId)}, assertCurrent() {} });
    process.exit(77);
  `;
  const interrupt = (boundary, exitCode) => {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script(boundary)], { encoding: 'utf8', timeout: 15_000 });
    assert.equal(child.status, exitCode, child.stderr);
  };
  interrupt('before-commit', 75);
  f.reopen();
  assert.equal(f.episodes()[0].state, 'Active');
  assert.equal(f.owner.reconcile(approve, f.runtime), null);
  assert.equal(f.metadata.getEntityTopology(f.selection.absorbed.entityId), null);
  f.close();
  interrupt('before-acknowledgement', 76);
  f.reopen();
  assert.equal(f.episodes()[0].state, 'Active');
  const receipt = f.owner.reconcile(approve, f.runtime);
  assert.equal(receipt.decision, 'approve');
  assert.equal(f.metadata.getEntityTopology(f.selection.absorbed.entityId).mergeId, receipt.mergeId);
  f.setAvailable(false);
  assert.deepEqual(await f.owner.read(accepted.requestId, f.runtime), {
    requestId: accepted.requestId, state: 'approved', publication: 'pending', requestRevision: 2
  });
  assert.deepEqual((await f.owner.inbox({}, f.runtime)).items, [{
    requestId: accepted.requestId, kind: 'preview-merge', publicationPending: true
  }]);
  assert.deepEqual((await f.owner.inbox({}, { ...f.runtime, principalId: 'fictional-other' })).items, []);
  f.setAvailable(true);
  for (let index = 0; index < 25; index++) {
    const selection = { ...f.selection, survivor: f.member(50 + index * 2), absorbed: f.member(51 + index * 2) };
    await f.owner.request(requestIntent(f.plan(selection), 'fixture-saturated-review-' + index), f.runtime);
  }
  f.setAvailable(false);
  const saturated = await f.owner.inbox({}, f.runtime);
  assert.deepEqual(saturated.items[0], { requestId: accepted.requestId, kind: 'preview-merge', publicationPending: true });
  assert.equal(saturated.items.length, 24);
  assert.equal(saturated.limited, true);
  const terminalEpisode = () => f.episodes().find(episode => episode.stableSubjectId === accepted.requestId);
  assert.equal(terminalEpisode().state, 'Active');
  await f.owner.recoverPublication(recover(accepted.requestId, 2), f.runtime);
  assert.equal((await f.owner.inbox({}, f.runtime)).items.some(item => item.requestId === accepted.requestId), false);
  assert.deepEqual(await f.owner.read(accepted.requestId, f.runtime), { requestId: accepted.requestId, state: 'approved' });
  assert.equal(terminalEpisode().state, 'Resolved');
  assert.deepEqual(await f.owner.answer(approve, f.runtime), receipt);
});

test('a separation closes the reviewed merge and records unresolved exact slots in its own durable receipt', async t => {
  const f = await fixture(t);
  const mergedRequest = await f.owner.request(requestIntent(f.plan(), 'separation-fixture-merge'), f.runtime);
  const approve = (receipt, id) => ({
    ...receiptIntent(receipt.requestId, receipt.requestRevision, receipt.planDigest, id), decision: 'approve'
  });
  const merged = await f.owner.answer(approve(mergedRequest, 'separation-fixture-merge-answer'), f.runtime);
  const selection = { ...f.selection, action: 'preview-separation', mergeId: merged.mergeId, mergeRevision: 1,
    survivor: { ...f.selection.survivor, topologyRevision: 1 }, absorbed: { ...f.selection.absorbed, topologyRevision: 1 } };
  await assert.rejects(f.owner.request(requestIntent(f.plan({ ...selection, mergeRevision: 2 }), 'separation-wrong-merge'), f.runtime),
    { code: 'conflict' });
  const sms = f.addSms();
  const plan = f.plan(selection);
  const pending = await f.owner.request(requestIntent(plan, 'separation-fixture-request'), f.runtime);
  const answer = approve(pending, 'separation-fixture-answer');
  f.interruptAllocation(true);
  await assert.rejects(f.owner.answer(answer, f.runtime), { code: 'unavailable' });
  const receipt = f.owner.reconcile(answer, f.runtime);
  const { target } = plan.effects[0];
  assert.equal(receipt.mergeId, merged.mergeId);
  assert.equal(receipt.mergeRevision, 2);
  assert.equal(receipt.allocationIds.length, 1);
  const [allocationId] = receipt.allocationIds;
  assert.equal(f.episodes().some(episode => episode.stableSubjectId === allocationId), false);
  f.interruptAllocation(false);
  f.reopen();
  assert.equal((await f.owner.readAllocation(allocationId, f.runtime)).publication, 'pending');
  assert.equal(f.episodes().some(episode => episode.stableSubjectId === allocationId), false);
  await f.owner.recoverPublication(recover(allocationId, 1, 'allocation'), f.runtime);
  const allocation = await f.owner.readAllocation(allocationId, f.runtime);
  assert.deepEqual((await f.owner.inbox({}, f.runtime)).items.map(item => ({ ...item })), [{ requestId: allocationId, kind: 'allocation' }]);
  assert.equal(f.episodes().filter(episode => episode.stableSubjectId === allocationId && episode.state === 'Active').length, 1);
  assert.deepEqual(allocation, { ...version, action: 'allocation-review', requestId: allocationId, requestRevision: 1,
    mergeId: merged.mergeId, allocationId, allocationRevision: 1, effect: plan.effects[0] });
  await assert.rejects(f.owner.readAllocation(allocationId, { ...f.runtime, principalId: 'fictional-other-operator' }), { code: 'not-found' });
  for (const member of [selection.survivor, selection.absorbed]) {
    const topology = f.metadata.getEntityTopology(member.entityId);
    assert.equal(topology.active, 0);
    assert.equal(topology.topologyRevision, 2);
  }
  f.reopen();
  assert.deepEqual(await f.owner.answer(answer, f.runtime), receipt);
  assert.deepEqual(await f.owner.readAllocation(allocationId, f.runtime), allocation);
  f.setAvailable(false);
  await assert.rejects(f.owner.readAllocation(allocationId, f.runtime), { code: 'conflict' });
  f.setAvailable(true);
  assert.equal(f.metadata.isEntitySlotUnresolved(target), true);
  assert.equal(f.metadata.isEntitySlotUnresolved({ ...target, revision: target.revision + 1 }), false);
  await assert.rejects(f.owner.request(requestIntent(plan, 'separation-repeat-old-merge'), f.runtime), { code: 'conflict' });

  const placement = { ...version, action: 'answer-allocation', requestId: allocationId, expectedRequestRevision: 1,
    allocationId, expectedAllocationRevision: 1, target };
  const clock = Date.now() + 1000;
  t.mock.timers.enable({ apis: ['Date'], now: clock });
  const reviewAt = new Date(clock + 60_000).toISOString();
  const defer = { ...placement, logicalOperationId: 'fictional-defer-allocation', decision: 'defer', reviewAt };
  const deferred = await f.owner.answerAllocation(defer, f.runtime);
  assert.equal(deferred.allocationRevision, 2);
  assert.deepEqual(await f.owner.readAllocation(allocationId, f.runtime), { allocationId, state: 'deferred', reviewAt });
  assert.deepEqual(await f.owner.inbox({}, f.runtime), { items: [] });
  assert.equal(f.metadata.getSmsAssociation(sms).revision, 1);
  const place = { ...placement, expectedRequestRevision: 2, expectedAllocationRevision: 2,
    logicalOperationId: 'fictional-allocate-revised', decision: 'allocate', entityId: selection.absorbed.entityId };
  await assert.rejects(f.owner.answerAllocation(place, f.runtime), { code: 'conflict' });
  t.mock.timers.setTime(Date.parse(reviewAt) + 1000);
  assert.equal((await f.owner.readAllocation(allocationId, f.runtime)).allocationRevision, 2);
  assert.equal((await f.owner.inbox({}, f.runtime)).items[0].requestId, allocationId);
  const competitor = { ...place, logicalOperationId: 'fictional-competing-allocation', entityId: selection.survivor.entityId };
  f.interruptAllocation(true);
  const results = await Promise.allSettled([f.owner.answerAllocation(place, f.runtime), f.owner.answerAllocation(competitor, f.runtime)]);
  assert.deepEqual(results.map(result => result.reason.code).sort(), ['conflict', 'unavailable']);
  const accepted = f.owner.reconcileAllocation(place, f.runtime) ? place : competitor;
  const placed = f.owner.reconcileAllocation(accepted, f.runtime);
  assert.equal(placed.allocationRevision, 3);
  assert.equal(f.metadata.getSmsAssociation(sms).revision, 2);
  assert.equal(f.metadata.getSmsAssociation(sms).entityId, accepted.entityId);
  f.interruptAllocation(false);
  f.reopen();
  f.setAvailable(false);
  assert.deepEqual(await f.owner.answerAllocation(accepted, f.runtime), placed);
  assert.deepEqual(await f.owner.answerAllocation(defer, f.runtime), deferred);
  assert.deepEqual(await f.owner.readAllocation(allocationId, f.runtime), {
    allocationId, state: 'allocated', publication: 'pending', requestRevision: 3
  });
  assert.deepEqual((await f.owner.inbox({}, f.runtime)).items, [{ requestId: allocationId, kind: 'allocation', publicationPending: true }]);
  assert.equal(f.episodes().find(episode => episode.stableSubjectId === allocationId).state, 'Active');
  await f.owner.recoverPublication(recover(allocationId, 3, 'allocation'), f.runtime);
  assert.deepEqual(await f.owner.readAllocation(allocationId, f.runtime), { allocationId, state: 'allocated' });
  assert.equal(f.episodes().find(episode => episode.stableSubjectId === allocationId).state, 'Resolved');
  assert.deepEqual(await f.owner.inbox({}, f.runtime), { items: [] });
  await assert.rejects(f.owner.answerAllocation({ ...accepted, entityId: 'fictional-third-entity' }, f.runtime), { code: 'conflict' });
});
