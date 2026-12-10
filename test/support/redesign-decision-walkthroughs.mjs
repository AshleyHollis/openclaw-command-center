import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openCommandCenterMetadataService } from '../../src/metadata/service.mjs';
import { selectNativeSidebarView } from './native-topic-workspace.mjs';

async function seedDecisions(world, topic) {
  const at = new Date().toISOString();
  const metadata = openCommandCenterMetadataService({ stateDir: path.join(world.root, '.openclaw'), capabilities: { notes: true } });
  const note = async (id, name, body) => {
    const sourcePath = name + '.md';
    const text = `# ${name}\n\n${body}\n`;
    const file = path.join(topic.folder, sourcePath);
    const revision = 'sha256:' + createHash('sha256').update(text).digest('hex');
    await writeFile(file, text, { flag: 'wx' });
    metadata.createSourceReference({ version: 1, referenceId: id, topicId: topic.topicId,
      sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: file, observedRevision: revision });
    const observation = { schemaVersion: 1, observationId: id, topicId: topic.topicId, type: 'general',
      source: { system: 'fictional-mail', kind: 'email', externalId: id, version: 'v1' },
      occurredAt: at, observedAt: at, historicalBaseline: false, entityRefs: [],
      facts: { summary: name, sourceVersion: 'v1', sourceReferenceId: id, sourcePath, sourceReferenceVersion: revision } };
    metadata.applyOpenLoopChange({ schemaVersion: 1, logicalOperationId: randomUUID(), operationKind: 'fictional-source-fixture',
      intent: { id }, observation, expectedRevision: 0, loop: null });
    return { id, name, sourcePath, observation };
  };
  const decision = ({ id, kind, title, choice, nextChoice, sources, summary }) => {
    metadata.recordDecisionMemory({ schemaVersion: 1, logicalOperationId: randomUUID(), expectedRevision: 0,
      decision: { schemaVersion: 1, decisionId: id, status: 'confirmed', decidedAt: at, actorId: 'fictional-operator', topicId: topic.topicId,
        subject: { kind, id, label: title }, chosenOption: choice, alternatives: [nextChoice],
        assumptions: [], sourceObservationIds: sources.map(item => item.id) } });
    return metadata.challengeDecisionMemory({ schemaVersion: 1, logicalOperationId: randomUUID(), expectedRevision: 1,
      challenge: { schemaVersion: 1, decisionId: id, source: { system: 'fictional-review', kind: 'revised-evidence', externalId: id, version: 'v2' },
        occurredAt: at, observedAt: at, historicalBaseline: false, summary, assumption: choice,
        assessment: 'contradicted', material: true, evidenceSelectors: sources.map(item => item.id) } }).decision.loop.loopId;
  };
  try {
    const plan = await note('fictional-release-plan', 'Fictional release plan',
      'Scope choice: include the five required journeys.\n\nOptional Note editing: keyboard acceptance pending.\n\nInstalled verification: in progress.\n\nPublication: held.');
    const original = await note('fictional-quote-original', 'Fictional original bathroom quote', 'Waterproofing includes the shower only. Total: AUD 4,800.');
    const revised = await note('fictional-quote-revised', 'Fictional revised bathroom quote', 'Waterproofing includes the entire floor. Total: AUD 5,450. Impact: AUD 650 increase.');
    const costChange = 'Waterproofing now includes the entire floor. Impact: AUD 650 increase.';
    const renovation = decision({ id: 'fictional-waterproofing', kind: 'renovation', title: 'Choose bathroom waterproofing scope',
      choice: 'Shower only', nextChoice: 'Entire floor', sources: [original, revised], summary: costChange });
    const release = decision({ id: 'fictional-release-scope', kind: 'release-scope', title: 'Choose redesign release scope',
      choice: 'Four required journeys', nextChoice: 'Five required journeys', sources: [plan],
      summary: 'Assign and resume adds a fifth required journey. Note editing still has a pending acceptance check.' });
    const verification = 'Installed verification';
    metadata.applyOpenLoopChange({ schemaVersion: 1, logicalOperationId: randomUUID(), operationKind: 'fictional-verification-fixture',
      intent: { title: verification }, observation: plan.observation, expectedRevision: 0,
      loop: { schemaVersion: 1, loopId: 'fictional-installed-verification', kind: 'general', stableSubjectId: 'fictional-installed-verification',
        title: verification, topicId: topic.topicId, state: 'action-running', evidenceObservationIds: [plan.id], revision: 1 } });
    return { plan, original, revised, release, renovation, costChange, verification };
  } finally { metadata.close(); }
}

