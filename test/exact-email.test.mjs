import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { hasSelectedEmailReceipt, selectedCheckpoint, selectedEmailRun, findIntakeContinuation, requireExactEmailAdmission, recordExactEmailReceipt, recordIntakeReceipt } from '../src/open-loops/intake-receipt.mjs';
import { normalizeProducerIntakePlan, producerIntakePlanDigest } from '../src/open-loops/producer-intake-plan.mjs';

const observedAt = '2026-10-01T12:00:00Z';
const scope = { accountBinding: 'fictional-account', folders: ['inbox'], sinceUtc: observedAt,
  beforeUtc: '2026-10-01T12:01:00Z', maxMessages: 1, batchKind: 'canary' };
const obligation = { obligationId: 'invoice', title: 'Review fictional invoice', classification: 'obligation',
  obligationKind: 'payment', provenance: 'explicit' };
const acceptedExtraction = { schemaVersion: 1, proposedTopic: 'Fictional', notePath: 'Bills/example.md',
  knowledgeMarkdown: '', obligations: [obligation] };
const record = { schemaVersion: 1, sourceExternalId: 'fictional', sourceVersion: 'v1', checkpoint: 'message:one',
  retainedNoteRevision: 'sha256:' + '1'.repeat(64), acceptedExtraction };
const plan = { schemaVersion: 1, purpose: 'command-center-exact-email', sourceKind: 'email', runId: 'exact-1', exactReviewDigest: 'sha256:' + 'a'.repeat(64),
  sourceNamespace: 'fictional', processorVersion: 'exact-v1', scope, records: [record] };

test('exact email is a distinct, single approved payment with no scheduled coverage', () => {
  const normalized = normalizeProducerIntakePlan(plan);
  assert.equal(producerIntakePlanDigest(plan), producerIntakePlanDigest(normalized));
  assert.equal(normalized.nextExpectedAt, undefined);
  assert.notEqual(producerIntakePlanDigest(plan), producerIntakePlanDigest({ ...plan, exactReviewDigest: 'sha256:' + 'b'.repeat(64) }));
  for (const change of [{ exactReviewDigest: undefined }, { exactReviewDigest: 'bad' }, { nextExpectedAt: observedAt }, { enumeration: {} }, { records: [] },
    { scope: { ...scope, maxMessages: 2 } }, { scope: { ...scope, folders: ['inbox', 'other'] } },
    { records: [record, { ...record, sourceExternalId: 'second' }] }, { purpose: 'command-center-producer-intake' }]) {
    assert.throws(() => normalizeProducerIntakePlan({ ...plan, ...change }), { code: 'producer-plan-invalid' });
  }
  for (const obligations of [[], [obligation, obligation], [{ ...obligation, provenance: 'inferred' }],
    [{ ...obligation, obligationKind: 'task' }]]) {
    assert.throws(() => normalizeProducerIntakePlan({ ...plan, records: [{ ...record,
      acceptedExtraction: { ...acceptedExtraction, obligations } }] }), { code: 'producer-plan-invalid' });
  }
});

