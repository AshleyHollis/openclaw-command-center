import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { createCommitmentCaptureService } from '../src/open-loops/commitment-capture.mjs';
import { createProducerIntakeAdapter } from '../src/open-loops/producer-intake.mjs';
import { recordIntakeReceipt } from '../src/open-loops/intake-receipt.mjs';
import { createIntakeReviewService } from '../src/open-loops/intake-review.mjs';
import { createEmailIntakeResumeOwner } from '../src/open-loops/intake-resume.mjs';
import { resolveSourceTopic } from '../src/open-loops/source-intake-tool.mjs';
import { sourceError } from '../src/sources/errors.mjs';
import { inspectEmailIntakeResumeSelection, loadIntakeSourceAccount, recordIntakeOutcome, recordIntakeSourcePlan } from '../src/open-loops/intake-accounting.mjs';

async function temporaryStateDir(prefix) {
  const value = await mkdtemp(path.join(os.tmpdir(), prefix));
  return { path: value, cleanup: () => rm(value, { recursive: true, force: true }) };
}

function addTopic(metadata) {
  metadata.createTopic({ topicId: 'topic-fictional-home', name: 'Fictional home', paraCategory: 'project', lifecycle: 'active', createdAt: '2026-09-22T00:00:00.000Z' });
}

function sourcePlan() {
  return {
    schemaVersion: 1, sourceKind: 'email', sourceExternalId: 'fictional-message-42', sourceVersion: 'change-key-7',
    checkpoint: 'fictional-mailbox-page-1', observedAt: '2026-09-22T01:00:00.000Z', processorVersion: 'fictional-processor-v1',
    acceptedExtraction: { schemaVersion: 1, notePath: 'Inbox/reference.md', knowledgeMarkdown: '', obligations: [
      { obligationId: 'pay-invoice', title: 'Pay fictional invoice', provenance: 'explicit' },
      { obligationId: 'send-reference', title: 'Send fictional reference', provenance: 'explicit' }
    ] },
    outcomes: [
      { outcomeId: 'pay-invoice', kind: 'obligation' }, { outcomeId: 'send-reference', kind: 'obligation' }
    ],
    enumeration: { scope: 'bounded', scannedCount: 25, remainingCount: 4, failedReadCount: 1, scanCapReached: true, scopeId: 'fictional-mailbox', resumeCursor: 'page-2' }
  };
}

