import assert from 'node:assert/strict';
import { mkdtemp, readFile, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { invokeBridgeMethod } from '../src/bridge/register.mjs';
import { registerBridgeMethods } from './support/gateway-request-authority.mjs';
import { readNativeNote, readNativeDocument } from '../src/native-ui/note-read.mjs';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { createAuthoritativeSourceService, readPublishedSessionRows } from '../src/sources/service.mjs';
import { createLegacyDiscordMigrationService } from '../src/migration/service.mjs';
import { enrollFixtureFolder } from './support/note-folder-fixture.mjs';
import { installHostFileAccessFixture } from './support/host-file-access-fixture.mjs';

const releaseHostFileAccessFixture = installHostFileAccessFixture();
test.after(() => releaseHostFileAccessFixture());

const fsSafeRootFactory = async (rootDir) => ({ rootDir, rootReal: rootDir, resolve: async (relative) => path.join(rootDir, relative), open: async (relative) => ({ handle: await (await import('node:fs/promises')).open(path.join(rootDir, relative), 'r') }) });

test('guarded Note mutations persist exact missing-folder recovery and preserve bytes', async () => {
  for (const method of ['notesCreate', 'notesEdit', 'notesRename', 'notesMove', 'notesCreateReconcile', 'notesEditReconcile']) {
    const parent = await mkdtemp(path.join(os.tmpdir(), 'command-center-mutation-recovery-'));
    const stateDir = path.join(parent, 'state');
    const vault = path.join(parent, 'vault');
    const displaced = path.join(parent, 'displaced');
    let metadata;
    try {
      await (await import('node:fs/promises')).mkdir(vault);
      metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
      const topicId = `topic-${method}`;
      const referenceId = `folder-${method}`;
      metadata.createTopic({ topicId, paraCategory: 'project', lifecycle: 'active' });
      metadata.createSourceReference({ version: 1, referenceId, topicId, sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: vault, observedRevision: null });
      await enrollFixtureFolder(metadata, referenceId, vault);
      const service = createAuthoritativeSourceService({ fsSafeRootFactory, metadata, root: vault, capabilities: { notes: true } });
      const created = await service.notesCreate({ schemaVersion: 1, topicId, path: 'original.md', text: 'untouched', logicalOperationId: randomUUID() });
      const input = { schemaVersion: 1, topicId, path: method === 'notesCreate' || method === 'notesCreateReconcile' ? 'new.md' : 'original.md', text: 'changed', expectedRevision: created.value.note.revision, newPath: 'renamed.md', destinationPath: 'moved.md', logicalOperationId: randomUUID() };
      await rename(vault, displaced);
      await assert.rejects(() => service[method](input));
      assert.equal(await readFile(path.join(displaced, 'original.md'), 'utf8'), 'untouched');
      const recovery = metadata.listSourceRecovery(topicId);
      assert.equal(recovery.length, 1, method);
      assert.equal(recovery[0].referenceId, referenceId);
      assert.equal(recovery[0].sourceKind, 'note_folder');
      assert.equal(recovery[0].state, 'required');
      await assert.rejects(() => service[method](input));
      assert.equal(metadata.listSourceRecovery(topicId)[0].revision, recovery[0].revision);
      metadata.close();
      metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
      const reopened = metadata.listSourceRecovery(topicId);
      assert.equal(reopened.length, 1, `${method} recovery survives SQLite reopen`);
      assert.equal(reopened[0].referenceId, referenceId);
      assert.equal(reopened[0].revision, recovery[0].revision);
    } finally { metadata?.close(); await rm(parent, { recursive: true, force: true }); }
  }
});

test('unsafe Note Folder records recovery while an unrelated invalid path does not', async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'command-center-unsafe-mutation-'));
  const stateDir = path.join(parent, 'state');
  const vault = path.join(parent, 'vault');
  const displaced = path.join(parent, 'displaced');
  let metadata;
  try {
    await (await import('node:fs/promises')).mkdir(vault);
    metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
    const topicId = 'topic-unsafe-mutation';
    const referenceId = 'folder-unsafe-mutation';
    metadata.createTopic({ topicId, paraCategory: 'project', lifecycle: 'active' });
    metadata.createSourceReference({ version: 1, referenceId, topicId, sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: vault, observedRevision: null });
    await enrollFixtureFolder(metadata, referenceId, vault);
    const service = createAuthoritativeSourceService({ fsSafeRootFactory, metadata, root: vault, capabilities: { notes: true } });
    await assert.rejects(() => service.notesCreate({ schemaVersion: 1, topicId, path: '../invalid.md', text: 'invalid', logicalOperationId: randomUUID() }));
    assert.equal(metadata.listSourceRecovery(topicId).length, 0);
    await rename(vault, displaced);
    await symlink(displaced, vault, 'dir');
    await assert.rejects(() => service.notesCreate({ schemaVersion: 1, topicId, path: 'new.md', text: 'blocked', logicalOperationId: randomUUID() }));
    assert.equal(metadata.listSourceRecovery(topicId)[0].referenceId, referenceId);
    assert.equal(metadata.listSourceRecovery(topicId)[0].state, 'required');
  } finally { metadata?.close(); await rm(parent, { recursive: true, force: true }); }
});

test('normal metadata listings omit an active configured Topic whose authoritative bindings conflict', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-migration-readiness-list-'));
  let metadata;
  try {
    metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true, sessions: true } });
    metadata.createTopic({ topicId: 'fictional-topic-conflicting', paraCategory: 'project', lifecycle: 'active' });
    const migration = createLegacyDiscordMigrationService({ metadata, config: { schemaVersion: 1, exportPath: new URL('./fixtures/legacy-discord-export.v1.json', import.meta.url).pathname, channels: [{ channelId: 'fictional-channel-alpha', topicId: 'fictional-topic-conflicting', paraCategory: 'project', noteFolderPath: '/fictional/vault/conflicting' }] }, folderVerifier: async (value) => value });
    assert.equal((await migration.start()).complete, false);
    const service = createAuthoritativeSourceService({ metadata, migration, capabilities: { notes: true, sessions: true } });
    assert.deepEqual(service.metadataRead({ schemaVersion: 1 }).topics, []);
    assert.throws(() => service.metadataRead({ schemaVersion: 1, topicId: 'fictional-topic-conflicting' }), (error) => error.code === 'source-recovery');
    metadata.createSourceReference({ version: 1, referenceId: 'fictional-conflicting-folder', topicId: 'fictional-topic-conflicting', sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: '/fictional/vault/elsewhere', observedRevision: null });
    assert.throws(() => service.metadataRead({ schemaVersion: 1, topicId: 'fictional-topic-conflicting', referenceId: 'fictional-conflicting-folder' }), (error) => error.code === 'source-recovery');
    assert.throws(() => service.requireTopicService({ topicId: 'fictional-topic-conflicting' }), (error) => error.code === 'source-recovery');
    assert.equal((await service.migrationReview()).actions.length, 2);
  } finally { metadata?.close(); await rm(stateDir, { recursive: true, force: true }); }
});

