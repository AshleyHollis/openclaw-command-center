import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerBridgeMethods } from '../src/bridge/register.mjs';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { createCommitmentCaptureService } from '../src/open-loops/commitment-capture.mjs';
import { recordIntakeOutcome, recordIntakeSourcePlan } from '../src/open-loops/intake-accounting.mjs';
import { createIntakeReviewService } from '../src/open-loops/intake-review.mjs';

const timestamp = minute => new Date(Date.UTC(2026, 10, 19, 0, minute)).toISOString();

function admit(metadata, index, status, evidence = {}) {
  const source = { schemaVersion: 1, sourceKind: 'email', sourceExternalId: `fictional-message-${index}`, sourceVersion: 'fictional-revision' };
  const expected = [
    { outcomeId: 'primary', kind: 'obligation' },
    { outcomeId: 'independent', kind: 'no-action' }
  ];
  recordIntakeSourcePlan(metadata, {
    ...source, checkpoint: 'fictional-provider-page', observedAt: timestamp(index), processorVersion: 'fictional-processor',
    acceptedExtraction: {
      schemaVersion: 1, notePath: 'Invoices/fixture.md', knowledgeMarkdown: '', proposedTopic: 'Fictional review topic',
      obligations: [{ obligationId: 'primary', title: 'Fictional obligation', provenance: 'explicit' }],
      noAction: { outcomeId: 'independent', summary: 'Fictional resolved sibling' }
    },
    outcomes: expected,
    enumeration: { scope: 'bounded', scannedCount: 30, remainingCount: 0, failedReadCount: 2, scanCapReached: false, scopeId: 'fictional-mailbox', resumeCursor: 'fictional-next-page' }
  });
  const receipt = { ...source, outcomeId: 'primary', kind: 'obligation', summary: `Fictional outcome ${index}`, recordedAt: timestamp(index), ...evidence };
  if (status) recordIntakeOutcome(metadata, { ...receipt, status });
  recordIntakeOutcome(metadata, {
    ...source, outcomeId: 'independent', kind: 'no-action', recordedAt: timestamp(index), status: 'no-action', summary: 'Fictional resolved sibling'
  });
  return receipt;
}

async function fixture(t, notesRead) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cc-intake-review-'));
  const metadata = openCommandCenterMetadataService({ stateDir: dir, capabilities: { notes: true } });
  t.after(async () => { metadata.close(); await rm(dir, { recursive: true, force: true }); });
  const service = createIntakeReviewService({ metadata, sourceService: notesRead && { notesRead } });
  const methods = new Map();
  registerBridgeMethods({ registerGatewayMethod: (method, handler, options) => methods.set(method, { handler, options }) }, {
    intakeReviewList: (input, runtime) => service.list(input, runtime.assertCurrent),
    intakeReviewGet: (input, runtime) => service.get(input, runtime.assertCurrent)
  }, { mutationsAllowed: false });
  const client = { connId: 'fictional-client', connect: { role: 'operator', scopes: ['operator.read'] } };
  const context = { authenticated: true };
  async function request(action, params = {}) {
    let result;
    const { handler, options } = methods.get(`command-center.v1.intake-review.${action}`);
    assert.equal(options.scope, 'operator.read');
    await handler({ req: { id: 'fixture-request' }, client, context, params: { schemaVersion: 1, ...params }, respond: (...args) => { result = args; } });
    return result[0] ? { result: result[1].result } : { error: result[2] };
  }
  return { metadata, client, context, request };
}