export async function exerciseDecisionWalkthroughs({ world, topic, page, plugin, rpc, capture }) {
  const { plan, original, revised, release, renovation, costChange, verification } = await seedDecisions(world, topic);
  const headings = name => plugin.getByRole('heading', { name, exact: true });
  const press = async locator => {
    const ready = locator.and(page.locator(':visible:not(:disabled):not([aria-disabled="true"])'));
    await ready.waitFor({ timeout: 30_000 });
    await ready.press('Enter', { timeout: 30_000 });
  };
  const chat = page.locator('openclaw-chat-pane[aria-hidden="false"]');
  const composer = chat.locator('.agent-chat__composer-combobox textarea');
  const openChat = async () => {
    await press(plugin.getByRole('button', { name: 'Continue Chat', exact: true }));
    await page.waitForFunction(key => document.querySelector('openclaw-chat-pane[aria-hidden="false"]')?.sessionKey === key,
      topic.sessionKey, { timeout: 30_000 });
    await composer.waitFor({ timeout: 30_000 });
  };
  const row = id => plugin.locator(`article[data-open-loop-id=${JSON.stringify(id)}][data-open-loop-projection="Needs attention"]`);
  const review = async id => {
    const card = row(id);
    const openEvidence = card.locator('details[data-open-loop-evidence][open]');
    if (!await openEvidence.isVisible()) {
      await press(card.getByRole('button', { name: 'Review evidence', exact: true }));
      await openEvidence.waitFor({ timeout: 30_000 });
    }
    return card;
  };
  const read = async (id, source, expected, stage) => {
    const card = await review(id);
    const evidence = card.locator('article').filter({ has: page.getByRole('heading', { name: source.name, exact: true }) });
    const open = evidence.getByRole('button', { name: 'Open supporting Note', exact: true });
    await press(open);
    const reader = plugin.getByRole('region', { name: 'Note content', exact: true });
    try {
      await page.waitForURL(url => url.searchParams.get('p.sourceReferenceId') === source.id, { timeout: 30_000 });
      await reader.getByRole('heading', { name: source.name, exact: true }).waitFor({ timeout: 30_000 });
    } catch (error) {
      await capture('14-exact-source-failure', plugin).catch(() => {});
      throw error;
    }
    assert.equal(new URL(page.url()).searchParams.get('p.sourcePath'), source.sourcePath);
    assert.match(await reader.innerText(), expected);
    await capture(stage, reader);
  };
  const openHome = async () => {
    const sidebar = page.locator('openclaw-app-sidebar:visible').first();
    const entry = '[data-sidebar-entry="plugin:command-center/attention"]';
    const dashboard = sidebar.getByRole('link', { name: 'Dashboard', exact: true })
      .and(page.locator(`${entry}, ${entry} a`)).first();
    if (!await dashboard.isVisible()) {
      const pages = sidebar.locator('button[data-rail-more]');
      if (await pages.isVisible()) {
        if (await pages.getAttribute('aria-expanded') !== 'true') await press(pages);
      } else await selectNativeSidebarView(sidebar, 'pages', press);
    }
    await press(dashboard);
    await headings('Needs you').waitFor({ timeout: 60_000 });
  };
  const record = async (card, id, choice, rationale) => {
    const decision = card.locator('details').filter({ has: page.getByText('Revise recorded decision', { exact: true }) });
    await press(decision.locator('summary'));
    await decision.getByLabel('Chosen option', { exact: true }).fill(choice);
    await decision.getByLabel('Rationale', { exact: true }).fill(rationale);
    await press(decision.getByRole('button', { name: 'Record revised decision', exact: true }));
    await plugin.getByRole('status').filter({ hasText: 'The revised decision was recorded; earlier evidence remains available.' }).waitFor({ timeout: 30_000 });
    const detail = await rpc('command-center.v1.open-loops.get', { schemaVersion: 1, loopId: id });
    assert.equal(detail.loop.state, 'resolved');
    assert.ok(detail.evidence.some(item => item.chosenOption === choice));
    return detail;
  };

  // Capture the real browser draft and traverse the installed History entry
  // chain. The seed describes a fictional decision and never publishes a release.
  const draft = 'Fictional unsent draft about the release checks';
  await page.setViewportSize({ width: 1440, height: 900 });
  const documentOwner = await page.evaluate(() => performance.timeOrigin);
  await composer.fill(draft);
  await openHome();
  const releaseCard = await review(release);
  await capture('06-release-scope', releaseCard);
  await read(release, plan, /keyboard acceptance pending[\s\S]*Publication: held/u, '07-release-plan');
  await page.goBack({ waitUntil: 'domcontentloaded', timeout: 30_000 });
  await record(row(release), release, 'Five required journeys', 'Keep the optional Note check pending and hold publication.');
  await press(plugin.getByRole('button', { name: 'Open Planner', exact: true }));
  const lane = plugin.locator('[data-board-lane="doing"]');
  await lane.getByText(verification, { exact: true }).waitFor({ timeout: 30_000 });
  await capture('08-release-verification', lane);
  await press(plugin.getByRole('button', { name: 'Open Dashboard', exact: true }));
  await press(plugin.getByRole('button', { name: 'Open ' + topic.name, exact: true }));
  try { await openChat(); }
  catch (error) {
    await capture('15-native-chat-return-failure', plugin).catch(() => {});
    throw error;
  }
  assert.equal(await composer.inputValue(), draft);
  assert.equal(await page.evaluate(() => performance.timeOrigin), documentOwner);
  await composer.focus();
  assert.equal(await composer.evaluate(element => element.getRootNode().activeElement === element), true);
  await capture('09-release-draft', chat);

  await openHome();
  const renovationCard = await review(renovation);
  await renovationCard.getByText(costChange, { exact: true }).waitFor({ timeout: 30_000 });
  await capture('10-renovation-change', renovationCard);
  await read(renovation, original, /shower only.*AUD 4,800/u, '11-original-quote');
  await page.goBack({ waitUntil: 'domcontentloaded', timeout: 30_000 });
  await read(renovation, revised, /entire floor.*AUD 5,450.*AUD 650/u, '12-revised-quote');
  await page.goBack({ waitUntil: 'domcontentloaded', timeout: 30_000 });
  const detail = await record(row(renovation), renovation, 'Entire floor', 'Accept the additional AUD 650 for full-floor waterproofing.');
  assert.ok(detail.evidence.some(item => item.chosenOption === 'Shower only'));
  assert.equal(await row(renovation).count(), 0);
  await capture('13-renovation-recorded', plugin.getByRole('status').filter({ hasText: 'earlier evidence remains available' }));
  return ['exact-release-plan-and-native-draft', 'installed-verification-separate-from-scope', 'exact-quote-pair-and-recorded-revision'];
}
