import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { retainPreparedMigrationFixtureEvidence, verifiedMigrationStatusReady } from '../../src/acceptance-migration.mjs';
import { waitForConsecutiveReadiness } from '../../src/host-harness.mjs';
import { readNativeNote } from '../../src/native-ui/note-read.mjs';
import { NOTE_FOLDER_IDENTITY_FILE } from '../../src/sources/note-folder-identity.mjs';
import { nativeInputs, originalNoteIdentity, verifyNativeInputs, writeNativeInputs } from './native-fixture-inputs.mjs';
import { readHostNoteFolderIdentity } from './host-note-folder-identity.mjs';
import { readAuthenticatedHistory, requestAuthenticatedGateway } from './real-host-runtime.mjs';

export const nativeScaleHistorySampleOffsets = Object.freeze([0, 1_200, 2_400, 3_600, 4_800]);

export function nativeScaleHistorySourceStart(total, offset, length) {
  assert.ok(Number.isSafeInteger(total) && Number.isSafeInteger(offset) && Number.isSafeInteger(length));
  const start = total - offset - length;
  assert.ok(start >= 0);
  return start;
}

// Prepare only the user's configured input in the issued fictional world. The
// real default startup owns all metadata, Folder enrollment and native imports.
export async function prepareNativeLegacyBootstrap({ world, signal, scale = false, catalog = false }) {
  signal.throwIfAborted();
  assert.ok(!(scale && catalog), 'Choose one native fixture profile');
  const paths = { vault: world.paths.vault, tempRoot: world.tempRoot };
  const started = performance.now();
  const inputs = await nativeInputs(scale ? 'scale' : catalog ? 'catalog' : 'small');
  const { topicId, name, exportBytes, recipe } = inputs;
  const generated = performance.now();
  await writeNativeInputs(inputs, paths, signal);
  const written = performance.now();
  const { folder, exportPath, notes } = await verifyNativeInputs(inputs, paths, signal);
  const [{ path: notePath, text: noteText, identity: noteIdentity }, ...otherNotes] = notes;
  await assert.rejects(lstat(path.join(folder, NOTE_FOLDER_IDENTITY_FILE)), error => error.code === 'ENOENT');
  const sourceExport = JSON.parse(exportBytes);
  const prepared = retainPreparedMigrationFixtureEvidence(sourceExport);
  const timings = { generationMs: generated - started, writeMs: written - generated, validationMs: performance.now() - written };
  const config = JSON.parse(await readFile(world.manifest.configPath, 'utf8'));
  config.plugins.entries['command-center'].config.legacyDiscordMigration = {
    schemaVersion: 1, exportPath,
    channels: [{ channelId: sourceExport.channels[0].channelId, topicId, paraCategory: 'project', noteFolderPath: folder }]
  };
  await writeFile(world.manifest.configPath, `${JSON.stringify(config)}\n`);
  signal.throwIfAborted();
  if (process.env.COMMAND_CENTER_SEALED_CANDIDATE === '1') {
    // A separate diagnostic keeps the closed performance receipt unchanged.
    console.log('acceptance-fixture-inputs=' + JSON.stringify({ recipe, timings }));
  }
  return Object.freeze({ recipe, inputsReadyAt: performance.now(), topicId, name, notePath, noteText, folder, noteIdentity, prepared, exportPath, exportBytes,
    ...(scale ? { scale: true, scaleNotes: Object.freeze(otherNotes) } : {}),
    ...(catalog ? { catalog: true, catalogNotes: Object.freeze(otherNotes) } : {}) });
}