test('the authenticated Intake review pages oldest-first across the ten recent source limit, preserving siblings and concurrent resolutions', async t => {
  const { metadata, client, request } = await fixture(t);
  const old = admit(metadata, 0, 'unresolved-topic');
  for (let index = 1; index <= 42; index++) admit(metadata, index, index % 2 ? 'failed' : 'unknown');
  admit(metadata, 43); // A missing outcome is neither a failed nor an uncertain receipt.
  const crossScope = admit(metadata, 44, 'failed', { topicId: 'fictional-inaccessible-topic' });
  const before = metadata.listOperations();
  const { result: first } = await request('list', { limit: 2 });
  assert.equal(first.total, 43);
  assert.deepEqual(first.rows.map(row => row.summary), ['Fictional outcome 0', 'Fictional outcome 1']);
  assert.ok(first.nextCursor);
  assert.equal(first.rows[0].sourceExternalId, undefined);
  const { result: receipt } = await request('get', { receiptId: first.rows[0].receiptId });
  assert.equal(receipt.selection.sourceExternalId, old.sourceExternalId);
  assert.match(receipt.selection.expectedOutcomeRevision, /^sha256:[a-f0-9]{64}$/u);
  assert.deepEqual(receipt.source, { availability: 'unavailable' });
  const { result: uncertain } = await request('list', { reason: 'unknown', limit: 50 });
  assert.equal(uncertain.total, 21);
  assert.ok(uncertain.rows.every(row => row.status === 'unknown' && row.summary !== crossScope.summary));
  assert.equal((await request('list', { cursor: first.nextCursor, reason: 'unknown' })).error.code, 'invalid-request');
  assert.deepEqual(metadata.listOperations(), before);
  assert.deepEqual(metadata.listOpenLoops(), []);
  admit(metadata, 45, 'failed');
  const topicId = 'topic-fictional-review';
  metadata.createTopic({ topicId, name: 'Fictional review topic', paraCategory: 'project', lifecycle: 'active', createdAt: timestamp(46) });
  const capture = createCommitmentCaptureService({ metadata });
  const { loop } = await capture.capture({
    schemaVersion: 1, logicalOperationId: 'fictional-review-capture', topicId,
    sourceKind: old.sourceKind, sourceExternalId: old.sourceExternalId, sourceVersion: old.sourceVersion,
    obligationId: old.outcomeId, title: 'Fictional obligation', provenance: 'explicit',
    occurredAt: old.recordedAt, observedAt: timestamp(46)
  });
  recordIntakeOutcome(metadata, { ...old, status: 'applied', loopId: loop.loopId, recordedAt: timestamp(46) });
  const { result: second } = await request('list', { cursor: first.nextCursor, limit: 2 });
  assert.equal(second.total, 43);
  assert.deepEqual(second.rows.map(row => row.summary), ['Fictional outcome 2', 'Fictional outcome 3']);
  assert.equal((await request('get', { receiptId: first.rows[0].receiptId })).error.code, 'not-found');
  client.connect.scopes = [];
  const revoked = await request('list', { cursor: second.nextCursor });
  assert.equal(revoked.error.code, 'unauthenticated');
  assert.equal(revoked.result, undefined);
});

test('an exact retained Note is checked without observation and a revoked request publishes neither receipt nor source', async t => {
  let onRead;
  const { metadata, context, request } = await fixture(t, async input => {
    assert.equal(input.observe, false);
    assert.equal(input.path, 'Invoices/fixture.md');
    assert.equal(input.observedRevision, 'fictional-note-revision');
    onRead?.();
    return { path: input.path, revision: input.observedRevision, text: 'Fictional private Note content' };
  });
  metadata.createTopic({ topicId: 'fictional-home', name: 'Fictional home', lifecycle: 'active', paraCategory: 'project', createdAt: timestamp(0) });
  metadata.createTopic({ topicId: 'fictional-foreign', name: 'Fictional other Topic', lifecycle: 'active', paraCategory: 'area', createdAt: timestamp(0) });
  metadata.createSourceReference({
    version: 1, topicId: 'fictional-home', referenceId: 'fictional-note', sourceSystem: 'obsidian', sourceKind: 'note',
    externalSourceId: 'fictional-vault/Invoices/fixture.md', observedRevision: 'fictional-note-revision', createdAt: timestamp(0)
  });
  admit(metadata, 1, 'failed', { topicId: 'fictional-home', sourceReferenceId: 'fictional-note', sourcePath: 'Invoices/fixture.md', sourceReferenceVersion: 'fictional-note-revision' });
  admit(metadata, 2, 'failed', { topicId: 'fictional-home', sourceReferenceId: 'fictional-note', sourcePath: 'Invoices/fixture.md', sourceReferenceVersion: 'stale-note-revision' });
  admit(metadata, 3, 'failed', { topicId: 'fictional-foreign', sourceReferenceId: 'fictional-note', sourcePath: 'Invoices/fixture.md', sourceReferenceVersion: 'fictional-note-revision' });
  const { result: page } = await request('list');
  assert.equal(page.rows.length, 2);
  assert.equal(page.total, 2);
  const { result: available } = await request('get', { receiptId: page.rows[0].receiptId });
  assert.deepEqual(available.source, { availability: 'available', topicId: 'fictional-home', sourceReferenceId: 'fictional-note', sourcePath: 'Invoices/fixture.md', sourceVersion: 'fictional-note-revision' });
  assert.equal(JSON.stringify(available).includes('Fictional private Note content'), false);
  assert.deepEqual((await request('get', { receiptId: page.rows[1].receiptId })).result.source, { availability: 'unavailable' });
  onRead = () => { context.authenticated = false; };
  const revoked = await request('get', { receiptId: page.rows[0].receiptId });
  assert.equal(revoked.error.code, 'unauthenticated');
  assert.equal(revoked.result, undefined);
});
