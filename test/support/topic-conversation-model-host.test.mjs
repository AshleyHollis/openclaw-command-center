import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { getSessionEntry } from 'openclaw/plugin-sdk/session-store-runtime';
import { build, readBuiltReceipt } from '../../src/build.mjs';
import { withIsolatedWorld } from '../../src/fixtures.mjs';
import { revisionForBytes } from '../../src/sources/reference.mjs';
import { assertRecordedChildTraffic, fetchJsonWithDeadline, launchPinnedHost, parseHostDescriptor, stopPinnedHost, waitForConsecutiveReadiness } from '../../src/host-harness.mjs';
import { seedNativeExistingTopic } from './first-live-native-journey.mjs';
import { readAttentionStartupReadiness } from './attention-startup-readiness.mjs';
import { createGatewayDeviceIdentity, requestAuthenticatedGateway } from './real-host-runtime.mjs';
import { startFictionalOpenAiModel } from './fictional-openai-model.mjs';
import { collectRecallDiagnostics, configureNotesRecallModel } from './notes-recall-diagnostics.mjs';
import { recallProviderFinal } from './notes-recall-browser-lifecycle.mjs';
import { verifyInstalledRecallAnswer } from './notes-installed-journey.mjs';
import { registerCollectionMigration } from './notes-collection-migration.mjs';

function messageText(message) {
  return Array.isArray(message.content) ? message.content.filter(part => part.type === 'text').map(part => part.text).join('')
    : message.text ?? message.content ?? '';
}

async function askFresh({ host, signal, rpc, sessionKey, sessionId, message, owner = false }) {
  const history = async () => {
    const page = await rpc('chat.history', { sessionKey });
    assert.equal(page.sessionKey, sessionKey);
    if (sessionId) assert.equal(page.sessionId, sessionId);
    else if (page.sessionId) sessionId = page.sessionId;
    return page.messages;
  };
  assert.deepEqual(await history(), []);
  await rpc('chat.send', { sessionKey, message, idempotencyKey: randomUUID() },
    owner ? ['operator.admin'] : ['operator.read', 'operator.write']);
  let answer;
  await waitForConsecutiveReadiness(async () => {
    let messages;
    try { messages = await history(); }
    catch (error) {
      // The Gateway invalidates reads racing the turn's transcript commit.
      if (/^Authenticated chat\.history failed: UNAVAILABLE \(session run changed while reading history; reload the conversation\)$/u.test(error.message)) return false;
      throw error;
    }
    const last = messages.at(-1);
    if (last?.role !== 'assistant' || !messageText(last)) return false;
    assert.deepEqual(messages.filter(row => row.role === 'user').map(messageText), [message]);
    answer = messageText(last);
    return true;
  }, host.earlyExit, { required: 1, deadlineMs: 60_000, delayMs: 300, signal });
  return answer;
}

registerCollectionMigration(askFresh);

// Only the loopback provider is scripted. It must discover and invoke the real tool.
async function checkFreshRecall({ host, signal, model, request, topicId, sessionKey, sessionId, files }) {
  const rpc = async (method, params, scopes) => {
    const response = await request(method, params, scopes);
    return response.result ?? response;
  };
  const before = model.requests.length;
  const priorResults = model.recallResults.length;
  const message = '[fixture:notes-recall] What pickup locations do the Alpha notes give? Cite both if they disagree.';
  const answer = await askFresh({ host, signal, rpc, sessionKey, sessionId, message });
  const turns = model.requests.slice(before);
  const searches = turns.filter(row => row.action === 'recall-search');
  const discovery = JSON.stringify(collectRecallDiagnostics(model, []).completions);
  assert.equal(searches.length, 1, `Fresh Chat must discover the tool. ${discovery}`);
  assert.ok(turns.some(row => row.action === 'recall-call' && row.recallCatalogMatched
    && row.currentToolResultId === searches[0].issuedToolCallId), discovery);
  assert.ok(recallProviderFinal(model.requests, before), discovery);
  assert.equal(model.recallResults.length, priorResults + 1);

  const catalog = await rpc('command-center.v1.notes.browse', { schemaVersion: 1, topicId, offset: 0, limit: 50 });
  const noteTextByReference = new Map();
  for (const [file, fact] of files) {
    const text = `# Pickup\n${fact}`;
    const row = catalog.notes.find(note => note.path === file);
    const revision = revisionForBytes(Buffer.from(text));
    assert.equal(row?.revision, revision);
    const referenceId = row.sourceReference.referenceId;
    const opened = await rpc('command-center.v1.notes.read', { schemaVersion: 1, topicId, referenceId,
      path: file, observedRevision: revision, offset: 0 });
    assert.equal(opened.sourceReference.topicId, topicId);
    assert.equal(opened.sourceReference.referenceId, referenceId);
    assert.equal(opened.path, file);
    assert.equal(opened.revision, revision);
    assert.equal(opened.complete, true);
    assert.equal(Buffer.from(opened.contentBase64, 'base64').toString('utf8'), text);
    noteTextByReference.set(referenceId, { text, fact, revision, path: file });
  }
  assert.equal(noteTextByReference.size, files.size);
  verifyInstalledRecallAnswer(answer, model.recallResults.at(-1), { topicId, noteTextByReference });
}