test('a missing pinned Note exposes only the selected explicit email after exact restoration', async () => {
  const temporary = await temporaryStateDir('intake-note-recovery-');
  const metadata = openCommandCenterMetadataService({ stateDir: temporary.path, capabilities: { notes: true } });
  try {
    addTopic(metadata);
    const plan = sourcePlan();
    plan.acceptedExtraction.proposedTopic = 'Fictional home';
    plan.retainedNoteRevision = 'sha256:' + 'a'.repeat(64);
    const topicId = 'topic-fictional-home';
    const referenceId = 'note:fictional-retained';
    metadata.createSourceReference({ version: 1, referenceId: 'folder:fictional', topicId, sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: '/fictional' });
    metadata.createSourceReference({ version: 1, referenceId, topicId, sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: '/fictional/Inbox/reference.md', observedRevision: plan.retainedNoteRevision });
    recordIntakeSourcePlan(metadata, plan);
    let restored = false;
    const sourceService = {
      async notesRead({ path }) {
        if (!restored) throw sourceError('not-found', 'Missing Note');
        return { path, revision: plan.retainedNoteRevision, sourceReference: metadata.getSourceReference(referenceId) };
      },
      async commitWithExactNoteRevision(evidence, commit) {
        assert.equal(evidence.referenceId, referenceId);
        assert.equal(evidence.topicId, topicId);
        assert.equal(evidence.path, plan.acceptedExtraction.notePath);
        assert.equal(evidence.observedRevision, plan.retainedNoteRevision);
        assert.ok(restored);
        return commit(() => {});
      }
    };
    const authority = { principalId: 'operator-fictional', assertCurrent() {} };
    const review = createIntakeReviewService({ metadata, sourceService });
    const failures = () => review.list({ reason: 'failed' }, authority.assertCurrent);
    const inspect = receiptId => review.get({ receiptId }, authority.assertCurrent);
    const resolve = onMissingNote => resolveSourceTopic({ metadata, sourceService, topicName: 'Fictional home',
      notePath: plan.acceptedExtraction.notePath, expectedNoteRevision: plan.retainedNoteRevision, onMissingNote });
    await resolve();
    assert.equal(failures().total, 0);
    await resolve(proof => metadata.recordMissingEmailNote(plan, proof));
    assert.equal(failures().total, 2);
    const [first, second] = failures().rows;
    assert.equal((await inspect(first.receiptId)).selection, undefined);
    restored = true;
    const { selection, source } = await inspect(first.receiptId);
    assert.equal(source.sourceReferenceId, referenceId);
    const { title, ...fields } = selection;
    const input = { ...fields, schemaVersion: 1, topicId, expectedTopicRevision: 0, logicalOperationId: 'resume-restored' };
    const owner = createEmailIntakeResumeOwner({ metadata, sourceService });
    metadata.createTopic({ topicId: 'other', name: 'Other', lifecycle: 'active', paraCategory: 'project' });
    metadata.createSourceReference({ version: 1, referenceId: 'other-folder', topicId: 'other', sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: '/other' });
    metadata.createSourceReference({ version: 1, referenceId: 'other-note', topicId: 'other', sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: '/other/Inbox/reference.md', observedRevision: plan.retainedNoteRevision });
    await assert.rejects(owner.apply({ ...input, topicId: 'other' }, authority), { code: 'conflict' });
    await assert.rejects(createCommitmentCaptureService({ metadata }).capture({
      schemaVersion: 1, logicalOperationId: 'other-capture', sourceKind: 'email', sourceExternalId: plan.sourceExternalId,
      sourceVersion: plan.sourceVersion, topicId: 'other', sourceReferenceId: 'other-note', sourcePath: plan.acceptedExtraction.notePath,
      sourceReferenceVersion: plan.retainedNoteRevision, obligationId: fields.outcomeId, title, provenance: 'explicit',
      occurredAt: plan.observedAt, observedAt: plan.observedAt
    }), { code: 'conflict' });
    const applied = await owner.apply(input, authority);
    assert.equal(applied.status, 'applied');
    assert.deepEqual(await owner.apply(input, authority), applied);
    assert.deepEqual(failures().rows, [second]);
    assert.equal(metadata.listOpenLoops().length, 1);
    const remaining = (await inspect(second.receiptId)).selection;
    assert.throws(() => recordIntakeOutcome(metadata, { schemaVersion: 1, sourceKind: 'email', sourceExternalId: plan.sourceExternalId,
      sourceVersion: plan.sourceVersion, outcomeId: remaining.outcomeId, status: 'unresolved-topic', kind: 'obligation',
      summary: 'Later rerouting attempt', recordedAt: '2026-09-22T01:55:00.000Z' }), { code: 'conflict' });
    assert.deepEqual(failures().rows, [second]);
    recordIntakeOutcome(metadata, { schemaVersion: 1, sourceKind: 'email', sourceExternalId: plan.sourceExternalId,
      sourceVersion: plan.sourceVersion, outcomeId: remaining.outcomeId, status: 'unknown', kind: 'obligation',
      summary: 'Unconfirmed effect', recordedAt: '2026-09-22T02:00:00.000Z' });
    assert.equal(failures().total, 0);
    await assert.rejects(owner.apply({ ...input, outcomeId: remaining.outcomeId,
      expectedOutcomeRevision: remaining.expectedOutcomeRevision, logicalOperationId: 'stale-retry' }, authority), { code: 'unknown' });
    assert.equal(metadata.listOpenLoops().length, 1);
  } finally { metadata.close(); await temporary.cleanup(); }
});