test('direct normal metadata reads reject a Provisioning Topic even without configured migration', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-provisioning-readiness-'));
  let metadata;
  try {
    metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true, sessions: true } });
    metadata.createTopic({ topicId: 'fictional-topic-provisioning-direct', paraCategory: 'project', lifecycle: 'provisioning' });
    metadata.createSourceReference({ version: 1, referenceId: 'fictional-provisioning-folder', topicId: 'fictional-topic-provisioning-direct', sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: '/fictional/vault/provisioning', observedRevision: null });
    const service = createAuthoritativeSourceService({ metadata, capabilities: { notes: true, sessions: true } });
    assert.throws(() => service.metadataRead({ schemaVersion: 1, topicId: 'fictional-topic-provisioning-direct' }), (error) => error.code === 'source-recovery');
    assert.throws(() => service.metadataRead({ schemaVersion: 1, topicId: 'fictional-topic-provisioning-direct', referenceId: 'fictional-provisioning-folder' }), (error) => error.code === 'source-recovery');
    await assert.rejects(() => service.metadataWrite({ schemaVersion: 1, topicId: 'fictional-topic-provisioning-direct', operation: 'preferences', value: { topicId: 'fictional-topic-provisioning-direct', displayLabel: 'Must not write', sortOrder: 1, collapsed: false, updatedAt: '2026-08-23T00:00:00.000Z' } }), (error) => error.code === 'source-recovery');
    await assert.rejects(() => service.metadataWrite({ schemaVersion: 1, topicId: 'fictional-topic-active-decoy', operation: 'preferences', value: { topicId: 'fictional-topic-provisioning-direct', displayLabel: 'Must not write', sortOrder: 1, collapsed: false, updatedAt: '2026-08-23T00:00:00.000Z' } }), (error) => error.code === 'invalid-request');
    assert.equal(metadata.getPresentationPreferences('fictional-topic-provisioning-direct'), null);
  } finally { metadata?.close(); await rm(stateDir, { recursive: true, force: true }); }
});

test('Archived Topics deny every public mutation while retaining public read eligibility', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-archived-guards-'));
  let metadata;
  try {
    metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true, sessions: true, scheduler: true, analysis: true, attention: true } });
    const topicId = 'fictional-topic-archived-guards';
    metadata.createTopic({ topicId, paraCategory: 'archive', lifecycle: 'active' });
    const dispatched = [];
    const service = createAuthoritativeSourceService({
      metadata,
      capabilities: { notes: true, sessions: true, scheduler: true, analysis: true, attention: true },
      gateway: { request: async (method) => { dispatched.push(method); throw new Error('Archived write reached the Gateway.'); } },
      analysisProvider: { status: () => ({}), run: () => { dispatched.push('analysis.run'); } },
      attentionService: { act: () => { dispatched.push('attention.act'); } }
    });
    const mutationId = () => randomUUID();
    const mutations = [
      () => service.notesCreate({ topicId, path: 'blocked.md', text: 'blocked', logicalOperationId: mutationId() }),
      () => service.notesEdit({ topicId, path: 'blocked.md', text: 'blocked', expectedRevision: 'blocked', logicalOperationId: mutationId() }),
      () => service.notesRename({ topicId, path: 'blocked.md', newPath: 'still-blocked.md', expectedRevision: 'blocked', logicalOperationId: mutationId() }),
      () => service.notesMove({ topicId, path: 'blocked.md', destinationPath: 'still-blocked.md', expectedRevision: 'blocked', logicalOperationId: mutationId() }),
      () => service.sessionsCreate({ topicId, label: 'Blocked', logicalOperationId: mutationId() }),
      () => service.sessionsSend({ topicId, referenceId: 'session:blocked', message: 'blocked', logicalOperationId: mutationId() }),
      () => service.sessionsClose({ topicId, referenceId: 'session:blocked', logicalOperationId: mutationId() }),
      () => service.sessionsReopen({ topicId, referenceId: 'session:blocked', logicalOperationId: mutationId() }),
      () => service.remindersSnooze({ topicId, referenceId: 'reminder:blocked', expectedConfigRevision: 'blocked', patch: {}, logicalOperationId: mutationId() }),
      () => service.remindersComplete({ topicId, referenceId: 'reminder:blocked', expectedConfigRevision: 'blocked', logicalOperationId: mutationId() }),
      () => service.schedulesCreate({ topicId, referenceId: 'schedule:blocked', declaration: {}, logicalOperationId: mutationId() }),
      () => service.schedulesUpdate({ topicId, referenceId: 'schedule:blocked', expectedConfigRevision: 'blocked', patch: {}, logicalOperationId: mutationId() }),
      () => service.schedulesSetEnabled({ topicId, referenceId: 'schedule:blocked', expectedConfigRevision: 'blocked', enabled: false, logicalOperationId: mutationId() }),
      () => service.schedulesRun({ topicId, referenceId: 'schedule:blocked', logicalOperationId: mutationId() }),
      () => service.analysisRun({ topicId, input: {}, logicalOperationId: mutationId() }),
      () => service.attentionAct({ topicId, logicalOperationId: mutationId() })
    ];
    for (const mutate of mutations) await assert.rejects(Promise.resolve().then(mutate), (error) => error.code === 'read-only');
    await assert.rejects(service.metadataWrite({ topicId, operation: 'preferences', value: { topicId, displayLabel: 'Blocked' }, logicalOperationId: mutationId() }), (error) => error.code === 'read-only');
    assert.deepEqual(dispatched, []);
    assert.equal(service.metadataRead({ topicId }).topic.paraCategory, 'archive');
  } finally { metadata?.close(); await rm(stateDir, { recursive: true, force: true }); }
});

