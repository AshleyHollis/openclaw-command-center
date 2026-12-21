import { closeSync, constants, fstatSync, linkSync, lstatSync, readFileSync, openSync, realpathSync } from 'node:fs';
import { assertAcceptedChatNote } from '../open-loops/accepted-chat-scope.mjs';
import { link, mkdir, open, readdir, rename, rmdir, writeFile, lstat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSourceReference, effectiveSourceLocator, revisionForBytes } from './reference.mjs';
import { SourceServiceError, sourceError, nonBlank } from './errors.mjs';
import { assertSafeDirectory, assertSafeNotePath, assertSafeTopicFilePath, isFilesSyncStatusName, isWithin, normalizeNotePath, normalizeTopicFilePath, sourceKindForTopicFilePath } from './note-path.mjs';
import { NoteRecovery } from './note-recovery.mjs';
import { readNoteFolderIdentity, withVerifiedNoteFolderIdentity } from './note-folder-identity.mjs';
import { sameTransientFilesystemIdentity } from './filesystem-object-identity.mjs';

const NOTE_BROWSE_CONCURRENCY = 32;
const NOTE_CATALOG_SNAPSHOT_TTL_MS = 5 * 60 * 1000;

function bytesForText(value, field = 'text') {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value !== 'string') throw sourceError('invalid-request', `${field} must be Markdown text`);
  return Buffer.from(value, 'utf8');
}

function sameStat(left, right) {
  return sameIdentity(left, right) && left?.size === right?.size && left?.nlink === right?.nlink && left?.mtimeMs === right?.mtimeMs && left?.ctimeMs === right?.ctimeMs;
}

function sameIdentity(left, right) {
  return sameTransientFilesystemIdentity(left, right);
}

function mutationResult(status, note, extra = {}) {
  return Object.freeze({ schemaVersion: 1, status, note: Object.freeze(note), ...extra });
}

function fileBindings(metadata, topicId, path) {
  if (metadata?.listTopicFileBindings) return metadata.listTopicFileBindings(topicId, path);
  return (metadata?.listSourceReferences?.(topicId) ?? [])
    .filter(reference => reference.sourceSystem === 'obsidian' && ['note', 'document'].includes(reference.sourceKind))
    .map(reference => ({ reference, locator: effectiveSourceLocator(metadata, reference) }));
}

function catalogReferences(metadata, topicId) {
  const references = new Map();
  for (const { reference, locator } of fileBindings(metadata, topicId)) {
    const matches = references.get(locator) ?? [];
    matches.push(reference);
    references.set(locator, matches);
  }
  return references;
}

export class NoteAdapter {
  constructor(options = {}) {
    this.metadata = options.metadata;
    this.topicId = nonBlank(options.topicId, 'topicId');
    this.noteFolderReferenceId = options.noteFolderReferenceId;
    this.root = options.topicRoot ?? options.root ?? options.noteFolderPath;
    this.beforeCommit = options.beforeCommit;
    this.beforeAtomicCommit = options.beforeAtomicCommit;
    this.afterAtomicPublish = options.afterAtomicPublish;
    this.afterSourceClaim = options.afterSourceClaim;
    this.beforeDirectoryComponentCreate = options.beforeDirectoryComponentCreate;
    this.beforePathIo = options.beforePathIo;
    this.afterRootResolved = options.afterRootResolved;
    this.fsSafeRootFactory = options.fsSafeRootFactory;
    this.now = options.now ?? (() => new Date().toISOString());
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.catalogSnapshot = null;
    this.recovery = new NoteRecovery(this, options);
  }

