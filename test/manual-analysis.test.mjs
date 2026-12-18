import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { createAuthoritativeSourceService } from '../src/sources/service.mjs';
import { createManualTopicAnalysisProvider } from '../src/topics/analysis-provider.mjs';

const capabilities = { notes: true, sessions: true, scheduler: true, activity: true, search: true, analysis: true, attention: true };
const marker = () => `note-folder:2:${randomUUID()}:${'b'.repeat(64)}`;

async function fixture(t) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-manual-analysis-'));
  const metadata = openCommandCenterMetadataService({ stateDir, capabilities });
  const analysisProvider = createManualTopicAnalysisProvider({ metadata, assertCurrent() {} });
  const service = createAuthoritativeSourceService({ metadata, capabilities, analysisProvider });
  t.after(async () => {
    service.close();
    metadata.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  function create(topicId, name, paraCategory = 'area') {
    metadata.createTopic({ topicId, name, paraCategory, lifecycle: 'active' });
    const referenceId = `folder-${topicId}`;
    metadata.createSourceReference({ version: 1, referenceId, topicId, sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: referenceId });
    metadata.setSourceLocator({ referenceId, locator: path.join(stateDir, topicId), observedRevision: marker() });
    return { topicId, input: {}, logicalOperationId: randomUUID() };
  }
  return { stateDir, metadata, service, create };
}

test('the first manual run evaluates the exact Topic and records one evidenced proposal without applying it', async t => {
  const { metadata, service, create } = await fixture(t);
  const input = create('fictional-one', 'Project: Fictional map layout');
  const before = metadata.getTopic(input.topicId);
  assert.equal((await service.analysisRead(input)).status, 'ready');
  const { value } = await service.analysisRun(input);
  const status = await service.analysisRead(input);
  assert.equal(status.status, 'applied');
  assert.equal(status.analysisId, value.analysisId);
  assert.equal(status.evaluatedCount, 1);
  assert.equal(status.proposalCount, 1);
  const [proposal] = status.proposals;
  assert.equal(proposal.operation, 'recategorize');
  assert.equal(proposal.paraCategory, 'project');
  assert.match(proposal.reason, /Project/u);
  assert.match(proposal.evidence[0], /authoritative Topic name/u);
  assert.equal(metadata.getTopicProposal(proposal.proposalId).state, 'pending');
  const [fact] = metadata.listTopicAnalysisEvidence(proposal.proposalId, { currentOnly: true });
  assert.equal(fact.sourceId, 'folder-fictional-one');
  assert.equal(fact.sourceRevision, metadata.getSourceLocator(fact.sourceId).observedRevision);
  assert.deepEqual(metadata.getTopic(input.topicId), before);
  assert.equal(metadata.getActivity(`activity:topic-analysis:${status.analysisId}`).topicId, input.topicId);
  assert.equal(metadata.getOperation(input.logicalOperationId).resultIdentity, status.analysisId);
  assert.doesNotMatch(JSON.stringify(status), /map layout|folder-fictional-one|note-folder:2:/u);
});

test('renamed Topics and rebound folders invalidate prior reports and retire obsolete pending suggestions', async t => {
  const { metadata, service, create } = await fixture(t);
  const input = create('fictional-a', 'Archive: Fictional cards');
  await service.analysisRun(input);
  const [original] = (await service.analysisRead(input)).proposals;
  assert.equal(original.operation, 'archive');
  const locator = metadata.getSourceLocator('folder-fictional-a');
  metadata.setSourceLocator({ referenceId: locator.referenceId, locator: locator.locator, observedRevision: marker() });
  assert.equal((await service.analysisRead(input)).status, 'ready');
  metadata.setTopicName({ topicId: input.topicId, expectedRevision: 0, name: 'Fictional cards' });
  await service.analysisRun({ ...input, logicalOperationId: randomUUID() });
  const quiet = await service.analysisRead(input);
  assert.equal(quiet.evaluatedCount, 1);
  assert.deepEqual(quiet.proposals, []);
  assert.equal(metadata.getTopicProposal(original.proposalId).state, 'superseded');
  metadata.setTopicName({ topicId: input.topicId, expectedRevision: 1, name: 'Archive: Fictional revised cards' });
  assert.equal((await service.analysisRead(input)).status, 'ready');
  await service.analysisRun({ ...input, logicalOperationId: randomUUID() });
  assert.equal((await service.analysisRead(input)).proposalCount, 1);
  assert.equal(metadata.getTopicProposal(original.proposalId).revision, 2);
});

test('revoked authority rolls back the whole operation and an authorized retry recovers exactly once', async t => {
  const { metadata, service, create } = await fixture(t);
  const input = create('fictional-check', 'Resource: Fictional designs');
  const revoked = { assertCurrent() {
    if (metadata.getLatestManualAnalysis(input.topicId)) throw Object.assign(new Error('Request is obsolete.'), { code: 'unauthenticated' });
  } };
  await assert.rejects(service.analysisRun(input, revoked), { code: 'unauthenticated' });
  assert.equal(metadata.getOperation(input.logicalOperationId).state, 'pending');
  assert.deepEqual(metadata.listActivity(input.topicId), []);
  assert.deepEqual(metadata.listTopicAnalysisRuns(), []);
  assert.deepEqual(metadata.listTopicProposals(), []);
  assert.deepEqual(metadata.listTopicAnalysisEvidence(), []);
  const [retry, concurrent] = await Promise.all([service.analysisRun(input), service.analysisRun(input)]);
  assert.deepEqual(concurrent.value, retry.value);
  const completed = metadata.getOperation(input.logicalOperationId);
  assert.equal(completed.state, 'applied');
  assert.deepEqual((await service.analysisRun(input)).value, retry.value);
  assert.equal(metadata.listTopicAnalysisRuns().length, 1);
  assert.equal(metadata.listActivity(input.topicId).length, 1);
  assert.equal(metadata.listTopicProposals().length, 1);
  assert.equal(metadata.listTopicAnalysisEvidence().length, 1);
  await assert.rejects(service.analysisRead(input, revoked), { code: 'unauthenticated' });
  await assert.rejects(service.analysisRun(input, revoked), { code: 'unauthenticated' });
});

test('a reopened coordinator recovers an interrupted result by exact operation and Topic', async t => {
  const { stateDir, metadata, service, create } = await fixture(t);
  const input = create('fictional-reopen', 'Project: Fictional displays');
  const result = await service.analysisRun(input);
  const before = await service.analysisRead(input);
  const completed = metadata.getOperation(input.logicalOperationId);
  metadata.recordOperation({ ...completed, state: 'pending', resultIdentity: null, observedRevision: null });
  const reopened = openCommandCenterMetadataService({ stateDir, capabilities });
  const next = createAuthoritativeSourceService({ metadata: reopened, capabilities,
    analysisProvider: createManualTopicAnalysisProvider({ metadata: reopened, assertCurrent() {} }) });
  try {
    assert.deepEqual((await next.analysisRun(input)).value, result.value);
    assert.deepEqual(await next.analysisRead(input), before);
    assert.equal(reopened.listTopicAnalysisRuns().length, 1);
    assert.equal(reopened.listActivity().length, 1);
    assert.equal(reopened.getOperation(input.logicalOperationId).state, 'applied');
  } finally { next.close(); reopened.close(); }
});

test('27 independent Topics, unchanged reruns and large unrelated source sets never share results or schedule analysis', async t => {
  const { metadata, service, create } = await fixture(t);
  const inputs = Array.from({ length: 27 }, (_, index) => create(`fictional-item-${index}`,
    index === 0 ? 'Archive: Fictional checklist' : index === 1 ? 'Resource: Fictional map' :
    index === 2 ? 'Area: Fictional diagrams' : `Fictional project ${index} with archive notes`));
  const [first, second] = inputs;
  for (let i = 0; i < 105; i++) metadata.createSourceReference({
    version: 1, referenceId: `a-unrelated-${i}`, topicId: first.topicId, sourceSystem: 'fictional', sourceKind: 'record',
    externalSourceId: `fictional-external-${i}`, observedRevision: 'fictional-r1'
  });
  const initial = metadata.listTopics();
  const [firstRun, ...others] = await Promise.all(inputs.map(input => service.analysisRun(input)));
  const reports = await Promise.all(inputs.map(input => service.analysisRead(input)));
  assert.deepEqual(reports.map(report => report.analysisId), [firstRun, ...others].map(result => result.value.analysisId));
  assert.equal(new Set(reports.map(report => report.analysisId)).size, 27);
  assert.equal(reports.filter(report => report.evaluatedCount === 1).length, 27);
  assert.deepEqual(reports.slice(0, 2).map(report => report.proposals[0].operation), ['archive', 'recategorize']);
  assert.ok(reports.slice(2).every(report => report.status === 'applied' && report.proposalCount === 0 && /explicit/u.test(report.reason)));
  assert.ok(reports.every(report => Buffer.byteLength(JSON.stringify(report)) < 1024));
  await assert.rejects(service.analysisRun({ ...first, topicId: second.topicId }), { code: 'intent-mismatch' });
  const reruns = await Promise.all(inputs.map(input => service.analysisRun({ ...input, logicalOperationId: randomUUID() })));
  assert.ok(reruns.every((result, index) => result.value.analysisId !== reports[index].analysisId));
  assert.ok(metadata.listTopicAnalysisRuns().every(run => run.trigger === 'manual' && run.evaluatedCount === 1));
  assert.equal(metadata.listActivity().length, 54);
  assert.deepEqual(metadata.listTopicProposals().map(proposal => proposal.revision), [1, 1]);
  assert.equal(metadata.listTopicAnalysisEvidence().length, 2);
  assert.equal(metadata.getTopicAnalysisCursor(), null);
  assert.equal(metadata.getTopicAnalysisSettings(), null);
  assert.deepEqual(metadata.listTopicAnalysisWatermarks(), []);
  assert.deepEqual(metadata.listTopics(), initial);
});

test('unverifiable proposals fail without a false quiet result or private text and a new operation can recover', async t => {
  const { metadata, service, create } = await fixture(t);
  const input = create('fictional-bounded', 'Project: /workspace/fictional-private-value');
  const { value } = await service.analysisRun(input);
  const failed = await service.analysisRead(input);
  assert.equal(value.status, 'failed');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.evaluatedCount, 0);
  assert.deepEqual(failed.proposals, []);
  assert.equal(metadata.listActivity(input.topicId)[0].outcome, 'failed');
  assert.deepEqual(metadata.listTopicProposals(), []);
  assert.doesNotMatch(JSON.stringify([failed, metadata.listTopicAnalysisRuns(), metadata.listActivity(input.topicId)]), /fictional-private-value/u);
  metadata.setTopicName({ topicId: input.topicId, expectedRevision: 0, name: 'Project: Fictional task' });
  assert.equal((await service.analysisRead(input)).status, 'ready');
  assert.deepEqual((await service.analysisRun(input)).value, value);
  await service.analysisRun({ ...input, logicalOperationId: randomUUID() });
  const recovered = await service.analysisRead(input);
  assert.equal(recovered.status, 'applied');
  assert.equal(recovered.proposalCount, 1);
});