test('conversation creation verifies the exact Primary Session and records recovery before dispatch', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-missing-primary-create-'));
  let metadata;
  try {
    metadata = openCommandCenterMetadataService({ stateDir, capabilities: { sessions: true } });
    const topicId = 'fictional-topic-missing-primary-create';
    const referenceId = 'session:fictional-primary-create';
    const sessionKey = 'agent:main:command-center:fictional-primary-create';
    metadata.createTopic({ topicId, paraCategory: 'project', lifecycle: 'active' });
    metadata.createSourceReference({ version: 1, referenceId, topicId, sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: sessionKey, observedRevision: null });
    metadata.setSessionState({ referenceId, sessionId: 'fictional-primary-session-id', status: 'open', isPrimary: true });
    const entries = new Map([[sessionKey, { sessionId: 'fictional-primary-session-id', updatedAt: 1 }]]);
    let creations = 0;
    const sessionStore = {
      listSessionEntries: () => [...entries].map(([storedKey, entry]) => ({ sessionKey: storedKey, entry })),
      async createSessionEntry() { creations += 1; throw new Error('Missing Primary allowed a new Session creation.'); }
    };
    const gatewayCalls = [];
    const service = createAuthoritativeSourceService({
      metadata, sessionStore, capabilities: { sessions: true },
      gateway: { request: async (...args) => { gatewayCalls.push(args); return {}; } }
    });
    entries.delete(sessionKey);
    await assert.rejects(
      service.sessionsCreate({ topicId, label: 'Must not be created', logicalOperationId: randomUUID() }),
      (error) => error.code === 'source-recovery'
    );
    assert.equal(creations, 0);
    assert.deepEqual(gatewayCalls, []);
    assert.deepEqual(metadata.listSourceReferences(topicId).map((reference) => reference.referenceId), [referenceId]);
    const recovery = metadata.listSourceRecovery(topicId);
    assert.equal(recovery.length, 1);
    assert.equal(recovery[0].referenceId, referenceId);
    assert.equal(recovery[0].sourceKind, 'session');
    assert.equal(recovery[0].state, 'required');
    assert.equal(recovery[0].lastLocator, null);
    assert.equal(recovery[0].lastIdentity, null);
  } finally { metadata?.close(); await rm(stateDir, { recursive: true, force: true }); }
});

test('native Conversation creation uses only its request-local Gateway and retains exact Primary ownership', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-native-session-create-'));
  let metadata;
  try {
    metadata = openCommandCenterMetadataService({ stateDir, capabilities: { sessions: true } });
    const topicId = randomUUID();
    const primaryKey = 'agent:main:dashboard:fictional-primary';
    const createdKey = 'agent:main:dashboard:fictional-created';
    metadata.createTopic({ topicId, paraCategory: 'project', lifecycle: 'active' });
    metadata.createSourceReference({ version: 1, referenceId: 'fictional-primary', topicId, sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: primaryKey, observedRevision: null });
    metadata.setSessionState({ referenceId: 'fictional-primary', sessionId: 'fictional-primary-id', status: 'open', isPrimary: true });
    const entries = new Map([[primaryKey, { sessionId: 'fictional-primary-id', updatedAt: 1 }]]);
    const sessionStore = { listSessionEntries: () => [...entries].map(([sessionKey, entry]) => ({ sessionKey, entry })) };
    const service = createAuthoritativeSourceService({ metadata, sessionStore, capabilities: { sessions: true } });
    const gatewayRequest = async (method) => {
      if (method === 'sessions.create') {
        entries.set(createdKey, { sessionId: 'fictional-created-id', updatedAt: 2 });
        return { key: createdKey, sessionId: 'fictional-created-id', entry: { updatedAt: 2 } };
      }
      if (method === 'sessions.list') return { sessions: sessionStore.listSessionEntries() };
      throw new Error(`Unexpected method ${method}`);
    };
    const result = await service.sessionsCreate({ topicId, label: 'Native Conversation', logicalOperationId: randomUUID() }, { gatewayRequest });
    assert.equal(result.value.sourceReference.externalSourceId, createdKey);
    assert.equal(result.value.sessionId, 'fictional-created-id');
    assert.equal(metadata.getSessionState('fictional-primary').isPrimary, true);
    await assert.rejects(() => service.sessionsCreate({ topicId, label: 'Detached request', logicalOperationId: randomUUID() }), { code: 'capability-unavailable' });
    assert.equal(entries.size, 2);
    entries.delete(primaryKey);
    await assert.rejects(() => service.sessionsCreate({ topicId, label: 'Missing Primary', logicalOperationId: randomUUID() }, { gatewayRequest }), { code: 'source-recovery' });
    assert.equal(entries.size, 1);
  } finally { metadata?.close(); await rm(stateDir, { recursive: true, force: true }); }
});