async function addEffects(metadata) {
  const capture = createCommitmentCaptureService({ metadata });
  const apply = (obligationId, title) => capture.capture({
    schemaVersion: 1, logicalOperationId: `capture-${obligationId}`, sourceKind: 'email', sourceExternalId: 'fictional-message-42', sourceVersion: 'change-key-7',
    topicId: 'topic-fictional-home', title, obligationId, provenance: 'explicit', occurredAt: '2026-09-22T01:00:00.000Z', observedAt: '2026-09-22T01:00:00.000Z'
  });
  return { payment: (await apply('pay-invoice', 'Pay fictional invoice')).loop, response: (await apply('send-reference', 'Send fictional reference')).loop };
}

function admitAssignmentCandidate(metadata, { proposedTopic = 'Fictional home', earlierUnknown = false } = {}) {
  const plan = sourcePlan();
  plan.retainedNoteRevision = `sha256:${'a'.repeat(64)}`;
  plan.acceptedExtraction.proposedTopic = proposedTopic;
  recordIntakeSourcePlan(metadata, plan);
  const receipt = {
    schemaVersion: 1, sourceKind: 'email', sourceExternalId: plan.sourceExternalId, sourceVersion: plan.sourceVersion,
    outcomeId: 'pay-invoice', kind: 'obligation', summary: 'Topic requires review', recordedAt: '2026-09-22T01:03:00.000Z'
  };
  if (earlierUnknown) recordIntakeOutcome(metadata, { ...receipt, status: 'unknown', recordedAt: '2026-09-22T01:02:00.000Z' });
  recordIntakeOutcome(metadata, { ...receipt, status: 'unresolved-topic' });
  const projected = loadIntakeSourceAccount(metadata, receipt).account.outcomes.find(item => item.outcomeId === receipt.outcomeId);
  return { plan, receipt, request: {
    schemaVersion: 1, sourceExternalId: receipt.sourceExternalId, sourceVersion: receipt.sourceVersion, outcomeId: receipt.outcomeId,
    expectedOutcomeRevision: projected.revision, topicId: 'topic-fictional-home', expectedTopicRevision: 0
  } };
}

test('Assign and resume preflight binds the exact admitted plan to the selected Topic without publishing an effect', async () => {
  const temporary = await temporaryStateDir('command-center-intake-assignment-');
  let metadata;
  try {
    metadata = openCommandCenterMetadataService({ stateDir: temporary.path, capabilities: { notes: true } });
    addTopic(metadata);
    const { plan, receipt, request } = admitAssignmentCandidate(metadata, { proposedTopic: 'Unresolved fictional label' });
    metadata.createTopic({ topicId: 'topic-fictional-archive', name: 'Fictional archive', paraCategory: 'archive', lifecycle: 'active', createdAt: '2026-09-22T00:00:00.000Z' });
    const before = metadata.listOperations();
    assert.throws(() => inspectEmailIntakeResumeSelection(metadata, { ...request, topicId: 'topic-fictional-archive' }), { code: 'conflict' });
    const selected = inspectEmailIntakeResumeSelection(metadata, request);
    assert.deepEqual({ topicId: selected.topicId, revision: selected.expectedTopicRevision, obligation: selected.obligation, path: selected.notePath, retainedNoteRevision: selected.retainedNoteRevision }, {
      topicId: request.topicId, revision: 0, obligation: { ...plan.acceptedExtraction.obligations[0], classification: 'obligation' },
      path: plan.acceptedExtraction.notePath, retainedNoteRevision: plan.retainedNoteRevision
    });
    assert.deepEqual(metadata.listOperations(), before);
    assert.deepEqual(metadata.listOpenLoops(), []);
    assert.equal(loadIntakeSourceAccount(metadata, receipt).plan.acceptedExtraction.proposedTopic, 'Unresolved fictional label');
    assert.throws(() => inspectEmailIntakeResumeSelection(metadata, { ...request, expectedTopicRevision: 1 }), { code: 'conflict' });
    assert.throws(() => inspectEmailIntakeResumeSelection(metadata, { ...request, expectedOutcomeRevision: `sha256:${'b'.repeat(64)}` }), { code: 'conflict' });
    recordIntakeSourcePlan(metadata, { ...plan, sourceVersion: 'replacement-revision', observedAt: '2026-09-22T02:00:00.000Z' });
    assert.throws(() => inspectEmailIntakeResumeSelection(metadata, request), { code: 'conflict' });
  } finally { metadata?.close(); await temporary.cleanup(); }
});

