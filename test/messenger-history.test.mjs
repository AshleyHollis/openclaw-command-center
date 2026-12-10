import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readMessengerHistorySource } from '../src/migration/messenger-history-source.mjs';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { openMessengerHistoryCollection } from '../src/migration/messenger-history-collection.mjs';
import { importMessengerPreservation } from '../src/migration/preserved-history-batch.mjs';
import { attachmentBytes, hash, mediaPath, missingPath, writeMessengerFixture } from './fixtures/messenger-history-fixture.mjs';

async function fixture(t, format) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fictional-messenger-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return writeMessengerFixture(root, format);
}

for (const format of ['accounts-center', 'encrypted']) {
  test('Messenger ' + format + ' retains distinct export locators and exact admitted bytes', async t => {
    const { sourceOptions, messages, parts } = await fixture(t, format);
    const owner = await readMessengerHistorySource(sourceOptions);
    assert.equal(owner.source.expectedCount, 24);
    const [first, second] = owner.source.entries;
    assert.notEqual(first.eventId, second.eventId);
    assert.equal(first.message.content, second.message.content);
    assert.equal(second.parentId, first.eventId);
    assert.deepEqual(Object.keys(first.message), ['role', 'content', 'timestamp', 'idempotencyKey']);
    assert.equal(first.message.content, 'Preserved history reference');
    const original = owner.original(first.eventId).__openclaw.importedMessengerHistoryV1;
    assert.deepEqual(original.original, messages[0]);
    assert.equal(original.member, parts[0].path);
    assert.equal(original.memberSha256, parts[0].sha256);
    assert.equal(original.ordinal, 0);
    assert.deepEqual((await owner.readMedia(mediaPath)).bytes, attachmentBytes);
    assert.equal(await owner.readMedia(missingPath), null);
    await writeFile(path.join(sourceOptions.root, mediaPath), 'replacement bytes');
    assert.equal(owner.describeMedia(mediaPath), null);
    assert.equal(await owner.readMedia(mediaPath), null);
    assert.equal((await readMessengerHistorySource(sourceOptions)).describeMedia(mediaPath), null);
    const file = path.join(sourceOptions.root, parts[0].path);
    await rename(file, file + '.withdrawn');
    assert.throws(owner.assertCurrent, { code: 'messenger-history-source-unavailable' });
  });
}

