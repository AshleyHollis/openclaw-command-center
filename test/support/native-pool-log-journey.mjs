import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { controlUiPluginUrl } from '../../src/acceptance-readiness.mjs';
import { readPoolLog } from '../../src/native-ui/pool-log-format.mjs';
import { runtimeCapability } from '../../src/runtime-capability.mjs';
import { requestAuthenticatedGateway } from './real-host-runtime.mjs';
import { openTopicDetails } from './native-topic-workspace.mjs';

const routineTitle = 'Check fictional pool water';
const amountText = 'Fictional pool product · 1.5 mL';
const deadline = { timeout: 30_000 };

async function gateway(world, signal, method, params = {}) {
  const response = await requestAuthenticatedGateway({ gatewayUrl: world.gateway.url, credential: world.gatewayCredential,
    method, params, signal });
  return response?.result ?? response;
}

export async function configurePoolLogRoutine({ world, fixture, signal }) {
  const notes = await gateway(world, signal, 'command-center.v1.notes.browse', { schemaVersion: 1, topicId: fixture.topicId, offset: 0, limit: 20 });
  const reference = notes.notes.find(note => note.path === fixture.notePath)?.sourceReference;
  assert.equal(reference?.topicId, fixture.topicId);
  assert.ok(reference.referenceId);
  const today = new Date();
  // Noon UTC is stable around midnight. The preparation window covers both
  // sides of noon, so the current occurrence can be completed during a run.
  const config = JSON.parse(await readFile(world.manifest.configPath, 'utf8'));
  config.plugins.entries['command-center'].config.routines = [{ id: 'fictional-pool-check', title: routineTitle,
    topicId: fixture.topicId, sourceReferenceId: reference.referenceId, timeZone: 'UTC', weekday: today.getUTCDay() || 7,
    localTime: '12:00', anchorDate: today.toISOString().slice(0, 10), preparationHours: 48 }];
  await writeFile(world.manifest.configPath, `${JSON.stringify(config)}\n`);
  return reference.referenceId;
}