test('public source service writes durable authoritative Markdown and keeps metadata free of content', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-integration-'));
  const vault = await mkdtemp(path.join(os.tmpdir(), 'command-center-vault-'));
  let metadata;
  try {
    metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true, sessions: true, scheduler: true } });
    metadata.createTopic({ topicId: 'topic-integration', paraCategory: 'project', lifecycle: 'active' });
    metadata.createSourceReference({ version: 1, referenceId: 'folder-integration', topicId: 'topic-integration', sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: vault, observedRevision: null });
    await enrollFixtureFolder(metadata, 'folder-integration', vault);
    const service = createAuthoritativeSourceService({ fsSafeRootFactory, metadata, root: vault, capabilities: { notes: true, sessions: true, scheduler: true, activity: true, search: true, analysis: false, attention: false } });
    const logicalOperationId = randomUUID();
    const created = await service.notesCreate({ schemaVersion: 1, topicId: 'topic-integration', path: 'nested/note.md', text: 'authoritative text', logicalOperationId, requestId: 'frame-integration' });
    assert.equal(created.status, 'applied');
    assert.equal(await readFile(path.join(vault, 'nested/note.md'), 'utf8'), 'authoritative text');
    const metadataRows = metadata.listOperations();
    assert.equal(metadataRows.length, 1);
    assert.equal(JSON.stringify(metadataRows).includes('authoritative text'), false);
    const noteReference = created.value.note.sourceReference;
    await assert.rejects(() => service.notesRead({ schemaVersion: 1, topicId: 'topic-integration', referenceId: 'folder-integration', path: 'nested/note.md', observedRevision: noteReference.observedRevision }), (error) => error.code === 'source-recovery');
    await assert.rejects(() => service.notesEdit({ schemaVersion: 1, topicId: 'topic-integration', referenceId: 'folder-integration', path: 'nested/note.md', text: 'wrong target', expectedRevision: noteReference.observedRevision, logicalOperationId: randomUUID() }), (error) => error.code === 'source-recovery');
    assert.equal((await service.notesRead({ schemaVersion: 1, topicId: 'topic-integration', referenceId: noteReference.referenceId, path: 'nested/note.md', observedRevision: noteReference.observedRevision })).text, 'authoritative text');
    const chunked = await service.notesCreate({ schemaVersion: 1, topicId: 'topic-integration', path: 'nested/chunked.md', text: 'x'.repeat(524_289), logicalOperationId: randomUUID() });
    const chunkReference = chunked.value.note.sourceReference;
    const firstChunk = await service.notesRead({ schemaVersion: 1, topicId: 'topic-integration', referenceId: chunkReference.referenceId, path: 'nested/chunked.md', offset: 0 });
    assert.deepEqual({ byteOffset: firstChunk.byteOffset, nextOffset: firstChunk.nextOffset, totalBytes: firstChunk.totalBytes, complete: firstChunk.complete, decodedBytes: Buffer.from(firstChunk.contentBase64, 'base64').length }, { byteOffset: 0, nextOffset: 524_288, totalBytes: 524_289, complete: false, decodedBytes: 524_288 });
    const finalChunk = await service.notesRead({ schemaVersion: 1, topicId: 'topic-integration', referenceId: chunkReference.referenceId, path: 'nested/chunked.md', offset: firstChunk.nextOffset, observedRevision: firstChunk.revision });
    assert.deepEqual({ byteOffset: finalChunk.byteOffset, nextOffset: finalChunk.nextOffset, complete: finalChunk.complete, text: Buffer.from(finalChunk.contentBase64, 'base64').toString('utf8') }, { byteOffset: 524_288, nextOffset: 524_289, complete: true, text: 'x' });
    const compressible = await service.notesCreate({ schemaVersion: 1, topicId: 'topic-integration', path: 'nested/compressible.md', text: 'z'.repeat(2 * 1024 * 1024), logicalOperationId: randomUUID() });
    const compressed = await service.notesRead({ schemaVersion: 1, topicId: 'topic-integration', referenceId: compressible.value.note.sourceReference.referenceId, path: 'nested/compressible.md', offset: 0 });
    assert.deepEqual({ contentEncoding: compressed.contentEncoding, nextOffset: compressed.nextOffset, totalBytes: compressed.totalBytes, complete: compressed.complete }, { contentEncoding: 'gzip', nextOffset: 2 * 1024 * 1024, totalBytes: 2 * 1024 * 1024, complete: true });
    const native = await readNativeNote({ signal: new AbortController().signal,
      request: async (method, input) => ({ result: await invokeBridgeMethod(service, method, input) })
    }, { topicId: 'topic-integration', referenceId: compressible.value.note.sourceReference.referenceId,
      path: 'nested/compressible.md', observedRevision: compressed.revision });
    assert.equal(native.text, 'z'.repeat(2 * 1024 * 1024));
    assert.equal(native.revision, compressed.revision);
    // A high-entropy prefix overflows the first gzip response. Split one
    // UTF-8 character across the raw prefix and the compressible remainder.
    const prefix = createHash('shake256', { outputLength: 600_000 }).update('fictional').digest('base64');
    const mixedText = prefix.slice(0, 524_287) + '🌿' + prefix.slice(524_287) + 'x'.repeat(1_100_000);
    const mixed = await service.notesCreate({ schemaVersion: 1, topicId: 'topic-integration',
      path: 'nested/mixed.md', text: mixedText, logicalOperationId: randomUUID() });
    const chunks = [];
    const restored = await readNativeNote({ signal: new AbortController().signal,
      request: async (method, input) => {
        const result = await invokeBridgeMethod(service, method, input);
        chunks.push([result.byteOffset, result.contentEncoding]);
        return { result };
      }
    }, { topicId: 'topic-integration', referenceId: mixed.value.note.sourceReference.referenceId,
      path: 'nested/mixed.md', observedRevision: mixed.value.note.revision });
    assert.deepEqual(chunks, [[0, 'identity'], [524_288, 'gzip']]);
    assert.equal(restored.text, mixedText);
    assert.equal(restored.revision, mixed.value.note.revision);
    const originalBytes = Buffer.from([0, 255, 17, 128, 65, 0, 66]);
    const original = await service.notesCreate({ schemaVersion: 1, topicId: 'topic-integration', path: 'Documents/return.pdf', content: originalBytes, sourceKind: 'document', logicalOperationId: randomUUID() });
    const originalRead = await service.notesRead({ schemaVersion: 1, topicId: 'topic-integration', referenceId: original.value.note.sourceReference.referenceId, path: 'Documents/return.pdf', sourceKind: 'document', offset: 0 });
    assert.equal(originalRead.contentEncoding, 'identity');
    assert.deepEqual(Buffer.from(originalRead.contentBase64, 'base64'), originalBytes);
    const downloaded = await readNativeDocument({ signal: new AbortController().signal,
      request: async (method, input) => ({ result: await invokeBridgeMethod(service, method, input) })
    }, { topicId: 'topic-integration', referenceId: original.value.note.sourceReference.referenceId,
      path: 'Documents/return.pdf', observedRevision: originalRead.revision });
    assert.deepEqual(Buffer.from(await downloaded.bytes.arrayBuffer()), originalBytes);
    const invoiceText = 'Invoice: INV-REAL-FICTIONAL-7\nPayee: Fictional Plumber\nPurpose: kitchen rough-in\nAmount due: AUD 725.00\nDue: 2026-10-08T03:00:00.000Z\nPlease pay after checking the work.';
    const invoiceDocument = await service.notesCreate({ schemaVersion: 1, topicId: 'topic-integration', path: 'Documents/fictional-invoice.txt', content: Buffer.from(invoiceText, 'utf8'), sourceKind: 'document', logicalOperationId: randomUUID() });
    const invoiceReference = invoiceDocument.value.note.sourceReference;
    const authoritativeInvoice = await service.notesRead({ schemaVersion: 1, topicId: 'topic-integration', referenceId: invoiceReference.referenceId, path: 'Documents/fictional-invoice.txt', sourceKind: 'document' });
    assert.equal(authoritativeInvoice.bytes.toString('utf8'), invoiceText);
    const selected = metadata.ingestSelectedSourceBatch({ schemaVersion: 1, logicalOperationId: randomUUID(), authorization: { scopeId: 'fictional-operator', sourceSystem: invoiceReference.sourceSystem, sourceKind: 'document', resourceId: invoiceReference.referenceId }, baselineThrough: '2026-09-01T00:00:00.000Z', window: { cursor: 'selected-real-owner', nextCursor: 'selected-real-owner-complete', hasMore: false }, selections: [{ version: authoritativeInvoice.revision, occurredAt: '2026-09-20T00:00:00.000Z', observedAt: '2026-09-20T00:01:00.000Z', availability: 'available', content: authoritativeInvoice.bytes.toString('utf8'), topicId: 'topic-integration' }] });
    assert.equal(selected.freshness.status, 'available'); assert.equal(selected.results[0].loop.title, 'Pay kitchen rough-in from Fictional Plumber'); assert.equal(selected.results[0].loop.amount, 72500); assert.equal(selected.results[0].loop.dueAt, '2026-10-08T03:00:00.000Z');
    assert.equal((await service.notesRead({ schemaVersion: 1, topicId: 'topic-integration', path: 'nested/note.md' })).text, 'authoritative text');
    assert.throws(() => service.analysisRead({ schemaVersion: 1, topicId: 'topic-integration' }), (error) => error.code === 'capability-unavailable');
  } finally {
    metadata?.close();
    await rm(stateDir, { recursive: true, force: true });
    await rm(vault, { recursive: true, force: true });
  }
});