test('Messenger admission rejects a substituted or cross-thread part', async t => {
  const { sourceOptions, parts } = await fixture(t);
  const filename = path.join(sourceOptions.root, parts[0].path);
  const original = JSON.parse(await readFile(filename, 'utf8'));
  const swapped = JSON.stringify({ ...original, thread_path: 'inbox/different-thread' });
  await writeFile(filename, swapped);
  await assert.rejects(readMessengerHistorySource(sourceOptions), { code: 'messenger-history-source-changed' });
  const manifestFile = path.join(sourceOptions.root, 'messenger-history.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  manifest.parts[0].sha256 = hash(swapped);
  const changed = JSON.stringify(manifest);
  await writeFile(manifestFile, changed);
  await assert.rejects(readMessengerHistorySource({ ...sourceOptions, expectedManifestSha256: hash(changed) }),
    { code: 'messenger-history-source-invalid' });
});

test('Messenger preflight uses the real receipt owner without reserving or creating a destination', async t => {
  const { sourceOptions } = await fixture(t);
  const metadata = openCommandCenterMetadataService({
    stateDir: path.join(sourceOptions.root, 'state'), capabilities: { sessions: true }
  });
  try {
    const options = { mode: 'preflight', logicalOperationId: '7919cc10-07ac-4361-ac04-c556151d7b98', agentId: 'main',
      metadata, sourceOptions, assertCurrent: () => {} };
    assert.deepEqual(await importMessengerPreservation(options), { expectedCount: 24, phase: 'unreserved' });
    assert.deepEqual(metadata.listImportedHistories(), []);
    await assert.rejects(importMessengerPreservation({ ...options, mode: 'resume' }), { code: 'history-reservation-missing' });
    await assert.rejects(importMessengerPreservation({ ...options, assertCurrent() { throw new Error('revoked'); } }), /revoked/u);
  } finally { metadata.close(); }
});

test('archive admission retains oversized originals behind one thread anchor and reads exact encrypted media ranges', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fictional-messenger-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const exportRoot = path.join(root, 'encrypted');
  const member = 'fictional-thread.json';
  const manifestPath = 'manifests/' + hash('fictional thread') + '.json';
  await mkdir(path.join(exportRoot, 'manifests'), { recursive: true });
  await mkdir(path.join(exportRoot, 'media'));
  const attachment = Buffer.alloc(43 * 1024 * 1024, 42);
  await writeFile(path.join(exportRoot, mediaPath), attachment);
  const messages = Array.from({ length: 14_000 }, (_, ordinal) => ({
    senderName: ordinal === 1 ? '' : 'Fictional Builder',
    timestamp: 1767225600000 + ordinal,
    text: 'Fictional message ' + ordinal,
    ...(ordinal === 0 ? { media: [{ uri: './media/./fictional-receipt.txt' }, { uri: 'media/../fictional-receipt.txt' }] } : {})
  }));
  const participants = Array.from({ length: 250 }, (_, ordinal) => 'Fictional participant ' + ordinal);
  const part = JSON.stringify({ threadName: 'Fictional Builder', participants, messages });
  assert.ok(Buffer.byteLength(part) > 1024 * 1024);
  await writeFile(path.join(exportRoot, member), part);
  const manifest = JSON.stringify({ schemaVersion: 1, format: 'encrypted', snapshotSha256: hash('archive fixture'),
    threadKey: member, parts: [{ path: member, sha256: hash(part) }],
    media: [{ path: mediaPath, sha256: hash(attachment), bytes: attachment.length }] });
  await writeFile(path.join(exportRoot, manifestPath), manifest);
  const catalog = JSON.stringify({ schemaVersion: 2, threads: [{ root: 'encrypted', path: manifestPath, sha256: hash(manifest) }] });
  await writeFile(path.join(root, 'messenger-history.json'), catalog);
  const sourceOptions = { root, expectedManifestSha256: hash(catalog) };
  const archive = await openMessengerHistoryCollection(sourceOptions);
  const owner = await archive.open(hash(manifest));
  assert.equal(owner.source.entries.length, 1);
  assert.equal(owner.source.entries[0].message.content, 'Preserved history reference');
  assert.equal(owner.source.sourceMessageCount, messages.length);
  const [first, second] = owner.originalIds(0, 2);
  assert.equal(owner.original(second).__openclaw.senderName, 'Sender unavailable');
  assert.deepEqual(owner.original(first).__openclaw.importedMessengerHistoryV1.original, messages[0]);
  assert.deepEqual(owner.original(first).__openclaw.importedMessengerHistoryV1.participants, participants);
  assert.deepEqual(owner.original(owner.originalIds(13999, 1)[0]).__openclaw.importedMessengerHistoryV1.original, messages.at(-1));
  const uri = './media/./fictional-receipt.txt';
  assert.equal(owner.describeMedia(uri), null);
  assert.equal(owner.describeMedia(uri, { verified: false }).bytes, attachment.length);
  await owner.prepareMedia([uri]);
  assert.equal(owner.describeMedia(uri).sha256, hash(attachment));
  assert.equal(await owner.readMedia('media/../fictional-receipt.txt'), null);
  const tail = await owner.readMedia(uri, attachment.length - 18, 262_144);
  assert.deepEqual(tail.bytes, attachment.subarray(-18));
  await rename(path.join(exportRoot, mediaPath), path.join(exportRoot, mediaPath + '.removed'));
  assert.throws(tail.assertCurrent, { code: 'messenger-history-source-unavailable' });
  const metadata = openCommandCenterMetadataService({ stateDir: path.join(root, 'state'), capabilities: { sessions: true } });
  try {
    const options = { mode: 'preflight', logicalOperationId: '7919cc10-07ac-4361-ac04-c556151d7b98', agentId: 'main',
      metadata, sourceOptions, assertCurrent: () => {} };
    assert.deepEqual(await importMessengerPreservation(options), { expectedCount: 14_000, verifiedCount: 0,
      verifiedThreads: 0, totalThreads: 1, phase: 'preflight' });
    await assert.rejects(importMessengerPreservation({ ...options, mode: 'resume' }), { code: 'history-reservation-missing' });
    assert.deepEqual(metadata.listImportedHistories(), []);
    const archiveIntent = { logicalOperationId: options.logicalOperationId, agentId: options.agentId,
      manifestSha256: hash(catalog), scopeSha256: hash(JSON.stringify(root)) };
    assert.equal(metadata.admitMessengerArchive(archiveIntent, options.assertCurrent), true);
    assert.equal(metadata.inspectMessengerArchive(archiveIntent, options.assertCurrent), true);
    const changed = catalog + '\n';
    await writeFile(path.join(root, 'messenger-history.json'), changed);
    const changedOptions = { ...options, sourceOptions: { ...sourceOptions, expectedManifestSha256: hash(changed) } };
    for (const mode of ['preflight', 'execute', 'resume', 'verify']) {
      await assert.rejects(importMessengerPreservation({ ...changedOptions, mode }), { code: 'intent-mismatch' });
    }
    assert.deepEqual(metadata.listImportedHistories(), []);
  } finally { metadata.close(); }
});
