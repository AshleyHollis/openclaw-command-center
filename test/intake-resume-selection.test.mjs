import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { createCommitmentCaptureService } from '../src/open-loops/commitment-capture.mjs';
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
    const before = metadata.listOperations();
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