test('a moved Note receives a new immutable Source Reference across reopen and later edit', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-moved-note-'));
  const vault = await mkdtemp(path.join(os.tmpdir(), 'command-center-moved-vault-'));
  let metadata;
  try {
    metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
    metadata.createTopic({ topicId: 'topic-moved-note', paraCategory: 'project', lifecycle: 'active' });
    metadata.createSourceReference({ version: 1, referenceId: 'folder-moved-note', topicId: 'topic-moved-note', sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: vault, observedRevision: null });
    await enrollFixtureFolder(metadata, 'folder-moved-note', vault);
    let service = createAuthoritativeSourceService({ fsSafeRootFactory, metadata, root: vault, capabilities: { notes: true } });
    const created = await service.notesCreate({ schemaVersion: 1, topicId: 'topic-moved-note', path: 'before.md', text: 'before', logicalOperationId: randomUUID(), requestId: 'frame-create' });
    const moved = await service.notesMove({ schemaVersion: 1, topicId: 'topic-moved-note', path: 'before.md', destinationPath: 'after.md', expectedRevision: created.value.note.revision, logicalOperationId: randomUUID(), requestId: 'frame-move' });
    const referenceId = moved.value.note.sourceReference.referenceId;
    assert.notEqual(referenceId, created.value.note.sourceReference.referenceId);
    metadata.close();

    metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
    service = createAuthoritativeSourceService({ fsSafeRootFactory, metadata, root: vault, capabilities: { notes: true } });
    const reopened = await service.notesRead({ schemaVersion: 1, topicId: 'topic-moved-note', path: 'after.md' });
    assert.equal(reopened.sourceReference.referenceId, referenceId);
    const edited = await service.notesEdit({ schemaVersion: 1, topicId: 'topic-moved-note', path: 'after.md', expectedRevision: reopened.revision, text: 'after', logicalOperationId: randomUUID(), requestId: 'frame-edit' });
    assert.equal(edited.value.note.sourceReference.referenceId, referenceId);
    assert.equal(await readFile(path.join(vault, 'after.md'), 'utf8'), 'after');
    assert.equal(metadata.listSourceReferences('topic-moved-note').filter((reference) => reference.sourceKind === 'note').length, 2);
  } finally {
    metadata?.close();
    await rm(stateDir, { recursive: true, force: true });
    await rm(vault, { recursive: true, force: true });
  }
});

test('move then recreate uses distinct durable Note identities without partial metadata failure', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-recreate-note-'));
  const vault = await mkdtemp(path.join(os.tmpdir(), 'command-center-recreate-vault-'));
  let metadata;
  try {
    metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
    metadata.createTopic({ topicId: 'topic-recreate-note', paraCategory: 'project', lifecycle: 'active' });
    metadata.createSourceReference({ version: 1, referenceId: 'folder-recreate-note', topicId: 'topic-recreate-note', sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: vault, observedRevision: null });
    await enrollFixtureFolder(metadata, 'folder-recreate-note', vault);
    const service = createAuthoritativeSourceService({ fsSafeRootFactory, metadata, root: vault, capabilities: { notes: true } });
    const created = await service.notesCreate({ schemaVersion: 1, topicId: 'topic-recreate-note', path: 'before.md', text: 'first', logicalOperationId: randomUUID(), requestId: 'frame-first' });
    const moved = await service.notesMove({ schemaVersion: 1, topicId: 'topic-recreate-note', path: 'before.md', destinationPath: 'after.md', expectedRevision: created.value.note.revision, logicalOperationId: randomUUID(), requestId: 'frame-move' });
    const recreated = await service.notesCreate({ schemaVersion: 1, topicId: 'topic-recreate-note', path: 'before.md', text: 'second', logicalOperationId: randomUUID(), requestId: 'frame-second' });
    const movedReferenceId = moved.value.note.sourceReference.referenceId;
    const recreatedReferenceId = recreated.value.note.sourceReference.referenceId;
    assert.notEqual(recreatedReferenceId, movedReferenceId);
    assert.equal(await readFile(path.join(vault, 'before.md'), 'utf8'), 'second');
    assert.equal(await readFile(path.join(vault, 'after.md'), 'utf8'), 'first');
    assert.equal(metadata.listSourceReferences('topic-recreate-note').filter((reference) => reference.sourceKind === 'note').length, 2);
    metadata.close();
    metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
    const reopenedService = createAuthoritativeSourceService({ fsSafeRootFactory, metadata, root: vault, capabilities: { notes: true } });
    assert.equal((await reopenedService.notesRead({ schemaVersion: 1, topicId: 'topic-recreate-note', path: 'after.md' })).sourceReference.referenceId, movedReferenceId);
    assert.equal((await reopenedService.notesRead({ schemaVersion: 1, topicId: 'topic-recreate-note', path: 'before.md' })).sourceReference.referenceId, recreatedReferenceId);
  } finally {
    metadata?.close();
    await rm(stateDir, { recursive: true, force: true });
    await rm(vault, { recursive: true, force: true });
  }
});

test('external Note reads persist current observations across metadata restart', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-observed-note-'));
  const vault = await mkdtemp(path.join(os.tmpdir(), 'command-center-observed-vault-'));
  let metadata;
  try {
    metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
    metadata.createTopic({ topicId: 'topic-observed-note', paraCategory: 'resource', lifecycle: 'active' });
    metadata.createSourceReference({ version: 1, referenceId: 'folder-observed-note', topicId: 'topic-observed-note', sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: vault, observedRevision: null });
    await enrollFixtureFolder(metadata, 'folder-observed-note', vault);
    await writeFile(path.join(vault, 'external.md'), 'external revision one');
    let service = createAuthoritativeSourceService({ fsSafeRootFactory, metadata, root: vault, capabilities: { notes: true } });
    const observed = await service.notesRead({ schemaVersion: 1, topicId: 'topic-observed-note', path: 'external.md' });
    await writeFile(path.join(vault, 'browsed.md'), 'browse observation');
    const modified = new Date('2026-10-13T01:02:03.000Z');
    await utimes(path.join(vault, 'browsed.md'), modified, modified);
    const browsed = (await service.notesBrowse({ schemaVersion: 1, topicId: 'topic-observed-note' })).notes.find((note) => note.path === 'browsed.md');
    assert.equal(browsed.modifiedAt, modified.toISOString());
    metadata.close();

    metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
    assert.equal(metadata.getSourceReference(observed.sourceReference.referenceId).observedRevision, observed.revision);
    assert.equal(metadata.getSourceReference(browsed.sourceReference.referenceId).observedRevision, browsed.revision);
    await writeFile(path.join(vault, 'external.md'), 'external revision two');
    service = createAuthoritativeSourceService({ fsSafeRootFactory, metadata, root: vault, capabilities: { notes: true } });
    const updated = await service.notesRead({ schemaVersion: 1, topicId: 'topic-observed-note', path: 'external.md' });
    metadata.close();
    metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
    assert.equal(metadata.getSourceReference(observed.sourceReference.referenceId).observedRevision, updated.revision);
  } finally {
    metadata?.close();
    await rm(stateDir, { recursive: true, force: true });
    await rm(vault, { recursive: true, force: true });
  }
});

