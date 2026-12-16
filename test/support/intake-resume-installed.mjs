
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { findIntakeContinuation } from '../../src/open-loops/intake-receipt.mjs';
import { loadIntakeSourceAccount } from '../../src/open-loops/intake-accounting.mjs';
import { producerSourceExternalId } from '../../src/open-loops/intake-retry.mjs';
import { openCommandCenterMetadataService } from '../../src/metadata/service.mjs';
import { waitForConsecutiveReadiness } from '../../src/host-harness.mjs';
import { exerciseDecisionWalkthroughs } from './redesign-decision-walkthroughs.mjs';

const applyMethod = 'command-center.v1.intake-resume.apply';
const reconcileMethod = 'command-center.v1.intake-resume.reconcile';

async function captureWalkthrough(page, directory, stage, target) {
  if (!directory) return;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const originalViewport = page.viewportSize();
  try {
    for (const [name, width, height, colorScheme] of [
      ['desktop', 1440, 900, 'light'],
      ['phone', 390, 844, 'dark']
    ]) {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme });
      if (target) await target.scrollIntoViewIfNeeded({ timeout: 15_000 });
      await page.screenshot({ path: path.join(directory, `${stage}-${name}.png`), animations: 'disabled', timeout: 8_000 });
    }
  } finally {
    await page.setViewportSize(originalViewport);
    await page.emulateMedia({ colorScheme: null });
  }
}

export async function exerciseInstalledIntakeResume({ world, topic, makePlan, cli, rpc, openBrowserPage, attentionUrl, earlyExit, restart, signal }) {
  const selectedId = 'fictional-reply';
  const siblingId = 'fictional-callback';
  const competingId = 'fictional-competing-outcome';
  const priorDecisionId = 'fictional-prior-delivery-decision';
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
        priorDecision: metadata.getDecisionMemory(priorDecisionId),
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
    metadata.recordDecisionMemory({ schemaVersion: 1, logicalOperationId: randomUUID(), expectedRevision: 0,
      decision: { schemaVersion: 1, decisionId: priorDecisionId, status: 'confirmed', decidedAt: new Date().toISOString(),
        actorId: 'fictional-operator', topicId: topic.topicId,
        subject: { kind: 'delivery', id: 'fictional-delivery', label: 'Fictional delivery location' },
        chosenOption: 'Use the sheltered entrance' } });
  } finally { metadata.close(); }
  await cli(fixture, { expectedFailure: 'producer-outcomes-unsettled' });
  const admitted = snapshot();
  assert.equal(admitted.selected.status, 'unresolved-topic');
  assert.equal(admitted.sibling.status, 'unresolved-topic');
  assert.equal(admitted.cursor.cursor, fixture.enumeration.resumeCursor);
  assert.equal(admitted.priorDecision.currentRecord.facts.chosenOption, 'Use the sheltered entrance');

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
  const visuals = process.env.COMMAND_CENTER_ATTENTION_EVIDENCE_DIR;
  if (visuals) {
    const planner = plugin.getByRole('button', { name: 'Open Planner', exact: true });
    await planner.waitFor({ timeout: 30_000 });
    await captureWalkthrough(page, visuals, '01-home');
    await planner.press('Enter');
    await plugin.getByRole('heading', { name: 'Planner', exact: true }).waitFor({ timeout: 30_000 });
    await captureWalkthrough(page, visuals, '02-planner');
    await plugin.getByRole('button', { name: 'Open Dashboard', exact: true }).press('Enter', { timeout: 30_000 });
  }
  const review = plugin.locator('details[data-intake-review]');
  await review.getByText('Needs review', { exact: true }).click({ timeout: 60_000 });
  await review.getByRole('combobox').selectOption('unresolved-topic', { timeout: 15_000 });
  const entry = review.getByRole('listitem').filter({ hasText: before.selected.summary });
  await entry.getByRole('button', { name: 'Inspect receipt for ' + before.selected.summary, exact: true }).click({ timeout: 30_000 });
  const exactReceipt = entry.getByText(`${before.selected.summary} · Topic ownership needs review.`, { exact: true });
  await exactReceipt.waitFor({ timeout: 30_000 });
  await captureWalkthrough(page, visuals, '03-intake-exact-receipt', exactReceipt);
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
  assert.deepEqual(committed.priorDecision, admitted.priorDecision);
  const refused = await rpc(applyMethod, intent(selectedId, before.selected.revision));
  assert.deepEqual(refused.result ?? refused, { schemaVersion: 1, status: 'not-applied', reason: 'selection-changed' });

  const recovery = review.getByRole('button', { name: 'Check assignment status', exact: true });
  await recovery.waitFor({ timeout: 40_000 });
  await restart();
  // The host consumes the credential fragment. Navigating back to that URL
  // can change only the hash and retain the disconnected Dashboard. Reload
  // the same tab to require a new document with the original session storage.
  const reopened = await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
  assert.ok(reopened?.ok(), 'Intake recovery requires a fresh Dashboard document after Gateway restart.');
  await review.waitFor({ state: 'visible', timeout: 30_000 });
  if (!await review.evaluate(disclosure => disclosure.open)) {
    await review.getByText('Needs review', { exact: true }).click({ timeout: 15_000 });
  }
  await recovery.click({ timeout: 30_000 });
  await review.getByText('Assignment recorded and outcome resumed.', { exact: true }).waitFor({ timeout: 30_000 });
  assert.deepEqual(recoveryIntent, browserIntent);
  await review.getByRole('button', { name: 'Open assigned Topic', exact: true }).click({ timeout: 15_000 });
  await page.waitForURL(url => url.searchParams.get('p.topicId') === topic.topicId, { timeout: 30_000 });
  if (visuals) {
    await plugin.getByRole('heading', { name: topic.name, exact: true }).first().waitFor({ timeout: 30_000 });
    await captureWalkthrough(page, visuals, '04-assigned-topic');
    const continueChat = plugin.getByRole('button', { name: 'Continue Chat', exact: true });
    await continueChat.press('Enter', { timeout: 30_000 });
    const chat = page.locator('openclaw-chat-pane[aria-hidden="false"]');
    await chat.waitFor({ timeout: 30_000 });
    await page.waitForFunction(sessionKey => document.querySelector('openclaw-chat-pane[aria-hidden="false"]')?.sessionKey === sessionKey,
      topic.sessionKey, { timeout: 30_000 });
    await captureWalkthrough(page, visuals, '05-native-conversation');
  }
  await cli(fixture, { status: 'nothing-to-retry', retryAttempt: 'fictional-installed-retry' });
  assert.deepEqual(snapshot(), committed);
  const walkthroughs = visuals ? await exerciseDecisionWalkthroughs({ world, topic, page, plugin, rpc,
    capture: (stage, target) => captureWalkthrough(page, visuals, stage, target) }) : [];
  await exerciseMissingNote({ page, attentionUrl, stateDir, topic, makePlan, cli, rpc });
  return ['exact-admitted-outcome-via-installed-Intake', 'lost-assignment-response-and-restart',
    'competing-assignment-refused', 'producer-retry-preserved-sibling-and-cursor', ...walkthroughs,
    'missing-note-restored-and-sibling-retried'];
}

