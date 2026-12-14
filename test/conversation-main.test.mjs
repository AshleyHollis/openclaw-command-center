import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { createTopicService } from '../src/topics/service.mjs';
import { createSessionAdapter } from '../src/sources/sessions.mjs';
import { protectTopicMains } from '../src/sources/conversation-protection.mjs';
import { invokeBridgeMethod } from '../src/bridge/register.mjs';

const topicId = 'fictional-books';
const guard = () => {};
const runtime = { creationAuthority: { principalId: 'fictional-owner', assertCurrent: guard },
  withManagement: (target, use) => use(guard) };

async function fixture(t, count = 3) {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'topic-main-'));
  const metadata = openCommandCenterMetadataService({ stateDir, capabilities: { sessions: true } });
  t.after(async () => { metadata.close(); await rm(stateDir, { recursive: true, force: true }); });
  metadata.createTopic({ topicId, paraCategory: 'area', lifecycle: 'active' });
  const entries = new Map();
  const sessionStore = {
    listSessionEntries: () => [...entries].map(([sessionKey, entry]) => ({ sessionKey, entry })),
    async prepareSessionEntryPatch({ sessionKey, authority, prepare }) {
      const entry = entries.get(sessionKey);
      if (!entry) return null;
      const patch = prepare(entry, { existingEntry: entry });
      authority.assertCurrent();
      const next = { ...entry, ...patch };
      entries.set(sessionKey, next);
      return next;
    }
  };
  for (let i = 0; i < count; i++) {
    const referenceId = 'ref-' + i;
    const sessionId = 'id-' + i;
    const key = 'agent:main:book-' + i;
    metadata.createSourceReference({ version: 1, referenceId, topicId, sourceKind: 'session', sourceSystem: 'openclaw', externalSourceId: key });
    metadata.setSessionState({ referenceId, sessionId, status: 'open', isPrimary: i === 0, displayName: i === 0 ? 'Custom reading room' : 'Book club' });
    entries.set(key, { sessionId, updatedAt: 12345 + i, messageCount: i, history: ['fictional page ' + i] });
  }
  const topics = createTopicService({ metadata, sessionStore });
  const adapter = createSessionAdapter({ metadata, sessionStore, topicId });
  const target = i => ({ schemaVersion: 1, topicId, referenceId: 'ref-' + i, expectedSessionId: 'id-' + i,
    expectedRevision: metadata.getTopic(topicId).revision, logicalOperationId: randomUUID() });
  return { metadata, entries, topics, adapter, sessionStore, target };
}

test('Make Main preserves both histories and labels, prevents stale writes, and replays the receipt', async t => {
  const { metadata, entries, topics, sessionStore, target } = await fixture(t);
  assert.equal(await protectTopicMains(metadata, sessionStore, guard), 0);
  const [first, second] = [target(1), target(2)];
  const change = params => invokeBridgeMethod({ topics }, 'command-center.v1.topics.replace-primary-session', params, null, null, runtime);
  const receipt = await change(first);
  assert.deepEqual(await change(first), receipt);
  await assert.rejects(change(second), /current Topic|stale/);
  await assert.rejects(change({ ...second, logicalOperationId: first.logicalOperationId }), /another conversation/);
  assert.deepEqual(metadata.listSessionStates().filter(row => row.isPrimary).map(row => row.sessionId), ['id-1']);
  assert.equal(metadata.getSessionState('ref-0').displayName, 'Custom reading room');
  assert.equal(metadata.getSessionState('ref-1').displayName, 'Book club');
  assert.equal(entries.get('agent:main:book-0').lifecycleProtection, undefined);
  assert.equal(entries.get('agent:main:book-1').lifecycleProtection.sessionId, 'id-1');
  assert.deepEqual([...entries.values()].map(row => row.history[0]), ['fictional page 0', 'fictional page 1', 'fictional page 2']);
});

test('An archived Main is only restored by an authorized exact request', async t => {
  const { metadata, entries, adapter, sessionStore } = await fixture(t);
  const key = 'agent:main:book-0';
  entries.get(key).archivedAt = 123;
  assert.equal(await protectTopicMains(metadata, sessionStore, guard), 1);
  const input = { referenceId: 'ref-0', expectedSessionId: 'id-0', expectedTopicRevision: metadata.getTopic(topicId).revision,
    expectedArchivedAt: 123, logicalOperationId: randomUUID() };
  await assert.rejects(adapter.reopen(input), /write access/);
  await assert.rejects(adapter.reopen(input, { ...runtime, withManagement() { throw new Error('wrong scope'); } }), /wrong scope/);
  await assert.rejects(adapter.reopen({ ...input, expectedArchivedAt: 122, logicalOperationId: randomUUID() }, runtime), /Archive state changed/);
  assert.equal(entries.get(key).archivedAt, 123);
  await adapter.reopen(input, runtime);
  assert.equal(entries.get(key).archivedAt, undefined);
  assert.equal(entries.get(key).lifecycleProtection.sessionId, 'id-0');
  assert.deepEqual(entries.get(key).history, ['fictional page 0']);
});

