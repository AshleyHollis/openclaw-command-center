import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readAttachmentRestoreProof, verifiedRestoredDocument } from '../src/documents/verified-attachment-restore.mjs';

const digest = value => `sha256:${createHash('sha256').update(value).digest('hex')}`;

function entry(name, ino) {
  const identity = { version: 2, ino, birthtimeMs: 1700000000000 };
  return { attachmentDigest: digest(name), operationPairDigest: digest(name + ' receipt'),
    workspacePath: `Fictional Notes/Documents/${name}.txt`, restoredWorkspace: identity,
    restoredFile: identity, restoredChain: [identity, identity] };
}

test('reads a digest-pinned batch by exact operation pair and refuses ambiguous or untrusted proof', { skip: process.platform !== 'linux' }, async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), 'cc-attachment-proof-'));
  const file = path.join(scratch, 'proof.json');
  try {
    assert.equal(readAttachmentRestoreProof({}), null);
    const a = entry('first', 101);
    const b = entry('second', 102);
    const batch = { schemaVersion: 1, purpose: 'command-center-attachment-restore',
      backupManifestSha256: digest('manifest'), captureSha256: digest('capture'), documents: [a, b] };
    const configure = async value => {
      const body = JSON.stringify(value);
      await writeFile(file, body, { mode: 0o600 });
      return { file, expected: digest(body) };
    };
    const config = await configure(batch);
    const verified = readAttachmentRestoreProof(config);
    assert.deepEqual(verified.get(a.operationPairDigest), a);
    assert.deepEqual(verified.get(b.operationPairDigest), b);
    assert.equal(verified.get(digest('different operation')), undefined);
    assert.throws(() => readAttachmentRestoreProof({ ...config, expected: digest('other') }), { code: 'conflict' });
    assert.throws(() => readAttachmentRestoreProof({ file }), { code: 'conflict' });
    for (const second of [
      { ...b, operationPairDigest: a.operationPairDigest },
      { ...b, workspacePath: a.workspacePath },
      { ...b, workspacePath: 'Fictional Notes/../substitute.txt' },
      { ...b, restoredFile: { version: 2, ino: 0, birthtimeMs: 1700000000000 } },
    ]) {
      const invalid = await configure({ ...batch, documents: [a, second] });
      assert.throws(() => readAttachmentRestoreProof(invalid), { code: 'conflict' });
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test('reopens a nested original after an exact rebind and unrelated Topic revisions', { skip: process.platform !== 'linux' }, async t => {
  const scratch = await realpath(await mkdtemp(path.join(tmpdir(), 'cc-nested-restore-')));
  const noteRoot = path.join(scratch, 'workspace');
  const root = path.join(noteRoot, 'Projects', 'Fictional Topic');
  const documentPath = 'Documents/original.txt';
  await mkdir(path.join(root, 'Documents'), { recursive: true });
  await writeFile(path.join(root, documentPath), 'fictional original');
  const identity = async name => {
    const { ino, birthtimeMs } = await stat(name);
    return { version: 2, ino, birthtimeMs };
  };
  const topicId = 'fictional-topic', folderReferenceId = 'fictional-folder', referenceId = 'fictional-file';
  const marker = '11111111-1111-4111-8111-111111111111';
  const oldRevision = `note-folder:2:${marker}:${'a'.repeat(64)}`;
  const adoptedRevision = `note-folder:2:${marker}:${'b'.repeat(64)}`;
  const sourceDigest = digest('fictional original');
  const old = { locatorVersion: 3, observedRevision: oldRevision };
  const locator = { locator: root, locatorVersion: 4, observedRevision: adoptedRevision };
  const basis = [topicId, 5, 'active', 'project', 'fictional-reference', 'fictional-session-key',
    'fictional-session-id', 'open', null, null, null, folderReferenceId, root, null, root, 3, oldRevision, 'external'];
  const current = [...basis];
  current[1] = 12; current[15] = 4; current[16] = adoptedRevision;
  const filing = { logicalOperationId: 'fictional-filing', topicId, operationKind: 'documents.file.v2', state: 'applied',
    intent: { folderReferenceId, noteLogicalOperationId: 'note-create', documentPath, sourceDigest,
      targetBasis: JSON.stringify(basis) }, result: { value: { document: { referenceId } } } };
  const effect = { logicalOperationId: 'notes.fs:note-create', topicId, operationKind: 'notes.filesystem-effect', state: 'applied',
    intent: { operation: 'create', sourceKind: 'document', destinationPath: documentPath, desiredRevision: sourceDigest },
    result: { root, folderBinding: old, noteFolderReferenceId: folderReferenceId, sourceReference: { referenceId },
      chains: [[], [{ path: '' }, { path: 'Documents' }]] } };
  const rebind = { operationKind: 'topics.recovery.verify', state: 'applied',
    intent: { topicId, referenceId: folderReferenceId, replacementLocator: root, expectedSourceRevision: oldRevision,
      expectedRevision: 8, expectedLocatorVersion: 3, expectedReplacementIdentity: adoptedRevision },
    result: { topicRevision: 9, recovery: { state: 'replaced' } } };
  const metadata = { getTopicOperation: name => name === effect.logicalOperationId ? effect : null,
    getSourceLocator: () => locator, getTopic: () => ({ revision: current[1] }), listTopicOperations: () => [rebind] };
  const operationPairDigest = digest(JSON.stringify([filing, effect].map(row => [
    row.logicalOperationId, row.topicId, row.operationKind, row.state, JSON.stringify(row.intent), JSON.stringify(row.result)
  ])));
  const document = { operationPairDigest, attachmentDigest: sourceDigest, workspacePath: `Projects/Fictional Topic/${documentPath}`,
    restoredWorkspace: await identity(noteRoot), restoredFile: await identity(path.join(root, documentPath)),
    restoredChain: [await identity(root), await identity(path.join(root, 'Documents'))] };
  const file = path.join(scratch, 'proof.json');
  const saved = Object.fromEntries(['COMMAND_CENTER_ATTACHMENT_RESTORE_PROOF_PATH', 'COMMAND_CENTER_ATTACHMENT_RESTORE_SHA256']
    .map(key => [key, process.env[key]]));
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(scratch, { recursive: true, force: true });
  });
  const configure = async selected => {
    const raw = JSON.stringify({ schemaVersion: 1, purpose: 'command-center-attachment-restore',
      backupManifestSha256: digest('backup'), captureSha256: digest('capture'), documents: [selected] });
    await writeFile(file, raw, { mode: 0o600 });
    process.env.COMMAND_CENTER_ATTACHMENT_RESTORE_PROOF_PATH = file;
    process.env.COMMAND_CENTER_ATTACHMENT_RESTORE_SHA256 = digest(raw);
  };
  const verify = rootSetting => verifiedRestoredDocument(metadata, filing, {
    noteRoot: rootSetting, currentBasis: JSON.stringify(current)
  });
  await configure(document);
  assert.deepEqual(verify(noteRoot).publishedIdentity, document.restoredFile);
  assert.throws(() => verify(path.dirname(root)), { code: 'conflict' });
  current[6] = 'another-session-id';
  assert.throws(() => verify(noteRoot), { code: 'conflict' });
  current[6] = basis[6];
  rebind.result.topicRevision = 11;
  assert.throws(() => verify(noteRoot), { code: 'conflict' });
  rebind.result.topicRevision = 9;
  await configure({ ...document, workspacePath: `Areas/Fictional Topic/${documentPath}` });
  assert.throws(() => verify(noteRoot), { code: 'conflict' });
});