test('deferred Note owner persists request-bound effects across reopen without side effects', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-bridge-integration-'));
  const vault = await mkdtemp(path.join(os.tmpdir(), 'command-center-bridge-vault-'));
  let metadata;
  const sideEffects = { attention: 0, push: 0 };
  let service;
  const invoke = async (method, params, requestId) => {
    const result = await invokeBridgeMethod(service, method, params, requestId);
    return { schemaVersion: 1, status: result?.status ?? 'applied', requestId, logicalOperationId: params.logicalOperationId ?? null, result };
  };
  try {
    metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
    metadata.createTopic({ topicId: 'topic-bridge-integration', paraCategory: 'project', lifecycle: 'active' });
    metadata.createSourceReference({ version: 1, referenceId: 'folder-bridge-integration', topicId: 'topic-bridge-integration', sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: vault, observedRevision: null });
    await enrollFixtureFolder(metadata, 'folder-bridge-integration', vault);
    service = createAuthoritativeSourceService({ fsSafeRootFactory, metadata, root: vault, capabilities: { notes: true }, attentionDelivery: () => { sideEffects.attention += 1; }, push: () => { sideEffects.push += 1; } });
    const logicalOperationId = randomUUID();
    const created = await invoke('command-center.v1.notes.create', { schemaVersion: 1, topicId: 'topic-bridge-integration', referenceId: 'folder-bridge-integration', path: 'bridge.md', text: 'bridge authoritative text', logicalOperationId }, 'gateway-frame-create');
    assert.equal(created.requestId, 'gateway-frame-create');
    assert.equal(created.logicalOperationId, logicalOperationId);
    assert.equal(await readFile(path.join(vault, 'bridge.md'), 'utf8'), 'bridge authoritative text');
    assert.equal(JSON.stringify(metadata.listOperations()).includes('bridge authoritative text'), false);
    const bridgeNoteReferenceId = metadata.listSourceReferences('topic-bridge-integration').find((reference) => reference.sourceKind === 'note').referenceId;
    metadata.close();

    metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
    service = createAuthoritativeSourceService({ fsSafeRootFactory, metadata, root: vault, capabilities: { notes: true }, attentionDelivery: () => { sideEffects.attention += 1; }, push: () => { sideEffects.push += 1; } });
    const replayed = await invoke('command-center.v1.notes.create', { schemaVersion: 1, topicId: 'topic-bridge-integration', referenceId: 'folder-bridge-integration', path: 'bridge.md', text: 'bridge authoritative text', logicalOperationId }, 'gateway-frame-replay');
    assert.equal(replayed.requestId, 'gateway-frame-replay');
    assert.equal(replayed.result.value.note.path, 'bridge.md');
    assert.equal(replayed.result.value.note.text, 'bridge authoritative text');
    assert.equal('intentDigest' in replayed.result, false);
    const read = await invoke('command-center.v1.notes.read', { schemaVersion: 1, topicId: 'topic-bridge-integration', referenceId: bridgeNoteReferenceId, path: 'bridge.md', offset: 0 }, 'gateway-frame-read');
    assert.equal(read.requestId, 'gateway-frame-read');
    assert.equal(Buffer.from(read.result.contentBase64, 'base64').toString('utf8'), 'bridge authoritative text');
    assert.equal(read.result.complete, true);
    assert.equal(metadata.listOperations().length, 1);
    assert.deepEqual(metadata.listActivity(), []);
    assert.deepEqual(sideEffects, { attention: 0, push: 0 });
  } finally {
    metadata?.close();
    await rm(stateDir, { recursive: true, force: true });
    await rm(vault, { recursive: true, force: true });
  }
});

test('exact Note validation resolves a provisioned stable Folder identity through its authoritative locator', async () => {
  const topicId = 'topic-provisioned-note-identity';
  const folder = { version: 1, referenceId: `note-folder:${topicId}`, topicId, sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: `note-folder:${topicId}`, observedRevision: 'folder-revision' };
  const note = { version: 1, referenceId: `note:${topicId}:brief`, topicId, sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: '/fictional/provisioned/brief.md', observedRevision: 'note-revision' };
  const metadata = {
    getTopic: (requestedTopicId) => requestedTopicId === topicId ? { topicId, lifecycle: 'active', paraCategory: 'project' } : null,
    getOperatingStatus: () => ({ mode: 'normal', schemaVersion: 2, diagnostics: [] }),
    listSourceReferences: () => [folder, note],
    getSourceReference: (referenceId) => [folder, note].find((reference) => reference.referenceId === referenceId) ?? null,
    getSourceLocator: (referenceId) => referenceId === folder.referenceId ? { referenceId, locator: '/fictional/provisioned' } : null
  };
  const service = createAuthoritativeSourceService({ metadata, capabilities: { notes: true } });
  service.forTopic = () => ({ notes: { read: async () => ({ path: 'brief.md', revision: note.observedRevision, text: 'fictional provisioned Note', sourceReference: note }) } });
  const read = await service.notesRead({ schemaVersion: 1, topicId, referenceId: note.referenceId, path: 'brief.md', observedRevision: note.observedRevision });
  assert.equal(read.text, 'fictional provisioned Note');
});

