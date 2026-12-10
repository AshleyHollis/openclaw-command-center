import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { captureOperatorReadAuthority } from '../src/bridge/read-authority.mjs';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { createAuthoritativeSourceService } from '../src/sources/service.mjs';
import { installHostFileAccessFixture } from './support/host-file-access-fixture.mjs';
import { enrollFixtureFolder } from './support/note-folder-fixture.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');

test('bound Entity history admits and rechecks exact originals across Topics', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cc-entity-history-'));
  const release = installHostFileAccessFixture();
  const metadata = openCommandCenterMetadataService({ stateDir: join(root, 'state'), capabilities: { notes: true } });
  const entity = { kind: 'company', agentId: 'main', vaultId: 'fictional-vault', recordId: 'cedar-company' };
  const bindings = [];
  const native = new Map();
  const gatewayClient = { connId: 'fictional-connection', connect: { role: 'operator', scopes: ['operator.read'] } };
  const request = () => ({ assertCurrent: captureOperatorReadAuthority({ client: gatewayClient, context: {} }) });
  let revokeDuringLookup = false;
  const service = createAuthoritativeSourceService({ metadata, capabilities: { notes: true },
    entityHistoryBindings: async selected => selected.recordId === entity.recordId ? bindings : [],
    entityHistoryKnowledgeRead: async ({ recordId }) => {
      if (revokeDuringLookup) gatewayClient.invalidated = true;
      return native.get(recordId);
    }
  });
  try {
    for (const tag of ['a', 'b', 'c']) {
      const folder = join(root, tag);
      const topicId = 'fictional-topic-' + tag;
      const text = 'Cedar Company, fictional source ' + tag + '\nSupplemental material';
      await mkdir(folder);
      await writeFile(join(folder, 'quote.md'), text);
      metadata.createTopic({ topicId, paraCategory: 'project', lifecycle: 'active' });
      const folderId = 'folder-' + tag;
      metadata.createSourceReference({ version: 1, referenceId: folderId, topicId, sourceSystem: 'obsidian',
        sourceKind: 'note_folder', externalSourceId: folder, observedRevision: null });
      await enrollFixtureFolder(metadata, folderId, folder);
      const { sourceReference } = await service.notesRead({ schemaVersion: 1, topicId, path: 'quote.md' });
      const recordId = 'record-' + tag;
      const recordHash = digest(recordId);
      const evidenceSha256 = digest(text);
      native.set(recordId, { agentId: 'main', vaultId: entity.vaultId, record: { id: recordId, hash: recordHash },
        evidence: [{ sha256: evidenceSha256, start_line: 1, end_line: 1 }] });
      bindings.push({ entity, id: 'binding-' + tag, recordId, recordHash, evidenceSha256,
        topicId, referenceId: sourceReference.referenceId, path: 'quote.md', kind: 'quote',
        date: tag === 'a' ? null : '2026-01-13', label: 'Fictional label ' + tag, startLine: 1, endLine: 1 });
    }

    const [older, newer, hidden] = bindings;
    hidden.topicId = older.topicId;
    newer.claim = { kind: 'assertion', field: 'phone', slot: 'office', purpose: null,
      lineageId: 'admitted-phone', value: '555-0100', from: '2026-01-01', until: null };
    hidden.claim = { ...newer.claim, lineageId: 'forbidden-phone', value: '555-9999' };
    const interpreted = await service.entityHistoryRead({ entity, claimScope: { asOf: '2026-01-13', purpose: 'contracting' } }, request());
    assert.equal(interpreted.claims.current[0].value, '555-0100');
    assert.doesNotMatch(JSON.stringify(interpreted), /forbidden-phone|555-9999/u);
    assert.throws(() => service.entityHistoryRead({ entity }, {}), { code: 'unauthenticated' });
    await assert.rejects(() => service.entityHistoryRead({ entity, topicId: older.topicId }, request()), { code: 'invalid-request' });
    const first = await service.entityHistoryRead({ entity, limit: 1 }, request());
    assert.deepEqual(first.rows.map(row => row.id), [newer.id]);
    assert.ok(first.cursor);
    assert.doesNotMatch(JSON.stringify(first), /label c|fictional-topic|quote\.md/u);
    const second = await service.entityHistoryRead({ entity, limit: 1, cursor: first.cursor }, request());
    assert.deepEqual(second.rows.map(row => row.id), [older.id]);
    assert.equal(second.rows[0].date, null);
    assert.equal(second.cursor, null);
    const opened = await service.entityHistoryRead({ entity, originalId: newer.id }, request());
    assert.equal(opened.text, 'Cedar Company, fictional source b');
    await assert.rejects(() => service.entityHistoryRead({ entity, originalId: hidden.id }, request()), { code: 'not-found' });
    assert.deepEqual((await service.entityHistoryRead({ entity: { ...entity, recordId: 'same-name-different-id' } }, request())).rows, []);

    native.get(older.recordId).vaultId = 'different-vault';
    assert.deepEqual((await service.entityHistoryRead({ entity }, request())).rows.map(row => row.id), [newer.id]);
    native.get(older.recordId).vaultId = entity.vaultId;
    native.get(older.recordId).record.hash = digest('unbound-revision');
    assert.deepEqual((await service.entityHistoryRead({ entity }, request())).rows.map(row => row.id), [newer.id]);
    native.get(older.recordId).record.hash = older.recordHash;
    await rename(join(root, 'b', 'quote.md'), join(root, 'b', 'withdrawn.md'));
    await assert.rejects(() => service.entityHistoryRead({ entity, cursor: first.cursor }, request()), { code: 'conflict' });
    await assert.rejects(() => service.entityHistoryRead({ entity, originalId: newer.id }, request()), { code: 'not-found' });
    assert.deepEqual((await service.entityHistoryRead({ entity }, request())).rows.map(row => row.id), [older.id]);

    revokeDuringLookup = true;
    await assert.rejects(() => service.entityHistoryRead({ entity }, request()), { code: 'unauthenticated' });
  } finally {
    service.close();
    metadata.close();
    release();
    await rm(root, { recursive: true, force: true });
  }
});