test('Assign and resume preflight refuses an unverified earlier effect even after a late unresolved receipt', async () => {
  const temporary = await temporaryStateDir('command-center-intake-assignment-unknown-');
  let metadata;
  try {
    metadata = openCommandCenterMetadataService({ stateDir: temporary.path, capabilities: { notes: true } });
    addTopic(metadata);
    const { request } = admitAssignmentCandidate(metadata, { earlierUnknown: true });
    assert.throws(() => inspectEmailIntakeResumeSelection(metadata, request), { code: 'unknown' });
    assert.deepEqual(metadata.listOpenLoops(), []);
  } finally { metadata?.close(); await temporary.cleanup(); }
});

test('late provisional intake receipts cannot hide applied outcomes or admit a second assignment after restart', async () => {
  const temporary = await temporaryStateDir('command-center-intake-assignment-terminal-');
  let metadata;
  try {
    metadata = openCommandCenterMetadataService({ stateDir: temporary.path, capabilities: { notes: true } });
    addTopic(metadata);
    const { receipt, request } = admitAssignmentCandidate(metadata);
    const { payment, response } = await addEffects(metadata);
    recordIntakeOutcome(metadata, { ...receipt, status: 'applied', loopId: payment.loopId, recordedAt: '2026-09-22T01:04:00.000Z' });
    recordIntakeOutcome(metadata, { ...receipt, outcomeId: 'send-reference', status: 'applied', loopId: response.loopId });
    recordIntakeOutcome(metadata, { ...receipt, status: 'failed', recordedAt: '2026-09-22T01:06:00.000Z' });
    metadata.close();
    metadata = openCommandCenterMetadataService({ stateDir: temporary.path, capabilities: { notes: true } });
    const statuses = loadIntakeSourceAccount(metadata, receipt).account.outcomes.map(outcome => [outcome.outcomeId, outcome.status, outcome.loopId]);
    assert.deepEqual(statuses.slice(0, 2), [['pay-invoice', 'applied', payment.loopId], ['send-reference', 'applied', response.loopId]]);
    assert.throws(() => inspectEmailIntakeResumeSelection(metadata, request), { code: 'conflict' });
  } finally { metadata?.close(); await temporary.cleanup(); }
});

