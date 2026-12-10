import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { registerEntityHistoryBridge } from '../src/bridge/entity-history.mjs';
import { createEntityHistoryOwner } from '../src/sources/entity-history-owner.mjs';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { resolveCommandCenterDatabasePath } from '../src/metadata/path.mjs';
import { createAttentionService } from '../src/attention/service.mjs';
import { createEntityReviewRequests } from '../src/sources/entity-review-requests.mjs';
import { entityReviewSlots as slots } from '../src/sources/entity-review-slots.mjs';
import { planCommitmentCapture } from '../src/open-loops/commitment-capture.mjs';
import { recordIntakeOutcome, recordIntakeSourcePlan } from '../src/open-loops/intake-accounting.mjs';

const digest = content => createHash('sha256').update(content).digest('hex');

test('read-authorized Entity search finds an established record beyond the catalogue limit', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cc-fictional-entity-search-'));
  const metadata = openCommandCenterMetadataService({ stateDir: root });
  t.after(async () => { metadata.close(); await rm(root, { recursive: true, force: true }); });
  const records = new Map();
  const ids = [];
  for (let index = 0; index < 101; index++) {
    const recordId = 'fictional-company-' + index;
    const record = { id: recordId, type: 'company', title: 'Cuttlebrick ' + index, revision: 1, hash: digest(recordId) };
    records.set(recordId, record);
    const { entityId } = metadata.commitEntityIdentity({ schemaVersion: 1, action: 'establish', logicalOperationId: recordId,
      knowledge: { kind: 'company', agentId: 'main', vaultId: 'fixture-vault', recordId, revision: 1, hash: record.hash }
    }, { principalId: 'fictional-operator', assertCurrent() {} });
    ids.push({ entityId, recordId });
  }
  const owner = createEntityHistoryOwner({ metadata });
  let list;
  let snapshotVersion = 1;
  let movement = false;
  let resultIds = [];
  let moreResults = false;
  const recordReads = [];
  registerEntityHistoryBridge({ registerGatewayMethod(method, handler) {
    if (method === 'command-center.v1.entity-history.list') list = handler;
  } }, { entityHistoryList: owner.list }, async (method, { actionId, payload }) => {
    assert.equal(method, 'plugins.sessionAction');
    if (actionId === 'status') return { ok: true, result: {
      agent: 'main', vault: 'fixture-vault', store: 'ready', scope: 'private', snapshot: String(snapshotVersion)
    } };
    if (actionId === 'grep') {
      assert.equal(payload.limit, 12);
      const ids = moreResults && !payload.offset ? Array.from({ length: 12 }, (_, index) => 'unestablished-' + index) : resultIds;
      return { ok: true, result: { hits: ids.map(id => ({ record: { id, title: 'Untrusted search hit' } })),
        nextOffset: moreResults && !payload.offset ? 12 : null, index: { state: 'ready', snapshot: String(snapshotVersion) }
      } };
    }
    assert.equal(actionId, 'record');
    recordReads.push(payload.id);
    if (movement) snapshotVersion++;
    return { ok: true, result: { record: records.get(payload.id) } };
  });
  const call = async (input, allowed = true) => {
    let response;
    await list({ params: { schemaVersion: 1, ...input }, context: {},
      client: { connId: 'fixture', connect: { role: 'operator', scopes: ['operator.read'] } },
      hasCurrentClientAuthority: () => allowed, respond(ok, value, error) { response = ok ? value.result : error; }
    });
    return response;
  };
  const defaultList = await call({});
  assert.equal(defaultList.entityListTruncated, true);
  assert.equal(defaultList.entities.length, 100);
  const target = ids.find(({ entityId }) => !defaultList.entities.some(item => item.entityId === entityId));
  resultIds = [target.recordId, target.recordId, 'unestablished-record'];
  recordReads.length = 0;
  const query = { query: records.get(target.recordId).title };
  moreResults = true;
  const first = await call(query);
  assert.deepEqual(first.entities, []);
  assert.equal(first.nextSearch.offset, 12);
  const found = await call({ ...query, searchCursor: first.nextSearch });
  assert.equal(found.entities.length, 1);
  assert.equal(found.entities[0].entityId, target.entityId);
  assert.equal(found.entities[0].label, query.query);
  assert.deepEqual(recordReads, [target.recordId]);
  assert.equal((await call(query, false)).code, 'unauthenticated');
  assert.equal((await call({ query: ' ' })).code, 'invalid-request');
  assert.equal((await call({ query: 'Other name', searchCursor: first.nextSearch })).code, 'conflict');
  assert.equal((await call({ ...query, searchCursor: { ...first.nextSearch, offset: 501 } })).code, 'invalid-request');
  snapshotVersion++;
  assert.equal((await call({ ...query, searchCursor: first.nextSearch })).code, 'conflict');
  moreResults = false;
  movement = true;
  assert.equal((await call(query)).code, 'conflict');
  movement = false;
  records.delete(target.recordId);
  assert.deepEqual((await call(query)).entities, []);
});

