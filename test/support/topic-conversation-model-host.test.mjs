import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { getSessionEntry } from 'openclaw/plugin-sdk/session-store-runtime';
import { build, readBuiltReceipt } from '../../src/build.mjs';
import { withIsolatedWorld } from '../../src/fixtures.mjs';
import { assertRecordedChildTraffic, fetchJsonWithDeadline, launchPinnedHost, parseHostDescriptor, stopPinnedHost, waitForConsecutiveReadiness } from '../../src/host-harness.mjs';
import { seedNativeExistingTopic } from './first-live-native-journey.mjs';
import { readAttentionStartupReadiness } from './attention-startup-readiness.mjs';
import { createGatewayDeviceIdentity, requestAuthenticatedGateway } from './real-host-runtime.mjs';

for (const explicit of [false, true]) {
  const mode = explicit ? 'explicit model stays pinned' : 'inherited model follows the target agent default';
  test(`Topic Conversation ${mode}`, { timeout: 360_000 }, async ({ signal }) => {
    const descriptor = parseHostDescriptor();
    const buildReceipt = await (process.env.COMMAND_CENTER_SEALED_CANDIDATE === '1' ? readBuiltReceipt() : build());
    await withIsolatedWorld(async (world) => {
      const config = JSON.parse(await readFile(world.manifest.configPath, 'utf8'));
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
      } finally {
        await stopPinnedHost(host.child);
        await host.outputDrained;
        await assertRecordedChildTraffic(world);
      }
    }, { candidateRoot: process.cwd() });
  });
}