test('Assign and resume commits only the selected obligation and replays its exact receipt after reopen', async () => {
  const temporary = await temporaryStateDir('command-center-intake-resume-commit-');
  let metadata;
  const open = () => openCommandCenterMetadataService({ stateDir: temporary.path, capabilities: { notes: true } });
  try {
    metadata = open();
    addTopic(metadata);
    metadata.createTopic({ topicId: 'topic-fictional-project', name: 'Fictional project', paraCategory: 'project', lifecycle: 'active', createdAt: '2026-09-22T00:00:00.000Z' });
    const { plan, receipt, request } = admitAssignmentCandidate(metadata);
    metadata.createSourceReference({ version: 1, referenceId: 'note:fictional-retained', topicId: 'topic-fictional-project', sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: '/fictional/Inbox/reference.md', observedRevision: plan.retainedNoteRevision });
    const capture = createCommitmentCaptureService({ metadata });
    const sibling = { schemaVersion: 1, logicalOperationId: 'capture-sibling', sourceKind: 'email', sourceExternalId: plan.sourceExternalId, sourceVersion: plan.sourceVersion,
      topicId: 'topic-fictional-home', title: 'Send fictional reference', obligationId: 'send-reference', provenance: 'explicit', occurredAt: plan.observedAt, observedAt: plan.observedAt };
    const { loop: siblingLoop } = await capture.capture(sibling);
    recordIntakeOutcome(metadata, { ...receipt, outcomeId: sibling.obligationId, status: 'applied', summary: sibling.title, loopId: siblingLoop.loopId });
    const original = loadIntakeSourceAccount(metadata, receipt);
    const input = { schemaVersion: 1, logicalOperationId: 'resume-fictional', principalId: 'operator-fictional',
      selection: { ...request, topicId: 'topic-fictional-project' }, sourceReferenceId: 'note:fictional-retained', observedAt: '2026-09-22T01:05:00.000Z' };
    const authority = { assertCurrent() {}, assertEvidenceCurrent(evidence) {
      assert.deepEqual(evidence, { topicId: 'topic-fictional-project', referenceId: 'note:fictional-retained', path: plan.acceptedExtraction.notePath, revision: plan.retainedNoteRevision });
    } };

    const result = metadata.commitEmailIntakeResume(input, authority);
    assert.equal(result.status, 'applied');
    assert.equal(metadata.getOpenLoop(result.loopId).topicId, 'topic-fictional-project');
    const after = loadIntakeSourceAccount(metadata, receipt);
    assert.deepEqual(after.plan, original.plan);
    assert.deepEqual(after.account.outcomes[1], original.account.outcomes[1]);
    assert.equal(after.account.outcomes[0].loopId, result.loopId);

    metadata.close();
    metadata = open();
    assert.deepEqual(metadata.commitEmailIntakeResume({ ...input, observedAt: '2026-09-23T00:00:00.000Z' }, authority), result);
    assert.throws(() => metadata.commitEmailIntakeResume({ ...input, logicalOperationId: 'competing-resume' }, authority), { code: 'conflict' });
    assert.throws(() => metadata.commitEmailIntakeResume({ ...input, principalId: 'different-operator' }, authority), { code: 'open-loop-intent-mismatch' });
    await assert.rejects(() => createCommitmentCaptureService({ metadata }).capture({
      ...sibling, logicalOperationId: 'stale-producer-capture', obligationId: 'pay-invoice', title: 'Pay fictional invoice'
    }), { code: 'open-loop-observation-conflict' });
    assert.deepEqual(loadIntakeSourceAccount(metadata, receipt), after);
  } finally {
    metadata?.close();
    await temporary.cleanup();
  }
});

test('Assign and resume rolls back the effect and accounting when Note authority is lost before commit', async () => {
  const temporary = await temporaryStateDir('command-center-intake-resume-fence-');
  let metadata;
  try {
    metadata = openCommandCenterMetadataService({ stateDir: temporary.path, capabilities: { notes: true } });
    addTopic(metadata);
    const { plan, receipt, request } = admitAssignmentCandidate(metadata);
    metadata.createSourceReference({ version: 1, referenceId: 'note:fictional-retained', topicId: request.topicId, sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: '/fictional/Inbox/reference.md', observedRevision: plan.retainedNoteRevision });
    const input = { schemaVersion: 1, logicalOperationId: 'resume-revoked', principalId: 'operator-fictional',
      selection: request, sourceReferenceId: 'note:fictional-retained', observedAt: plan.observedAt };
    let checks = 0;
    assert.throws(() => metadata.commitEmailIntakeResume(input, { assertCurrent() {}, assertEvidenceCurrent() {
      checks += 1;
      if (checks === 2) throw new Error('Note authority changed');
    } }), /Note authority changed/);
    assert.equal(checks, 2);
    assert.deepEqual(metadata.listOpenLoopObservations(), []);
    assert.equal(loadIntakeSourceAccount(metadata, receipt).account.outcomes[0].status, 'unresolved-topic');
    const result = metadata.commitEmailIntakeResume(input, { assertCurrent() {}, assertEvidenceCurrent() {} });
    assert.equal(result.status, 'applied');
  } finally {
    metadata?.close();
    await temporary.cleanup();
  }
});

