import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { waitForConsecutiveReadiness } from '../../src/host-harness.mjs';
import { openCommandCenterMetadataService } from '../../src/metadata/service.mjs';

// The Gateway generates the cache. A synthetic SessionEntry cannot establish
// which fields this host persists before its first transcript generation.
export async function proveEmptyRecap({ call, stopped, world, runtime, enrollFixtureNote, recapMethod }) {
  const started = performance.now();
  const scenario = 'empty-recap-first-write';
  const stateDir = path.dirname(world.manifest.configPath);
  const topicId = 'fictional-recap-topic';
  const referenceId = 'fictional-recap-primary';
  const owner = { schemaVersion: 1, topicId };
  const { key, sessionId } = await call(recapMethod, {});
  assert.ok(key && sessionId, 'The disposable primary needs an exact native identity');
  const metadata = openCommandCenterMetadataService({ stateDir, capabilities: { sessions: true, notes: true } });
  try {
    metadata.createTopic({ topicId, name: 'Project: Fictional field notes', paraCategory: 'area', lifecycle: 'active' });
    metadata.createSourceReference({ version: 1, referenceId, topicId, sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: key });
    metadata.setSessionState({ referenceId, sessionId, status: 'open', isPrimary: true });
  } finally { metadata.close(); }
  const note = await enrollFixtureNote(world, topicId, 'fictional-recap-notes', Buffer.from('# Equipment\nFictional compass checklist.'));
  // This SDK retains Session facts within a process. Wait for the Gateway
  // writer's current watermark before the first independent SDK read.
  await call('sessions.activitySummary.ensure', { sessions: [{ key, agentId: 'main' }] }, {
    async afterResponse({ sessions }, request) {
      const admission = sessions[0].activitySummary;
      assert.equal(sessions[0].key, key);
      assert.equal(admission.canEnsure, true);
      assert.notEqual(admission.state, 'unavailable', 'The disposable Gateway must admit recap generation');
      await waitForConsecutiveReadiness(async () => {
        const listing = await request('sessions.list', { agentId: 'main', includeActivitySummary: true });
        const row = listing.sessions.find(session => session.key === key);
        assert.equal(row?.sessionId, sessionId);
        return row.activitySummary?.state === 'current';
      }, stopped, { required: 1, deadlineMs: 15_000 });
    }
  });
  const { getSessionEntryAsync } = await import(pathToFileURL(path.join(runtime, 'dist/plugin-sdk/session-store-runtime.js')).href);
  const entry = await getSessionEntryAsync({ agentId: 'main', sessionKey: key, readConsistency: 'latest',
    storePath: path.join(stateDir, 'agents', 'main', 'sessions', 'sessions.json') });
  assert.equal(entry?.sessionId, sessionId);
  const { activitySummary: summary, lifecycleRevision } = entry;
  assert.ok(summary, 'The SDK must read the generated recap for this primary');
  assert.equal(summary.sessionId, sessionId);
  assert.equal(summary.lifecycleRevision, lifecycleRevision);
  assert.equal(summary.generation, null);
  assert.equal(summary.totalMessages, 0);
  assert.equal(summary.text, '');
  const query = async () => (await call('command-center.v1.search.query', { ...owner, query: 'compass' })).result;
  const empty = await query();
  assert.equal(empty.notes.results[0].navigation.referenceId, note.referenceId);
  assert.deepEqual(empty.conversations.results, []);
  const written = await call('chat.inject', { sessionKey: key, message: 'Fictional compass calibration.' });
  assert.ok(written.messageId);
  const current = await query();
  assert.equal(current.notes.results[0].navigation.referenceId, note.referenceId);
  assert.deepEqual(current.conversations.results.map(hit => hit.navigation.messageId), [written.messageId]);
  assert.equal(current.conversations.results[0].navigation.sessionId, sessionId);
  const run = (await call('command-center.v1.analysis.run', { ...owner, input: {}, logicalOperationId: randomUUID() })).result;
  const result = (await call('command-center.v1.analysis.read', owner)).result;
  assert.equal(run.status, 'applied');
  assert.equal(result.status, 'applied');
  assert.equal(result.analysisId, run.value.analysisId);
  assert.equal(result.evaluatedCount, 1);
  assert.equal(result.proposalCount, 1);
  assert.equal(result.proposals[0].paraCategory, 'project');
  console.log(JSON.stringify({ scenario, passed: true, durationMs: Math.ceil(performance.now() - started) }));
}
