
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { findIntakeContinuation } from '../../src/open-loops/intake-receipt.mjs';
import { loadIntakeSourceAccount } from '../../src/open-loops/intake-accounting.mjs';
import { producerSourceExternalId } from '../../src/open-loops/intake-retry.mjs';
import { openCommandCenterMetadataService } from '../../src/metadata/service.mjs';
import { waitForConsecutiveReadiness } from '../../src/host-harness.mjs';

const applyMethod = 'command-center.v1.intake-resume.apply';
const reconcileMethod = 'command-center.v1.intake-resume.reconcile';

export async function exerciseInstalledIntakeResume({ world, topic, makePlan, cli, rpc, openBrowserPage, attentionUrl, earlyExit, restart, signal }) {
  const selectedId = 'fictional-reply';
  const siblingId = 'fictional-callback';
  const competingId = 'fictional-competing-outcome';
  const externalId = 'fictional-unresolved-email';
  const makeObligation = (obligationId, title) => ({ obligationId, title, provenance: 'explicit', classification: 'obligation' });
  const fixture = makePlan(externalId, 'v1', topic.notePath,
    'sha256:' + createHash('sha256').update(topic.noteText).digest('hex'),
    makeObligation(selectedId, 'Confirm fictional delivery'));
  const [record] = fixture.records;
  record.acceptedExtraction.proposedTopic = 'Unresolved fictional destination';
  record.acceptedExtraction.obligations.push(makeObligation(siblingId, 'Request fictional callback'),
    makeObligation(competingId, 'Review two fictional assignment attempts'));
  fixture.scope.batchKind = 'bounded';
  fixture.enumeration = { scope: 'bounded', scannedCount: 1, remainingCount: 1, failedReadCount: 0,
    scanCapReached: true, scopeId: 'fictional-inbox', resumeCursor: 'fictional-next-page' };
  const source = { sourceKind: 'email', sourceExternalId: producerSourceExternalId(fixture.sourceNamespace, externalId), sourceVersion: record.sourceVersion };
  const stateDir = path.join(world.root, '.openclaw');
  const snapshot = () => {
    const metadata = openCommandCenterMetadataService({ stateDir, readOnly: true });
    try {
      const { plan, account } = loadIntakeSourceAccount(metadata, source);
      const selected = account.outcomes.find(item => item.outcomeId === selectedId);
      const sibling = account.outcomes.find(item => item.outcomeId === siblingId);
      const competing = account.outcomes.find(item => item.outcomeId === competingId);
      return { plan, selected, sibling, competing, cursor: findIntakeContinuation(metadata, 'email'),
        loop: selected?.loopId ? metadata.getOpenLoop(selected.loopId) : null,
        siblingLoop: sibling?.loopId ? metadata.getOpenLoop(sibling.loopId) : null };
    } finally { metadata.close(); }
  };

  // The accepted batch is real. Its original proposed name is unresolved.
  // Install the already-retained Note reference as part of fixture setup.
  const metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
  try {
    metadata.createSourceReference({ version: 1, referenceId: 'fictional-intake-retained-note', topicId: topic.topicId,
      sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: path.join(topic.folder, topic.notePath),
      observedRevision: record.retainedNoteRevision });
  } finally { metadata.close(); }
  await cli(fixture, { expectedFailure: 'producer-outcomes-unsettled' });
  const admitted = snapshot();
  assert.equal(admitted.selected.status, 'unresolved-topic');
  assert.equal(admitted.sibling.status, 'unresolved-topic');
  assert.equal(admitted.cursor.cursor, fixture.enumeration.resumeCursor);

  const topics = await rpc('command-center.v1.topics.list', { schemaVersion: 1 });
  const destination = Object.values(topics.activeGroups).flat().find(item => item.topicId === topic.topicId);
  assert.ok(destination?.usable);
  const intent = (outcomeId, expectedOutcomeRevision) => ({ schemaVersion: 1, sourceExternalId: source.sourceExternalId,
    sourceVersion: source.sourceVersion, outcomeId, expectedOutcomeRevision, topicId: destination.topicId,
    expectedTopicRevision: destination.revision, logicalOperationId: randomUUID() });
  const sibling = await rpc(applyMethod, intent(siblingId, admitted.sibling.revision));
  assert.equal(sibling.result?.status ?? sibling.status, 'applied');
  const attempts = await Promise.all([
    rpc(applyMethod, intent(competingId, admitted.competing.revision)),
    rpc(applyMethod, intent(competingId, admitted.competing.revision))
  ]);
  const outcomes = attempts.map(attempt => attempt.result ?? attempt);
  assert.deepEqual(outcomes.map(outcome => outcome.status).sort(), ['applied', 'not-applied']);
  assert.equal(outcomes.find(outcome => outcome.status === 'not-applied').reason, 'selection-changed');
  const before = snapshot();
  assert.equal(before.competing.loopId, outcomes.find(outcome => outcome.status === 'applied').loopId);

  const page = await openBrowserPage();
  const gatewaySocket = new URL(world.gateway.url);
  gatewaySocket.protocol = gatewaySocket.protocol === 'https:' ? 'wss:' : 'ws:';
  let browserIntent;
  let accepted;
  let recoveryIntent;
  await page.routeWebSocket(url => url.origin === gatewaySocket.origin, socket => {
    const server = socket.connectToServer();
    let selectedRequest;
    socket.onMessage(payload => {
      const frame = JSON.parse(String(payload));
      if (!browserIntent && frame.method === applyMethod) {
        browserIntent = frame.params;
        selectedRequest = frame.id;
      }
      if (frame.method === reconcileMethod) recoveryIntent = frame.params;
      server.send(payload);
    });
    server.onMessage(payload => {
      const frame = JSON.parse(String(payload));
      if (selectedRequest && frame.id === selectedRequest && frame.ok === true) {
        accepted = frame.payload;
        selectedRequest = undefined;
        return;
      }
      socket.send(payload);
    });
  });

  await page.goto(attentionUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  const plugin = page.locator('openclaw-plugin-page');
  const review = plugin.locator('details[data-intake-review]');
  await review.getByText('Needs review', { exact: true }).click({ timeout: 60_000 });
  await review.getByRole('combobox').selectOption('unresolved-topic', { timeout: 15_000 });
  const entry = review.getByRole('listitem').filter({ hasText: before.selected.summary });
  await entry.getByRole('button', { name: 'Inspect receipt for ' + before.selected.summary, exact: true }).click({ timeout: 30_000 });
  await entry.getByRole('button', { name: 'Choose Topic', exact: true }).click({ timeout: 30_000 });
  await entry.getByRole('combobox').selectOption(topic.topicId, { timeout: 15_000 });
  await entry.getByRole('button', { name: 'Assign and resume', exact: true }).click({ timeout: 30_000 });

  await waitForConsecutiveReadiness(async () => !!accepted && snapshot().selected?.status === 'applied',
    earlyExit, { required: 1, deadlineMs: 30_000, delayMs: 100, signal });
  const committed = snapshot();
  assert.equal(browserIntent.outcomeId, selectedId);
  assert.equal(browserIntent.expectedOutcomeRevision, before.selected.revision);
  assert.equal(committed.loop.topicId, topic.topicId);
  assert.equal(accepted.result.loopId, committed.loop.loopId);
  assert.deepEqual(committed.plan, before.plan);
  assert.deepEqual(committed.cursor, before.cursor);
  assert.deepEqual(committed.sibling, before.sibling);
  assert.deepEqual(committed.siblingLoop, before.siblingLoop);
  assert.deepEqual(committed.competing, before.competing);
  const refused = await rpc(applyMethod, intent(selectedId, before.selected.revision));
  assert.deepEqual(refused.result ?? refused, { schemaVersion: 1, status: 'not-applied', reason: 'selection-changed' });

  const recovery = review.getByRole('button', { name: 'Check assignment status', exact: true });
  await recovery.waitFor({ timeout: 40_000 });
  await restart();
  await review.waitFor({ state: 'visible', timeout: 30_000 });
  if (!await review.evaluate(disclosure => disclosure.open)) {
    await review.getByText('Needs review', { exact: true }).click({ timeout: 15_000 });
  }
  await recovery.click({ timeout: 30_000 });
  await review.getByText('Assignment recorded and outcome resumed.', { exact: true }).waitFor({ timeout: 30_000 });
  assert.deepEqual(recoveryIntent, browserIntent);
  await review.getByRole('button', { name: 'Open assigned Topic', exact: true }).click({ timeout: 15_000 });
  await page.waitForURL(url => url.searchParams.get('p.topicId') === topic.topicId, { timeout: 30_000 });
  await cli(fixture, { status: 'nothing-to-retry', retryAttempt: 'fictional-installed-retry' });
  assert.deepEqual(snapshot(), committed);
  return ['exact-admitted-outcome-via-installed-Intake', 'lost-assignment-response-and-restart',
    'competing-assignment-refused', 'producer-retry-preserved-sibling-and-cursor'];
}