for (const refusal of ['source-recovery', 'not-found', 'conflict']) {
  test(`authenticated Intake owner reconciles once after a late ${refusal} Note refusal`, async () => {
    const temporary = await temporaryStateDir('command-center-intake-resume-owner-');
    let metadata;
    try {
      metadata = openCommandCenterMetadataService({ stateDir: temporary.path, capabilities: { notes: true } });
      addTopic(metadata);
      const { plan, receipt, request } = admitAssignmentCandidate(metadata);
      metadata.createSourceReference({ version: 1, referenceId: 'folder:fictional', topicId: request.topicId, sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: '/fictional' });
      metadata.createSourceReference({ version: 1, referenceId: 'note:fictional-retained', topicId: request.topicId, sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: '/fictional/Inbox/reference.md', observedRevision: plan.retainedNoteRevision });
      const { createEmailIntakeResumeOwner } = await import('../src/open-loops/intake-resume.mjs');
      const { invokeBridgeMethod } = await import('../src/bridge/register.mjs');
      const input = { ...request, logicalOperationId: 'dcb5ebc9-dc2e-4890-9a78-47d3a222e226' };
      const authority = { principalId: 'operator-fictional', assertCurrent() {} };
      let checks = 0;
      const firstFenceEntered = Promise.withResolvers();
      const refuseFirstFence = Promise.withResolvers();
      let first = true;
      const owner = createEmailIntakeResumeOwner({ metadata, sourceService: {
        async commitWithExactNoteRevision(evidence, commit) {
          assert.deepEqual(evidence, { schemaVersion: 1, topicId: request.topicId, referenceId: 'note:fictional-retained', observedRevision: plan.retainedNoteRevision, path: 'Inbox/reference.md' });
          if (first) {
            first = false;
            firstFenceEntered.resolve();
            await refuseFirstFence.promise;
            throw sourceError(refusal, 'The fictional retained Note no longer matches.');
          }
          return commit(() => { checks += 1; });
        }
      } });
      const invoke = (suffix, value, caller = authority) => invokeBridgeMethod({
        intakeResumeApply: (params, runtime) => owner.apply(params, runtime.authority),
        intakeResumeReconcile: (params, runtime) => owner.reconcile(params, runtime.authority)
      }, 'command-center.v1.intake-resume.' + suffix, value, null, caller.principalId, { authority: caller });
      assert.deepEqual(await invoke('reconcile', input), { schemaVersion: 1, status: 'unknown' });
      assert.equal(checks, 0);
      const late = invoke('apply', input);
      await firstFenceEntered.promise;
      let result;
      try { result = await invoke('apply', input); }
      finally { refuseFirstFence.resolve(); }
      assert.deepEqual(await late, result, 'The late refusal must recover the exact concurrent receipt.');
      assert.equal(result.status, 'applied');
      assert.equal(checks, 2);
      assert.deepEqual(await invoke('reconcile', input), result);
      assert.deepEqual(await invoke('apply', input), result);
      assert.equal(checks, 2);
      await assert.rejects(() => invoke('reconcile', input, { principalId: 'foreign-operator', assertCurrent() {} }), { code: 'open-loop-intent-mismatch' });
      assert.equal(loadIntakeSourceAccount(metadata, receipt).account.outcomes[0].loopId, result.loopId);
      assert.equal(metadata.listOpenLoops().length, 1);
    } finally {
      metadata?.close();
      await temporary.cleanup();
    }
  });
}