async function exerciseMissingNote({ page, attentionUrl, stateDir, topic, makePlan, cli, rpc }) {
  const notePath = 'Fictional retained delivery.md';
  const file = path.join(topic.folder, notePath);
  const original = '# Fictional delivery\nConfirm the address and arrival date.\n';
  const revision = 'sha256:' + createHash('sha256').update(original).digest('hex');
  const selected = { obligationId: 'verify-address', title: 'Confirm fictional address', provenance: 'explicit', classification: 'obligation' };
  const sibling = { ...selected, obligationId: 'verify-date', title: 'Confirm fictional arrival date' };
  const rawId = 'fictional-missing-note';
  const plan = makePlan(rawId, 'v1', notePath, revision, selected);
  plan.records[0].acceptedExtraction.obligations.push(sibling);
  plan.scope.batchKind = 'bounded';
  plan.enumeration = { scope: 'bounded', scannedCount: 1, remainingCount: 2, failedReadCount: 0,
    scanCapReached: true, scopeId: 'fictional-inbox', resumeCursor: 'after-delivery' };
  const source = { sourceKind: 'email', sourceExternalId: producerSourceExternalId(plan.sourceNamespace, rawId), sourceVersion: 'v1' };
  const snapshot = () => {
    const metadata = openCommandCenterMetadataService({ stateDir, readOnly: true });
    try {
      const durable = loadIntakeSourceAccount(metadata, source);
      const outcome = id => durable.account.outcomes.find(row => row.outcomeId === id);
      const chosen = outcome(selected.obligationId);
      return { chosen, sibling: outcome(sibling.obligationId), plan: durable.plan, cursor: findIntakeContinuation(metadata, 'email'),
        loop: chosen.loopId ? metadata.getOpenLoop(chosen.loopId) : null,
        observations: chosen.loopId ? metadata.getOpenLoop(chosen.loopId).evidenceObservationIds.map(id => metadata.getOpenLoopObservation(id)) : [] };
    } finally { metadata.close(); }
  };

  // Observe a separate real fixture file through the installed gateway. Never
  // remove the shared overview Note used by the other installed journeys.
  const catalogEntry = async () => {
    const catalog = await rpc('command-center.v1.notes.browse', { schemaVersion: 1, topicId: topic.topicId, offset: 0, limit: 50 });
    const note = catalog.notes.find(row => row.path === notePath);
    assert.equal(note?.revision, revision);
    assert.equal(note.sourceReference.topicId, topic.topicId);
    assert.equal(note.sourceReference.observedRevision, revision);
    assert.ok(note.sourceReference.referenceId);
    return note.sourceReference.referenceId;
  };
  await writeFile(file, original, { flag: 'wx' });
  const referenceId = await catalogEntry();
  await unlink(file);
  await cli(plan, { expectedFailure: 'producer-evidence-unavailable' });
  const before = snapshot();
  assert.deepEqual(before.plan.acceptedExtraction.obligations, [selected, sibling]);
  assert.equal(before.chosen.status, 'missing');
  assert.equal(before.sibling.status, 'missing');
  assert.equal(before.cursor.cursor, plan.enumeration.resumeCursor);

  await page.goto(attentionUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  const review = page.locator('openclaw-plugin-page details[data-intake-review]');
  await review.waitFor({ timeout: 30_000 });
  if (!await review.evaluate(node => node.open)) await review.getByText('Needs review', { exact: true }).click();
  await review.getByRole('combobox', { name: 'Reason' }).selectOption('failed');
  const row = review.getByRole('listitem').filter({ hasText: selected.title });
  const inspect = row.getByRole('button', { name: 'Inspect receipt for ' + selected.title, exact: true });
  const choose = row.getByRole('button', { name: 'Choose Topic', exact: true });
  const denied = async () => {
    await inspect.click({ timeout: 30_000 });
    await row.getByText('The exact source is unavailable.', { exact: true }).waitFor({ timeout: 30_000 });
    assert.equal(await choose.count(), 0);
    assert.equal(await row.getByRole('button', { name: 'Open exact source' }).count(), 0);
  };
  await denied();
  await writeFile(file, 'Different fictional revision', { flag: 'wx' });
  await denied();
  assert.deepEqual(snapshot(), before);
  await unlink(file);
  await writeFile(file, original, { flag: 'wx' });
  assert.equal(await catalogEntry(), referenceId);
  await inspect.click({ timeout: 30_000 });
  await row.getByRole('button', { name: 'Open exact source', exact: true }).waitFor({ timeout: 30_000 });
  await choose.click();
  const destination = row.getByRole('combobox', { name: 'Destination Topic' });
  await destination.waitFor({ timeout: 30_000 });
  assert.deepEqual(await destination.evaluate(node => [...node.options].map(option => option.value)), ['', topic.topicId]);
  await destination.selectOption(topic.topicId);
  await row.getByRole('button', { name: 'Assign and resume', exact: true }).click();
  await row.getByText('Assignment recorded and outcome resumed.', { exact: true }).waitFor({ timeout: 30_000 });
  const assigned = snapshot();
  assert.equal(assigned.chosen.status, 'applied');
  assert.equal(assigned.chosen.summary, selected.title);
  assert.equal(assigned.loop.topicId, topic.topicId);
  assert.equal(assigned.observations.length, 1);
  const [{ facts }] = assigned.observations;
  assert.equal(facts.sourceReferenceId, referenceId);
  assert.equal(facts.sourceReferenceVersion, revision);
  assert.equal(facts.obligationId, selected.obligationId);
  for (const key of ['sibling', 'plan', 'cursor']) assert.deepEqual(assigned[key], before[key]);
  await row.getByRole('button', { name: 'Open assigned Topic', exact: true }).click();
  await page.waitForURL(url => url.searchParams.get('p.topicId') === topic.topicId, { timeout: 30_000 });

  const retryAttempt = 'fictional-restored-note';
  await cli(plan, { status: 'healthy-processed', retryAttempt });
  const resumed = snapshot();
  assert.equal(resumed.sibling.status, 'applied');
  assert.notEqual(resumed.sibling.loopId, assigned.chosen.loopId);
  for (const key of ['chosen', 'loop', 'observations', 'plan', 'cursor']) assert.deepEqual(resumed[key], assigned[key]);
  await cli(plan, { status: 'nothing-to-retry', retryAttempt });
  assert.deepEqual(snapshot(), resumed);
}