test('Browse separates missing and relinked entries without losing healthy links or fabricating history', async t => {
  const { entries, adapter } = await fixture(t, 101);
  entries.delete('agent:main:book-0');
  entries.get('agent:main:book-1').sessionId = 'different';
  const { conversations } = await adapter.list({ status: 'all' }, { diagnose: true });
  assert.equal(conversations.length, 101);
  assert.equal(conversations[0].availability, 'missing');
  assert.equal(conversations.find(row => row.referenceId === 'ref-1').availability, 'identity-changed');
  assert.equal(conversations.find(row => row.referenceId === 'ref-99').messageCount, 99);
  await assert.rejects(adapter.navigate({ referenceId: 'ref-0' }), /missing or replaced/);
});

test('Both exact management grants are required before promotion or replay', async t => {
  const { metadata, topics, target, entries } = await fixture(t);
  const input = target(1);
  for (const denied of ['id-0', 'id-1']) {
    await assert.rejects(topics.replacePrimarySession(input, { ...runtime, withManagement({ sessionId }, use) {
      if (sessionId === denied) throw new Error('denied');
      return use(guard);
    } }), /denied/);
    assert.equal(metadata.getTopicOperation(input.logicalOperationId) == null, true);
    assert.equal(metadata.getSessionState('ref-0').isPrimary, true);
    assert.equal(entries.get('agent:main:book-1').lifecycleProtection, undefined);
  }
  await topics.replacePrimarySession(input, runtime);
  await assert.rejects(topics.replacePrimarySession(input, { ...runtime, withManagement() { throw new Error('revoked'); } }), /revoked/);
});

test('Concurrent promotions commit once and restart releases only stale protection', async t => {
  const { metadata, topics, target, entries, sessionStore } = await fixture(t);
  await protectTopicMains(metadata, sessionStore, guard);
  const changes = await Promise.allSettled([target(1), target(2)].map(input => topics.replacePrimarySession(input, runtime)));
  assert.equal(changes.filter(row => row.status === 'fulfilled').length, 1);
  assert.equal(metadata.listSessionStates().filter(row => row.isPrimary).length, 1);
  assert.equal(await protectTopicMains(metadata, sessionStore, guard), 0);
  const held = [...entries.values()].filter(row => row.lifecycleProtection);
  assert.deepEqual(held.map(row => row.sessionId), metadata.listSessionStates().filter(row => row.isPrimary).map(row => row.sessionId));
});

test('An interrupted release resumes without substituting a conversation or repeating the swap', async t => {
  const { metadata, topics, target, entries, sessionStore } = await fixture(t);
  await protectTopicMains(metadata, sessionStore, guard);
  const input = target(1);
  const patch = sessionStore.prepareSessionEntryPatch;
  sessionStore.prepareSessionEntryPatch = params => {
    if (params.sessionKey === 'agent:main:book-0') throw new Error('interrupted');
    return patch(params);
  };
  await assert.rejects(topics.replacePrimarySession(input, runtime), /interrupted/);
  assert.equal(metadata.getSessionState('ref-1').isPrimary, true);
  sessionStore.prepareSessionEntryPatch = patch;
  await topics.replacePrimarySession(input, runtime);
  assert.equal(metadata.getTopic(topicId).revision, input.expectedRevision + 1);
  assert.equal(entries.get('agent:main:book-0').lifecycleProtection, undefined);
  assert.equal(entries.get('agent:main:book-1').lifecycleProtection.sessionId, 'id-1');
});

test('Empty Topic has no fabricated Main and recovery never adopts another identity', async t => {
  const { sessionStore, metadata, adapter, entries } = await fixture(t, 0);
  assert.equal(await protectTopicMains(metadata, sessionStore, guard), 1);
  assert.deepEqual((await adapter.list({}, { diagnose: true })).conversations, []);
  assert.equal(entries.size, 0);
});

test('Denied and mislinked conversations are ineligible for promotion and restore', async t => {
  const { entries, topics, target, adapter, metadata } = await fixture(t);
  const denied = entries.get('agent:main:book-1');
  denied.sendPolicy = 'deny';
  await assert.rejects(topics.replacePrimarySession(target(1), runtime), /disabled/);
  metadata.setSessionState({ ...metadata.getSessionState('ref-1'), status: 'closed' });
  const item = (await adapter.list({ status: 'all' }, { diagnose: true })).conversations.find(row => row.sessionId === 'id-1');
  assert.equal(item.availability, 'inaccessible');
  await assert.rejects(adapter.reopen({ referenceId: 'ref-1', expectedSessionId: 'id-1',
    expectedTopicRevision: metadata.getTopic(topicId).revision, logicalOperationId: randomUUID() }, runtime), /disabled/);
  assert.equal(metadata.getSessionState('ref-1').status, 'closed');
  await assert.rejects(topics.replacePrimarySession(target(1), runtime), /open linked/);
  entries.get('agent:main:book-2').sessionId = 'unrelated';
  await assert.rejects(topics.replacePrimarySession(target(2), runtime), /Verify the exact/);
  assert.equal(metadata.getSessionState('ref-0').isPrimary, true);
});

test('Managed labels show Main while explicitly named conversations keep their names', async t => {
  const { adapter, metadata } = await fixture(t);
  const label = { referenceId: 'ref-0', aspect: 'display_label', expectedValue: 'Custom reading room' };
  metadata.setSourceConventionState({ ...label, state: 'managed' });
  assert.equal((await adapter.list()).conversations[0].displayName, 'Main');
  metadata.setSessionState({ ...metadata.getSessionState('ref-0'), displayName: 'Primary Conversation' });
  assert.equal((await adapter.list()).conversations[0].displayName, 'Primary Conversation');
});