test('a producer with an older account converges on the exact operator assignment and continues its sibling', async () => {
  const temporary = await temporaryStateDir('command-center-intake-competing-producer-');
  let metadata;
  try {
    metadata = openCommandCenterMetadataService({ stateDir: temporary.path, capabilities: { notes: true } });
    addTopic(metadata);
    metadata.createTopic({ topicId: 'topic-fictional-project', name: 'Fictional project', paraCategory: 'project', lifecycle: 'active', createdAt: '2026-09-22T00:00:00.000Z' });
    const { plan, receipt, request } = admitAssignmentCandidate(metadata);
    const noteAt = (topicId, referenceId, folder) => metadata.createSourceReference({ version: 1, referenceId, topicId, sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: folder + '/Inbox/reference.md', observedRevision: plan.retainedNoteRevision });
    noteAt('topic-fictional-home', 'note:fictional-producer', '/fictional/producer');
    noteAt('topic-fictional-project', 'note:fictional-operator', '/fictional/operator');
    const capture = createCommitmentCaptureService({ metadata });
    const originalPlan = loadIntakeSourceAccount(metadata, receipt).plan;
    let assignment;
    const producer = createProducerIntakeAdapter({
      processorVersion: plan.processorVersion, now: () => '2026-09-22T01:08:00.000Z',
      extract() { assert.fail('The accepted plan must not be replaced'); },
      loadIntakeSourceAccount: input => loadIntakeSourceAccount(metadata, input),
      resolveTopic() { return { topicId: 'topic-fictional-home', evidence: { sourceReferenceId: 'note:fictional-producer', path: plan.acceptedExtraction.notePath, revision: plan.retainedNoteRevision } }; },
      saveSourceNote() { assert.fail('The existing Note must not be replaced'); },
      async captureSourceCommitment(params) {
        if (!assignment) assignment = metadata.commitEmailIntakeResume({
          schemaVersion: 1, logicalOperationId: 'operator-racing-fictional-producer', principalId: 'operator-fictional',
          selection: { ...request, topicId: 'topic-fictional-project' }, sourceReferenceId: 'note:fictional-operator', observedAt: '2026-09-22T01:07:00.000Z'
        }, { assertCurrent() {}, assertEvidenceCurrent() {} });
        return capture.capture({ ...params, schemaVersion: 1, logicalOperationId: 'producer-' + params.obligationId, observedAt: '2026-09-22T01:08:00.000Z', occurredAt: plan.observedAt });
      },
      captureChatCommitment() { assert.fail('Only the admitted email applies'); },
      recordIntakeSourcePlan(input) { return recordIntakeSourcePlan(metadata, { ...input, schemaVersion: 1 }); },
      recordIntakeOutcome(input) { return recordIntakeOutcome(metadata, { ...input, schemaVersion: 1 }); },
      recordIntakeReceipt(input) { return recordIntakeReceipt(metadata, { ...input, schemaVersion: 1 }); }
    });
    const result = await producer.process({ runId: 'fixture-producer-race', nextExpectedAt: '2026-09-23T01:00:00.000Z',
      records: [{ schemaVersion: 1, sourceKind: 'email', sourceExternalId: plan.sourceExternalId, sourceVersion: plan.sourceVersion,
        checkpoint: plan.checkpoint, rawText: 'Fictional already admitted email', retainedNoteRevision: plan.retainedNoteRevision }]
    });
    assert.equal(result.status, 'healthy-processed');
    assert.equal(result.checkpoint, plan.checkpoint);
    assert.equal(result.actionableCount, 1);
    const stored = loadIntakeSourceAccount(metadata, receipt);
    assert.deepEqual(stored.plan, originalPlan);
    assert.equal(stored.account.outcomes[0].loopId, assignment.loopId);
    assert.equal(metadata.getOpenLoop(assignment.loopId).topicId, 'topic-fictional-project');
    assert.equal(metadata.getOpenLoop(stored.account.outcomes[1].loopId).topicId, 'topic-fictional-home');
    assert.equal(metadata.listOpenLoops().length, 2);
  } finally {
    metadata?.close();
    await temporary.cleanup();
  }
});