for (const explicit of [false, true]) {
  const mode = explicit ? 'explicit model stays pinned' : 'inherited model follows the target agent default';
  test(`Topic Conversation ${mode}${explicit ? ' and fresh Chat cites current conflicting Notes after an edit' : ''}`, { timeout: 360_000 }, async t => {
    const { signal } = t;
    const descriptor = parseHostDescriptor();
    const buildReceipt = await (process.env.COMMAND_CENTER_SEALED_CANDIDATE === '1' ? readBuiltReceipt() : build());
    await withIsolatedWorld(async (world) => {
      const config = JSON.parse(await readFile(world.manifest.configPath, 'utf8'));
      const model = explicit ? await startFictionalOpenAiModel({ noteRecall: true, noteRecallDiscovery: true }) : null;
      if (model) {
        t.after(() => model.close());
        // Only this disposable host grants the optional Notes tool. Restore
        // the two-model test's agent defaults below, including its open policy.
        configureNotesRecallModel(config, model.baseUrl);
        config.plugins.allow.push('knowledge');
        config.plugins.slots = { memory: 'knowledge' };
        config.plugins.entries.knowledge = { enabled: true, config: { maintenance: { enabled: false } } };
      }
      config.models.providers.fixture.models.push(
        { id: 'fixture-initial', name: 'Fictional agent default' },
        { id: 'fixture-later', name: 'Fictional later agent default' }
      );
      config.agents.entries = { main: { model: 'fixture/fixture-initial' } };
      const pluginConfig = config.plugins.entries['command-center'].config;
      if (!explicit) delete pluginConfig.conversationModel;
      await writeFile(world.manifest.configPath, JSON.stringify(config));

      const host = await launchPinnedHost({ descriptor, world, buildReceipt, signal });
      const request = (method, params, scopes) => requestAuthenticatedGateway({
        gatewayUrl: world.gateway.url, credential: world.gatewayCredential, method, params, scopes, signal
      });
      const list = async () => (await request('sessions.list', { agentId: 'main' })).sessions;
      const persistedEntry = (sessionKey) => getSessionEntry({
        agentId: 'main', sessionKey, readConsistency: 'latest',
        env: { OPENCLAW_STATE_DIR: path.join(world.root, '.openclaw') }
      });
      try {
        await waitForConsecutiveReadiness(probeSignal => readAttentionStartupReadiness({ world, signal: probeSignal }),
          host.earlyExit, { required: 1, deadlineMs: 120_000, delayMs: 250, signal });

        const fixture = await seedNativeExistingTopic({ world, host, signal });
        const topic = await request('command-center.v1.topics.get', { schemaVersion: 1, topicId: fixture.topicId });
        const bootstrap = await fetchJsonWithDeadline(`${world.gateway.url}/__openclaw__/control-ui-config.json`, {
          headers: { authorization: `Bearer ${world.gatewayCredential}` }, signal
        });
        assert.equal(bootstrap.response.ok, true);
        const created = await requestAuthenticatedGateway({
          gatewayUrl: world.gateway.url, credential: world.gatewayCredential, signal,
          method: 'command-center.v1.sessions.create', scopes: ['operator.read', 'operator.write'],
          deviceIdentity: createGatewayDeviceIdentity(), controlUiBuildId: bootstrap.body.serverBuildId,
          params: { schemaVersion: 1, topicId: fixture.topicId, expectedRevision: (topic.result ?? topic).topic.revision,
            logicalOperationId: randomUUID(), label: 'Fictional model selection' }
        });
        const creation = created.result ?? created;
        assert.equal(creation.status, 'applied');
        assert.equal(creation.value.sourceReference.topicId, fixture.topicId);
        const referenceId = creation.value.sourceReference.referenceId;
        const placement = async () => {
          const result = await request('command-center.v1.sessions.browse', { schemaVersion: 1, topicId: fixture.topicId });
          const catalog = result.result ?? result;
          assert.equal(catalog.topicId, fixture.topicId);
          const entry = catalog.conversations.find(row => row.referenceId === referenceId);
          assert.ok(entry);
          assert.equal(entry.isPrimary, false);
          return { referenceId: entry.referenceId, sessionId: entry.sessionId, topicId: catalog.topicId };
        };
        const original = await placement();
        const native = (await list()).find(row => row.sessionId === original.sessionId);
        assert.ok(native);
        const checkModel = async (defaultModel) => {
          const sessions = await list();
          const plain = sessions.find(row => row.key === fixture.sessionKey);
          assert.equal(plain?.model, defaultModel);
          const row = sessions.find(row => row.key === native.key);
          assert.equal(row?.sessionId, original.sessionId);
          assert.equal(row.modelProvider, 'fixture');
          assert.equal(row.model, explicit ? 'fixture-model' : defaultModel);
          assert.equal(row.agentRuntime?.id, 'openclaw');
          const entry = await persistedEntry(native.key);
          assert.equal(entry?.sessionId, original.sessionId);
          assert.equal(entry.modelOverride, explicit ? 'fixture-model' : undefined);
          assert.equal(entry.providerOverride, explicit ? 'fixture' : undefined);
          assert.equal(entry.modelSelectionLocked === true, explicit);
          assert.equal(entry.agentRuntimeOverride, 'openclaw');
          assert.deepEqual(await placement(), original);
        };
        await checkModel('fixture-initial');
        if (explicit) {
          await assert.rejects(request('sessions.patch', { key: native.key, model: null }, ['operator.read', 'operator.write']), /model selection is locked/i);
        }
        config.agents.entries.main.model = 'fixture/fixture-later';
        await writeFile(world.manifest.configPath, JSON.stringify(config));
        await waitForConsecutiveReadiness(async () => (await list()).some(row => row.key === fixture.sessionKey && row.model === 'fixture-later'),
          host.earlyExit, { deadlineMs: 30_000, delayMs: 300, signal });
        await checkModel('fixture-later');
        if (model) {
          const files = new Map([['Dispatch.md', 'Alpha pickup is at Pier 6.'], ['Schedule.md', 'Alpha pickup is at Pier 8.']]);
          for (const [file, fact] of files) await writeFile(path.join(fixture.folder, file), `# Pickup\n${fact}`, { flag: 'wx' });
          // A linked chat can exist before the host creates its transcript.
          const emptyChat = await request('command-center.v1.search.query',
            { schemaVersion: 1, topicId: fixture.topicId, query: 'selection' });
          assert.ok((emptyChat.result ?? emptyChat).conversations.results.some(row =>
            row.navigation.sessionId === native.sessionId && row.messageId === null));
          const inputs = { host, signal, model, request, topicId: fixture.topicId, files };
          await checkFreshRecall({ ...inputs, sessionKey: native.key, sessionId: original.sessionId });
          files.set('Dispatch.md', 'Alpha pickup is now at Pier 9.');
          await writeFile(path.join(fixture.folder, 'Dispatch.md'), `# Pickup\n${files.get('Dispatch.md')}`);
          await checkFreshRecall({ ...inputs, sessionKey: fixture.sessionKey, sessionId: fixture.sessionId });
          await checkInstalledTopicServices(request, fixture.topicId, native.key);
          await checkGeneralOriginals({ ...inputs, folder: fixture.folder });
        }
      } finally {
        await stopPinnedHost(host.child);
        await host.outputDrained;
        await assertRecordedChildTraffic(world);
      }
    }, { candidateRoot: process.cwd() });
  });
}

