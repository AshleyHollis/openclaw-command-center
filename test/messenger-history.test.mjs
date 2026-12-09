import assert from 'node:assert/strict';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readMessengerHistorySource } from '../src/migration/messenger-history-source.mjs';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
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