export async function exerciseInstalledPoolLog({ page, nativePage, world, fixture, routineSourceReferenceId, signal }) {
  const target = path.join(fixture.folder, fixture.notePath);
  const readEntries = async () => readPoolLog(await readFile(target, 'utf8')).entries;
  const history = nativePage.getByRole('region', { name: 'Pool treatment history' });
  const openForm = history.getByRole('button', { name: 'Log pool check or treatment' });
  const submit = history.getByRole('button', { name: 'Save log entry' });
  const routine = nativePage.locator('[data-routine-occurrence]').filter({ hasText: routineTitle });
  const dashboardUrl = controlUiPluginUrl({ gatewayUrl: world.gateway.url, pluginId: 'command-center', routeId: 'attention',
    fragmentParameter: runtimeCapability.authentication.urlFragmentParameter, credential: world.gatewayCredential });
  let faultPending = false;
  let faultRequestId;
  let applyStatus;
  let restockRequestId;
  let restockResponse;
  await page.routeWebSocket(url => url.host === new URL(world.gateway.url).host, client => {
    const gatewaySocket = client.connectToServer();
    client.onMessage(message => {
      if (typeof message === 'string') {
        const frame = JSON.parse(message);
        if (frame.method === 'command-center.v1.pool-log.restock') restockRequestId = frame.id;
        if (faultPending && frame.method === 'command-center.v1.pool-log.edit') {
          faultRequestId = frame.id;
          faultPending = false;
        }
      }
      gatewaySocket.send(message);
    });
    gatewaySocket.onMessage(message => {
      if (typeof message === 'string' && (faultRequestId || restockRequestId)) {
        const frame = JSON.parse(message);
        if (frame.type === 'res' && frame.id === restockRequestId) {
          restockResponse = frame.ok ? { ok: true } : { ok: false, error: frame.error };
        }
        if (frame.type === 'res' && frame.id === faultRequestId) {
          applyStatus = frame.ok && frame.payload?.status === 'applied' ? 200 : 409;
          faultRequestId = undefined;
          client.send(JSON.stringify({ type: 'res', id: frame.id, ok: false,
            error: { code: 'unauthenticated', message: 'Fictional connection authority ended after commit.' } }));
          return;
        }
      }
      client.send(message);
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(dashboardUrl, { waitUntil: 'domcontentloaded', ...deadline });
  await routine.getByRole('button', { name: 'Open Topic', exact: true }).click(deadline);
  await page.waitForURL(url => url.searchParams.get('p.topicId') === fixture.topicId &&
    url.searchParams.get('p.routineSourceReferenceId') === routineSourceReferenceId, deadline);
  await openForm.click(deadline).catch(async error => {
    throw new Error('The installed Pool Log form did not open. Visible plugin text: ' + (await nativePage.innerText()).slice(0, 1200), { cause: error });
  });
  assert.equal(await history.getByLabel('Water was checked').isChecked(), true);
  await submit.click(deadline);
  await history.getByText('Check — no treatment').waitFor(deadline);
  assert.equal((await readEntries()).length, 1);
  assert.deepEqual((await readEntries())[0].additions, []);

  await openForm.click(deadline);
  const date = history.getByLabel('Date and time');
  const backdated = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 16);
  await date.fill(backdated);
  await history.getByLabel('Water was checked').uncheck();
  await history.getByRole('button', { name: 'Add a product' }).click();
  await history.getByLabel('Product name').fill('Fictional pool product');
  await history.getByLabel('Amount').fill('1.5');
  await history.getByLabel('Unit').fill('mL');
  await submit.click(deadline);
  await history.getByText(amountText, { exact: true }).waitFor(deadline);
  const [check, treatment] = await readEntries();
  assert.equal(check.kind, 'check');
  assert.equal(treatment.kind, 'treatment');
  assert.ok(treatment.at < check.at);

  const saved = await readFile(target, 'utf8');
  const later = saved.replace('Fictional equipment details.', 'Externally updated fictional equipment details.');
  await writeFile(target, later);
  await history.getByRole('button', { name: /Correct entry from/ }).last().click();
  await history.getByLabel('Amount').fill('2');
  await submit.click(deadline);
  await history.getByText(/newer authoritative state conflicts/i).waitFor(deadline);
  assert.equal(await readFile(target, 'utf8'), later);
  await nativePage.getByRole('button', { name: 'Reload authoritative Note' }).click(deadline);
  await nativePage.getByText('Externally updated fictional equipment details.', { exact: true }).waitFor(deadline);
  await history.getByRole('button', { name: /Correct entry from/ }).last().click();
  await history.getByLabel('Amount').fill('2');
  faultPending = true;
  await submit.click(deadline);
  await nativePage.getByRole('button', { name: 'Check save outcome' }).click(deadline);
  await history.getByText('Fictional pool product \u00b7 2 mL', { exact: true }).waitFor(deadline);
  assert.equal(applyStatus, 200);
  const entries = await readEntries();
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[1], { ...treatment, additions: [{ ...treatment.additions[0], amount: 2 }] });
  assert.match(await readFile(target, 'utf8'), /Externally updated fictional equipment details/u);

  await history.getByRole('button', { name: 'Create restock to-do' }).click(deadline);
  await history.getByText('Linked restock to-do is in Workboard.').waitFor(deadline).catch(async error => {
    const visible = await history.innerText();
    throw new Error('Workboard acceptance failed: ' + JSON.stringify({ response: restockResponse, visible: visible.slice(0, 900) }), { cause: error });
  });
  const { cards } = await gateway(world, signal, 'workboard.cards.list');
  assert.equal(cards.length, 1);
  const card = cards[0];
  assert.equal(card.title, 'Restock pool supplies');
  assert.equal(card.status, 'todo');
  assert.equal(card.runId, undefined);
  assert.match(card.sourceUrl, /^\/plugin\?/u);
  const source = new URL(card.sourceUrl, dashboardUrl);
  assert.equal(source.origin, new URL(world.gateway.url).origin);
  assert.equal(source.searchParams.get('p.poolLogEntryId'), treatment.id);
  await nativePage.getByRole('button', { name: 'Back to Dashboard' }).click(deadline);
  await routine.getByRole('button', { name: 'Done', exact: true }).click(deadline);
  await routine.waitFor({ state: 'hidden', ...deadline });
  await page.goto(source.href, { waitUntil: 'domcontentloaded', ...deadline });
  await history.getByText('Linked entry', { exact: true }).waitFor(deadline);
  await history.getByText('Fictional pool product · 2 mL', { exact: true }).waitFor(deadline);
  await history.getByRole('button', { name: 'Create restock to-do' }).click(deadline);
  await history.getByText('Linked restock to-do is in Workboard.').waitFor(deadline);
  const replay = await gateway(world, signal, 'workboard.cards.list');
  assert.deepEqual(replay.cards.map(({ id, status, runId }) => ({ id, status, runId })),
    [{ id: card.id, status: 'todo', runId: undefined }]);
  await openTopicDetails(nativePage);
  await nativePage.getByRole('list', { name: 'Conversations', exact: true })
    .getByRole('button', { name: fixture.linkedConversation.label, exact: true }).click(deadline);
  await page.waitForFunction(key => document.querySelector('openclaw-chat-pane[aria-hidden="false"]')?.sessionKey === key,
    fixture.linkedConversation.key, deadline);
  return { exactRoutineSource: true, routineOccurrenceCompleted: true, authoritativeLogReadback: true,
    backdatedTreatment: true, staleEditRefused: true, lostAcknowledgementRecovered: true, linkedWorkboardCardReadback: true,
    workboardReplayVerified: true, exactChlorinatorConversation: true, phoneViewport: true };
}
