import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { registerEntityHistoryBridge, registerEntityIdentityBridge } from '../src/bridge/entity-history.mjs';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { createBillActionAdapter } from '../src/open-loops/bill-actions.mjs';
import { createCommitmentCaptureService, planCommitmentCapture } from '../src/open-loops/commitment-capture.mjs';
import { recordIntakeOutcome, recordIntakeSourcePlan } from '../src/open-loops/intake-accounting.mjs';
import { createEntityHistoryOwner } from '../src/sources/entity-history-owner.mjs';
import { createAttentionService } from '../src/attention/service.mjs';
import { createEntityReviewRequests } from '../src/sources/entity-review-requests.mjs';

const id = sequence => '00000000-0000-4000-8000-' + String(sequence).padStart(12, '0');

test('Entity commitments use exact intake and current Open Loop and Workboard owners', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'fictional-entity-commitments-'));
  const metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
  const attention = createAttentionService({ metadata });
  t.after(async () => { attention.close(); metadata.close(); await rm(stateDir, { recursive: true, force: true }); });
  const source = { schemaVersion: 1, sourceKind: 'email', sourceExternalId: 'fictional-email', sourceVersion: 'fixture-v2' };
  const note = { topicId: 'fixture-company', referenceId: 'fixture-retained-note', path: 'Fictional.md', observedRevision: 'fixture-note-v1' };
  const instant = '2026-12-02T01:02:00.000Z';
  const siblings = Array.from({ length: 12 }, (_, index) => ({
    obligationId: 'earlier-outcome-' + index, title: 'Handle fictional request ' + index, provenance: 'explicit', classification: 'obligation'
  }));
  const obligations = [
    ...siblings,
    { obligationId: 'reply', title: 'Send fictional availability', provenance: 'explicit', classification: 'obligation', dueAt: '2027-01-01T00:00:00.000Z' },
    { obligationId: 'payment', title: 'Review fictional invoice', provenance: 'explicit', classification: 'obligation', obligationKind: 'payment' },
    { obligationId: 'historical', title: 'Fictional old commitment', provenance: 'explicit', classification: 'obligation' },
    { obligationId: 'inferred', title: 'Fictional inferred action', provenance: 'inferred', classification: 'obligation', confidence: 0.6 },
    { obligationId: 'wrong-version', title: 'Fictional unrelated revision', provenance: 'explicit', classification: 'obligation' }
  ];
  metadata.createTopic({ topicId: note.topicId, name: 'Fictional company', paraCategory: 'area', lifecycle: 'active' });
  metadata.createSourceReference({ version: 1, referenceId: 'fixture-folder', topicId: note.topicId,
    sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: '/fictional' });
  metadata.createSourceReference({ version: 1, referenceId: note.referenceId, topicId: note.topicId,
    sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: '/fictional/Fictional.md', observedRevision: note.observedRevision });
  recordIntakeSourcePlan(metadata, { ...source, processorVersion: 'fictional-extract', checkpoint: 'fictional-page',
    observedAt: instant, retainedNoteRevision: note.observedRevision,
    acceptedExtraction: { schemaVersion: 1, proposedTopic: 'Fictional company', notePath: note.path, knowledgeMarkdown: 'Fictional evidence', obligations },
    outcomes: [{ outcomeId: 'retained', kind: 'information' }, ...obligations.map(item => ({ outcomeId: item.obligationId, kind: item.classification }))] });
  recordIntakeOutcome(metadata, { ...source, outcomeId: 'retained', kind: 'information', status: 'quiet', summary: 'Retained',
    topicId: note.topicId, sourceReferenceId: note.referenceId, sourcePath: note.path, sourceReferenceVersion: note.observedRevision, recordedAt: instant });
  const loops = new Map();
  for (const [index, obligation] of obligations.entries()) {
    const { classification: _obligation, ...fields } = obligation;
    const logicalOperationId = id(index + 1);
    const plan = planCommitmentCapture({ ...source, ...fields, logicalOperationId, topicId: note.topicId,
      sourceReferenceId: note.referenceId, sourcePath: note.path, sourceReferenceVersion: note.observedRevision,
      sourceVersion: obligation.obligationId === 'wrong-version' ? 'fixture-v1' : source.sourceVersion,
      historicalBaseline: obligation.obligationId === 'historical', occurredAt: instant, observedAt: instant });
    const { loop } = metadata.applyOpenLoopChange({ schemaVersion: 1, logicalOperationId, operationKind: 'commitment.capture.v1',
      intent: plan.value, expectedRevision: 0, observation: plan.observation, loop: plan.loop,
      evidenceRoles: { [plan.observation.observationId]: 'origin' }, updatedAt: instant });
    loops.set(obligation.obligationId, loop);
    const record = () => recordIntakeOutcome(metadata, { ...source, outcomeId: obligation.obligationId, kind: 'obligation', status: 'applied',
      summary: obligation.title, loopId: loop.loopId, recordedAt: instant });
    if (obligation.obligationId === 'wrong-version') assert.throws(record, { code: 'conflict' });
    else record();
  }
  let card;
  let whileReadingCard;
  const bill = createBillActionAdapter({ metadata, authorize: () => ({ principalId: 'fictional-operator' }),
    readEvidence: async () => ({ available: true, topicId: note.topicId, source: { kind: 'note', ...note } }),
    prepareRetainedNoteRead: async source => {
      assert.equal(source.referenceId, note.referenceId);
      return { assertCurrent() {}, close() {} };
    },
    async nativeRequest(method, params) {
      if (method === 'workboard.cards.create') {
        card = { id: 'fictional-card', title: params.title, status: 'todo', updatedAt: 100,
          metadata: { automation: { tenant: params.tenant, boardId: params.boardId, idempotencyKey: params.idempotencyKey } } };
        return { card };
      }
      if (method === 'workboard.cards.move') {
        assert.equal(params.status, 'done');
        card = { ...card, status: 'done', updatedAt: card.updatedAt + 1 };
        return { card };
      }
      assert.equal(method, 'workboard.cards.list');
      assert.deepEqual(params, { boardId: 'fictional-board' });
      await whileReadingCard?.();
      return { cards: [card] };
    }
  });
  const paymentId = loops.get('payment').loopId;
  await bill.admit({ schemaVersion: 1, loopId: paymentId, logicalOperationId: id(33), tenantId: 'fictional-tenant', boardId: 'fictional-board' });
  const filed = { topicId: note.topicId, referenceId: 'fixture-filed-quote', path: 'Fictional.pdf',
    observedRevision: 'sha256:' + 'b'.repeat(64) };
  const prepareFiled = () => ({ note: { revision: filed.observedRevision, verifiedBytes: true }, assertCurrent() {}, close() {} });
  let available = true;
  let authorized = true;
  let currentNote = { ...note, text: 'Fictional evidence' };
  let originalReads = 0;
  const quoteBytes = Buffer.from('Fictional quote bytes');
  const quoteRevision = 'sha256:' + createHash('sha256').update(quoteBytes).digest('hex');
  const owner = createEntityHistoryOwner({ metadata, outlook: {
    async listAttachments() { return null; },
    async readMessage(locator, runtime) {
      if (!locator?.graph) return null;
      assert.equal(locator.graph.immutableMessageId, 'fictional-original');
      assert.equal(await runtime.assertCurrent(), true);
      originalReads++;
      return { status: 'available', text: 'Fictional original email' };
    },
    async readAttachment(locator, attachmentId, runtime) {
      assert.equal(locator.graph.immutableMessageId, 'fictional-original');
      assert.equal(attachmentId, 'fictional-quote');
      assert.equal(await runtime.assertCurrent(), true);
      return { status: 'available', attachmentId, name: 'Fictional.pdf', contentType: 'application/pdf',
        totalBytes: quoteBytes.length, revision: quoteRevision, bytes: quoteBytes };
    }
  }, async prepareOriginal(exact) {
    if (exact.sourceKind === 'document') {
      assert.deepEqual(exact, { ...filed, sourceKind: 'document' });
      return prepareFiled();
    }
    assert.equal(exact.referenceId, note.referenceId);
    const assertCurrent = () => {
      if (!available || exact.observedRevision !== currentNote.observedRevision) {
        throw Object.assign(new Error('Fictional Note unavailable at selected revision'), { code: 'source-recovery' });
      }
    };
    assertCurrent();
    return { note: { revision: currentNote.observedRevision, text: currentNote.text }, assertCurrent, close() {} };
  } });
  const methods = new Map();
  const gateway = { registerGatewayMethod(method, handler) { methods.set(method, handler); } };
  const hash = 'a'.repeat(64);
  const request = async (method, { actionId, payload, ...params }) => {
    if (method === 'workboard.cards.list') {
      assert.deepEqual(params, { boardId: 'fictional-board' });
      await whileReadingCard?.();
      return { cards: [card] };
    }
    assert.equal(method, 'plugins.sessionAction');
    return { ok: true, result: actionId === 'status'
      ? { store: 'ready', scope: 'private', agent: 'main', vault: 'fictional-vault', snapshot: 'fixture' }
      : { record: { type: 'company', id: payload.id, hash, revision: 1 } } };
  };
  const review = createEntityReviewRequests({ metadata, attention, prepareReview: owner.prepareReviewPlan });
  registerEntityHistoryBridge(gateway, { entityHistoryRead: owner.read, entityHistoryReadEmail: owner.readEmail,
    entityHistoryReviewEmail: owner.reviewEmail, entityReviewInbox: review.inbox,
    async entityReviewPreview(input, runtime) {
      const proof = await owner.prepareReviewPlan({ schemaVersion: 1, ...input }, runtime);
      try { return { plan: proof.plan, context: proof.context }; } finally { proof.close(); }
    } }, request);
  registerEntityIdentityBridge(gateway, { entityIdentityConfirm: (input, runtime) => input.action === 'request-review'
    ? review.request(input, runtime) : input.action === 'answer-review' ? review.answer(input, runtime) : owner.confirmIdentity(input, runtime) },
    { mutationsAllowed: true, request });
  const client = { connId: 'fixture', authenticatedOperatorId: 'fictional-operator', connect: { role: 'operator', scopes: ['operator.write'] } };
  const call = async (method, params) => {
    let response;
    await methods.get('command-center.v1.' + method)({ client, context: {}, params: { schemaVersion: 1, ...params },
      hasCurrentClientAuthority: () => authorized, respond: (ok, result, error) => { response = ok ? result.result : error; } });
    return response;
  };
  const write = params => call('entity-identity.confirm', params);
  const read = params => call('entity-history.read', params);
  const identity = recordId => ({ action: 'establish', logicalOperationId: 'establish-' + recordId,
    knowledge: { kind: 'company', agentId: 'main', vaultId: 'fictional-vault', recordId, hash, revision: 1 } });
  const selected = await write(identity('company-a'));
  const other = await write(identity('company-b'));
  const { entityId } = selected;
  const association = { action: 'email-sender', logicalOperationId: 'link-fixture-email', outcomeId: 'retained',
    sourceExternalId: source.sourceExternalId, sourceVersion: source.sourceVersion, noteRevision: note.observedRevision,
    entityId, entityRevision: selected.entityRevision, expectedRevision: null };
  const reply = loops.get('reply');
  const replyId = reply.loopId;
  const candidate = { entityId, entityRevision: selected.entityRevision, topologyRevision: 0 };
  const selection = { schemaVersion: 1, action: 'preview-email-sender', workId: replyId, workRevision: reply.revision,
    email: { sourceExternalId: source.sourceExternalId, sourceVersion: source.sourceVersion, outcomeId: 'retained', noteRevision: note.observedRevision },
    candidate: null };
  const preview = input => call('entity-identity.review.preview', input);
  const emailReview = await call('entity-history.email.review', { topicId: note.topicId, referenceId: note.referenceId,
    path: note.path, observedRevision: note.observedRevision, includeOriginal: true });
  assert.deepEqual(emailReview.identityWork?.map(item => item.loopId), [...siblings.map(item => loops.get(item.obligationId).loopId), replyId]);
  assert.equal((await preview({ ...selection, workId: loops.get('historical').loopId })).code, 'conflict');
  assert.equal((await preview({ ...selection, workId: paymentId })).code, 'conflict');
  const inbox = input => call('entity-identity.review.inbox', input);
  assert.deepEqual((await inbox({})).items, []);
  const prepared = await preview(selection);
  assert.equal(prepared.context?.commitments?.[0]?.loopId, replyId, JSON.stringify(prepared));
  assert.equal(prepared.plan.effects[0].status, 'choose-sender');
  const intent = { action: 'request-review', logicalOperationId: 'fixture-review-sender', selection, planDigest: prepared.plan.planDigest,
    expectedRequestId: null, expectedRequestRevision: null };
  const admittedReview = await write(intent);
  assert.deepEqual(await write(intent), admittedReview);
  const repeatedReview = await write({ ...intent, logicalOperationId: 'fixture-repeat-review',
    expectedRequestId: admittedReview.requestId, expectedRequestRevision: admittedReview.requestRevision });
  assert.equal(repeatedReview.requestId, admittedReview.requestId);
  assert.equal(repeatedReview.requestRevision, admittedReview.requestRevision);
  assert.deepEqual((await inbox({})).items.map(item => item.requestId), [admittedReview.requestId]);
  const cardTarget = { requestId: admittedReview.requestId, kind: selection.action };
  const pendingCard = await inbox(cardTarget);
  assert.equal(pendingCard.context.commitments[0].loopId, replyId);
  assert.equal(pendingCard.context.emailNote.referenceId, note.referenceId);
  assert.equal(metadata.getEmailSenderAssociation(selection.email), null);
  const sibling = loops.get(siblings[0].obligationId);
  const siblingSelection = { ...selection, workId: sibling.loopId, workRevision: sibling.revision, candidate: null };
  const siblingPlan = await preview(siblingSelection);
  const siblingIntent = { ...intent, selection: siblingSelection, planDigest: siblingPlan.plan.planDigest,
    logicalOperationId: 'fixture-sibling-sender-review' };
  const siblingReview = await write(siblingIntent);
  const leaveUnresolved = { action: 'answer-review', logicalOperationId: 'fixture-leave-sender-unresolved', decision: 'reject',
    requestId: siblingReview.requestId, expectedRevision: siblingReview.requestRevision, planDigest: siblingReview.planDigest };
  const unresolved = await write(leaveUnresolved);
  assert.equal(unresolved.decision, 'reject');
  assert.deepEqual(await write(leaveUnresolved), unresolved);
  assert.equal((await write({ ...siblingIntent, logicalOperationId: 'fixture-sibling-request-again' })).code, 'conflict');
  assert.equal(metadata.getEmailSenderAssociation(selection.email), null);
  assert.deepEqual(metadata.getOpenLoop(sibling.loopId), sibling);
  assert.equal((await write({ action: 'answer-review', logicalOperationId: 'fixture-no-sender-chosen',
    requestId: admittedReview.requestId, expectedRevision: admittedReview.requestRevision,
    planDigest: admittedReview.planDigest, decision: 'approve' })).code, 'invalid-request');
  const revised = { ...reply, revision: reply.revision + 1, title: 'Confirm fictional availability' };
  metadata.reconcileOpenLoop({ schemaVersion: 1, logicalOperationId: 'fixture-update-reply', expectedRevision: reply.revision, loop: revised });
  assert.deepEqual((await inbox({})).items, []);
  const staleAnswer = { action: 'answer-review', logicalOperationId: 'fixture-approve-stale-sender', requestId: admittedReview.requestId,
    expectedRevision: admittedReview.requestRevision, planDigest: admittedReview.planDigest, decision: 'approve', candidate };
  assert.equal((await write(staleAnswer)).code, 'conflict');
  const newSelection = { ...selection, workRevision: revised.revision };
  const refreshed = await preview(newSelection);
  const updated = await write({ ...intent, logicalOperationId: 'fixture-refresh-sender', selection: newSelection,
    planDigest: refreshed.plan.planDigest, expectedRequestId: admittedReview.requestId, expectedRequestRevision: admittedReview.requestRevision });
  assert.equal(updated.requestId, admittedReview.requestId);
  assert.equal(updated.requestRevision, admittedReview.requestRevision + 1);
  const approve = { ...staleAnswer, logicalOperationId: 'fixture-approve-sender',
    expectedRevision: updated.requestRevision, planDigest: updated.planDigest };
  available = false;
  assert.equal((await write(approve)).code, 'unavailable');
  assert.equal(metadata.getOperation(approve.logicalOperationId), null);
  available = true;
  assert.equal((await write({ ...approve, candidate: { ...candidate, topologyRevision: 1 } })).code, 'conflict');
  assert.equal(metadata.getOperation(approve.logicalOperationId), null);
  const accepted = await write(approve);
  assert.equal(accepted.decision, 'approve');
  assert.deepEqual(accepted.candidate, candidate);
  assert.deepEqual(await write(approve), accepted);
  assert.equal((await write({ ...approve, candidate: { ...candidate, entityId: other.entityId } })).code, 'conflict');
  assert.deepEqual({ ...metadata.getEmailSenderAssociation(selection.email) }, { entityId, revision: 1 });
  assert.deepEqual(metadata.getOpenLoop(replyId), revised);
  assert.deepEqual((await inbox({})).items, []);
  assert.equal((await inbox(cardTarget)).state, 'approved');
  for (const { obligationId } of siblings) {
    const loop = loops.get(obligationId);
    metadata.reconcileOpenLoop({ schemaVersion: 1, logicalOperationId: 'resolve-' + obligationId,
      expectedRevision: loop.revision, loop: { ...loop, state: 'resolved', revision: loop.revision + 1 } });
  }
  const view = await read({ entityId, filter: { kind: 'receipt', since: '2026-12-07' } });
  assert.deepEqual(view.rows, []);
  assert.deepEqual(view.coverage.find(entry => entry.source === 'messenger'), { source: 'messenger', scope: 'unknown', reason: 'not-configured' });
  assert.deepEqual(view.coverage.find(entry => entry.source === 'sms'), { source: 'sms', scope: 'unknown', reason: 'not-configured' });
  assert.deepEqual(view.coverage.find(entry => entry.source === 'email'), {
    source: 'email', scope: 'confirmed-links', visibleCount: 0, from: null, through: null
  });
  assert.deepEqual(view.currentCommitments.map(row => row.loopId), [replyId, paymentId]);
  assert.equal(view.currentCommitments[0].dueAt, reply.dueAt);
  assert.deepEqual(view.currentCommitments[1].workboard,
    { availability: 'available', status: 'todo', cardId: 'fictional-card', tenantId: 'fictional-tenant', boardId: 'fictional-board' });
  assert.deepEqual((await read({ entityId, workId: paymentId })).work, view.currentCommitments[1]);
  assert.equal((await read({ entityId: other.entityId, workId: paymentId })).code, 'not-found');
  assert.equal((await read({ entityId, workId: loops.get('historical').loopId })).code, 'not-found');

  whileReadingCard = () => { available = false; };
  assert.deepEqual((await read({ entityId })).currentCommitments, []);
  available = true;
  whileReadingCard = () => { authorized = false; };
  assert.equal((await read({ entityId })).code, 'unauthenticated');
  authorized = true;
  whileReadingCard = () => { throw Object.assign(new Error('Fictional native access lost'), { code: 'not-found' }); };
  assert.deepEqual((await read({ entityId, workId: paymentId })).work.workboard, { availability: 'unavailable' });
  whileReadingCard = undefined;
  await bill.handle({ schemaVersion: 1, loopId: paymentId, logicalOperationId: id(34), expectedUpdatedAt: 100 });
  assert.equal(card.status, 'done');
  assert.deepEqual((await read({ entityId })).currentCommitments.map(row => row.loopId), [replyId]);
  assert.equal((await read({ entityId, workId: paymentId })).code, 'not-found');
  assert.equal(metadata.getOpenLoop(paymentId).paymentState, 'unpaid');
  await write({ ...association, entityId: other.entityId, entityRevision: other.entityRevision,
    logicalOperationId: 'correct-email-sender', expectedRevision: 1 });
  assert.deepEqual((await read({ entityId })).currentCommitments, []);
  assert.deepEqual((await read({ entityId: other.entityId })).currentCommitments.map(row => row.loopId), [replyId]);
  assert.equal(metadata.getOpenLoop(paymentId).loopId, paymentId);

  function observeNote(text) {
    const observedRevision = 'sha256:' + createHash('sha256').update(text).digest('hex');
    metadata.observeSourceReference({ referenceId: note.referenceId, observedRevision, updatedAt: instant });
    currentNote = { ...note, observedRevision, text };
    return observedRevision;
  }
  function publishSupportingNote(logicalOperationId, paymentState, text) {
    const { loop, supportingNoteTarget } = metadata.recordOpenLoopPaymentStatus({ schemaVersion: 1, logicalOperationId,
      loopId: paymentId, expectedRevision: metadata.getOpenLoop(paymentId).revision, paymentState, actorId: 'fictional-operator',
      rationale: 'Fictional payment was reviewed.', updatedAt: instant });
    const prepared = metadata.prepareOpenLoopSupportingNoteIntent({ schemaVersion: 1, decisionOperationId: logicalOperationId,
      expectedLoopRevision: loop.revision, target: supportingNoteTarget.target, text });
    const observedRevision = observeNote(text);
    metadata.recordOperation({ logicalOperationId: prepared.logicalOperationId, transportRequestId: prepared.logicalOperationId,
      intentDigest: 'fictional-note-intent', operationKind: 'notes.edit', state: 'applied',
      resultStatus: 'applied', resultIdentity: '/fictional/Fictional.md', observedRevision, createdAt: instant, updatedAt: instant });
    metadata.recordOpenLoopSupportingNoteOutcome({ schemaVersion: 1, decisionOperationId: logicalOperationId,
      expectedLoopRevision: loop.revision, status: 'completed', observedRevision });
  }
  publishSupportingNote(id(35), 'payment-pending', 'Fictional evidence\nDecision: pending');
  publishSupportingNote(id(36), 'paid', 'Fictional evidence\nDecision: paid');
  const linkedEmail = { entityId: other.entityId, sourceExternalId: source.sourceExternalId, sourceVersion: source.sourceVersion };
  metadata.recordEmailReaderLocator({ sourceExternalId: source.sourceExternalId, sourceVersion: source.sourceVersion,
    messageId: 'fictional-default-id', status: 'available', observedAt: instant,
    webLink: 'https://outlook.office.com/mail/id/fictional-default-id',
    graph: { mailboxId: 'fictional-mailbox', immutableMessageId: 'fictional-original' } });
  assert.equal((await read({ entityId: other.entityId, workId: replyId })).work?.loopId, replyId,
    'a journaled Note update must preserve the independent reply');
  assert.deepEqual((await read({ entityId: other.entityId })).rows.map(row => row.email), [linkedEmail]);
  assert.deepEqual(await call('entity-history.email.read', { ...linkedEmail, includeOriginal: true }), {
    retainedNote: { text: currentNote.text }, original: { status: 'available', text: 'Fictional original email' }
  });
  const noteSelection = { topicId: note.topicId, referenceId: note.referenceId, path: note.path, observedRevision: currentNote.observedRevision };
  const updatedReview = await call('entity-history.email.review', noteSelection);
  assert.deepEqual(updatedReview.evidence, {
    sourceExternalId: source.sourceExternalId, sourceVersion: source.sourceVersion, outcomeId: 'retained',
    noteRevision: currentNote.observedRevision
  });
  const confirmFresh = { ...updatedReview.evidence, action: 'email-company', entityId: other.entityId,
    entityRevision: other.entityRevision, expectedRevision: null, logicalOperationId: 'confirm-company-after-note-update' };
  assert.equal((await write({ ...confirmFresh, noteRevision: note.observedRevision })).code, 'conflict');
  assert.equal(metadata.getOperation(confirmFresh.logicalOperationId), null);
  const confirmedCompany = await write(confirmFresh);
  assert.equal(confirmedCompany.associationRevision, 1);
  assert.deepEqual(await write(confirmFresh), confirmedCompany);
  const companyHistory = metadata.listEntityEmailHistory(other.entityId, { includeCompany: true, limit: 5 });
  assert.equal(companyHistory.find(item => item.companyEmail)?.noteRevision, note.observedRevision);
  const selectedQuote = await call('entity-history.email.review', { ...noteSelection, attachmentId: 'fictional-quote', byteOffset: 0 });
  assert.deepEqual(selectedQuote.evidence, updatedReview.evidence);
  assert.equal(selectedQuote.attachment?.revision, quoteRevision);
  const quoteIntent = { ...selectedQuote.evidence, action: 'quote-issuer', entityId: other.entityId,
    entityRevision: other.entityRevision, expectedRevision: null, quoteId: null, quoteDate: null,
    logicalOperationId: 'confirm-quote-after-note-update', attachmentId: 'fictional-quote', attachmentRevision: quoteRevision };
  const confirmedQuote = await write(quoteIntent);
  assert.equal(confirmedQuote.quoteRevision, 1);
  assert.deepEqual(await write(quoteIntent), confirmedQuote);
  const openedQuote = await call('entity-history.email.read', { entityId: other.entityId,
    quoteId: confirmedQuote.quoteId, quoteRevision: 1, byteOffset: 0 });
  assert.deepEqual(Buffer.from(openedQuote.attachment.contentBase64, 'base64'), quoteBytes);
  observeNote('Fictional unrelated replacement');
  publishSupportingNote(id(37), 'paid', 'Fictional unrelated replacement\nDecision: paid');
  assert.equal((await call('entity-history.email.review', { ...noteSelection, observedRevision: currentNote.observedRevision })).evidence, null);
  assert.equal((await read({ entityId: other.entityId, workId: replyId })).code, 'not-found');
  assert.equal((await call('entity-history.email.read', { ...linkedEmail, includeOriginal: true })).retainedNote, undefined);
  assert.equal(originalReads, 1, 'an unproved Note revision must not open the original');
  metadata.observeSourceReference({ referenceId: note.referenceId, observedRevision: note.observedRevision, updatedAt: instant });
  currentNote = { ...note, text: 'Fictional evidence' };

  // Unrelated newer mail can fill the history page without displacing older work.
  for (let index = 0; index < 49; index++) {
    const newerSource = { ...source, sourceExternalId: 'fictional-later-source-' + index };
    const path = 'Update-' + index + '.md';
    const referenceId = 'fixture-later-note-' + index;
    metadata.createSourceReference({ version: 1, referenceId, topicId: note.topicId, sourceSystem: 'obsidian',
      sourceKind: 'note', externalSourceId: '/fictional/' + path, observedRevision: note.observedRevision });
    recordIntakeSourcePlan(metadata, { ...newerSource, processorVersion: 'fictional-extract', checkpoint: 'fictional-later-page',
      observedAt: instant, retainedNoteRevision: note.observedRevision,
      acceptedExtraction: { schemaVersion: 1, proposedTopic: 'Fictional company', notePath: path, knowledgeMarkdown: 'Fictional update', obligations: [] },
      outcomes: [{ outcomeId: 'retained', kind: 'information' }] });
    recordIntakeOutcome(metadata, { ...newerSource, outcomeId: 'retained', kind: 'information', status: 'quiet', summary: 'Retained',
      topicId: note.topicId, sourceReferenceId: referenceId, sourcePath: path, sourceReferenceVersion: note.observedRevision, recordedAt: instant });
    metadata.recordEmailReaderLocator({ sourceExternalId: newerSource.sourceExternalId, sourceVersion: newerSource.sourceVersion,
      messageId: 'fixture-later-message-' + index,
      webLink: 'https://outlook.office.com/mail/id/fixture-later-message-' + index, status: 'available', observedAt: instant,
      graph: { mailboxId: 'fixture-mailbox', immutableMessageId: 'fixture-later-immutable-' + index, sentDay: '2026-12-05' } });
    metadata.commitEntityIdentity({ schemaVersion: 1, ...association, sourceExternalId: newerSource.sourceExternalId,
      logicalOperationId: 'confirm-later-sender-' + index, entityId: other.entityId, entityRevision: other.entityRevision },
    { principalId: 'fictional-operator', assertCurrent() {} });
  }
  assert.deepEqual((await read({ entityId: other.entityId, filter: { kind: 'receipt' } })).currentCommitments.map(work => work.loopId), [replyId]);
  assert.equal((await read({ entityId: other.entityId, workId: replyId })).work?.loopId, replyId);
  available = false;
  assert.equal((await read({ entityId: other.entityId, workId: replyId })).code, 'not-found');

  // Calendar-date corrections must be considered before the per-document cap.
  metadata.createSourceReference({ version: 1, referenceId: filed.referenceId, topicId: filed.topicId,
    sourceSystem: 'obsidian', sourceKind: 'document', externalSourceId: '/fictional/Fictional.pdf', observedRevision: filed.observedRevision });
  const saved = await write({ ...filed, action: 'filed-document-issuer', logicalOperationId: 'confirm-filed-quote',
    entityId, entityRevision: selected.entityRevision, expectedRevision: null, documentKind: 'quote', documentDate: '2026-12-01' });
  assert.equal(saved.associationRevision, 1);
  const capture = createCommitmentCaptureService({ metadata, sourceService: {
    documents: { readOriginalDocument: (_input, useOriginal) => useOriginal(true) },
    prepareNotesRecall: prepareFiled
  } });
  const documentLoops = [];
  for (let index = 0; index < 14; index++) {
    const { loop } = await capture.capture({ schemaVersion: 1, logicalOperationId: 'capture-filed-' + index,
      sourceKind: 'document', sourceExternalId: filed.referenceId, sourceVersion: filed.observedRevision, sourceReferenceId: filed.referenceId,
      sourcePath: filed.path, sourceReferenceVersion: filed.observedRevision, topicId: filed.topicId,
      title: 'Fictional filed commitment ' + index, obligationId: 'filed-' + index, provenance: 'explicit',
      occurredAt: instant, observedAt: instant, dueAt: new Date(Date.UTC(2027, 0, index + 1)).toISOString() });
    documentLoops.push(loop);
  }
  const corrected = documentLoops.at(-1);
  for (const [offset, dueDate] of ['2026-12-15', '2026-12-20'].entries()) {
    metadata.recordOpenLoopDecision({ schemaVersion: 1, logicalOperationId: 'correct-filed-date-' + offset,
      loopId: corrected.loopId, expectedRevision: corrected.revision + offset, decision: 'correct-date', dueDate,
      dueTimeZone: 'Australia/Brisbane', actorId: 'fictional-operator', rationale: 'The fictional quote gives a calendar date.',
      updatedAt: new Date(Date.UTC(2026, 11, 3 + offset)).toISOString() });
  }
  const details = await read({ entityId, workId: corrected.loopId });
  assert.equal(details.work?.dueDate, '2026-12-20');
  assert.equal(details.work.sourcePath, filed.path);
  assert.deepEqual(details.work.filedDocument, { entityId, referenceId: filed.referenceId, associationRevision: 1 });
  const bounded = await read({ entityId });
  assert.deepEqual(bounded.currentCommitments.map(work => work.loopId), [corrected, ...documentLoops.slice(0, 11)].map(loop => loop.loopId));
  assert.deepEqual(bounded.currentCommitments[0], details.work);
  assert.equal(bounded.commitmentsLimited, true);

  // The Open Loops owner ranks a calendar date at 09:00 in its own timezone.
  // Both date-only items fall after the January 11 UTC midnight item.
  // Misranking both pushes that earlier item out before the projection sorts.
  const laterDates = [[documentLoops.at(-2), 'Pacific/Honolulu'], [documentLoops.at(-3), 'America/Anchorage']];
  for (const [index, [loop, dueTimeZone]] of laterDates.entries()) {
    metadata.recordOpenLoopDecision({ schemaVersion: 1, logicalOperationId: 'correct-filed-date-zone-' + index,
      loopId: loop.loopId, expectedRevision: loop.revision, decision: 'correct-date', dueDate: '2027-01-11',
      dueTimeZone, actorId: 'fictional-operator', rationale: 'Fictional local calendar date.', updatedAt: '2026-12-06T00:00:00.000Z' });
  }
  const mixed = await read({ entityId });
  assert.deepEqual(mixed.currentCommitments.map(work => work.loopId), [corrected, ...documentLoops.slice(0, 11)].map(loop => loop.loopId));
  assert.equal((await read({ entityId, workId: laterDates[0][0].loopId })).work.dueTimeZone, 'Pacific/Honolulu');
});