  async resolveRoot() {
    if (this.root && this.metadata && !this.noteFolderReferenceId) {
      const matches = this.metadata.listSourceReferences?.(this.topicId)?.filter((reference) => reference.sourceSystem === 'obsidian' && reference.sourceKind === 'note_folder' && effectiveSourceLocator(this.metadata, reference) === this.root) ?? [];
      if (matches.length === 1) this.noteFolderReferenceId = matches[0].referenceId;
    }
    if (this.metadata && this.noteFolderReferenceId) {
      const selected = this.metadata.getSourceReference?.(this.noteFolderReferenceId);
      if (!selected || selected.topicId !== this.topicId) throw sourceError('source-recovery', 'The Note Folder Source Reference is missing or ambiguous.');
      const locator = this.metadata.getSourceLocator?.(this.noteFolderReferenceId);
      this.root = locator?.locator ?? selected.externalSourceId;
      this.rootObservedRevision = locator?.observedRevision ?? null;
    }
    if (!this.root && this.metadata) {
      const references = this.metadata.listSourceReferences(this.topicId).filter((reference) => reference.sourceSystem === 'obsidian' && reference.sourceKind === 'note_folder');
      if (this.noteFolderReferenceId) {
        const selected = references.filter((reference) => reference.referenceId === this.noteFolderReferenceId);
        if (selected.length !== 1) throw sourceError('source-recovery', 'The Note Folder Source Reference is missing or ambiguous.');
        const locator = this.metadata.getSourceLocator?.(selected[0].referenceId);
        this.root = locator?.locator ?? selected[0].externalSourceId;
        this.rootObservedRevision = locator?.observedRevision ?? null;
      } else {
        if (references.length !== 1) throw sourceError('source-recovery', 'Exactly one Note Folder Source Reference is required.');
        this.noteFolderReferenceId = references[0].referenceId;
        const locator = this.metadata.getSourceLocator?.(references[0].referenceId);
        this.root = locator?.locator ?? references[0].externalSourceId;
        this.rootObservedRevision = locator?.observedRevision ?? null;
      }
    }
    if (!this.root) throw sourceError('source-recovery', 'A Note Folder Source Reference is required.');
    if (this.recovery.enabled && !this.noteFolderReferenceId) throw sourceError('source-recovery', 'Durable Note access requires an explicitly enrolled Note Folder Source Reference.');
    const checked = await assertSafeDirectory(this.root);
    const before = await lstat(checked);
    const binding = this.noteFolderReferenceId ? this.metadata?.getSourceLocator?.(this.noteFolderReferenceId) : null;
    this.rootLocatorVersion = binding?.locatorVersion ?? null;
    if (this.metadata && this.noteFolderReferenceId && !this.rootObservedRevision) throw sourceError('source-recovery', 'The Note Folder identity is unbound; explicit enrollment is required.');
    if (this.rootObservedRevision && await readNoteFolderIdentity(checked) !== this.rootObservedRevision) {
      throw sourceError('source-recovery', 'The Note Folder filesystem identity no longer matches its Source Reference. Explicit recovery is required.');
    }
    if (!this.fsSafeRoot || this.fsSafeRoot.rootDir !== checked || this.boundLocatorVersion !== this.rootLocatorVersion || (this.rootObservedRevision && !sameIdentity(this.rootStat, before))) {
      const factory = this.fsSafeRootFactory ?? (await import('openclaw/plugin-sdk/security-runtime')).root;
      const fsSafeRoot = await factory(checked);
      const rootDescriptor = openSync(checked, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const held = fstatSync(rootDescriptor);
      const named = await lstat(checked).catch(() => null);
      if (!before.isDirectory() || before.isSymbolicLink() || !sameIdentity(before, held) || !sameIdentity(held, named)) {
        closeSync(rootDescriptor);
        throw sourceError('conflict', 'The Note Folder changed while its fs-safe root was bound.');
      }
      if (this.rootDescriptor !== undefined) closeSync(this.rootDescriptor);
      this.fsSafeRoot = fsSafeRoot;
      this.rootDescriptor = rootDescriptor;
      this.rootStat = held;
      this.boundLocatorVersion = this.rootLocatorVersion;
    }
    await this.afterRootResolved?.({ root: this.fsSafeRoot.rootReal });
    this.assertCurrentRoot(this.fsSafeRoot.rootReal);
    return this.fsSafeRoot.rootReal;
  }

  noteReference(root, relativePath, revision, referencesByExternalSourceId = null, sourceKind = sourceKindForTopicFilePath(relativePath)) {
    this.assertCurrentRoot(root);
    const externalSourceId = `${root}/${relativePath}`;
    const matches = referencesByExternalSourceId === null
      ? fileBindings(this.metadata, this.topicId, externalSourceId)
        .filter(({ reference, locator }) => reference.sourceKind === sourceKind && locator === externalSourceId)
        .map(({ reference }) => reference)
      : referencesByExternalSourceId.get(externalSourceId) ?? [];
    if (matches.length > 1) throw sourceError('source-recovery', 'The Note Source Reference is ambiguous.');
    return createSourceReference({
      referenceId: matches[0]?.referenceId ?? `${sourceKind}:${randomUUID()}`,
      topicId: this.topicId,
      sourceSystem: 'obsidian',
      sourceKind,
      externalSourceId: matches[0]?.externalSourceId ?? externalSourceId,
      observedRevision: revision
    });
  }

  assertCurrentRoot(root) {
    if (!this.noteFolderReferenceId) return;
    const current = this.metadata?.getSourceLocator?.(this.noteFolderReferenceId);
    const reference = this.metadata?.getSourceReference?.(this.noteFolderReferenceId);
    if (!current || reference?.topicId !== this.topicId || current.locator !== root || current.observedRevision !== this.rootObservedRevision || (current.locatorVersion ?? null) !== this.rootLocatorVersion) throw sourceError('conflict', 'The Note Folder binding changed during source access.');
  }

  descriptorPath(handle, name = '') {
    const descriptorRoot = process.platform === 'linux' ? '/proc/self/fd' : process.platform === 'darwin' ? '/dev/fd' : null;
    if (!descriptorRoot) throw sourceError('capability-unavailable', 'No descriptor-anchored Note filesystem capability is available.');
    return name ? path.join(descriptorRoot, String(handle.fd), name) : path.join(descriptorRoot, String(handle.fd));
  }

  async duplicateRootHandle() {
    if (this.rootDescriptor === undefined || !this.rootStat) throw sourceError('source-recovery', 'The Note Folder root is not bound.');
    const handle = await open(this.descriptorPath({ fd: this.rootDescriptor }), constants.O_RDONLY | constants.O_DIRECTORY);
    if (!sameIdentity(this.rootStat, await handle.stat())) {
      await handle.close();
      throw sourceError('conflict', 'The held Note Folder identity changed.');
    }
    return handle;
  }

  close() {
    this.catalogSnapshot = null;
    if (this.rootDescriptor === undefined) return;
    closeSync(this.rootDescriptor);
    this.rootDescriptor = undefined;
    this.rootStat = undefined;
  }

  async openParent(root, relativePath, { create = false, operation = 'read', sourceKind = sourceKindForTopicFilePath(relativePath) } = {}) {
    const normalized = normalizeTopicFilePath(relativePath, { sourceKind });
    const fsSafeResolved = await this.fsSafeRoot.resolve(normalized);
    if (!isWithin(root, fsSafeResolved)) throw sourceError('unsafe-path', 'The Note path escaped its fs-safe root.');
    const segments = normalized.split('/');
    const leaf = segments.pop();
    const rootStat = this.rootStat;
    let handle = await this.duplicateRootHandle();
    const chain = [{ namedPath: root, stat: rootStat }];
    let namedParent = root;
    try {
      for (const segment of segments) {
        const anchoredChild = this.descriptorPath(handle, segment);
        let childStat = await lstat(anchoredChild).catch((error) => {
          if (error?.code === 'ENOENT') return null;
          throw error;
        });
        let created = false;
        if (!childStat && create) {
          await this.beforeDirectoryComponentCreate?.({ operation, parentPath: namedParent, segment });
          childStat = await lstat(anchoredChild).catch((error) => {
            if (error?.code === 'ENOENT') return null;
            throw error;
          });
          if (!childStat) {
            await mkdir(anchoredChild, { mode: 0o700 });
            created = true;
            childStat = await lstat(anchoredChild);
          }
        }
        if (!childStat) throw sourceError('not-found', 'The Note parent directory was not found.');
        if (childStat.isSymbolicLink() || !childStat.isDirectory()) throw sourceError('unsafe-path', 'A Note parent component is not a real directory.');
        let childHandle;
        try {
          childHandle = await open(anchoredChild, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          if (!sameIdentity(childStat, await childHandle.stat())) throw sourceError('conflict', 'A Note parent component changed while it was opened.');
          const childNamedPath = path.join(namedParent, segment);
          const namedChild = await lstat(childNamedPath).catch(() => null);
          if (!sameIdentity(childStat, namedChild)) throw sourceError('conflict', 'The Note directory path changed during traversal.');
          chain.push({ namedPath: childNamedPath, stat: childStat });
          await handle.close();
          handle = childHandle;
          childHandle = null;
          namedParent = childNamedPath;
        } catch (error) {
          await childHandle?.close();
          if (created) await rmdir(anchoredChild).catch(() => {});
          throw error;
        }
      }
      return { handle, chain, leaf, relativePath: normalized, target: this.descriptorPath(handle, leaf) };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async assertChainStable(chain) {
    this.assertCurrentRoot(this.fsSafeRoot.rootReal);
    if (this.rootObservedRevision && await readNoteFolderIdentity(this.fsSafeRoot.rootReal) !== this.rootObservedRevision) throw sourceError('source-recovery', 'The Note Folder identity changed during source access.');
    this.assertCurrentRoot(this.fsSafeRoot.rootReal);
    for (const component of chain) {
      const current = await lstat(component.namedPath).catch(() => null);
      if (!current?.isDirectory() || current.isSymbolicLink() || !sameIdentity(component.stat, current)) {
        throw sourceError('conflict', 'A Note path component changed during filesystem access.');
      }
    }
  }

  async readState(root, relativePath, operation = 'read', sourceKind = sourceKindForTopicFilePath(relativePath), useVerifiedState, maxBytes) {
    await assertSafeTopicFilePath(root, relativePath, { sourceKind });
    const parent = await this.openParent(root, relativePath, { operation, sourceKind });
    let file;
    try {
      await this.beforePathIo?.({ operation, path: parent.relativePath });
      file = await open(parent.target, constants.O_RDONLY | constants.O_NOFOLLOW);
      const before = await file.stat();
      if (!before.isFile()) throw sourceError('unsafe-path', 'A Note must be a regular file.');
      if (before.nlink !== 1 && !(await this.hasOnlyInternalAliases(parent, before))) throw sourceError('unsafe-path', 'Hard-linked Note aliases are not supported.');
      if (maxBytes !== undefined && before.size > maxBytes) throw sourceError('invalid-request', 'The selected Topic file exceeds the attachment size limit.');
      let bytes;
      if (maxBytes === undefined) bytes = await file.readFile();
      else {
        bytes = Buffer.alloc(before.size);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
          if (bytesRead === 0) throw sourceError('conflict', 'The Topic file changed while it was being read.');
          offset += bytesRead;
        }
      }
      const after = await file.stat();
      const named = await lstat(parent.target);
      await this.assertChainStable(parent.chain);
      if (!sameStat(before, after) || !sameIdentity(after, named)) throw sourceError('conflict', 'The Note changed while it was being read.', { currentRevision: revisionForBytes(bytes), currentPath: parent.relativePath });
      const state = { bytes, stat: after, relativePath: parent.relativePath };
      if (!useVerifiedState) return state;
      const assertCurrent = () => {
        try {
          if (sameStat(after, fstatSync(file.fd)) && sameStat(after, lstatSync(parent.target))
            && parent.chain.every(entry => sameIdentity(entry.stat, lstatSync(entry.namedPath)))) return;
        } catch { /* Closed descriptors and missing names are stale evidence. */ }
        throw sourceError('conflict', 'The exact Note changed before the Intake write.');
      };
      return useVerifiedState(state, assertCurrent);
    } finally {
      await file?.close();
      await parent.handle.close();
    }
  }

  async hasOnlyInternalAliases(parent, expected) {
    if (this.recovery.enabled) {
      const known = await this.recovery.knownAliases(expected);
      const parentPath = await import('node:fs/promises').then(({ realpath }) => realpath(this.descriptorPath(parent.handle)));
      known.add(path.join(parentPath, parent.leaf));
      if (known.size === expected.nlink) return true;
    }
    const names = await readdir(this.descriptorPath(parent.handle));
    let links = 0;
    for (const name of names) {
      const stat = await lstat(this.descriptorPath(parent.handle, name)).catch(() => null);
      if (!sameIdentity(stat, expected)) continue;
      links += 1;
      if (name !== parent.leaf && !name.includes('.command-center-')) return false;
    }
    return links === expected.nlink;
  }

  async relocateInternalAliases(sourceParent, destinationParent, expected) {
    for (const name of await readdir(this.descriptorPath(sourceParent.handle))) {
      if (!name.includes('.command-center-')) continue;
      const candidate = this.descriptorPath(sourceParent.handle, name);
      const stat = await lstat(candidate).catch(() => null);
      if (!sameIdentity(stat, expected)) continue;
      const preserved = this.descriptorPath(destinationParent.handle, `.${destinationParent.leaf}.command-center-preserved-${randomUUID()}.tmp`);
      await rename(candidate, preserved);
    }
  }

  async read(input = {}) {
    if (!this.recovery.owned) return this.recovery.run(() => this.read(input));
    this.recovery.assertReadAdmission();
    // `returnBytes` is internal to the authenticated document-download path;
    // it is intentionally absent from public bridge request validation.
    const allowed = new Set(['schemaVersion', 'path', 'notePath', 'referenceId', 'observedRevision', 'observe', 'requestId', 'sourceKind', 'returnBytes', 'maxBytes']);
    for (const key of Object.keys(input)) if (!allowed.has(key)) throw sourceError('invalid-request', `Note read contains unsupported field: ${key}`);
    const root = await this.resolveRoot();
    const requestedPath = input.path ?? input.notePath;
    const sourceKind = input.sourceKind ?? sourceKindForTopicFilePath(requestedPath);
    if (input.maxBytes !== undefined && (!Number.isSafeInteger(input.maxBytes) || input.maxBytes < 0)) throw sourceError('invalid-request', 'A valid file size limit is required.');
    const state = await this.readState(root, requestedPath, 'read', sourceKind, undefined, input.maxBytes);
    if (input.referenceId !== undefined && input.referenceId !== this.noteFolderReferenceId) {
      const reference = this.metadata?.getSourceReference?.(input.referenceId);
      const expectedExternalId = `${root}/${state.relativePath}`;
      if (!reference || reference.topicId !== this.topicId || reference.sourceSystem !== 'obsidian' || reference.sourceKind !== sourceKind || effectiveSourceLocator(this.metadata, reference) !== expectedExternalId) {
        throw sourceError('source-recovery', 'The Note read does not match the exact Topic-owned Note Source Reference.');
      }
    }
    const revision = revisionForBytes(state.bytes);
    if (input.observedRevision !== undefined && input.observedRevision !== revision) throw sourceError('conflict', 'The authoritative Note changed after the search result was produced.');
    const candidateReference = this.noteReference(root, state.relativePath, revision, null, sourceKind);
    const sourceReference = input.observe === false ? candidateReference : await this.observe(candidateReference);
    return Object.freeze({
      schemaVersion: 1,
      path: state.relativePath,
      text: state.bytes.toString('utf8'),
      ...(input.returnBytes === true ? { bytes: Buffer.from(state.bytes) } : {}),
      revision,
      sourceReference
    });
  }

  // Internal read lease: retain descriptor identities until the model publication
  // fence. No new filesystem writes or projection observations are performed.
  async prepareRecallRead(input = {}) {
    const note = await this.read({ ...input, observe: false });
    const root = this.fsSafeRoot.rootReal;
    const rootStat = fstatSync(this.rootDescriptor);
    const parent = await this.openParent(root, input.path, { operation: 'read' });
    const descriptors = [];
    let closed = false;
    try {
      await this.assertChainStable(parent.chain);
      const fd = openSync(parent.target, constants.O_RDONLY | constants.O_NOFOLLOW);
      descriptors.push(fd);
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw sourceError('unsafe-path', 'A Note must be a regular file.');
      // The durable Note writer retains its staging hard link as recovery proof.
      // Every additional link must be owned by the current folder binding.
      const notePath = path.join(root, ...note.path.split('/'));
      const aliases = stat.nlink === 1 ? [] : [...await this.recovery.knownAliases(stat)];
      if (aliases.includes(notePath) || aliases.length + 1 !== stat.nlink) {
        throw sourceError('unsafe-path', 'The Note has an unproven hard link.');
      }
      if (revisionForBytes(readFileSync(fd)) !== note.revision) throw sourceError('conflict', 'The Note changed before recall publication.');
      const markerPath = this.descriptorPath({ fd: this.rootDescriptor }, '.command-center-folder-identity');
      const markerFd = openSync(markerPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      descriptors.push(markerFd);
      const markerStat = fstatSync(markerFd);
      readFileSync(markerFd);
      const rootRevision = this.rootObservedRevision;
      const locatorVersion = this.rootLocatorVersion;
      const assertCurrent = () => {
        if (closed) throw sourceError('source-recovery', 'The Note recall lease ended.');
        this.assertCurrentRoot(root);
        const namedRoot = lstatSync(root);
        if (this.rootObservedRevision !== rootRevision || this.rootLocatorVersion !== locatorVersion || !sameStat(rootStat, namedRoot)
          || rootStat.mode !== namedRoot.mode || rootStat.uid !== namedRoot.uid || rootStat.gid !== namedRoot.gid) {
          throw sourceError('source-recovery', 'The recall folder was replaced.');
        }
        for (const component of parent.chain.slice(1)) {
          const named = lstatSync(component.namedPath);
          if (!named.isDirectory() || named.isSymbolicLink() || !sameIdentity(component.stat, named) || component.stat.mode !== named.mode || component.stat.uid !== named.uid || component.stat.gid !== named.gid || component.stat.ctimeMs !== named.ctimeMs) throw sourceError('source-recovery', 'The recall directory was replaced.');
        }
        const named = lstatSync(notePath);
        if (!sameStat(stat, fstatSync(fd)) || !sameStat(stat, named) || named.isSymbolicLink()) throw sourceError('conflict', 'The recall Note changed.');
        try {
          for (const alias of aliases) {
            if (realpathSync(alias) !== alias || !sameStat(stat, lstatSync(alias))) throw new Error('changed');
          }
        } catch { throw sourceError('source-recovery', 'A retained Note recovery link changed before commit.'); }
        if (!sameStat(markerStat, fstatSync(markerFd)) || !sameStat(markerStat, lstatSync(markerPath))) throw sourceError('source-recovery', 'The recall folder witness changed.');
      };
      await parent.handle.close();
      assertCurrent();
      return Object.freeze({ note, assertCurrent, close() { if (!closed) { closed = true; for (const descriptor of descriptors) closeSync(descriptor); } } });
    } catch (error) {
      for (const descriptor of descriptors) closeSync(descriptor);
      await parent.handle.close().catch(() => {});
      throw error;
    }
  }

  async commitWithExactNoteRevision({ referenceId, path: notePath, observedRevision }, commit) {
    if (!this.recovery.owned) return this.recovery.run(() => this.commitWithExactNoteRevision({ referenceId, path: notePath, observedRevision }, commit));
    this.recovery.assertReadAdmission();
    nonBlank(referenceId, 'referenceId');
    nonBlank(observedRevision, 'observedRevision');
    const root = await this.resolveRoot();
    return this.readState(root, notePath, 'read', 'note', (state, assertCurrentFile) => {
      if (revisionForBytes(state.bytes) !== observedRevision) throw sourceError('conflict', 'The exact retained Note revision changed.');
      const assertCurrent = () => {
        this.assertCurrentRoot(root);
        const reference = this.metadata?.getSourceReference?.(referenceId);
        if (reference?.topicId !== this.topicId || reference.sourceSystem !== 'obsidian' || reference.sourceKind !== 'note'
          || reference.observedRevision !== observedRevision || effectiveSourceLocator(this.metadata, reference) !== `${root}/${state.relativePath}`) {
          throw sourceError('source-recovery', 'The exact retained Note binding is unavailable.');
        }
        assertCurrentFile();
      };
      assertCurrent();
      const result = commit(assertCurrent);
      if (result?.then) {
        void Promise.resolve(result).catch(() => {});
        throw sourceError('capability-unavailable', 'The retained Note commit must be synchronous.');
      }
      return result;
    });
  }

  async browse(input = {}, admitFile) {
    if (!this.recovery.owned) return this.recovery.run(() => this.browse(input, admitFile));
    this.recovery.assertReadAdmission();
    const root = await this.resolveRoot();
    const notes = [];
    const referencesByExternalSourceId = catalogReferences(this.metadata, this.topicId);
    const rootStat = this.rootStat;
    const rootHandle = await this.duplicateRootHandle();
    const visit = async (directoryHandle, relative = '', chain = [{ namedPath: root, stat: rootStat }]) => {
      const entries = await readdir(this.descriptorPath(directoryHandle), { withFileTypes: true });
      entries.sort((left, right) => left.name.localeCompare(right.name));
      const visitEntry = async (entry) => {
        if (!relative && isFilesSyncStatusName(entry.name)) return;
        const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
        await this.beforePathIo?.({ operation: 'browse', path: childRelative });
        const child = this.descriptorPath(directoryHandle, entry.name);
        const stat = await lstat(child);
        if (stat.isSymbolicLink()) throw sourceError('unsafe-path', 'Symlinked Note paths are not supported.');
        if (stat.isDirectory()) {
          const childHandle = await open(child, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          try {
            if (!sameIdentity(stat, await childHandle.stat())) throw sourceError('conflict', 'A Note directory changed while it was opened.');
            const namedPath = path.join(root, ...childRelative.split('/'));
            const named = await lstat(namedPath).catch(() => null);
            if (!sameIdentity(stat, named)) throw sourceError('conflict', 'A Note directory path changed during browse.');
            await visit(childHandle, childRelative, [...chain, { namedPath, stat }]);
          } finally { await childHandle.close(); }
        }
        else if (stat.isFile() && entry.name !== '.command-center-folder-identity' && !entry.name.includes('.command-center-')) {
          const sourceKind = sourceKindForTopicFilePath(childRelative);
          if (sourceKind === 'document' && input.includeDocuments !== true) return;
          if (admitFile && !admitFile(stat.size)) return;
          const file = await open(child, constants.O_RDONLY | constants.O_NOFOLLOW);
          let bytes;
          try {
            const before = await file.stat();
            if (!(admitFile ? sameStat(stat, before) : sameIdentity(stat, before)) || (before.nlink !== 1 && !(await this.hasOnlyInternalAliases({ handle: directoryHandle, leaf: entry.name }, before)))) throw sourceError('unsafe-path', 'Hard-linked or replaced Note aliases are not supported.');
            bytes = await file.readFile();
            const after = await file.stat();
            if (!sameStat(before, after)) throw sourceError('conflict', 'A Note changed during browse.');
          } finally { await file.close(); }
          const revision = revisionForBytes(bytes);
          const sourceReference = this.noteReference(root, childRelative, revision, referencesByExternalSourceId, sourceKind);
          notes.push({
            schemaVersion: 1,
            path: childRelative,
            revision,
            sourceReference,
            sourceKind,
            ...(input.includeText === true ? { text: bytes.toString('utf8') } : {})
          });
        } else if (!stat.isFile()) {
          throw sourceError('unsafe-path', 'The Note Folder contains a non-regular entry.');
        }
      };
      if (this.beforePathIo) {
        for (const entry of entries) await visitEntry(entry);
      } else {
        for (let offset = 0; offset < entries.length; offset += NOTE_BROWSE_CONCURRENCY) {
          await Promise.all(entries.slice(offset, offset + NOTE_BROWSE_CONCURRENCY).map(visitEntry));
        }
      }
      // Every file is opened through the held directory descriptor and checked
      // before and after its read. Validate the named directory chain once after
      // the complete batch so a replacement still rejects the whole browse,
      // without reopening and re-reading the durable folder witness per file.
      await this.assertChainStable(chain);
    };
    try {
      await visit(rootHandle);
      await this.assertChainStable([{ namedPath: root, stat: rootStat }]);
    } finally { await rootHandle.close(); }
    notes.sort((left, right) => left.path.localeCompare(right.path));
    this.assertCurrentRoot(root);
    if (input.observe !== false) {
      const observed = typeof this.metadata?.observeSourceReferences === 'function'
        ? this.metadata.observeSourceReferences(notes.map((note) => note.sourceReference))
        : await Promise.all(notes.map((note) => this.observe(note.sourceReference)));
      for (let index = 0; index < notes.length; index += 1) notes[index].sourceReference = observed[index];
    }
    return Object.freeze(notes.map((note) => Object.freeze(note)));
  }

  async scanCatalog(input = {}) {
    const root = await this.resolveRoot();
    const entries = [];
    const referencesByExternalSourceId = catalogReferences(this.metadata, this.topicId);
    const rootStat = this.rootStat;
    const rootHandle = await this.duplicateRootHandle();
    const visit = async (directoryHandle, relative = '', chain = [{ namedPath: root, stat: rootStat }]) => {
      const directoryEntries = await readdir(this.descriptorPath(directoryHandle), { withFileTypes: true });
      directoryEntries.sort((left, right) => left.name.localeCompare(right.name));
      const visitEntry = async (entry) => {
        if (!relative && isFilesSyncStatusName(entry.name)) return;
        const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
        await this.beforePathIo?.({ operation: 'browse', path: childRelative });
        const child = this.descriptorPath(directoryHandle, entry.name);
        const stat = await lstat(child);
        if (stat.isSymbolicLink()) throw sourceError('unsafe-path', 'Symlinked Note paths are not supported.');
        if (stat.isDirectory()) {
          const childHandle = await open(child, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          try {
            if (!sameIdentity(stat, await childHandle.stat())) throw sourceError('conflict', 'A Note directory changed while it was opened.');
            const namedPath = path.join(root, ...childRelative.split('/'));
            const named = await lstat(namedPath).catch(() => null);
            if (!sameIdentity(stat, named)) throw sourceError('conflict', 'A Note directory path changed during browse.');
            await visit(childHandle, childRelative, [...chain, { namedPath, stat }]);
          } finally { await childHandle.close(); }
          return;
        }
        if (!stat.isFile()) throw sourceError('unsafe-path', 'The Note Folder contains a non-regular entry.');
        if (entry.name === '.command-center-folder-identity' || entry.name.includes('.command-center-')) return;
        const sourceKind = sourceKindForTopicFilePath(childRelative);
        if (sourceKind === 'document' && input.includeDocuments !== true) return;
        const file = await open(child, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const held = await file.stat();
          if (!sameIdentity(stat, held) || (held.nlink !== 1 && !(await this.hasOnlyInternalAliases({ handle: directoryHandle, leaf: entry.name }, held)))) throw sourceError('unsafe-path', 'Hard-linked or replaced Note aliases are not supported.');
        } finally { await file.close(); }
        entries.push(Object.freeze({ path: childRelative, sourceKind, stat }));
      };
      if (this.beforePathIo) {
        for (const entry of directoryEntries) await visitEntry(entry);
      } else {
        for (let offset = 0; offset < directoryEntries.length; offset += NOTE_BROWSE_CONCURRENCY) {
          await Promise.all(directoryEntries.slice(offset, offset + NOTE_BROWSE_CONCURRENCY).map(visitEntry));
        }
      }
      await this.assertChainStable(chain);
    };
    try {
      await visit(rootHandle);
    } finally { await rootHandle.close(); }
    entries.sort((left, right) => left.path.localeCompare(right.path));
    this.assertCurrentRoot(root);
    return { root, entries: Object.freeze(entries), referencesByExternalSourceId };
  }

  async materializeCatalogEntries(snapshot, entries) {
    const notes = await Promise.all(entries.map(async (entry) => {
      const state = await this.readState(snapshot.root, entry.path, 'browse', entry.sourceKind);
      if (!sameStat(entry.stat, state.stat)) throw sourceError('conflict', 'The Note catalog changed after its snapshot was created.');
      const revision = revisionForBytes(state.bytes);
      const modified = new Date(state.stat.mtimeMs);
      // The revision and display heading come from the same bounded read.
      const displayTitle = entry.sourceKind === 'note' && /^outlook-memory-[a-f0-9]{64}\.md$/u.test(entry.path)
        ? /^# ([^\p{Cc}\p{Cf}<>\[\]]{1,90})\r?\n/u.exec(state.bytes.subarray(0, 512).toString('utf8'))?.[1].trim()
        : undefined;
      return {
        schemaVersion: 1,
        path: entry.path,
        revision,
        ...(displayTitle ? { displayTitle } : {}),
        ...(!Number.isNaN(modified.valueOf()) ? { modifiedAt: modified.toISOString() } : {}),
        sourceReference: this.noteReference(snapshot.root, entry.path, revision, snapshot.referencesByExternalSourceId, entry.sourceKind),
        sourceKind: entry.sourceKind,
        ...(snapshot.includeText ? { text: state.bytes.toString('utf8') } : {})
      };
    }));
    if (snapshot.observe) {
      const observed = typeof this.metadata?.observeSourceReferences === 'function'
        ? this.metadata.observeSourceReferences(notes.map((note) => note.sourceReference))
        : await Promise.all(notes.map((note) => this.observe(note.sourceReference)));
      for (let index = 0; index < notes.length; index += 1) notes[index].sourceReference = observed[index];
    }
    for (const note of notes) snapshot.materialized.set(note.path, Object.freeze(note));
  }

  async browsePage(input = {}) {
    if (!this.recovery.owned) return this.recovery.run(() => this.browsePage(input));
    this.recovery.assertReadAdmission();
    const limit = input.limit ?? 100;
    const requestedOffset = input.offset ?? 0;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw sourceError('invalid-request', 'The Note page limit must be between 1 and 100.');
    if (!Number.isInteger(requestedOffset) || requestedOffset < 0) throw sourceError('invalid-request', 'The Note page offset must be non-negative.');
    let snapshot = this.catalogSnapshot;
    if (input.cursor !== undefined) {
      if (!snapshot || snapshot.cursor !== input.cursor || snapshot.expiresAt <= this.nowMs()) {
        this.catalogSnapshot = null;
        throw sourceError('conflict', 'The Note catalog snapshot expired; refresh it before continuing.');
      }
    } else {
      const catalog = await this.scanCatalog({ includeDocuments: input.includeDocuments });
      snapshot = { cursor: randomUUID(), expiresAt: this.nowMs() + NOTE_CATALOG_SNAPSHOT_TTL_MS, ...catalog,
        includeText: input.includeText === true, observe: input.observe !== false, materialized: new Map() };
      this.catalogSnapshot = snapshot;
    }
    const total = snapshot.entries.length;
    const offset = Math.min(requestedOffset, Math.max(0, Math.floor(Math.max(0, total - 1) / limit) * limit));
    const selected = snapshot.entries.slice(offset, offset + limit);
    const missing = selected.filter((entry) => !snapshot.materialized.has(entry.path));
    for (let index = 0; index < missing.length; index += NOTE_BROWSE_CONCURRENCY) {
      await this.materializeCatalogEntries(snapshot, missing.slice(index, index + NOTE_BROWSE_CONCURRENCY));
    }
    const notes = selected.map((entry) => snapshot.materialized.get(entry.path));
    const nextOffset = offset + notes.length < total ? offset + notes.length : null;
    return Object.freeze({ schemaVersion: 1, notes, total, offset, nextOffset, hasMore: nextOffset !== null, cursor: snapshot.cursor });
  }

  async create(input = {}, runtime) {
    assertAcceptedChatNote(this.metadata, input);
    if (!this.recovery.owned) return this.recovery.run(() => this.create(input, runtime));
    if (runtime !== undefined && !runtime.folderWitness) {
      const root = await this.resolveRoot();
      return withVerifiedNoteFolderIdentity(root, this.rootObservedRevision, folderWitness => this.create(input, { ...runtime, folderWitness }));
    }
    const recovered = await this.recovery.reconcile(input, 'create');
    if (recovered?.outcome === 'applied') return recovered.value;
    if (recovered && recovered.outcome !== 'not-applied') throw sourceError(recovered.outcome, 'The prior Note create is not safely replayable.');
    const sourceKind = input.sourceKind ?? sourceKindForTopicFilePath(input.path ?? input.notePath);
    const notePath = normalizeTopicFilePath(input.path ?? input.notePath, { sourceKind });
    const bytes = bytesForText(input.text ?? input.content);
    const root = await this.resolveRoot();
    await assertSafeTopicFilePath(root, notePath, { allowMissing: true, sourceKind });
    const existing = await this.read({ path: notePath, sourceKind }).catch((error) => {
      if (error?.code === 'not-found' || error?.code === 'ENOENT') return null;
      throw error;
    });
    if (existing) {
      throw sourceError('conflict', 'The destination Note already exists.', { currentRevision: existing.revision, currentPath: notePath });
    }
    const parent = await this.openParent(root, notePath, { create: true, operation: 'create', sourceKind });
    let temporary = this.descriptorPath(parent.handle, `.${parent.leaf}.command-center-${randomUUID()}.tmp`);
    let publishedIdentity = null;
    let recoveryRecord;
    let sourceReference;
    const revision = revisionForBytes(bytes);
    try {
      await this.beforePathIo?.({ operation: 'create', path: notePath });
      await this.assertChainStable(parent.chain);
      if (await lstat(parent.target).catch((error) => error?.code === 'ENOENT' ? null : Promise.reject(error))) throw await this.pathConflict(parent.target, notePath, 'The destination Note already exists.');
      sourceReference = this.noteReference(root, notePath, revision, null, sourceKind);
      if (this.recovery.enabled) {
        recoveryRecord = await this.recovery.prepareCreate({ input, root, parent, bytes, sourceReference });
        temporary = this.descriptorPath(parent.handle, recoveryRecord.result.temporaryName);
        sourceReference = recoveryRecord.result.sourceReference;
      } else await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
      await this.beforeAtomicCommit?.({ operation: 'create', path: notePath });
      await this.assertChainStable(parent.chain);
      const temporaryStat = await lstat(temporary);
      if (recoveryRecord && (!sameIdentity(temporaryStat, recoveryRecord.result.publishedIdentity) || temporaryStat.birthtimeMs !== recoveryRecord.result.publishedIdentity.birthtimeMs)) throw sourceError('conflict', 'The prepared Note create staging inode changed.');
      // Persist attempt ownership before the syscall: after a crash, absence
      // cannot distinguish an unstarted create from a published-then-deleted one.
      if (recoveryRecord) recoveryRecord = this.recovery.record(recoveryRecord, 'pending', 'publication-attempting');
      try {
        if (runtime !== undefined) {
          if (typeof runtime.publish !== 'function') throw sourceError('unauthenticated', 'Trusted native create publication is required.');
          let published = false;
          let consumed = false;
          let active = true;
          const publish = () => {
            if (!active) throw sourceError('unauthenticated', 'The create admission callback expired.');
            if (consumed) throw sourceError('conflict', 'The create admission callback was already consumed.');
            consumed = true;
            this.assertCurrentRoot(root);
            runtime.folderWitness.assertCurrent();
            for (const part of parent.chain) if (!sameIdentity(lstatSync(part.namedPath), part.stat)) throw sourceError('conflict', 'The destination directory changed before publication.');
            const staged = lstatSync(temporary);
            if (!sameStat(staged, temporaryStat)) throw sourceError('conflict', 'The staged original changed before publication.');
            assertAcceptedChatNote(this.metadata, input);
            linkSync(temporary, parent.target);
            published = true;
          };
          try { await runtime.publish(publish); } finally { active = false; }
          if (!published) throw sourceError('unauthenticated', 'Create admission must publish exactly once.');
        } else if (assertAcceptedChatNote(this.metadata, input)) linkSync(temporary, parent.target);
        else await link(temporary, parent.target);
        publishedIdentity = temporaryStat;
      } catch (error) {
        if (error?.code === 'EEXIST') throw await this.pathConflict(parent.target, notePath, 'The destination Note appeared before commit.');
        throw error;
      }
      await this.afterAtomicPublish?.({ operation: 'create', path: notePath });
      await this.assertChainStable(parent.chain);
      const published = await this.recovery.inspect(parent.target);
      if (!published || !sameIdentity(published.identity, temporaryStat) || published.identity.birthtimeMs !== temporaryStat.birthtimeMs || published.revision !== revision) throw sourceError('conflict', 'The Note create publication no longer matches its prepared inode and bytes.');
      await this.assertChainStable(parent.chain);
      // Keep the staging name as a hard-linked recovery candidate. Node has no
      // conditional unlink primitive, so pathname cleanup cannot safely prove
      // that an already-open descriptor was not modified after validation.
      if (recoveryRecord) recoveryRecord = this.recovery.record(recoveryRecord, 'pending', 'filesystem-applied');
    } catch (error) {
      if (recoveryRecord) this.recovery.record(recoveryRecord, 'unknown', recoveryRecord.currentStep);
      else if (publishedIdentity) await this.unlinkIfIdentity(parent.target, publishedIdentity);
      // Unproven staging candidates are intentionally preserved.
      throw error;
    } finally {
      await parent.handle.close();
    }
    this.assertCurrentRoot(root);
    const note = { schemaVersion: 1, path: notePath, text: bytes.toString('utf8'), revision, sourceReference };
    assertAcceptedChatNote(this.metadata, input);
    note.sourceReference = await this.observe(note.sourceReference);
    this.assertCurrentRoot(root);
    assertAcceptedChatNote(this.metadata, input);
    if (recoveryRecord) this.recovery.record(recoveryRecord, 'applied', 'metadata-applied');
    return mutationResult('applied', note, { logicalOperationId: input.logicalOperationId ?? null });
  }

  async edit(input = {}) {
    if (!this.recovery.owned) return this.recovery.run(() => this.edit(input));
    const recovered = await this.recovery.reconcile(input, 'edit');
    if (recovered?.outcome === 'applied') return recovered.value;
    if (recovered && recovered.outcome !== 'not-applied') throw sourceError(recovered.outcome, 'The prior Note edit is not safely replayable.');
    const notePath = normalizeNotePath(input.path ?? input.notePath);
    const expectedRevision = nonBlank(input.expectedRevision, 'expectedRevision');
    const bytes = bytesForText(input.text ?? input.content);
    const root = await this.resolveRoot();
    const before = await this.read({ path: notePath, ...(input.referenceId === undefined ? {} : { referenceId: input.referenceId }) });
    const desiredRevision = revisionForBytes(bytes);
    if (before.revision !== expectedRevision) throw sourceError('conflict', 'The Note revision is stale.', { currentRevision: before.revision, currentPath: notePath, expectedRevision });
    await this.beforeCommit?.({ operation: 'edit', path: notePath, expectedRevision });
    const latest = await this.read({ path: notePath, ...(input.referenceId === undefined ? {} : { referenceId: input.referenceId }) });
    if (latest.revision !== expectedRevision) throw sourceError('conflict', 'The Note changed before commit.', { currentRevision: latest.revision, currentPath: notePath, expectedRevision });
    const recoveryRecord = await this.atomicReplace(root, notePath, bytes, expectedRevision, input, latest.sourceReference);
    const note = { schemaVersion: 1, path: notePath, text: bytes.toString('utf8'), revision: desiredRevision, sourceReference: { ...latest.sourceReference, observedRevision: desiredRevision } };
    note.sourceReference = await this.observe(note.sourceReference);
    if (recoveryRecord) this.recovery.record(recoveryRecord, 'applied', 'metadata-applied');
    return mutationResult('applied', note, { logicalOperationId: input.logicalOperationId ?? null });
  }

  async rename(input = {}) {
    return this.move({ ...input, destinationPath: input.destinationPath ?? input.newPath }, 'rename');
  }

  async move(input = {}, operation = 'move') {
    if (!this.recovery.owned) return this.recovery.run(() => this.move(input, operation));
    const recovered = await this.recovery.reconcile(input, operation);
    if (recovered?.outcome === 'applied') return recovered.value;
    if (recovered && recovered.outcome !== 'not-applied') throw sourceError(recovered.outcome, 'The prior Note move is not safely replayable.');
    const sourcePath = normalizeNotePath(input.path ?? input.sourcePath);
    const destinationPath = normalizeNotePath(input.destinationPath ?? input.newPath);
    const expectedRevision = nonBlank(input.expectedRevision, 'expectedRevision');
    if (sourcePath === destinationPath) throw sourceError('invalid-path', 'A Note cannot be moved onto itself.');
    if (input.destinationTopicId !== undefined && input.destinationTopicId !== this.topicId) throw sourceError('cross-topic', 'Notes cannot move across Topics.');
    const root = await this.resolveRoot();
    const current = await this.read({ path: sourcePath, ...(input.referenceId === undefined ? {} : { referenceId: input.referenceId }) });
    if (current.revision !== expectedRevision) throw sourceError('conflict', 'The Note revision is stale.', { currentRevision: current.revision, currentPath: sourcePath, expectedRevision });
    await assertSafeNotePath(root, destinationPath, { allowMissing: true });
    const destinationExisting = await this.read({ path: destinationPath }).catch((error) => (error?.code === 'not-found' || error?.code === 'ENOENT') ? null : Promise.reject(error));
    if (destinationExisting) throw sourceError('conflict', 'The destination Note already exists.', { currentRevision: destinationExisting.revision, currentPath: destinationPath });
    await this.beforeCommit?.({ operation: 'move', path: sourcePath, destinationPath, expectedRevision });
    const latest = await this.read({ path: sourcePath, ...(input.referenceId === undefined ? {} : { referenceId: input.referenceId }) });
    if (latest.revision !== expectedRevision) throw sourceError('conflict', 'The Note changed before commit.', { currentRevision: latest.revision, currentPath: sourcePath, expectedRevision });
    const sourceParent = await this.openParent(root, sourcePath, { operation });
    let destinationParent;
    try {
      destinationParent = await this.openParent(root, destinationPath, { create: true, operation });
    } catch (error) {
      await sourceParent.handle.close();
      throw error;
    }
    const claim = this.descriptorPath(sourceParent.handle, `.${sourceParent.leaf}.command-center-claim-${randomUUID()}.tmp`);
    let claimed = false;
    let destinationLinked = false;
    let claimStat;
    let sourceHandle;
    let recoveryRecord;
    try {
      await this.beforePathIo?.({ operation, path: sourcePath, destinationPath });
      await this.assertChainStable(sourceParent.chain);
      await this.assertChainStable(destinationParent.chain);
      sourceHandle = await open(sourceParent.target, constants.O_RDONLY | constants.O_NOFOLLOW);
      const sourceStat = await sourceHandle.stat();
      if (revisionForBytes(await sourceHandle.readFile()) !== expectedRevision) throw sourceError('conflict', 'The Note changed before its recovery claim was prepared.');
      await this.beforeAtomicCommit?.({ operation: 'move', path: sourcePath, destinationPath, expectedRevision });
      if (!sameIdentity(sourceStat, await lstat(sourceParent.target))) throw sourceError('conflict', 'The Note identity changed before its recovery claim was prepared.');
      recoveryRecord = await this.recovery.prepare({ input, operation, root, sourceParent, destinationParent, sourceStat, claim, sourceReference: latest.sourceReference });
      await rename(sourceParent.target, claim);
      claimed = true;
      claimStat = await lstat(claim);
      if (!sameIdentity(sourceStat, claimStat)) throw sourceError('conflict', 'The claimed Note does not match its original inode.');
      if (claimStat.nlink !== 1 && !(await this.hasOnlyInternalAliases(sourceParent, claimStat))) throw sourceError('unsafe-path', 'Hard-linked Note aliases are not supported.');
      const claimBytes = await this.readAnchoredFile(claim);
      if (revisionForBytes(claimBytes) !== expectedRevision) {
        claimed = !(await this.restoreClaim(claim, sourceParent.target));
        throw sourceError('conflict', 'The Note changed at the move commit boundary.', { currentRevision: revisionForBytes(claimBytes), currentPath: sourcePath, expectedRevision });
      }
      await this.afterSourceClaim?.({ operation: 'move', path: sourcePath, destinationPath, expectedRevision });
      await this.assertChainStable(sourceParent.chain);
      await this.assertChainStable(destinationParent.chain);
      try {
        await link(claim, destinationParent.target);
        destinationLinked = true;
      } catch (error) {
        if (error?.code === 'EEXIST') throw await this.pathConflict(destinationParent.target, destinationPath, 'The destination Note appeared before commit.');
        throw error;
      }
      await this.afterAtomicPublish?.({ operation: 'move', path: sourcePath, destinationPath, expectedRevision });
      const destinationStat = await lstat(destinationParent.target);
      if (!sameIdentity(claimStat, destinationStat)) throw sourceError('conflict', 'The destination Note identity changed during move.', { currentPath: destinationPath, expectedRevision });
      await this.assertChainStable(sourceParent.chain);
      await this.assertChainStable(destinationParent.chain);
      const finalClaimStat = await lstat(claim);
      const finalClaimBytes = await this.readAnchoredFile(claim);
      if (!sameIdentity(claimStat, finalClaimStat) || claimStat.size !== finalClaimStat.size || revisionForBytes(finalClaimBytes) !== expectedRevision) {
        throw sourceError('conflict', 'The Note changed after destination publication.', { currentRevision: revisionForBytes(finalClaimBytes), currentPath: sourcePath, expectedRevision });
      }
      if (recoveryRecord) recoveryRecord = this.recovery.record(recoveryRecord, 'pending', 'filesystem-applied');
      if (!recoveryRecord) await this.relocateInternalAliases(sourceParent, destinationParent, claimStat);
      claimed = false;
    } catch (error) {
      if (destinationLinked) await this.unlinkIfIdentity(destinationParent.target, claimStat, recoveryRecord);
      if (claimed) await this.restoreClaim(claim, sourceParent.target);
      throw error;
    } finally {
      await sourceHandle?.close();
      await sourceParent.handle.close();
      await destinationParent.handle.close();
    }
    const note = { schemaVersion: 1, path: destinationPath, text: current.text, revision: current.revision, sourceReference: this.noteReference(root, destinationPath, current.revision) };
    note.sourceReference = await this.observe(note.sourceReference);
    if (recoveryRecord) this.recovery.record(recoveryRecord, 'applied', 'metadata-applied');
    return mutationResult('applied', note, { previousPath: sourcePath, logicalOperationId: input.logicalOperationId ?? null });
  }

  async atomicReplace(root, relativePath, bytes, expectedRevision, input, sourceReference) {
    const parent = await this.openParent(root, relativePath, { operation: 'edit' });
    const temporary = this.descriptorPath(parent.handle, `.${parent.leaf}.command-center-${randomUUID()}.tmp`);
    const claim = this.descriptorPath(parent.handle, `.${parent.leaf}.command-center-claim-${randomUUID()}.tmp`);
    let claimed = false;
    let published = false;
    let claimStat;
    let temporaryStat;
    let sourceHandle;
    let recoveryRecord;
    try {
      await this.beforePathIo?.({ operation: 'edit', path: relativePath });
      await this.assertChainStable(parent.chain);
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
      temporaryStat = await lstat(temporary);
      sourceHandle = await open(parent.target, constants.O_RDONLY | constants.O_NOFOLLOW);
      const sourceStat = await sourceHandle.stat();
      if (revisionForBytes(await sourceHandle.readFile()) !== expectedRevision) throw sourceError('conflict', 'The Note changed before its recovery claim was prepared.');
      await this.beforeAtomicCommit?.({ operation: 'edit', path: relativePath, expectedRevision });
      await this.assertChainStable(parent.chain);
      if (!sameIdentity(sourceStat, await lstat(parent.target))) throw sourceError('conflict', 'The Note identity changed before its recovery claim was prepared.');
      recoveryRecord = await this.recovery.prepare({ input, operation: 'edit', root, sourceParent: parent, sourceStat, claim, temporary, temporaryStat, sourceReference });
      input.assertPublication?.();
      await rename(parent.target, claim);
      claimed = true;
      claimStat = await lstat(claim);
      if (!sameIdentity(sourceStat, claimStat)) throw sourceError('conflict', 'The claimed Note does not match its original inode.');
      if (claimStat.nlink !== 1 && !(await this.hasOnlyInternalAliases(parent, claimStat))) throw sourceError('unsafe-path', 'Hard-linked Note aliases are not supported.');
      const claimBytes = await this.readAnchoredFile(claim);
      const currentRevision = revisionForBytes(claimBytes);
      if (currentRevision !== expectedRevision) {
        claimed = !(await this.restoreClaim(claim, parent.target));
        throw sourceError('conflict', 'The Note changed at the edit commit boundary.', { currentRevision, currentPath: relativePath, expectedRevision });
      }
      await this.afterSourceClaim?.({ operation: 'edit', path: relativePath, expectedRevision });
      await this.assertChainStable(parent.chain);
      input.assertPublication?.();
      try {
        await link(temporary, parent.target);
        published = true;
      } catch (error) {
        if (error?.code === 'EEXIST') throw await this.pathConflict(parent.target, relativePath, 'The Note path changed during atomic commit.');
        throw error;
      }
      await this.afterAtomicPublish?.({ operation: 'edit', path: relativePath, expectedRevision });
      const publishedStat = await lstat(parent.target);
      if (!sameIdentity(publishedStat, temporaryStat)) throw sourceError('conflict', 'The Note identity changed during atomic commit.', { currentPath: relativePath, expectedRevision });
      await this.assertChainStable(parent.chain);
      const finalClaimStat = await lstat(claim);
      const finalClaimBytes = await this.readAnchoredFile(claim);
      if (!sameStat(claimStat, finalClaimStat) || revisionForBytes(finalClaimBytes) !== expectedRevision) {
        throw sourceError('conflict', 'The claimed Note changed after replacement publication.', { currentRevision: revisionForBytes(finalClaimBytes), currentPath: relativePath, expectedRevision });
      }
      if (recoveryRecord) recoveryRecord = this.recovery.record(recoveryRecord, 'pending', 'filesystem-applied');
      claimed = false;
      return recoveryRecord;
    } catch (error) {
      if (published) await this.unlinkIfIdentity(parent.target, temporaryStat, recoveryRecord);
      if (claimed) await this.restoreClaim(claim, parent.target);
      // Preserve staging candidates whenever rollback ownership is uncertain.
      if (error instanceof SourceServiceError) throw error;
      throw error;
    } finally {
      await sourceHandle?.close();
      await parent.handle.close();
    }
  }

  async readAnchoredFile(target) {
    const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { return await handle.readFile(); } finally { await handle.close(); }
  }

  async restoreClaim(claim, target) {
    try {
      await link(claim, target);
    } catch (error) {
      if (error?.code === 'EEXIST') return false;
      throw error;
    }
    return true;
  }

  async unlinkIfIdentity(candidate, expected, recoveryRecord = null) {
    if (!expected) return false;
    const quarantine = `${candidate}.command-center-preserved-${randomUUID()}`;
    let held;
    try {
      if (recoveryRecord) {
        held = await open(candidate, constants.O_RDONLY | constants.O_NOFOLLOW);
        const captured = await held.stat();
        this.recovery.record(recoveryRecord, 'pending', 'rollback-prepared', { ...recoveryRecord.result,
          rollback: { name: path.basename(quarantine), identity: { version: 2, dev: captured.dev, ino: captured.ino, birthtimeMs: captured.birthtimeMs } } });
      }
      await rename(candidate, quarantine);
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    } finally { await held?.close(); }
    const quarantined = await lstat(quarantine).catch(() => null);
    if (sameIdentity(quarantined, expected)) return true;
    // Restoration is no-replace too: a second external writer may have
    // published while quarantine identity was being checked.
    await this.restoreClaim(quarantine, candidate);
    return false;
  }

  async pathConflict(target, relativePath, message) {
    return sourceError('conflict', message, { currentRevision: revisionForBytes(await this.readAnchoredFile(target)), currentPath: relativePath });
  }

  async observe(reference, previousReference = null) {
    if (!this.metadata) return reference;
    const existing = this.metadata.getSourceReference?.(reference.referenceId);
    if (existing && this.metadata.observeSourceReference) return this.metadata.observeSourceReference({ referenceId: reference.referenceId, observedRevision: reference.observedRevision, updatedAt: this.now() });
    if (!existing && this.metadata.createSourceReference) return this.metadata.createSourceReference(reference);
    return reference;
  }
}

export function createNoteAdapter(options) {
  return new NoteAdapter(options);
}