test('derived search and Topic Analysis use only injected providers', async () => {
  const metadata = { getTopic: (topicId) => topicId === 'topic-provider' ? { topicId, lifecycle: 'active' } : null, getOperatingStatus: () => ({ mode: 'ready', schemaVersion: 3, diagnostics: [] }), listSourceReferences: () => [] };
  const unavailable = createAuthoritativeSourceService({ metadata, capabilities: { notes: false, sessions: false, scheduler: false, activity: true, search: false, analysis: false, attention: false } });
  await assert.rejects(() => unavailable.searchQuery({ schemaVersion: 1, topicId: 'topic-provider', query: 'fictional' }), (error) => error.code === 'capability-unavailable');
  const noteReference = { version: 1, referenceId: 'note:provider', topicId: 'topic-provider', sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: '/fictional/topic-provider/provider.md', observedRevision: 'revision-provider' };
  const groupedSearch = {
    schemaVersion: 1,
    topicId: 'topic-provider',
    query: 'fictional',
    notes: { results: [{ kind: 'note', topicId: 'topic-provider', sourceReference: noteReference, path: 'provider.md', heading: 'Provider', snippet: 'fictional', highlights: [{ start: 0, end: 9 }], contextBefore: '', contextAfter: '', navigation: { kind: 'note', topicId: 'topic-provider', referenceId: noteReference.referenceId, path: 'provider.md', heading: 'Provider', observedRevision: 'revision-provider' } }] },
    conversations: { results: [] }
  };
  const service = createAuthoritativeSourceService({
    metadata,
    capabilities: { notes: false, sessions: false, scheduler: false, activity: true, search: true, analysis: true, attention: false },
    searchProvider: { query: async () => groupedSearch },
    analysisProvider: { status: async () => ({ status: 'idle' }), run: async () => ({ status: 'queued' }) }
  });
  const search = await service.searchQuery({ schemaVersion: 1, topicId: 'topic-provider', query: 'fictional' });
  assert.equal(search.notes.results[0].path, 'provider.md');
  assert.equal(search.notes.results[0].navigation.referenceId, noteReference.referenceId);
  assert.deepEqual(search.conversations.results, []);
  assert.equal((await service.analysisRead({ topicId: 'topic-provider' })).status, 'idle');
  assert.equal((await service.analysisRun({ topicId: 'topic-provider', input: {}, logicalOperationId: randomUUID() })).value.status, 'queued');
});

test('authoritative creates reject a missing Topic before provider dispatch', async () => {
  const metadata = {
    getTopic: () => null,
    getOperatingStatus: () => ({ mode: 'ready', schemaVersion: 2, diagnostics: [] }),
    listSourceReferences: () => []
  };
  const calls = [];
  const gateway = { request: async (...args) => { calls.push(args); return {}; } };
  const service = createAuthoritativeSourceService({ metadata, gateway, capabilities: { sessions: true, scheduler: true } });
  await assert.rejects(
    () => service.sessionsCreate({ topicId: 'missing-topic', logicalOperationId: randomUUID() }),
    (error) => error.code === 'source-recovery'
  );
  await assert.rejects(
    () => service.schedulesCreate({ topicId: 'missing-topic', referenceId: 'schedule:missing', declaration: {}, logicalOperationId: randomUUID() }),
    (error) => error.code === 'source-recovery'
  );
  assert.deepEqual(calls, []);
});

test('Reminder creation ingests its exact scheduler result without a redundant readback', async () => {
  const topicId = 'topic-reminder-create';
  const logicalOperationId = randomUUID();
  const calls = [];
  const observations = [];
  const sourceReference = { referenceId: 'reminder:fictional-reminder', externalSourceId: 'fictional-reminder', observedRevision: 'revision-1' };
  const job = { id: 'fictional-reminder', enabled: true, configRevision: 'revision-1', schedule: { kind: 'at', at: '2026-08-29T23:59:00.000Z' } };
  const metadata = {
    getTopic: (requestedTopicId) => requestedTopicId === topicId ? { topicId, lifecycle: 'active', paraCategory: 'project' } : null
  };
  const scheduler = {
    async createReminder(input) {
      calls.push(['create', input]);
      return { schemaVersion: 1, status: 'applied', logicalOperationId, value: { job, sourceReference } };
    }
  };
  const attentionService = { async ingest(input) { observations.push(input); }, sourceOccurrenceContext: () => null, allEpisodes: () => [] };
  const service = createAuthoritativeSourceService({ metadata, attentionService, now: () => '2026-08-30T00:00:00.000Z', capabilities: { scheduler: true } });
  service.forTopic = () => ({ scheduler });
  const declaration = { name: 'Fictional reminder', enabled: true, schedule: job.schedule, payload: { kind: 'systemEvent', text: 'Fictional reminder payload' } };
  const result = await service.remindersCreate({ schemaVersion: 1, topicId, logicalOperationId, declaration });
  assert.equal(result.logicalOperationId, logicalOperationId);
  assert.deepEqual(calls, [['create', { schemaVersion: 1, logicalOperationId, declaration }]]);
  assert.deepEqual(observations.map((observation) => ({ stableSubjectId: observation.stableSubjectId, sourceReferenceId: observation.sourceReferenceId, reminderDue: observation.evidenceFacts.reminderDue })), [{ stableSubjectId: job.id, sourceReferenceId: sourceReference.referenceId, reminderDue: true }]);
});

test('migration-configured Topics require exact authoritative bindings and completion before normal admission', () => {
  const metadata = {
    getTopic: () => ({ topicId: 'topic-migrated', lifecycle: 'active' }),
    listSourceReferences: () => [
      { referenceId: 'folder', sourceSystem: 'obsidian', sourceKind: 'note_folder' },
      { referenceId: 'primary', sourceSystem: 'openclaw', sourceKind: 'session' }
    ],
    getSessionState: (referenceId) => referenceId === 'primary' ? { sessionId: 'fictional-session', status: 'open', isPrimary: true } : null,
    getOperatingStatus: () => ({ mode: 'ready', schemaVersion: 3, diagnostics: [] }),
    getMigrationCompletion: () => null
  };
  const migration = { normalizedConfig: () => ({ channels: [{ topicId: 'topic-migrated' }] }) };
  const service = createAuthoritativeSourceService({ metadata, migration, capabilities: { notes: false, sessions: false, scheduler: false, analysis: true } });
  assert.throws(() => service.requireTopicService({ topicId: 'topic-migrated' }), (error) => error.code === 'source-recovery');
  assert.throws(() => service.analysisRead({ topicId: 'topic-migrated' }), (error) => error.code === 'source-recovery');
  metadata.getMigrationCompletion = () => ({ completionId: 'legacy-discord-v1' });
  metadata.listSourceReferences = () => [
    { referenceId: 'folder', sourceSystem: 'obsidian', sourceKind: 'note_folder' },
    { referenceId: 'primary', sourceSystem: 'openclaw', sourceKind: 'session' },
    { referenceId: 'ordinary-secondary', sourceSystem: 'openclaw', sourceKind: 'session' }
  ];
  assert.doesNotThrow(() => service.requireTopicService({ topicId: 'topic-migrated' }));
});

test('a disabled migration service leaves unrelated active Topics on normal capability gating', () => {
  const metadata = {
    getTopic: () => ({ topicId: 'fictional-unrelated-topic', paraCategory: 'resource', lifecycle: 'active' }),
    getOperatingStatus: () => ({ mode: 'ready', schemaVersion: 3, diagnostics: [] }),
    listSourceReferences: () => []
  };
  const service = createAuthoritativeSourceService({
    metadata,
    capabilities: { notes: true },
    migration: { normalizedConfig: () => null }
  });

  assert.doesNotThrow(() => service.requireTopicService({ topicId: 'fictional-unrelated-topic' }));
});