test('reviewed merges and separations preserve separate claims and their protected lineage from one original', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cc-fictional-claim-review-'));
  const metadata = openCommandCenterMetadataService({ stateDir: join(root, 'state'), capabilities: { notes: true } });
  const attention = createAttentionService({ metadata });
  t.after(async () => { attention.close(); metadata.close(); await rm(root, { recursive: true, force: true }); });
  const original = 'Fictional first office\nFictional second office\nFictional corrected number\nFictional contact preference\nFictional other number\nFictional later preference';
  const scope = { kind: 'person', agentId: 'main', vaultId: 'fictional-vault' };
  const people = ['fictional-cedar-one', 'fictional-cedar-two'].map(recordId => ({ ...scope, recordId }));
  const evidence = { topicId: 'fictional-office', sourceKind: 'note', referenceId: 'fictional-paper', path: 'contacts.md',
    kind: 'note', recordId: 'fictional-contact-record', recordHash: digest('fictional-contact-record'), evidenceSha256: digest(original) };
  const claim = { kind: 'assertion', lineageId: 'office', field: 'phone', slot: 'office', purpose: null, from: '2026-01-01', until: null };
  function bind(id, line, fields) {
    return { ...evidence, id, date: '2026-01-01', label: id, startLine: line, endLine: line, claim: { ...claim, ...fields } };
  }
  const contacts = [
    bind('first office', 1, { value: '555-0101' }),
    bind('second office', 2, { value: '555-0102' }),
    bind('scoped correction', 3, { kind: 'correction', targetLineageId: 'office', lineageId: 'corrected', purpose: 'billing', value: '555-0103' }),
    bind('scoped preference', 4, { kind: 'preference', targetLineageId: 'corrected', lineageId: 'preferred', purpose: 'billing' }),
    { ...bind('later contact', 5, { lineageId: 'later', slot: 'service', value: '555-0105' }), aliases: ['Fictional original alias'] },
    bind('later preference', 6, { kind: 'preference', targetLineageId: 'later', lineageId: 'later-preferred',
      slot: 'service', purpose: 'billing' })
  ];
  const catalogue = extra => JSON.stringify({ schemaVersion: 1, entries: people.map((entity, index) => ({
    entity, label: 'Fictional Cedar', claimPurpose: 'billing',
    bindings: index === 0 ? [contacts[0], ...contacts.slice(2, extra ? undefined : 4)] : [contacts[1]],
    relatedWork: []
  })) });
  await writeFile(join(root, 'entity-history.json'), catalogue(false));
  let sourceCurrent = true;
  let topicCurrent = true;
  let emailNoteCurrent = true;
  let emailNoteRevision = 'note-v1';
  let onKnowledgeCurrent;
  const runtime = {
    principalId: 'fixture-operator', assertCurrent() {}, async assertKnowledgeCurrent() { onKnowledgeCurrent?.(); },
    async readKnowledge({ agentId, vaultId, recordId }) {
      return { agentId, vaultId, record: recordId === evidence.recordId
        ? { id: recordId, hash: evidence.recordHash, about: people.map(person => person.recordId) }
        : { id: recordId, type: recordId.startsWith('fictional-company') ? 'company' : 'person',
          revision: 1, hash: digest(recordId), title: 'Fictional Cedar' },
      evidence: contacts.map(item => ({ sha256: item.evidenceSha256, start_line: item.startLine, end_line: item.endLine })) };
    }
  };
  const makeOwner = extra => createEntityHistoryOwner({ metadata, config: { root, expectedSha256: digest(catalogue(extra)) },
    assertReviewTopic(topicId) {
      assert.equal(topicId, 'fictional-retained-topic');
      if (!topicCurrent) throw Object.assign(new Error('Fictional revoked Topic'), { code: 'source-recovery' });
    },
    async prepareOriginal(item) {
      const lease = { note: { text: original, revision: item.observedRevision }, close() {}, assertCurrent() {
        if (!sourceCurrent || item.referenceId === 'fictional-retained-email' &&
          (!emailNoteCurrent || item.observedRevision !== emailNoteRevision)) {
          throw Object.assign(new Error('Fictional revoked proof'), { code: 'source-recovery' });
        }
      } };
      lease.assertCurrent();
      return lease;
    }
  });
  let owner = makeOwner(false);
  const makeReview = () => createEntityReviewRequests({ metadata, attention,
    prepareReview: owner.prepareReviewPlan, prepareAllocation: owner.prepareReviewAllocation });
  let review = makeReview();
  const [first, second] = await Promise.all(people.map(({ recordId, ...entity }) => owner.confirmIdentity({
    schemaVersion: 1, action: 'establish', logicalOperationId: 'establish-' + recordId,
    knowledge: { ...entity, recordId, revision: 1, hash: digest(recordId) }
  }, runtime)));
  const member = ({ entityId, entityRevision }, topologyRevision) => ({ entityId, entityRevision, topologyRevision });
  const merge = { schemaVersion: 1, action: 'preview-merge', survivor: member(second, 0), absorbed: member(first, 0) };
  async function preview(selection) {
    const proof = await owner.prepareReviewPlan(selection, runtime);
    try { return proof.plan; } finally { proof.close(); }
  }
  async function request(plan, logicalOperationId) {
    return review.request({ schemaVersion: 1, action: 'request-review', logicalOperationId,
      selection: plan.selection, planDigest: plan.planDigest, expectedRequestId: null, expectedRequestRevision: null }, runtime);
  }
  const approval = (receipt, logicalOperationId) => ({ schemaVersion: 1, action: 'answer-review', logicalOperationId, decision: 'approve',
    requestId: receipt.requestId, expectedRevision: receipt.requestRevision, planDigest: receipt.planDigest });
  const at = '2026-01-01T00:00:00Z';
  const subject = { kind: 'person', id: first.entityId };
  const source = { schemaVersion: 1, sourceKind: 'email', sourceExternalId: 'fictional-mail', sourceVersion: 'mail-v1' };
  const note = { topicId: 'fictional-retained-topic', sourceReferenceId: 'fictional-retained-email',
    sourcePath: 'Fictional.md', sourceReferenceVersion: 'note-v1' };
  const obligation = { obligationId: 'fictional-reply', title: 'Send fictional confirmation', provenance: 'explicit' };
  metadata.createTopic({ topicId: note.topicId, name: 'Fictional evidence', paraCategory: 'area', lifecycle: 'active' });
  metadata.createSourceReference({ version: 1, referenceId: 'fictional-retained-folder', topicId: note.topicId,
    sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: '/fictional' });
  metadata.createSourceReference({ version: 1, referenceId: note.sourceReferenceId, topicId: note.topicId,
    sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: '/fictional/Fictional.md', observedRevision: note.sourceReferenceVersion });
  recordIntakeSourcePlan(metadata, { ...source, processorVersion: 'fixture-v1', checkpoint: 'fixture-page',
    observedAt: at, retainedNoteRevision: note.sourceReferenceVersion,
    acceptedExtraction: { schemaVersion: 1, proposedTopic: 'Fictional evidence', notePath: note.sourcePath,
      knowledgeMarkdown: 'Fictional retained email', obligations: [{ ...obligation, classification: 'obligation' }] },
    outcomes: [{ outcomeId: 'retained', kind: 'information' }, { outcomeId: obligation.obligationId, kind: 'obligation' }] });
  recordIntakeOutcome(metadata, { ...source, ...note, outcomeId: 'retained', kind: 'information', status: 'quiet',
    summary: 'Fictional note', recordedAt: at });
  const captureId = '00000000-0000-4000-8000-000000006431';
  const capture = planCommitmentCapture({ ...source, ...note, ...obligation, logicalOperationId: captureId, occurredAt: at, observedAt: at });
  const { loop } = metadata.applyOpenLoopChange({ schemaVersion: 1, logicalOperationId: captureId, operationKind: 'commitment.capture.v1',
    intent: capture.value, expectedRevision: 0, observation: capture.observation, loop: capture.loop,
    evidenceRoles: { [capture.observation.observationId]: 'origin' }, updatedAt: at });
  recordIntakeOutcome(metadata, { ...source, outcomeId: obligation.obligationId, kind: 'obligation', status: 'applied',
    summary: obligation.title, loopId: loop.loopId, recordedAt: at });
  const decisionInput = { schemaVersion: 1, logicalOperationId: 'fictional-local-decision', expectedRevision: 0,
    decision: { schemaVersion: 1, decisionId: 'fictional-local-decision', status: 'confirmed', decidedAt: at,
      actorId: 'fixture-operator', subject, chosenOption: 'Fictional selection',
      topicId: note.topicId, sourceObservationIds: [capture.observation.observationId] } };
  const remembered = metadata.recordDecisionMemory(decisionInput);
  const targetObservationId = remembered.observation.observationId;
  const correctionInput = { schemaVersion: 1, logicalOperationId: 'fictional-local-entity-correction',
    correction: { schemaVersion: 1, correctionId: 'fictional-local-entity-correction', targetObservationId,
      targetEntity: subject, action: 'replace', replacementEntity: { kind: 'person', id: second.entityId },
      actorId: 'fixture-operator', rationale: 'The other fictional person made the decision.', correctedAt: at } };
  const correction = metadata.recordEntityCorrection(correctionInput);
  function observeEmailNote(revision) {
    metadata.observeSourceReference({ referenceId: note.sourceReferenceId, observedRevision: revision, updatedAt: at });
    emailNoteRevision = revision;
  }
  function annotateEmailNote(logicalOperationId, dueAt) {
    const result = metadata.recordOpenLoopDecision({ schemaVersion: 1, logicalOperationId, loopId: loop.loopId,
      expectedRevision: metadata.getOpenLoop(loop.loopId).revision, decision: 'correct-date', dueAt,
      actorId: 'fixture-operator', rationale: 'The accepted fictional reply needs this date.', updatedAt: at });
    const text = 'Fictional retained email\nReply due ' + dueAt;
    const prepared = metadata.prepareOpenLoopSupportingNoteIntent({ schemaVersion: 1, decisionOperationId: logicalOperationId,
      expectedLoopRevision: result.loop.revision, target: result.supportingNoteTarget.target, text });
    observeEmailNote(prepared.textDigest);
    metadata.recordOperation({ logicalOperationId: prepared.logicalOperationId, transportRequestId: prepared.logicalOperationId,
      intentDigest: 'fictional-annotation', operationKind: 'notes.edit', state: 'applied', resultStatus: 'applied',
      resultIdentity: '/fictional/Fictional.md', observedRevision: prepared.textDigest, createdAt: at, updatedAt: at });
    metadata.recordOpenLoopSupportingNoteOutcome({ schemaVersion: 1, decisionOperationId: logicalOperationId,
      expectedLoopRevision: result.loop.revision, status: 'completed', observedRevision: prepared.textDigest });
    return result.loop;
  }
  topicCurrent = false;
  await assert.rejects(preview(merge), { code: 'source-recovery' });
  topicCurrent = true;
  const mergePlan = await preview(merge);
  assert.deepEqual(mergePlan.effects.map(effect => effect.target.role).sort(), ['assertion', 'assertion', 'correction', 'preference']);
  assert.equal(mergePlan.protectedDecisionIds.length, 3);
  assert.equal(new Set(mergePlan.effects.map(effect => effect.target.id)).size, 4);
  const requestMerge = await request(mergePlan, 'request-merge');
  const approveMerge = approval(requestMerge, 'approve-merge');
  onKnowledgeCurrent = () => { emailNoteCurrent = false; };
  await assert.rejects(review.answer(approveMerge, runtime), { code: 'source-recovery' });
  onKnowledgeCurrent = undefined;
  assert.equal(review.reconcile(approveMerge, runtime), null);
  emailNoteCurrent = true;
  annotateEmailNote('fictional-first-managed-note', '2026-01-10T00:00:00Z');
  assert.deepEqual(await preview(merge), mergePlan, 'a managed Note annotation preserves the protected decision proof');
  const merged = await review.answer(approveMerge, runtime);
  const email = { schemaVersion: 1, sourceExternalId: source.sourceExternalId, sourceVersion: source.sourceVersion, outcomeId: 'retained', noteRevision: emailNoteRevision };
  const sender = await owner.confirmIdentity({ ...email, action: 'email-sender', logicalOperationId: 'fixture-late-email',
    entityId: first.entityId, entityRevision: 1, expectedRevision: null }, runtime);
  assert.equal(sender.associationRevision, 1);
  const mergedHistory = await owner.read({ entityId: second.entityId }, runtime);
  assert.deepEqual(mergedHistory.resolution.members, {
    survivor: member(second, 1),
    absorbed: member(first, 1)
  });
  assert.deepEqual(mergedHistory.claims.current.map(item => [item.value, item.preferred]).sort(), [['555-0102', false], ['555-0103', true]]);
  assert.deepEqual((await owner.read({ entityId: first.entityId }, runtime)).claims, mergedHistory.claims);
  assert.equal((await owner.read({ entityId: second.entityId, originalId: 'first office' }, runtime)).text, 'Fictional first office');
  await writeFile(join(root, 'entity-history.json'), catalogue(true));
  owner = makeOwner(true);
  review = makeReview();
  const separation = { ...merge, action: 'preview-separation', survivor: member(second, 1), absorbed: member(first, 1),
    mergeId: merged.mergeId, mergeRevision: merged.mergeRevision };
  const previousSeparation = await preview(separation);
  const updatedWork = annotateEmailNote('fictional-second-managed-note', '2026-01-11T00:00:00Z');
  assert.deepEqual(await preview(separation), previousSeparation, 'an annotation does not change attribution of the same email');
  const verifiedRevision = emailNoteRevision;
  observeEmailNote('fictional-unrelated-note');
  await assert.rejects(preview(separation), { code: 'source-recovery' });
  observeEmailNote(verifiedRevision);
  const laterCorrection = metadata.recordEntityCorrection({ ...correctionInput, logicalOperationId: 'fictional-later-rejection',
    correction: { ...correctionInput.correction, correctionId: 'fictional-later-rejection', action: 'reject',
      replacementEntity: undefined, correctedAt: '2026-01-02T00:00:00Z' } });
  await assert.rejects(request(previousSeparation, 'request-stale-separation'), { code: 'conflict' });
  const separationPlan = await preview(separation);
  assert.equal(separationPlan.protectedDecisionIds.length, previousSeparation.protectedDecisionIds.length + 1);
  assert.equal(separationPlan.effects.filter(effect => effect.status === 'allocated').length, 4);
  assert.equal(separationPlan.effects.filter(effect => effect.status === 'unresolved').length, 3);
  assert(mergePlan.protectedDecisionIds.every(id => separationPlan.protectedDecisionIds.includes(id)));
  const separated = await review.answer(approval(await request(separationPlan, 'request-separation'), 'approve-separation'), runtime);
  assert.deepEqual((await owner.read({ entityId: first.entityId }, runtime)).claims.current.map(item => item.value), ['555-0103']);
  assert.deepEqual((await owner.read({ entityId: second.entityId }, runtime)).claims.current.map(item => item.value), ['555-0102']);
  assert.deepEqual(metadata.getOpenLoopObservation(targetObservationId), remembered.observation);
  assert.deepEqual(metadata.getDecisionMemory('fictional-local-decision').currentRecord, remembered.observation);
  assert.deepEqual(metadata.resolveEntityRefs(targetObservationId), laterCorrection.resolution);
  const replay = metadata.recordEntityCorrection(correctionInput);
  assert.equal(replay.disposition, 'duplicate');
  assert.deepEqual(replay.observation, correction.observation);
  assert.deepEqual(replay.resolution, laterCorrection.resolution);
  emailNoteCurrent = false;
  await assert.rejects(review.readAllocation(separated.allocationIds[0], runtime), { code: 'source-recovery' });
  emailNoteCurrent = true;
  assert.deepEqual(metadata.getOpenLoop(loop.loopId), updatedWork);
  const allocations = await Promise.all(separated.allocationIds.map(id => review.readAllocation(id, runtime)));
  const laterClaim = allocations.find(item => item.effect.target.role === 'assertion');
  const preference = allocations.find(item => item.effect.target.role === 'preference');
  const senderPlacement = allocations.find(item => item.effect.target.role === 'sender');
  const currentCard = await review.readAllocation(senderPlacement.allocationId, runtime, true);
  assert.deepEqual(currentCard.context.commitments, [{ loopId: loop.loopId, title: loop.title, state: loop.state, dueAt: updatedWork.dueAt }]);
  const { loop: resolvedEvidence } = metadata.recordOpenLoopDecision({ schemaVersion: 1, logicalOperationId: 'resolve-fixture-reply',
    loopId: loop.loopId, expectedRevision: updatedWork.revision, decision: 'resolve', actorId: 'fixture-operator',
    rationale: 'The fictional reply is complete.', updatedAt: at });
  assert.equal((await review.readAllocation(senderPlacement.allocationId, runtime, true)).context.commitments, undefined);
  const allocate = (item, destination, logicalOperationId) => ({ schemaVersion: 1, action: 'answer-allocation', logicalOperationId,
    requestId: item.requestId, expectedRequestRevision: item.requestRevision, target: item.effect.target,
    allocationId: item.allocationId, expectedAllocationRevision: item.allocationRevision, decision: 'allocate', entityId: destination });
  const senderIntent = allocate(senderPlacement, second.entityId, 'place-late-email');
  const savedSender = await review.answerAllocation(senderIntent, runtime);
  assert.equal(savedSender.entityId, second.entityId);
  assert.deepEqual(await review.answerAllocation(senderIntent, runtime), savedSender);
  assert.deepEqual(metadata.getOpenLoop(loop.loopId), resolvedEvidence);
  const preferenceIntent = allocate(preference, second.entityId, 'place-later-preference');
  await assert.rejects(review.answerAllocation(preferenceIntent, runtime), { code: 'conflict' });
  const claimIntent = allocate(laterClaim, second.entityId, 'place-later-contact');
  const placed = await review.answerAllocation(claimIntent, runtime);
  assert.equal(review.reconcileAllocation(claimIntent, runtime).entityId, second.entityId);
  await assert.rejects(review.answerAllocation(allocate(preference, first.entityId, 'place-preference-apart'), runtime), { code: 'conflict' });
  await review.answerAllocation(preferenceIntent, runtime);
  assert.deepEqual(await review.answerAllocation(claimIntent, runtime), placed);
  const updated = await owner.read({ entityId: second.entityId }, runtime);
  assert.deepEqual(updated.claims.current.map(item => [item.value, item.preferred]).sort(), [['555-0102', false], ['555-0105', true]]);
  assert.deepEqual(updated.identityDetails.aliases, []);
  assert.equal((await owner.read({ entityId: second.entityId, originalId: 'later contact' }, runtime)).text, 'Fictional other number');
  assert.deepEqual((await owner.read({ entityId: first.entityId }, runtime)).claims.current.map(item => item.value), ['555-0103']);
  assert(!((await owner.read({ entityId: first.entityId }, runtime)).rows.some(row => row.id === 'later contact')));
  sourceCurrent = false;
  await assert.rejects(owner.read({ entityId: second.entityId, originalId: 'later contact' }, runtime), { code: 'not-found' });
  assert.deepEqual(review.reconcileAllocation(claimIntent, runtime), placed);
  sourceCurrent = true;

  const [companyA, companyB] = await Promise.all(['fictional-company-a', 'fictional-company-b'].map(recordId => owner.confirmIdentity({
    schemaVersion: 1, action: 'establish', logicalOperationId: 'establish-' + recordId,
    knowledge: { ...scope, kind: 'company', recordId, revision: 1, hash: digest(recordId) }
  }, runtime)));
  const companyMerge = { ...merge, survivor: member(companyA, 0), absorbed: member(companyB, 0) };
  const mergedCompany = await review.answer(approval(await request(await preview(companyMerge), 'company-merge'), 'approve-company-merge'), runtime);
  await owner.confirmIdentity({ ...email, noteRevision: emailNoteRevision, action: 'email-company', logicalOperationId: 'later-company-link',
    entityId: companyA.entityId, entityRevision: 1, expectedRevision: null }, runtime);
  const companySeparation = { ...separation, survivor: member(companyA, 1), absorbed: member(companyB, 1),
    mergeId: mergedCompany.mergeId, mergeRevision: mergedCompany.mergeRevision };
  const companyPlan = await preview(companySeparation);
  assert.deepEqual(companyPlan.effects.map(effect => [effect.target.role, effect.status]), [['business-company', 'unresolved']]);
  const separatedCompanies = await review.answer(approval(await request(companyPlan, 'company-separation'), 'approve-company-separation'), runtime);
  const companyPlacement = await review.readAllocation(separatedCompanies.allocationIds[0], runtime);
  const { sourceExternalId, sourceVersion } = email;
  const companyRead = { entityId: companyA.entityId, sourceExternalId, sourceVersion, companyRevision: 1 };
  await assert.rejects(owner.readEmail(companyRead, runtime), { code: 'not-found' });
  const placeCompany = allocate(companyPlacement, companyB.entityId, 'place-email-company');
  const placedCompany = await review.answerAllocation(placeCompany, runtime);
  assert.deepEqual(await review.answerAllocation(placeCompany, runtime), placedCompany);
  assert.equal((await owner.readEmail({ ...companyRead, entityId: companyB.entityId, companyRevision: 2 }, runtime)).retainedNote.text, original);
  assert.equal(metadata.getEmailSenderAssociation(email).entityId, second.entityId);
  assert.deepEqual(metadata.getOpenLoop(loop.loopId), resolvedEvidence);
});