test('one-shot receipts survive restart and cannot replace a paused Inbox continuation', async t => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'exact-intake-'));
  const open = () => openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
  let db = open();
  t.after(async () => { db.close(); await rm(stateDir, { recursive: true, force: true }); });
  const base = { schemaVersion: 1, sourceKind: 'email', runId: plan.runId, status: 'pending',
    checkpoint: 'start', observedAt, processedCount: 0, actionableCount: 0, noteCount: 0 };
  const continuation = { scopeId: 'ordinary', cursor: 'ordinary-page', remainingCount: 2, failedReadCount: 0, scanCapReached: true };
  const scheduled = recordIntakeReceipt(db, { ...base, status: 'incomplete', continuation, nextExpectedAt: scope.beforeUtc });
  const input = { ...base, scope, planDigest: producerIntakePlanDigest(plan) };
  assert.throws(() => recordIntakeReceipt(db, input), { code: 'invalid-request' });
  assert.throws(() => recordExactEmailReceipt(db, { ...input, continuation }), { code: 'invalid-request' });
  const first = recordExactEmailReceipt(db, input);
  assert.throws(() => requireExactEmailAdmission(db, input.runId, input.planDigest), { code: 'conflict' });
  assert.notEqual(first.logicalOperationId, scheduled.logicalOperationId);
  recordExactEmailReceipt(db, { ...input, runId: 'different' });
  db.close();
  db = open();
  const done = recordExactEmailReceipt(db, { ...input, status: 'healthy-processed', lastSuccessfulAt: observedAt,
    processedCount: 1, actionableCount: 1 });
  requireExactEmailAdmission(db, input.runId, input.planDigest);
  assert.throws(() => requireExactEmailAdmission(db, input.runId, 'sha256:' + '3'.repeat(64)), { code: 'conflict' });
  assert.equal(done.disposition, 'updated');
  assert.equal(recordExactEmailReceipt(db, input).disposition, 'duplicate');
  assert.throws(() => recordExactEmailReceipt(db, { ...input, planDigest: 'sha256:' + '2'.repeat(64) }), { code: 'intent-mismatch' });
  assert.deepEqual(findIntakeContinuation(db, 'email'), continuation);
  assert.equal(db.listOperations().filter(op => op.operationKind === 'intake-receipt.email.v1').length, 1);
});

test('selected requests require explicit reviewed obligations and exact source binding', () => {
  const request = { ...obligation, obligationId: 'd'.repeat(64), obligationKind: undefined };
  const accountBinding = 'sha256:' + 'c'.repeat(64);
  const selected = { ...plan, scope: { ...scope, accountBinding }, runId: 'outlook-exact-' + request.obligationId,
    processorVersion: 'outlook-selected-reply-v2', sourceNamespace: 'microsoft-graph:' + accountBinding,
    records: [{ ...record, checkpoint: 'selected:' + 'e'.repeat(64), acceptedExtraction: { ...acceptedExtraction, obligations: [request] } }] };
  for (const kind of ['reply', 'approval']) normalizeProducerIntakePlan({ ...selected, processorVersion: 'outlook-selected-' + kind + '-v2' });
  for (const change of [{ processorVersion: 'exact-v1' }, { records: [record] }, { sourceNamespace:'wrong' }])
    assert.throws(() => normalizeProducerIntakePlan({ ...selected, ...change }), { code: 'producer-plan-invalid' });
});

test('selected retries keep failures immutable and authorize only the matching source intent', async t => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'selected-retry-'));
  const db = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
  t.after(async () => { db.close(); await rm(stateDir, { recursive: true, force: true }); });
  const original = 'outlook-exact-invoice';
  const source = { ...record, processorVersion: 'outlook-selected-payment-v2' };
  const input = { schemaVersion: 1, sourceKind: 'email', runId: original, status: 'failed', checkpoint: 'start',
    planDigest: producerIntakePlanDigest(plan), scope, observedAt, processedCount: 1, actionableCount: 0, noteCount: 0 };
  recordExactEmailReceipt(db, input);
  assert.throws(() => selectedEmailRun(db, original, 'sha256:' + 'f'.repeat(64)), { code: 'conflict' });
  const runId = selectedEmailRun(db, original, input.planDigest);
  assert.notEqual(runId, original);
  assert.equal(hasSelectedEmailReceipt(db, 'invoice', source), false);
  recordExactEmailReceipt(db, { ...input, runId, checkpoint: selectedCheckpoint(source), status: 'healthy-processed',
    lastSuccessfulAt: observedAt, actionableCount: 1 });
  assert.equal(selectedEmailRun(db, original, input.planDigest), runId);
  assert.equal(hasSelectedEmailReceipt(db, 'invoice', source), true);
  for (const field of ['sourceExternalId', 'sourceVersion', 'processorVersion', 'retainedNoteRevision', 'checkpoint'])
    assert.equal(hasSelectedEmailReceipt(db, 'invoice', { ...source, [field]: 'changed' }), false);
  assert.equal(hasSelectedEmailReceipt(db, 'invoice', { ...source, acceptedExtraction: { ...acceptedExtraction, proposedTopic: 'Other' } }), false);
  assert.throws(() => requireExactEmailAdmission(db, original, input.planDigest), { code: 'conflict' });
});