test('native Session readback prefers awaited public workers and preserves exact identity', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-async-session-read-'));
  let metadata;
  try {
    metadata = openCommandCenterMetadataService({ stateDir, capabilities: { sessions: true } });
    const topicId = 'fictional-async-topic', referenceId = 'session:fictional-async';
    const sessionKey = 'agent:main:command-center:fictional-async', sessionId = 'fictional-async-incarnation';
    metadata.createTopic({ topicId, paraCategory: 'project', lifecycle: 'active' });
    metadata.createSourceReference({ version: 1, referenceId, topicId, sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: sessionKey, observedRevision: null });
    metadata.setSessionState({ referenceId, sessionId, status: 'open', isPrimary: true });
    let reads = 0;
    const storePath = path.join(stateDir, 'agents', 'main', 'sessions', 'sessions.json');
    const store = {
      resolveStorePath(input, options) {
        assert.equal(input, undefined);
        assert.deepEqual(options, { agentId: 'main' });
        return storePath;
      },
      listSessionEntries() { throw new Error('Deprecated synchronous Session read used'); },
      getSessionEntry() { throw new Error('Deprecated synchronous exact Session read used'); },
      async createSessionEntryListReader(params) {
        assert.deepEqual(params, { agentId: 'main', storePath });
        await Promise.resolve(); reads += 1;
        return async () => ({ entries: [{ sessionKey, entry: { sessionId, updatedAt: 1 } }], assertCurrent() {} });
      },
      async getSessionEntryAsync(params) { assert.equal(params.sessionKey, sessionKey); return { sessionId, updatedAt: 1 }; }
    };
    const service = createAuthoritativeSourceService({ metadata, api: { runtime: { agent: { session: store } } }, capabilities: { sessions: true } });
    const sessions = service.forTopic(topicId).sessions;
    assert.equal((await sessions.resolveExact({ referenceId })).sessionId, sessionId);
    assert.equal((await sessions.request('sessions.list', {})).sessions[0].sessionId, sessionId);
    assert.equal((await sessions.sessionStore.getSessionEntryAsync({ agentId: 'main', sessionKey, readConsistency: 'latest' })).sessionId, sessionId);
    assert.throws(() => sessions.sessionStore.getSessionEntry({ agentId: 'main', sessionKey, readConsistency: 'latest' }), /Deprecated synchronous exact Session read used/u);
    assert.equal(reads, 2);
    store.createSessionEntryListReader = async () => async () => ({ entries: [{ sessionKey, entry: { sessionId: 'fictional-replaced-incarnation' } }], assertCurrent() {} });
    // A fresh contextual adapter reads the current public worker; it must not
    // manufacture the previously persisted Session incarnation.
    const replacement = service.forTopic(topicId, { sessionStore: store }).sessions;
    await assert.rejects(replacement.resolveExact({ referenceId }), error => error.code === 'source-recovery');
  } finally { metadata?.close(); await rm(stateDir, { recursive: true, force: true }); }
});


test('beta.3 worker lists prefer an explicit locator and preserve the physical-source fence', async () => {
  const env = { OPENCLAW_STATE_DIR: '/fictional/explicit-state' };
  const storePath = '/fictional/explicit-state/agents/verification/sessions/sessions.json';
  const entries = [{ sessionKey: 'agent:verification:fictional', entry: { sessionId: 'fictional-explicit' } }];
  const events = [];
  const store = {
    resolveStorePath() { throw new Error('Explicit Session locator was replaced'); },
    listSessionEntries() { throw new Error('Synchronous Session read used'); },
    async createSessionEntryListReader(params) {
      assert.deepEqual(params, { agentId: 'verification', env, storePath });
      assert.equal(params.env, env);
      events.push('prepare');
      return async () => {
        events.push('read');
        return { entries, assertCurrent() { events.push('fence'); } };
      };
    }
  };
  assert.equal(await readPublishedSessionRows(store, { agentId: 'verification', storePath, env, readOnly: true }), entries);
  assert.deepEqual(events, ['prepare', 'read', 'fence']);
});

test('beta.3 worker lists resolve the public locator with the exact agent and environment', async () => {
  const env = { OPENCLAW_STATE_DIR: '/fictional/resolved-state' };
  const storePath = '/fictional/resolved-state/agents/verification/sessions/sessions.json';
  const calls = [];
  const store = {
    resolveStorePath(input, options) {
      assert.equal(input, undefined);
      assert.deepEqual(options, { agentId: 'verification', env });
      assert.equal(options.env, env);
      calls.push('resolve');
      return storePath;
    },
    listSessionEntries() { throw new Error('Synchronous Session read used'); },
    async createSessionEntryListReader(params) {
      assert.deepEqual(params, { agentId: 'verification', env, storePath });
      calls.push('prepare');
      return async () => ({ entries: [], assertCurrent() { calls.push('fence'); } });
    }
  };
  assert.deepEqual(await readPublishedSessionRows(store, { agentId: 'verification', env }), []);
  assert.deepEqual(calls, ['resolve', 'prepare', 'fence']);
});

test('beta.3 worker lists refuse missing or invalid public locators before preparation', async () => {
  for (const resolveStorePath of [undefined, () => undefined, () => null, () => '', () => '   ', () => 42]) {
    let prepared = 0, synchronous = 0;
    const store = {
      ...(resolveStorePath ? { resolveStorePath } : {}),
      listSessionEntries() { synchronous++; },
      async createSessionEntryListReader() { prepared++; }
    };
    await assert.rejects(readPublishedSessionRows(store, { agentId: 'main' }), error => error.code === 'capability-unavailable');
    assert.equal(prepared, 0);
    assert.equal(synchronous, 0);
  }
});

test('beta.3 worker list failure and source replacement never fall back to synchronous reads', async () => {
  for (const phase of ['resolve', 'prepare', 'read', 'fence']) {
    const failure = new Error(`Fictional ${phase} failure`);
    const storePath = '/fictional/state/agents/main/sessions/sessions.json';
    const store = {
      resolveStorePath(input, options) {
        assert.equal(input, undefined);
        assert.deepEqual(options, { agentId: 'main' });
        if (phase === 'resolve') throw failure;
        return storePath;
      },
      listSessionEntries() { throw new Error('Synchronous fallback hid worker failure'); },
      async createSessionEntryListReader(params) {
        assert.deepEqual(params, { agentId: 'main', storePath });
        if (phase === 'prepare') throw failure;
        return async () => {
          if (phase === 'read') throw failure;
          return { entries: [], assertCurrent() { throw failure; } };
        };
      }
    };
    await assert.rejects(readPublishedSessionRows(store, { agentId: 'main', readOnly: true }), error => error === failure);
  }
});