test('configured catalog and gateway reader recheck exact evidence and independent work', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cc-entity-bridge-'));
  const topicId = 'fictional-topic';
  const text = 'Fictional proof';
  const entity = { kind: 'company', agentId: 'main', vaultId: 'vault', recordId: 'company' };
  const binding = { id: 'binding', topicId, referenceId: 'note-ref', path: 'proof.md', kind: 'quote',
    date: '2026-01-01', label: 'Fictional quote', recordId: 'claim', recordHash: digest('claim'),
    evidenceSha256: digest(text), startLine: 1, endLine: 1 };
  const bytes = JSON.stringify({ schemaVersion: 1, entries: [{ entity, label: 'Fictional company', bindings: [binding],
    relatedWork: [{ bindingId: 'binding', loopId: 'work-a', stableSubjectId: 'exact-a' },
      { bindingId: 'binding', loopId: 'work-b', stableSubjectId: 'exact-b' }] }] });
  const file = join(root, 'entity-history.json');
  let openSourceLeases = 0;
  const refs = new Map([
    ['work-a', { loopId: 'work-a', stableSubjectId: 'exact-a', title: 'Waiting for quote', state: 'waiting', topicId }],
    ['work-b', { loopId: 'work-b', stableSubjectId: 'exact-b', title: 'Foreign Topic work', state: 'waiting', topicId: 'other' }]
  ]);
  await writeFile(file, bytes);
  const owner = createEntityHistoryOwner({
    config: { root, expectedSha256: digest(bytes) }, getOpenLoop: id => refs.get(id),
    prepareOriginal: async source => {
      assert.deepEqual(source, { topicId, referenceId: 'note-ref', path: 'proof.md', observedRevision: 'sha256:' + digest(text) });
      openSourceLeases++;
      return { note: { text }, assertCurrent() {}, close() { openSourceLeases--; } };
    }
  });
  const methods = new Map();
  const client = { connId: 'fixture', connect: { role: 'operator', scopes: ['operator.read'] } };
  let authority = true;
  let revokeOnRecord = false;
  let changeSnapshotOnRecord = false;
  let version = 'version-1';
  let lifecycle = 'active';
  let relatedToEntity = true;
  const nativeCalls = [];
  registerEntityHistoryBridge({ registerGatewayMethod(method, handler, options) {
    assert.deepEqual(options, { scope: 'operator.read', gatewayMethodDispatchMethods: method.endsWith('entity-history.read')
      ? ['plugins.sessionAction', 'workboard.cards.list'] : ['plugins.sessionAction'] });
    methods.set(method, handler);
  } }, { entityHistoryList: owner.list, entityHistoryRead: owner.read }, async (method, params) => {
    assert.equal(method, 'plugins.sessionAction');
    assert.equal(params.agentId, 'main');
    nativeCalls.push(params.actionId);
    if (params.actionId === 'status') return { ok: true, result: { vault: 'vault', agent: 'main', scope: 'private', store: 'ready', snapshot: version } };
    if (params.actionId === 'evidence_read') return { ok: true, result: { text, range: { startLine: 1, endLine: 1 } } };
    assert.equal(params.actionId, 'record');
    if (params.payload.id === entity.recordId) return { ok: true, result: { record: { id: entity.recordId, type: 'company', lifecycle } } };
    if (revokeOnRecord) authority = false;
    if (changeSnapshotOnRecord) version = 'version-2';
    return { ok: true, result: { record: { id: 'claim', hash: binding.recordHash, about: [{ id: relatedToEntity ? entity.recordId : 'different-company' }] }, evidence: [{ path: 'retained/fixture', sha256: digest(text), start_line: 1, end_line: 1 }] } };
  });
  const call = async (method, params) => {
    let reply;
    await methods.get('command-center.v1.entity-history.' + method)({ client, context: {}, req: { id: 'fixture' },
      params: { schemaVersion: 1, ...params }, hasCurrentClientAuthority: () => authority,
      respond: (ok, result, error) => {
        if (ok && (result.result.entities?.length || result.result.rows?.length)) assert.ok(openSourceLeases > 0);
        reply = ok ? result : error;
      } });
    assert.equal(openSourceLeases, 0);
    return reply;
  };
  try {
    assert.deepEqual((await call('list')).result.entities, [{ entity, label: 'Fictional company' }]);
    const page = (await call('read', { entity })).result;
    assert.deepEqual(page.rows.map(row => row.id), ['binding']);
    assert.deepEqual(page.relatedWork.map(({ loopId, state }) => [loopId, state]), [['work-a', 'waiting']]);
    refs.get('work-a').state = 'resolved';
    assert.equal((await call('read', { entity })).result.relatedWork[0].state, 'resolved');
    assert.equal((await call('read', { entity, originalId: 'binding' })).result.text, text);
    assert.equal((await call('read', { entity, workId: 'work-a' })).result.work.state, 'resolved');
    assert.equal((await call('read', { entity, workId: 'work-b' })).code, 'not-found');
    assert.deepEqual(nativeCalls.slice(0, 4), ['status', 'record', 'record', 'status']);
    assert.equal((await call('read', { entity, topicId })).code, 'invalid-request');
    assert.equal((await call('read', { entity, filter: { kind: 'quote', since: '2026-01-01', until: '2026-01-01' } })).result.rows.length, 1);
    assert.equal((await call('read', { entity, filter: { kind: 'invoice' } })).result.rows.length, 0);
    assert.equal((await call('read', { entity, filter: { since: '2026-02-31' } })).code, 'invalid-request');
    for (const state of ['superseded', 'withdrawn', 'merged']) {
      lifecycle = state;
      assert.deepEqual((await call('list')).result.entities, []);
      assert.equal((await call('read', { entity, originalId: 'binding' })).code, 'not-found');
    }
    lifecycle = undefined;
    assert.equal((await call('list')).result.entities.length, 1);
    relatedToEntity = false;
    assert.deepEqual((await call('list')).result.entities, []);
    relatedToEntity = true;
    changeSnapshotOnRecord = true;
    assert.equal((await call('list')).code, 'conflict');
    version = 'version-1';
    assert.equal((await call('read', { entity })).code, 'conflict');
    changeSnapshotOnRecord = false;
    revokeOnRecord = true;
    assert.equal((await call('read', { entity })).code, 'unauthenticated');
    assert.equal((await call('list')).code, 'unauthenticated');
    authority = true;
    await writeFile(file, bytes + ' ');
    assert.equal((await call('list')).code, 'capability-unavailable');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('native retained original never falls back to a different path or Topic', async () => {
  const { readBoundEntityHistory } = await import('../src/sources/entity-history.mjs');
  const entity = { kind: 'company', agentId: 'main', vaultId: 'vault', recordId: 'fixture-company' };
  const binding = { entity, id: 'approved', label: 'Fictional retained note', kind: 'note', date: null,
    recordId: 'fixture-claim', recordHash: digest('approved'), sourceKind: 'knowledge',
    evidencePath: 'retained/fixture', evidenceSha256: digest('full original'), startLine: 9, endLine: 9 };
  let path = binding.evidencePath;
  let checked = 0;
  const read = () => readBoundEntityHistory({
    input: { entity, originalId: binding.id }, assertCurrent() {}, loadBindings: () => [binding],
    readKnowledge: () => ({ agentId: entity.agentId, vaultId: entity.vaultId, record: { id: binding.recordId, hash: binding.recordHash },
      evidence: [{ path, sha256: binding.evidenceSha256, start_line: 9, end_line: 9 }] }),
    readRetainedEvidence: evidence => {
      assert.equal(evidence.path, binding.evidencePath);
      assert.equal(evidence.sha256, binding.evidenceSha256);
      return { text: 'Selected line', range: { startLine: 9, endLine: 9 } };
    },
    async assertKnowledgeCurrent() { checked++; },
    prepareOriginal() { assert.fail('Retained evidence does not grant Topic access'); }
  });
  assert.deepEqual(await read(), { schemaVersion: 1, text: 'Selected line', startLine: 9, endLine: 9 });
  assert.equal(checked, 1);
  path = 'retained/other';
  await assert.rejects(read, { code: 'not-found' });
});
test('separation retains a later SMS only with current recipient evidence for a pre-merge member', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cc-fictional-sms-separation-'));
  const stateDir = join(root, 'state');
  let metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
  let attention = createAttentionService({ metadata });
  t.after(async () => { attention.close(); metadata.close(); await rm(root, { recursive: true, force: true }); });
  const date = Date.parse('2026-12-06T00:00:00Z');
  const messages = [
    { id: 1, address: '+12025550101', body: 'Fictional recipient evidence' },
    { id: 2, address: '+12025550101', body: 'Fictional automatic follow-up' },
    { id: 3, address: '+12025550102', body: 'Fictional manual follow-up' },
    { id: 4, address: '+12025550101', body: 'Fictional excluded follow-up' }
  ].map(row => ({ ...row, date: date + row.id, dateSent: 0, threadId: 1, type: 2 }));
  let snapshot = JSON.stringify({ schemaVersion: 1, accountScope: 'fictional-separation-handset',
    query: { startTime: date, endTime: date + 4, limit: 10, offset: 0 },
    payload: { ok: true, count: messages.length, messages } });
  await writeFile(join(root, 'sms-history.json'), snapshot);
  const makeOwner = () => createEntityHistoryOwner({ metadata, smsConfig: { root, expectedSha256: digest(snapshot) } });
  let owner = makeOwner();
  const makeReview = () => createEntityReviewRequests({ metadata, attention,
    prepareReview: owner.prepareReviewPlan, prepareAllocation: owner.prepareReviewAllocation });
  let review = makeReview();
  let afterKnowledgeCheck;
  const runtime = {
    principalId: 'fixture-operator', assertCurrent() {},
    async assertKnowledgeCurrent() { await afterKnowledgeCheck?.(); },
    async readKnowledge({ agentId, vaultId, recordId }) {
      return { agentId, vaultId, record: { id: recordId, type: 'person', revision: 1, hash: digest(recordId) } };
    }
  };
  const command = (action, fields) => ({ schemaVersion: 1, action, ...fields });
  const [survivor, absorbed, third] = await Promise.all(['fictional-first', 'fictional-second', 'fictional-third'].map(recordId =>
    owner.confirmIdentity(command('establish', { logicalOperationId: recordId,
      knowledge: { kind: 'person', agentId: 'main', vaultId: 'fictional-vault', recordId, revision: 1, hash: digest(recordId) }
    }), runtime)));
  const page = await owner.sms.list({ offset: 0 }, runtime);
  const [blocked, manual, automatic, anchor] = page.items;
  const sms = ({ sourceId, messageId, messageRevision }) => ({ sourceId, messageId, messageRevision });
  const confirm = ({ entityId, entityRevision }, item) => owner.confirmIdentity(command('sms-correspondent', {
    entityId, entityRevision, ...sms(item), expectedRevision: null, logicalOperationId: 'confirm-' + item.messageId
  }), runtime);
  const assign = async ({ entityId, entityRevision }) => {
    const evidence = { sourceKind: 'sms', ...sms(anchor) };
    const { contact } = await owner.reviewContactAssignment({ entityId, evidence }, runtime);
    return owner.confirmIdentity(command('contact-assignment', { entityId, entityRevision, evidence,
      evidenceRevision: contact.evidenceRevision, assignmentId: null, expectedRevision: null,
      from: '2026-12-06', until: null, logicalOperationId: 'assignment-' + entityId }), runtime);
  };
  await assign(absorbed);
  await confirm(absorbed, anchor);
  const preview = async selection => {
    const prepared = await owner.prepareReviewPlan(selection, runtime);
    try { return prepared.plan; } finally { prepared.close(); }
  };
  const request = (plan, logicalOperationId) => review.request(command('request-review', { logicalOperationId,
    selection: plan.selection, planDigest: plan.planDigest, expectedRequestId: null, expectedRequestRevision: null }), runtime);
  const approval = (receipt, logicalOperationId) => command('answer-review', { logicalOperationId, decision: 'approve',
    requestId: receipt.requestId, expectedRevision: receipt.requestRevision, planDigest: receipt.planDigest });
  const member = ({ entityId, entityRevision }, topologyRevision) => ({ entityId, entityRevision, topologyRevision });
  const merge = command('preview-merge', { survivor: member(survivor, 0), absorbed: member(absorbed, 0) });
  const merged = await review.answer(approval(await request(await preview(merge), 'request-merge'), 'approve-merge'), runtime);
  const protection = command('sms-keep-separate', { ...sms(blocked),
    entityId: absorbed.entityId, entityRevision: absorbed.entityRevision, expectedRevision: null,
    logicalOperationId: 'keep-exact-follow-up-separate' });
  const matchIntent = command('sms-match-recipients', { sourceId: page.sourceId,
    snapshotRevision: page.snapshotRevision, logicalOperationId: 'match-later-sms' });
  let blockReceipt;
  afterKnowledgeCheck = async () => {
    afterKnowledgeCheck = undefined;
    blockReceipt = await owner.confirmIdentity(protection, runtime);
  };
  await assert.rejects(owner.confirmIdentity(matchIntent, runtime), { code: 'conflict' });
  assert.equal(metadata.getOperation(matchIntent.logicalOperationId), null);
  assert.equal(metadata.getSmsAssociation(automatic), null);
  assert.deepEqual(blockReceipt, { entityId: absorbed.entityId, protectionRevision: 1, keptSeparate: true });
  await assert.rejects(confirm(absorbed, blocked), { code: 'conflict' });
  await assert.rejects(owner.confirmIdentity({ ...protection, logicalOperationId: 'stale-protection' }, runtime), { code: 'conflict' });
  const reviewedPage = await owner.sms.list({ offset: 0, entityId: absorbed.entityId }, runtime);
  assert.equal(reviewedPage.items.find(item => item.messageId === blocked.messageId).keptSeparate, true);
  const matched = await owner.confirmIdentity(matchIntent, runtime);
  assert.equal(matched.linked, 1);
  assert.equal(matched.needsReview, 1);
  assert.equal(metadata.getSmsAssociation(blocked), null);
  await confirm(survivor, manual);
  await owner.confirmIdentity({ ...protection, ...sms(manual), logicalOperationId: 'exclude-sms-placement-member' }, runtime);
  // Seed the earlier on-disk key format to verify that exact legacy exclusions still apply.
  const fixtureDb = new DatabaseSync(resolveCommandCenterDatabasePath(stateDir));
  try {
    const converted = fixtureDb.prepare('UPDATE entity_sms_protection_revisions SET message_id = ? WHERE decision_id = ?')
      .run(manual.messageId, 'exclude-sms-placement-member');
    assert.equal(converted.changes, 1);
  } finally { fixtureDb.close(); }
  const separation = command('preview-separation', { survivor: member(survivor, 1), absorbed: member(absorbed, 1),
    mergeId: merged.mergeId, mergeRevision: merged.mergeRevision });
  const plan = await preview(separation);
  const placement = (plan, message) => plan.effects.find(({ target }) => target.id === slots.sms({ ...message, revision: 1 }, 'sent').id);
  assert.equal(placement(plan, automatic).entityId, absorbed.entityId);
  assert.equal(placement(plan, automatic).status, 'allocated');
  assert.equal(placement(plan, manual).status, 'unresolved');
  assert.equal(placement(plan, manual).reason, 'protected-identity');
  assert.deepEqual(placement(plan, manual).candidateEntityIds, [survivor.entityId]);
  const approve = approval(await request(plan, 'request-separation'), 'approve-separation');
  const competing = await assign(third);
  await assert.rejects(review.answer(approve, runtime), { code: 'conflict' });
  assert.equal(placement(await preview(separation), automatic).status, 'unresolved');
  await owner.confirmIdentity(command('contact-assignment-withdraw', {
    entityId: third.entityId, entityRevision: third.entityRevision, assignmentId: competing.assignmentId,
    expectedRevision: competing.assignmentRevision, logicalOperationId: 'withdraw-competing-assignment'
  }), runtime);
  const separated = await review.answer(approve, runtime);
  assert.equal(separated.allocationIds.length, 1);
  assert.equal((await review.readAllocation(separated.allocationIds[0], runtime)).effect.target.id,
    placement(plan, manual).target.id);
  attention.close();
  metadata.close();
  metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
  attention = createAttentionService({ metadata });
  owner = makeOwner();
  review = makeReview();
  assert.deepEqual(await review.answer(approve, runtime), separated);
  assert.deepEqual(await owner.confirmIdentity(protection, runtime), blockReceipt);
  assert.deepEqual(await owner.confirmIdentity(matchIntent, runtime), matched);
  assert.equal(metadata.getSmsAssociation(blocked), null);
  const correctedSnapshot = JSON.parse(snapshot);
  const correctedRow = correctedSnapshot.payload.messages[3];
  correctedRow.type = 1;
  snapshot = JSON.stringify(correctedSnapshot);
  await writeFile(join(root, 'sms-history.json'), snapshot);
  owner = makeOwner();
  const receivedPage = await owner.sms.list({ offset: 0, entityId: absorbed.entityId }, runtime);
  const received = receivedPage.items.find(item => item.excerpt === blocked.excerpt);
  assert.equal(received.direction, 'received');
  assert.equal((await confirm(absorbed, received)).associationRevision, 1);

  correctedRow.type = 2;
  correctedRow.date = date;
  snapshot = JSON.stringify(correctedSnapshot);
  await writeFile(join(root, 'sms-history.json'), snapshot);
  owner = makeOwner();
  const correctedPage = await owner.sms.list({ offset: 0, entityId: absorbed.entityId }, runtime);
  const corrected = correctedPage.items.find(item => item.excerpt === blocked.excerpt);
  assert.notEqual(corrected.messageId, blocked.messageId);
  assert.equal(corrected.keptSeparate, true);
  assert.equal(corrected.protectionRevision, 1);
  await assert.rejects(confirm(absorbed, corrected), { code: 'conflict' });
  const correctedMatch = { ...matchIntent, snapshotRevision: correctedPage.snapshotRevision, logicalOperationId: 'match-corrected-sms' };
  const held = await owner.confirmIdentity(correctedMatch, runtime);
  assert.equal(held.linked, 0);
  assert.equal(held.needsReview, 1);
  assert.equal(metadata.getSmsAssociation(corrected), null);
  // On restoring the old timestamp, an earlier exact-ID exclusion can coexist with the scoped decision.
  const legacyDb = new DatabaseSync(resolveCommandCenterDatabasePath(stateDir));
  try {
    legacyDb.prepare('INSERT INTO entity_sms_protection_revisions VALUES (?, ?, ?, 1, ?, ?, 1)')
      .run(blocked.sourceId, blocked.messageId, absorbed.entityId, blocked.messageRevision, 'fictional-legacy-exclusion');
  } finally { legacyDb.close(); }
  correctedRow.date = date + 4;
  snapshot = JSON.stringify(correctedSnapshot);
  await writeFile(join(root, 'sms-history.json'), snapshot);
  owner = makeOwner();
  const restoredPage = await owner.sms.list({ offset: 0, entityId: absorbed.entityId }, runtime);
  const restoredProtection = restoredPage.items.find(item => item.messageId === blocked.messageId);
  assert.equal(restoredProtection.keptSeparate, true);
  assert.equal(restoredProtection.protectionId, protection.logicalOperationId);
  const withdrawal = { ...protection, action: 'sms-withdraw-keep-separate',
    expectedRevision: 1, logicalOperationId: 'allow-exact-follow-up' };
  await assert.rejects(owner.confirmIdentity(withdrawal, runtime), { code: 'conflict' });
  await assert.rejects(owner.confirmIdentity({ ...withdrawal, expectedProtectionId: 'fictional-legacy-exclusion' }, runtime), { code: 'conflict' });
  withdrawal.expectedProtectionId = restoredProtection.protectionId;
  assert.deepEqual(await owner.confirmIdentity(withdrawal, runtime), {
    entityId: absorbed.entityId, protectionRevision: 2, keptSeparate: false
  });
  assert.deepEqual(await owner.confirmIdentity(protection, runtime), blockReceipt);
  const afterWithdrawalPage = await owner.sms.list({ offset: 0, entityId: absorbed.entityId }, runtime);
  const withdrawn = afterWithdrawalPage.items.find(item => item.messageId === blocked.messageId);
  assert.equal(withdrawn.keptSeparate, false);
  assert.equal(withdrawn.protectionRevision, 2);
  const afterWithdrawal = await owner.confirmIdentity({ ...matchIntent, snapshotRevision: restoredPage.snapshotRevision,
    logicalOperationId: 'match-allowed-follow-up' }, runtime);
  assert.equal(afterWithdrawal.linked, 1);
  assert.equal(metadata.getSmsAssociation(blocked).entityId, absorbed.entityId);
  assert.equal(metadata.getSmsAssociation(corrected), null);
  assert.equal((await owner.sms.read({ ...sms(automatic), entityId: absorbed.entityId, associationRevision: 1 }, runtime)).original.text,
    'Fictional automatic follow-up');
  await assert.rejects(owner.sms.read({ ...sms(manual), entityId: survivor.entityId, associationRevision: 1 }, runtime), { code: 'not-found' });
});