// The owner must be supplied by the real host. No Topic, source name or
// synthetic authority is passed in the request.
async function checkInstalledTopicServices(request, topicId, sessionKey) {
  const scope = { schemaVersion: 1, topicId };
  const call = async (name, params, scopes) => {
    const response = await request('command-center.v1.' + name, params, scopes);
    return response.result ?? response;
  };
  const status = await call('sources.status', { schemaVersion: 1 });
  assert.deepEqual(status.unavailableCapabilities, []);
  assert.equal(status.mode, 'ready');
  const found = await call('search.query', { ...scope, query: 'pickup' });
  const dispatch = found.notes.results.find(row => row.path === 'Dispatch.md');
  assert.equal(dispatch.navigation.topicId, topicId);
  assert.match(dispatch.snippet, /Pier 9/u);
  assert.doesNotMatch(dispatch.snippet, /Pier 6/u);
  assert.ok(found.conversations.results.some(row => row.navigation.sessionKey === sessionKey && row.topicId === topicId));
  const operation = { ...scope, logicalOperationId: randomUUID(), input: {} };
  const run = await call('analysis.run', operation, ['operator.read', 'operator.write']);
  assert.equal(run.status, 'applied');
  const current = await call('analysis.read', scope);
  assert.equal(current.evaluatedCount, 1);
  assert.equal(current.status, 'applied');
  assert.equal(current.analysisId, run.value.analysisId);
  assert.equal(current.proposals.length, current.proposalCount);
}

