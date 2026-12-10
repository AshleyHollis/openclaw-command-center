import { createHash } from 'node:crypto';
import { constants, openSync, closeSync, fstatSync, readSync, lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { persistentFilesystemIdentity, samePersistentFilesystemIdentity } from '../sources/filesystem-object-identity.mjs';
import { sourceError } from '../sources/errors.mjs';
import { isNoteFolderIdentity } from '../sources/note-folder-identity-format.mjs';

const MAX_PROOF_BYTES = 2 * 1024 * 1024;
const MAX_DOCUMENTS = 1000;
const sha256 = /^sha256:[a-f0-9]{64}$/u;
const digest = value => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const invalid = () => sourceError('conflict', 'The verified detached document no longer matches its original recovery receipt.');
const hasKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join(',') === keys;
const validIdentity = value => hasKeys(value, 'birthtimeMs,ino,version') && value.version === 2 &&
  Number.isSafeInteger(value.ino) && value.ino > 0 && Number.isFinite(value.birthtimeMs) && value.birthtimeMs > 0;

export function readAttachmentRestoreProof({ file, expected }) {
  if (!file && !expected) return null;
  try {
    if (!sha256.test(expected ?? '') || !path.isAbsolute(file) || realpathSync(file) !== file) throw invalid();
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let raw;
    try {
      const before = fstatSync(fd, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.mode & 0o022n ||
          before.size < 1n || before.size > BigInt(MAX_PROOF_BYTES)) throw invalid();
      raw = Buffer.alloc(Number(before.size));
      for (let offset = 0; offset < raw.length;) {
        const length = readSync(fd, raw, offset, raw.length - offset, offset);
        if (!length) throw invalid();
        offset += length;
      }
      const after = fstatSync(fd, { bigint: true });
      const named = lstatSync(file, { bigint: true });
      if (!['dev', 'ino', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].every(key => before[key] === after[key] && before[key] === named[key]) ||
          digest(raw) !== expected) throw invalid();
    } finally { closeSync(fd); }
    const batch = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
    if (!hasKeys(batch, 'backupManifestSha256,captureSha256,documents,purpose,schemaVersion') ||
        batch.schemaVersion !== 1 || batch.purpose !== 'command-center-attachment-restore' ||
        !sha256.test(batch.backupManifestSha256) || !sha256.test(batch.captureSha256) ||
        !Array.isArray(batch.documents) || batch.documents.length < 1 || batch.documents.length > MAX_DOCUMENTS) throw invalid();
    const entries = new Map();
    const paths = new Set();
    for (const document of batch.documents) {
      if (!hasKeys(document, 'attachmentDigest,operationPairDigest,restoredChain,restoredFile,restoredWorkspace,workspacePath') ||
          !sha256.test(document.attachmentDigest) || !sha256.test(document.operationPairDigest) ||
          typeof document.workspacePath !== 'string' || document.workspacePath.includes('\\') ||
          document.workspacePath.split('/').some(part => !part || part === '.' || part === '..' || part.includes('\0')) ||
          !validIdentity(document.restoredWorkspace) || !validIdentity(document.restoredFile) ||
          !Array.isArray(document.restoredChain) || !document.restoredChain.length ||
          !document.restoredChain.every(validIdentity) || paths.has(document.workspacePath) ||
          entries.has(document.operationPairDigest)) throw invalid();
      paths.add(document.workspacePath);
      entries.set(document.operationPairDigest, document);
    }
    return entries;
  } catch {
    throw invalid();
  }
}

function operationShape(row) {
  return [row.logicalOperationId, row.topicId, row.operationKind, row.state, JSON.stringify(row.intent), JSON.stringify(row.result)];
}

export function verifiedRestoredDocument(metadata, filing, { currentBasis, noteRoot } = {}) {
  if (filing.state !== 'applied' || !filing.result?.value) return null;
  const entries = readAttachmentRestoreProof({ file: process.env.COMMAND_CENTER_ATTACHMENT_RESTORE_PROOF_PATH,
    expected: process.env.COMMAND_CENTER_ATTACHMENT_RESTORE_SHA256 });
  if (!entries) return null;
  const { intent } = filing;
  const effect = metadata.getTopicOperation(`notes.fs:${intent.noteLogicalOperationId}`);
  if (effect?.operationKind !== 'notes.filesystem-effect' || effect.state !== 'applied' || effect.topicId !== filing.topicId ||
      effect.intent.operation !== 'create' || effect.intent.sourceKind !== 'document' ||
      effect.intent.destinationPath !== intent.documentPath || effect.intent.desiredRevision !== intent.sourceDigest ||
      effect.result?.sourceReference?.referenceId !== filing.result.value.document.referenceId ||
      effect.result?.noteFolderReferenceId !== intent.folderReferenceId) throw invalid();
  const proof = entries.get(digest(JSON.stringify([operationShape(filing), operationShape(effect)])));
  if (!proof) return null;
  const locator = metadata.getSourceLocator(intent.folderReferenceId);
  const old = effect.result.folderBinding;
  const root = effect.result.root;
  if (proof.attachmentDigest !== intent.sourceDigest ||
      !locator || locator.locator !== root || locator.locatorVersion !== old.locatorVersion + 1 ||
      !isNoteFolderIdentity(locator.observedRevision) || locator.observedRevision === old.observedRevision ||
      old.observedRevision.split(':')[2] !== locator.observedRevision.split(':')[2]) throw invalid();
  try {
    const workspace = realpathSync(noteRoot);
    const folder = path.relative(workspace, root);
    const workspaceStat = lstatSync(workspace);
    if (!path.isAbsolute(noteRoot) || workspace !== noteRoot || realpathSync(root) !== root ||
        !folder || folder === '..' || folder.startsWith(`..${path.sep}`) || path.isAbsolute(folder) ||
        proof.workspacePath !== path.join(folder, intent.documentPath) || !workspaceStat.isDirectory() ||
        !samePersistentFilesystemIdentity(proof.restoredWorkspace, persistentFilesystemIdentity(workspaceStat))) throw invalid();
  } catch {
    throw invalid();
  }

  const previousBasis = JSON.parse(intent.targetBasis);
  if (previousBasis.length !== 18 || previousBasis[11] !== intent.folderReferenceId || previousBasis[14] !== root ||
      previousBasis[15] !== old.locatorVersion || previousBasis[16] !== old.observedRevision) throw invalid();
  const topic = metadata.getTopic(filing.topicId);
  const matching = metadata.listTopicOperations(filing.topicId).filter(row =>
    row.operationKind === 'topics.recovery.verify' && row.state === 'applied' &&
    row.intent.topicId === filing.topicId && row.intent.referenceId === intent.folderReferenceId &&
    Number.isSafeInteger(row.intent.expectedRevision) && row.intent.expectedRevision >= previousBasis[1] &&
    row.intent.expectedLocatorVersion === old.locatorVersion &&
    row.intent.expectedSourceRevision === old.observedRevision && row.intent.replacementLocator === root &&
    (row.intent.expectedReplacementIdentity == null || row.intent.expectedReplacementIdentity === locator.observedRevision) &&
    row.result?.topicRevision === row.intent.expectedRevision + 1 &&
    topic?.revision >= row.result.topicRevision && row.result?.recovery?.state === 'replaced');
  if (matching.length !== 1) throw invalid();
  if (currentBasis !== undefined) {
    const live = JSON.parse(currentBasis);
    const rebound = [1, 15, 16];
    if (live.length !== previousBasis.length ||
      live.some((value, index) => !rebound.includes(index) && value !== previousBasis[index])) throw invalid();
  }
  const originalChain = effect.result.chains[1];
  if (proof.restoredChain.length !== originalChain.length) throw invalid();
  return {
    ...effect.result,
    folderBinding: { locatorVersion: locator.locatorVersion, observedRevision: locator.observedRevision },
    chains: [effect.result.chains[0], originalChain.map((entry, index) => ({
      ...entry, identity: proof.restoredChain[index]
    }))],
    publishedIdentity: proof.restoredFile,
  };
}