// All destination identities come from authenticated, current public readbacks;
// there is no database seeding, SQL binding lookup or manual recovery fallback.
export async function readNativeLegacyBootstrap({ world, host, signal, bootstrap, expectedConversationCount = 1, onReady }) {
  const request = async (method, params = {}, requestSignal = signal, scopes = ['operator.read']) => {
    const response = await requestAuthenticatedGateway({ gatewayUrl: world.gateway.url, credential: world.gatewayCredential,
      method: `command-center.v1.${method}`, params: { schemaVersion: 1, ...params }, scopes, signal: requestSignal });
    return response?.result ?? response;
  };
  let status;
  await waitForConsecutiveReadiness(async (probeSignal) => {
    try { status = await request('migration.status', {}, probeSignal); }
    catch (error) {
      probeSignal.throwIfAborted();
      // The catalog can register before the startup service is available. Only
      // that admission state is retryable here; migration refusals stay fatal.
      if (error.message.includes('Command Center source service is not ready.')) return false;
      throw error;
    }
    return verifiedMigrationStatusReady(status, bootstrap.prepared);
  }, host.earlyExit, { deadlineMs: 60_000, delayMs: 100, signal });
  onReady?.();
  assert.deepEqual(status.actions, []);
  assert.deepEqual(status.failures, []);
  assert.match(status.completion.configDigest, /^sha256:[a-f0-9]{64}$/u);
  assert.match(status.completion.sourceDigest, /^sha256:[a-f0-9]{64}$/u);
  if (process.env.COMMAND_CENTER_SEALED_CANDIDATE === '1' && expectedConversationCount === 1) {
    // This interval includes host launch and authenticated readiness. Do not
    // present it as time inside the importer or add it to startup duration.
    console.log('acceptance-fixture-migration=' + JSON.stringify({
      contentDigest: bootstrap.recipe.contentDigest, startupThroughVerifiedImportMs: performance.now() - bootstrap.inputsReadyAt,
      verifiedMessages: status.completion.verifiedOccurrenceCount
    }));
  }
  const { topic } = await request('topics.get', { topicId: bootstrap.topicId });
  assert.equal(topic.topicId, bootstrap.topicId);
  assert.equal(topic.name, bootstrap.name);
  assert.equal(topic.paraCategory, 'project');
  assert.equal(topic.lifecycle, 'active');
  assert.equal(topic.usable, true);
  const folders = topic.sourceReferences.filter(row => row.sourceSystem === 'obsidian' && row.sourceKind === 'note_folder');
  assert.equal(folders.length, 1);
  assert.equal(folders[0].topicId, bootstrap.topicId);
  assert.equal(folders[0].externalSourceId, undefined, 'Topic projection must not expose the private absolute Folder path');
  const locators = topic.locators.filter(row => row.referenceId === folders[0].referenceId);
  assert.equal(locators.length, 1);
  assert.equal(locators[0].locator, undefined);
  assert.equal(locators[0].ownership, 'external');
  assert.ok(Number.isSafeInteger(locators[0].locatorVersion) && locators[0].locatorVersion > 0);
  assert.equal(locators[0].observedRevision, await readHostNoteFolderIdentity(bootstrap.folder), 'Default bootstrap must enroll and bind the actual existing Folder');
  const catalog = await request('sessions.browse', { topicId: bootstrap.topicId, includeClosed: false });
  assert.equal(catalog.topicId, bootstrap.topicId);
  assert.equal(catalog.conversations.length, expectedConversationCount);
  const primary = catalog.conversations.filter(row => row.isPrimary === true);
  assert.equal(primary.length, 1);
  assert.equal(primary[0].status, 'open');
  assert.equal(primary[0].availability, undefined);
  const target = await request('sessions.navigate', { topicId: bootstrap.topicId, referenceId: primary[0].referenceId, nativeChat: true }, signal, ['operator.read', 'operator.write']);
  assert.equal(target.sourceReference.topicId, bootstrap.topicId);
  assert.equal(target.sourceReference.referenceId, primary[0].referenceId);
  assert.equal(target.sessionId, primary[0].sessionId);
  assert.ok(typeof target.sessionId === 'string' && target.sessionId.length > 0);
  assert.equal(target.sessionKey, `agent:main:command-center:legacy-discord:${bootstrap.prepared.migrationExport.channels[0].channelId}`);
  const expectedNotes = bootstrap.scale ? 5_000 : 1 + (bootstrap.catalogNotes?.length ?? 0);
  const notes = await request('notes.browse', { topicId: bootstrap.topicId, ...(bootstrap.scale || bootstrap.catalog ? { limit: 50, offset: 0 } : {}) });
  assert.equal(notes.total, expectedNotes);
  assert.equal(notes.notes.length, bootstrap.scale || bootstrap.catalog ? 50 : 1);
  assert.equal(notes.hasMore, Boolean(bootstrap.scale || bootstrap.catalog));
  const note = notes.notes.find((entry) => entry.path === bootstrap.notePath);
  assert.ok(note, 'The authoritative overview Note must remain in the first catalogue page.');
  assert.equal(note.path, bootstrap.notePath);
  assert.equal(note.sourceReference.topicId, bootstrap.topicId);
  assert.equal(note.revision, `sha256:${createHash('sha256').update(bootstrap.noteText).digest('hex')}`);
  const read = await readNativeNote({ signal, request: (method, params) => requestAuthenticatedGateway({ gatewayUrl: world.gateway.url, credential: world.gatewayCredential, method, params, signal }) },
    { topicId: bootstrap.topicId, referenceId: note.sourceReference.referenceId, path: note.path, observedRevision: note.revision });
  assert.equal(read.text, bootstrap.noteText);
  assert.equal(await readFile(path.join(bootstrap.folder, bootstrap.notePath), 'utf8'), bootstrap.noteText);
  assert.deepEqual(await originalNoteIdentity(path.join(bootstrap.folder, bootstrap.notePath)), bootstrap.noteIdentity);
  assert.equal(await readFile(bootstrap.exportPath, 'utf8'), bootstrap.exportBytes);
  const history = bootstrap.scale
    ? await readNativeScaleHistorySample({ world, target, signal })
    : await readAuthenticatedHistory({ gatewayUrl: world.gateway.url, credential: world.gatewayCredential, sessionKey: target.sessionKey, signal }).then(response => response?.result ?? response);
  assert.equal(history.sessionKey, target.sessionKey);
  assert.equal(history.sessionId, target.sessionId);
  const channel = bootstrap.prepared.migrationExport.channels[0];
  const imported = bootstrap.scale
    ? history.samples.filter(({ message }) => message?.__openclaw?.legacyDiscordV1?.immutable === true)
    : history.messages.filter(message => message?.__openclaw?.legacyDiscordV1?.immutable === true);
  const occurrenceCount = bootstrap.prepared.occurrenceCount;
  if (bootstrap.scale) {
    assert.equal(history.totalMessages, occurrenceCount, 'The actual import must retain the exact scale occurrence count');
    assert.equal(imported.length, history.samples.length, 'Every sampled scale occurrence must retain immutable provenance');
  } else {
    assert.equal(imported.length, occurrenceCount, 'The actual import must retain exactly the original occurrences, without duplicates');
    assert.deepEqual(history.messages.slice(0, occurrenceCount), imported, 'Imported history must remain the immutable Primary prefix');
  }
  const occurrenceIds = new Set();
  for (const [sampleIndex, entry] of imported.entries()) {
    const index = bootstrap.scale ? entry.index : sampleIndex;
    const message = bootstrap.scale ? entry.message : entry;
    const original = channel.messages[index];
    assert.equal(message.role, 'user');
    assert.equal(message.text, original.text);
    assert.equal(message.content, original.text);
    assert.equal(message.timestamp, original.timestamp);
    assert.equal(message.__openclaw.senderId, original.author.id);
    assert.equal(message.__openclaw.senderName, original.author.displayName);
    const provenance = message.__openclaw.legacyDiscordV1;
    assert.equal(provenance.schemaVersion, 1);
    assert.equal(provenance.sourceChannelId, channel.channelId);
    assert.equal(provenance.sourceMessageId, original.messageId);
    for (const field of ['displayOrder', 'author', 'timestamp', 'edits', 'replyToMessageId', 'thread', 'reactions', 'attachments']) assert.deepEqual(provenance[field], original[field]);
    assert.match(provenance.occurrenceId, /^command-center:legacy-discord:v1:[a-f0-9]{64}$/u);
    assert.match(provenance.occurrenceDigest, /^sha256:[a-f0-9]{64}$/u);
    assert.equal(message.idempotencyKey, provenance.occurrenceId);
    occurrenceIds.add(provenance.occurrenceId);
  }
  assert.equal(occurrenceIds.size, imported.length);
  return Object.freeze({
    fixture: Object.freeze({ topicId: bootstrap.topicId, name: bootstrap.name, paraCategory: topic.paraCategory, sessionReferenceId: target.sourceReference.referenceId,
      sessionKey: target.sessionKey, sessionId: target.sessionId, notePath: bootstrap.notePath, noteText: bootstrap.noteText, folder: bootstrap.folder,
      ...(bootstrap.catalog ? { catalogNotes: bootstrap.catalogNotes } : {}) }),
    completion: status.completion, folderReferenceId: folders[0].referenceId, folderLocator: locators[0],
    noteReferenceId: note.sourceReference.referenceId, importedMessages: imported
  });
}