async function checkGeneralOriginals({ host, signal, model, request, topicId, folder }) {
  const rpc = async (...args) => { const response = await request(...args); return response.result ?? response; };
  const originals = new Map([['tiles.pdf', '%PDF-1.7\nlayout'], ['rows.pdf', '%PDF-1.7\nexamples']]);
  for (const [file, bytes] of originals) await writeFile(path.join(folder, file), bytes, { flag: 'wx' });
  await writeFile(path.join(folder, 'Brief.md'), '# Tiling instructions\n[Print](tiles.pdf)\n## Extra guide\n[Print the diagrams](rows.pdf)\n## Superseded\n[Old](retired.pdf)', { flag: 'wx' });
  const main = 'agent:main:main';
  const message = '[fixture:notes-recall] [fixture:print] Which tiling guides should I print for the contractor?';
  const check = async (sessionKey, sessionId) => {
    const before = model.recallResults.length;
    const answer = await askFresh({ host, signal, rpc, sessionKey, sessionId, message, owner: true });
    assert.equal(model.recallResults.length, before + 1, JSON.stringify(collectRecallDiagnostics(model, []).completions));
    const result = model.recallResults.at(-1);
    assert.equal(result.selectionBasis, 'general-notes');
    assert.equal(result.status, 'available');
    const links = result.groups.notes.flatMap(note => note.originals ?? []);
    assert.equal(links.length, originals.size);
    for (const [file, bytes] of originals) {
      const source = links.find(item => item.path === file);
      assert.equal(source.topicId, topicId);
      assert.equal(source.observedRevision, revisionForBytes(Buffer.from(bytes)));
      const opened = await rpc('command-center.v1.notes.read', { schemaVersion: 1, topicId, sourceKind: 'document',
        referenceId: source.referenceId, path: file, observedRevision: source.observedRevision, offset: 0 });
      assert.equal(Buffer.from(opened.contentBase64, 'base64').toString(), bytes);
      assert.ok(answer.includes(source.url));
    }
    assert.doesNotMatch(answer, /retired\.pdf/u);
  };
  await check(main);
  const fresh = await rpc('sessions.create', { agentId: 'main', parentSessionKey: main,
    emitCommandHooks: true, succeedsParent: false }, ['operator.admin']);
  assert.match(fresh.key, /^agent:main:dashboard:/u);
  assert.ok(fresh.sessionId);
  await check(fresh.key, fresh.sessionId);
}
