import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { registerEntityHistoryBridge } from './support/gateway-request-authority.mjs';
import { createEntityHistoryOwner } from '../src/sources/entity-history-owner.mjs';

const digest = content => createHash('sha256').update(content).digest('hex');

test('configured catalog and gateway reader recheck exact evidence and independent work', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cc-entity-bridge-'));
  const topicId = 'fictional-topic';
  const text = 'Fictional proof';
  const entity = { kind: 'company', agentId: 'main', vaultId: 'vault', recordId: 'company' };
  const binding = { id: 'binding', topicId, referenceId: 'note-ref', path: 'proof.md', kind: 'quote',
    date: '2026-01-01', label: 'Fictional quote', recordId: 'claim', recordHash: digest('claim'),
    evidenceSha256: digest(text), startLine: 1, endLine: 1 };
  const bytes = JSON.stringify({ schemaVersion: 1, entries: [{ entity, label: 'Fictional company', bindings: [binding],
    relatedWork: [{ bindingId: 'binding', loopId: 'work-a', stableSubjectId: 'exact-a' },
      { bindingId: 'binding', loopId: 'work-b', stableSubjectId: 'exact-b' }] }] });
  const file = join(root, 'entity-history.json');
  let openSourceLeases = 0;
  const refs = new Map([
    ['work-a', { loopId: 'work-a', stableSubjectId: 'exact-a', title: 'Waiting for quote', state: 'waiting', topicId }],
    ['work-b', { loopId: 'work-b', stableSubjectId: 'exact-b', title: 'Foreign Topic work', state: 'waiting', topicId: 'other' }]
  ]);
  await writeFile(file, bytes);
  const owner = createEntityHistoryOwner({
    config: { root, expectedSha256: digest(bytes) }, getOpenLoop: id => refs.get(id),
    prepareOriginal: async source => {
      assert.deepEqual(source, { topicId, referenceId: 'note-ref', path: 'proof.md', observedRevision: 'sha256:' + digest(text) });
      openSourceLeases++;
      return { note: { text }, assertCurrent() {}, close() { openSourceLeases--; } };
    }
  });
  const methods = new Map();
  const client = { connId: 'fixture', connect: { role: 'operator', scopes: ['operator.read'] } };
  let authority = true;
  let revokeOnRecord = false;
  let changeSnapshotOnRecord = false;
  let version = 'version-1';
  let lifecycle = 'active';
  let relatedToEntity = true;
  const nativeCalls = [];
  registerEntityHistoryBridge({ registerGatewayMethod(method, handler, options) {
    assert.deepEqual(options, { scope: 'operator.read', gatewayMethodDispatchMethods: ['plugins.sessionAction'] });
    methods.set(method, handler);
  } }, { entityHistoryList: owner.list, entityHistoryRead: owner.read }, async (method, params) => {
    assert.equal(method, 'plugins.sessionAction');
    assert.equal(params.agentId, 'main');
    nativeCalls.push(params.actionId);
    if (params.actionId === 'status') return { ok: true, result: { vault: 'vault', agent: 'main', scope: 'private', store: 'ready', snapshot: version } };
    if (params.actionId === 'evidence_read') return { ok: true, result: { text, range: { startLine: 1, endLine: 1 } } };
    assert.equal(params.actionId, 'record');
    if (params.payload.id === entity.recordId) return { ok: true, result: { record: { id: entity.recordId, type: 'company', lifecycle } } };
    if (revokeOnRecord) authority = false;
    if (changeSnapshotOnRecord) version = 'version-2';
    return { ok: true, result: { record: { id: 'claim', hash: binding.recordHash, about: [{ id: relatedToEntity ? entity.recordId : 'different-company' }] }, evidence: [{ path: 'retained/fixture', sha256: digest(text), start_line: 1, end_line: 1 }] } };
  });
  const call = async (method, params) => {
    let reply;
    await methods.get('command-center.v1.entity-history.' + method)({ client, context: {}, req: { id: 'fixture' },
      params: { schemaVersion: 1, ...params }, hasCurrentClientAuthority: () => authority,
      respond: (ok, result, error) => {
        if (ok && (result.result.entities?.length || result.result.rows?.length)) assert.ok(openSourceLeases > 0);
        reply = ok ? result : error;
      } });
    assert.equal(openSourceLeases, 0);
    return reply;
  };
  try {
    assert.deepEqual((await call('list')).result.entities, [{ entity, label: 'Fictional company' }]);
    const page = (await call('read', { entity })).result;
    assert.deepEqual(page.rows.map(row => row.id), ['binding']);
    assert.deepEqual(page.relatedWork.map(({ loopId, state }) => [loopId, state]), [['work-a', 'waiting']]);
    refs.get('work-a').state = 'resolved';
    assert.equal((await call('read', { entity })).result.relatedWork[0].state, 'resolved');
    assert.equal((await call('read', { entity, originalId: 'binding' })).result.text, text);
    assert.equal((await call('read', { entity, workId: 'work-a' })).result.work.state, 'resolved');
    assert.equal((await call('read', { entity, workId: 'work-b' })).code, 'not-found');
    assert.deepEqual(nativeCalls.slice(0, 4), ['status', 'record', 'record', 'status']);
    assert.equal((await call('read', { entity, topicId })).code, 'invalid-request');
    assert.equal((await call('read', { entity, filter: { kind: 'quote', since: '2026-01-01', until: '2026-01-01' } })).result.rows.length, 1);
    assert.equal((await call('read', { entity, filter: { kind: 'invoice' } })).result.rows.length, 0);
    assert.equal((await call('read', { entity, filter: { since: '2026-02-31' } })).code, 'invalid-request');
    for (const state of ['superseded', 'withdrawn', 'merged']) {
      lifecycle = state;
      assert.deepEqual((await call('list')).result.entities, []);
      assert.equal((await call('read', { entity, originalId: 'binding' })).code, 'not-found');
    }
    lifecycle = undefined;
    assert.equal((await call('list')).result.entities.length, 1);
    relatedToEntity = false;
    assert.deepEqual((await call('list')).result.entities, []);
    relatedToEntity = true;
    changeSnapshotOnRecord = true;
    assert.equal((await call('list')).code, 'conflict');
    version = 'version-1';
    assert.equal((await call('read', { entity })).code, 'conflict');
    changeSnapshotOnRecord = false;
    revokeOnRecord = true;
    assert.equal((await call('read', { entity })).code, 'unauthenticated');
    assert.equal((await call('list')).code, 'unauthenticated');
    authority = true;
    await writeFile(file, bytes + ' ');
    assert.equal((await call('list')).code, 'capability-unavailable');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('native retained original never falls back to a different path or Topic', async () => {
  const { readBoundEntityHistory } = await import('../src/sources/entity-history.mjs');
  const entity = { kind: 'company', agentId: 'main', vaultId: 'vault', recordId: 'fixture-company' };
  const binding = { entity, id: 'approved', label: 'Fictional retained note', kind: 'note', date: null,
    recordId: 'fixture-claim', recordHash: digest('approved'), sourceKind: 'knowledge',
    evidencePath: 'retained/fixture', evidenceSha256: digest('full original'), startLine: 9, endLine: 9 };
  let path = binding.evidencePath;
  let checked = 0;
  const read = () => readBoundEntityHistory({
    input: { entity, originalId: binding.id }, assertCurrent() {}, loadBindings: () => [binding],
    readKnowledge: () => ({ agentId: entity.agentId, vaultId: entity.vaultId, record: { id: binding.recordId, hash: binding.recordHash },
      evidence: [{ path, sha256: binding.evidenceSha256, start_line: 9, end_line: 9 }] }),
    readRetainedEvidence: evidence => {
      assert.equal(evidence.path, binding.evidencePath);
      assert.equal(evidence.sha256, binding.evidenceSha256);
      return { text: 'Selected line', range: { startLine: 9, endLine: 9 } };
    },
    async assertKnowledgeCurrent() { checked++; },
    prepareOriginal() { assert.fail('Retained evidence does not grant Topic access'); }
  });
  assert.deepEqual(await read(), { schemaVersion: 1, text: 'Selected line', startLine: 9, endLine: 9 });
  assert.equal(checked, 1);
  path = 'retained/other';
  await assert.rejects(read, { code: 'not-found' });
});