async function readNativeScaleHistorySample({ world, target, signal }) {
  const samples = [];
  const seen = new Set();
  for (const offset of nativeScaleHistorySampleOffsets) {
    const response = await requestAuthenticatedGateway({ gatewayUrl: world.gateway.url, credential: world.gatewayCredential,
      method: 'chat.history', params: { sessionKey: target.sessionKey, offset, limit: 200 }, signal });
    const history = response?.result ?? response;
    assert.equal(history.sessionKey, target.sessionKey);
    assert.equal(history.sessionId, target.sessionId);
    assert.equal(history.totalMessages, 5_000);
    assert.equal(history.offset, offset);
    assert.equal(history.messages.length, 200);
    const sourceStart = nativeScaleHistorySourceStart(history.totalMessages, offset, history.messages.length);
    for (const [pageIndex, message] of history.messages.entries()) {
      const id = message?.__openclaw?.legacyDiscordV1?.occurrenceId;
      assert.equal(typeof id, 'string');
      assert.equal(seen.has(id), false, 'Native history pagination must not repeat an occurrence');
      seen.add(id);
      samples.push({ index: sourceStart + pageIndex, message });
    }
    assert.equal(history.hasMore, offset !== 4_800);
  }
  assert.equal(samples.length, 1_000);
  assert.equal(seen.size, samples.length);
  return { sessionKey: target.sessionKey, sessionId: target.sessionId, totalMessages: 5_000, samples };
}

export async function assertNativeScaleSourcesUnchanged(bootstrap, signal) {
  for (const note of [{ path: bootstrap.notePath, text: bootstrap.noteText, identity: bootstrap.noteIdentity }, ...bootstrap.scaleNotes]) {
    signal.throwIfAborted();
    assert.equal(await readFile(path.join(bootstrap.folder, note.path), 'utf8'), note.text);
    assert.deepEqual(await originalNoteIdentity(path.join(bootstrap.folder, note.path)), note.identity);
  }
  assert.equal(await readFile(bootstrap.exportPath, 'utf8'), bootstrap.exportBytes);
}