test('unavailable, archived and unverified Topics cannot borrow another Topic or produce a quiet success', async t => {
  const { metadata, service, create } = await fixture(t);
  const input = create('fictional-healthy', 'Resource: Fictional studios');
  const archived = create('fictional-archived', 'Area: Fictional archive', 'archive');
  const recovering = create('fictional-recovery', 'Project: Fictional exhibits');
  metadata.recordSourceRecovery({ recoveryId: 'fictional-recovery-required', referenceId: 'folder-fictional-recovery',
    topicId: recovering.topicId, sourceKind: 'note_folder', state: 'required' });
  const unverified = create('fictional-unverified', 'Archive: Fictional data');
  metadata.setSourceLocator({ referenceId: 'folder-fictional-unverified', locator: 'fictional-unverified', observedRevision: 'fictional-legacy' });
  await service.analysisRun(input);
  assert.throws(() => service.analysisRead({ topicId: 'fictional-missing' }), { code: 'source-recovery' });
  assert.throws(() => service.analysisRun(archived), { code: 'read-only' });
  assert.throws(() => service.analysisRun(recovering), { code: 'source-recovery' });
  await assert.rejects(service.analysisRead(unverified), { code: 'source-recovery' });
  await assert.rejects(service.analysisRun(unverified), { code: 'source-recovery' });
  await assert.rejects(service.analysisRun({ ...input, logicalOperationId: randomUUID(), input: { topicId: archived.topicId } }), { code: 'invalid-request' });
  assert.equal(metadata.listTopicAnalysisRuns().length, 1);
  assert.equal(metadata.listActivity().length, 1);
  const [pending] = metadata.listTopicProposals();
  metadata.saveTopicProposal({ ...pending, state: 'suppressed', suppressedDigest: pending.materialEvidenceDigest });
  assert.deepEqual((await service.analysisRead(input)).proposals, []);
  await service.analysisRun({ ...input, logicalOperationId: randomUUID() });
  assert.deepEqual((await service.analysisRead(input)).proposals, []);
  assert.equal(metadata.getTopicProposal(pending.proposalId).state, 'suppressed');
});

test('a Topic revision change while the analyzer is running prevents stale publication', async t => {
  const { metadata, service, create } = await fixture(t);
  const input = create('fictional-changing', 'Archive: Fictional labels');
  let scheduled = false;
  await assert.rejects(service.analysisRun(input, { assertCurrent() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => metadata.setTopicName({ topicId: input.topicId, expectedRevision: 0, name: 'Fictional labels' }));
  } }), { code: 'conflict' });
  assert.deepEqual(metadata.listTopicAnalysisRuns(), []);
  assert.deepEqual(metadata.listTopicProposals(), []);
  assert.deepEqual(metadata.listActivity(), []);
  assert.equal(metadata.getOperation(input.logicalOperationId).state, 'conflict');
});
