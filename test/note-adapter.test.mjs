import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { lstat, mkdtemp, mkdir, readFile, readdir, rename, symlink, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { NoteAdapter } from '../src/sources/notes.mjs';
import { normalizeNotePath } from '../src/sources/note-path.mjs';
import { revisionForBytes } from '../src/sources/reference.mjs';
import { enrollNoteFolderIdentity } from '../src/sources/note-folder-identity.mjs';
import { installHostFileAccessFixture } from './support/host-file-access-fixture.mjs';

const fsSafeRootFactory = async (rootDir) => ({ rootDir, rootReal: rootDir, resolve: async (relative) => path.join(rootDir, relative), open: async (relative) => ({ handle: await (await import('node:fs/promises')).open(path.join(rootDir, relative), 'r') }) });
const releaseHostFileAccessFixture = installHostFileAccessFixture();
test.after(() => releaseHostFileAccessFixture());

async function withRoot(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'command-center-notes-'));
  try { return await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test('managed order headings are readable without changing identity or exporting Note bodies', async () => {
  await withRoot(async root => {
    const adapter = new NoteAdapter({ fsSafeRootFactory, topicId: 'topic-notes', root });
    const name = 'outlook-memory-' + 'a'.repeat(64) + '.md';
    await writeFile(path.join(root, name), '# Cedar parcel box\r\n\r\nPrivate details');
    await writeFile(path.join(root, 'other.md'), '# Unmanaged\n');
    const page = await adapter.browsePage({});
    assert.equal(page.notes.find(n => n.path === name).displayTitle, 'Cedar parcel box');
    assert.equal(page.notes.find(n => n.path === 'other.md').displayTitle, undefined);
    assert.ok(!JSON.stringify(page).includes('Private details'));
    await writeFile(path.join(root, name), '# <script>\n');
    assert.ok((await adapter.browsePage({})).notes.every(n => !n.displayTitle));
  });
});

test('nested Note browse/create/read/edit/rename/move stays within one Topic root', async () => {
  await withRoot(async (root) => {
    const adapter = new NoteAdapter({ fsSafeRootFactory, topicId: 'topic-notes', root });
    const created = await adapter.create({ path: 'nested/folder/note.md', text: '# fictional note\n' });
    assert.equal(created.status, 'applied');
    assert.deepEqual((await adapter.browse()).map((entry) => entry.path), ['nested/folder/note.md']);
    const current = await adapter.read({ path: 'nested/folder/note.md' });
    assert.equal(current.text, '# fictional note\n');
    const edited = await adapter.edit({ path: current.path, expectedRevision: current.revision, text: 'edited' });
    const moved = await adapter.move({ path: edited.note.path, destinationPath: 'renamed.md', expectedRevision: edited.note.revision });
    assert.equal(moved.note.path, 'renamed.md');
    assert.equal((await adapter.read({ path: 'renamed.md' })).text, 'edited');
    assert.deepEqual((await adapter.browse()).map((entry) => entry.path), ['renamed.md']);
    assert.equal(await readFile(path.join(root, 'renamed.md'), 'utf8'), 'edited');
    assert.equal(await readFile(path.join(root, 'nested/folder/note.md'), 'utf8').catch(() => null), null);
  });
});

test('an exact retained Note fence detects a content change before the Intake effect', { skip: process.platform === 'win32' && 'Descriptor-anchored Note access requires a supported Unix host' }, async () => {
  await withRoot(async root => {
    const bytes = Buffer.from('Fictional retained evidence');
    const filename = path.join(root, 'retained.md');
    await writeFile(filename, bytes);
    const retained = { referenceId: 'note:retained', topicId: 'topic-fictional', sourceSystem: 'obsidian',
      sourceKind: 'note', externalSourceId: root + '/retained.md', observedRevision: revisionForBytes(bytes) };
    const metadata = { getSourceReference: id => id === retained.referenceId ? retained : null, listSourceReferences: () => [retained] };
    const adapter = new NoteAdapter({ fsSafeRootFactory, metadata, topicId: retained.topicId, root });
    const input = { referenceId: retained.referenceId, path: 'retained.md', observedRevision: retained.observedRevision };
    let effects = 0;
    try {
      const success = await adapter.commitWithExactNoteRevision(input, check => { check(); effects += 1; return 'recorded'; });
      assert.equal(success, 'recorded');
      await assert.rejects(() => adapter.commitWithExactNoteRevision(input, check => {
        writeFileSync(filename, 'Fictional replacement evidence with different bytes');
        check();
        effects += 1;
      }), { code: 'conflict' });
      assert.equal(effects, 1);
    } finally { adapter.close(); }
  });
});

test('Note browse resolves identities once and batches durable observations', async () => {
  await withRoot(async (root) => {
    await writeFile(path.join(root, 'existing.md'), 'existing');
    await writeFile(path.join(root, 'new.md'), 'new');
    const folder = { version: 1, referenceId: 'folder:batch', topicId: 'topic-batch', sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: root };
    const existing = { version: 1, referenceId: 'note:existing', topicId: 'topic-batch', sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: `${root}/existing.md`, observedRevision: 'old' };
    let listCalls = 0;
    const observedBatches = [];
    const folderRevision = await enrollNoteFolderIdentity(root);
    const metadata = {
      listSourceReferences: () => { listCalls += 1; return [folder, existing]; },
      getSourceReference: (id) => id === folder.referenceId ? folder : null,
      getSourceLocator: (id) => id === folder.referenceId ? { locator: root, locatorVersion: 1, observedRevision: folderRevision } : null,
      setSourceLocator: () => {},
      observeSourceReferences: (references) => { observedBatches.push(references); return references; }
    };
    const adapter = new NoteAdapter({ fsSafeRootFactory, metadata, topicId: folder.topicId, noteFolderReferenceId: folder.referenceId });
    const first = await adapter.browsePage({ limit: 1, offset: 0 });
    const second = await adapter.browsePage({ limit: 1, offset: 1, cursor: first.cursor });
    const notes = [...first.notes, ...second.notes];
    assert.equal(listCalls, 1);
    assert.deepEqual(observedBatches.map((batch) => batch.length), [1, 1]);
    assert.equal(observedBatches.flat().length, 2);
    assert.deepEqual({ total: first.total, nextOffset: first.nextOffset, hasMore: first.hasMore }, { total: 2, nextOffset: 1, hasMore: true });
    assert.equal(notes.find(({ path: notePath }) => notePath === 'existing.md').sourceReference.referenceId, existing.referenceId);
    adapter.close();
  });
});

test('Note catalog pages materialize only requested files and reuse exact cursor rows', async () => {
  await withRoot(async (root) => {
    await Promise.all(Array.from({ length: 21 }, (_, index) => writeFile(path.join(root, `note-${String(index).padStart(2, '0')}.md`), `note ${index}`)));
    const adapter = new NoteAdapter({ fsSafeRootFactory, topicId: 'topic-paged-notes', root });
    const readState = adapter.readState.bind(adapter);
    let materialized = 0;
    adapter.readState = async (...args) => { materialized += 1; return readState(...args); };
    const first = await adapter.browsePage({ limit: 10, observe: false });
    assert.equal(first.total, 21);
    assert.equal(first.notes.length, 10);
    assert.equal(materialized, 10);
    const second = await adapter.browsePage({ limit: 10, offset: first.nextOffset, cursor: first.cursor });
    assert.equal(second.offset, 10);
    assert.equal(materialized, 20);
    const repeated = await adapter.browsePage({ limit: 10, offset: first.nextOffset, cursor: first.cursor });
    assert.deepEqual(repeated.notes, second.notes);
    assert.equal(materialized, 20);
    adapter.close();
  });
});

test('a bound Note adapter refreshes its versioned folder locator after explicit replacement', async () => {
  const first = await mkdtemp(path.join(os.tmpdir(), 'command-center-note-locator-first-'));
  const second = await mkdtemp(path.join(os.tmpdir(), 'command-center-note-locator-second-'));
  try {
    await writeFile(path.join(first, 'note.md'), 'first');
    await writeFile(path.join(second, 'note.md'), 'second');
    let locator = first;
    const revisions = new Map(await Promise.all([first, second].map(async (directory) => {
      return [directory, await enrollNoteFolderIdentity(directory)];
    })));
    const folder = { version: 1, referenceId: 'folder:refresh', topicId: 'topic-refresh', sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: 'stable-folder-id' };
    const metadata = { listSourceReferences: () => [folder], getSourceReference: (id) => id === folder.referenceId ? folder : null, getSourceLocator: () => ({ referenceId: folder.referenceId, locator, locatorVersion: locator === first ? 1 : 2, observedRevision: revisions.get(locator) }), createSourceReference: (value) => value };
    const adapter = new NoteAdapter({ fsSafeRootFactory, metadata, topicId: folder.topicId, noteFolderReferenceId: folder.referenceId });
    assert.equal((await adapter.read({ path: 'note.md' })).text, 'first');
    locator = second;
    assert.equal((await adapter.read({ path: 'note.md' })).text, 'second');
    adapter.close();
  } finally { await rm(first, { recursive: true, force: true }); await rm(second, { recursive: true, force: true }); }
});

test('a Note adapter refuses a different directory recreated at the exact stored path', async () => {
  await withRoot(async (container) => {
    const root = path.join(container, 'topic-root');
    await mkdir(root);
    const observedRevision = await enrollNoteFolderIdentity(root);
    const folder = { referenceId: 'folder:identity', topicId: 'topic-identity', sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: root };
    const metadata = {
      listSourceReferences: () => [folder],
      getSourceReference: (id) => id === folder.referenceId ? folder : null,
      getSourceLocator: () => ({ referenceId: folder.referenceId, locator: root, locatorVersion: 1, observedRevision })
    };
    await rm(root, { recursive: true });
    await mkdir(root);
    await writeFile(path.join(root, 'replacement.md'), 'foreign');
    const adapter = new NoteAdapter({ fsSafeRootFactory, metadata, topicId: folder.topicId, noteFolderReferenceId: folder.referenceId });
    await assert.rejects(() => adapter.browse(), (error) => error.code === 'source-recovery' && /identity/i.test(error.message));
  });
});

test('a cached Note adapter rebinds after an explicit same-path identity replacement', async () => {
  await withRoot(async (container) => {
    const root = path.join(container, 'topic-root');
    const detached = path.join(container, 'detached-root');
    await mkdir(root);
    await writeFile(path.join(root, 'original.md'), 'original');
    let observedRevision = await enrollNoteFolderIdentity(root);
    const folder = { referenceId: 'folder:authorized-rebind', topicId: 'topic-authorized-rebind', sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: root };
    const metadata = {
      listSourceReferences: () => [folder],
      getSourceReference: (id) => id === folder.referenceId ? folder : null,
      getSourceLocator: () => ({ referenceId: folder.referenceId, locator: root, locatorVersion: 2, observedRevision }),
      createSourceReference: (value) => value
    };
    const adapter = new NoteAdapter({ fsSafeRootFactory, metadata, topicId: folder.topicId, noteFolderReferenceId: folder.referenceId });
    assert.equal((await adapter.read({ path: 'original.md' })).text, 'original');
    await rename(root, detached);
    await mkdir(root);
    observedRevision = await enrollNoteFolderIdentity(root);
    await adapter.create({ path: 'authorized.md', text: 'replacement' });
    assert.equal(await readFile(path.join(root, 'authorized.md'), 'utf8'), 'replacement');
    assert.equal(await readFile(path.join(detached, 'authorized.md'), 'utf8').catch(() => null), null);
    adapter.close();
  });
});
test('path and symlink traversal fails closed, while large Markdown bytes round-trip exactly', async () => {
  await withRoot(async (root) => {
    const adapter = new NoteAdapter({ fsSafeRootFactory, topicId: 'topic-notes', root });
    for (const value of ['/absolute.md', '../escape.md', 'nested/../../escape.md', 'nested\\escape.md', 'note.txt', '']) assert.throws(() => normalizeNotePath(value), /path/i);
    await mkdir(path.join(root, 'safe'), { recursive: true });
    await symlink(path.join(os.tmpdir()), path.join(root, 'safe', 'link'));
    await assert.rejects(() => adapter.read({ path: 'safe/link/escape.md' }), /symlink|unsafe/i);
    const text = 'x'.repeat(8 * 1024 * 1024) + '\n';
    const created = await adapter.create({ path: 'large.md', text });
    const read = await adapter.read({ path: created.note.path });
    assert.equal(read.text, text);
    assert.equal(read.revision, created.note.revision);
  });
});

test('every Note operation fails closed when an opened ancestor is replaced', async () => {
  for (const operation of ['browse', 'read', 'create', 'edit', 'rename', 'move']) {
    const root = await mkdtemp(path.join(os.tmpdir(), `command-center-${operation}-swap-root-`));
    const outside = await mkdtemp(path.join(os.tmpdir(), `command-center-${operation}-swap-outside-`));
    try {
      await mkdir(path.join(root, 'nested'));
      await writeFile(path.join(root, 'nested', 'note.md'), 'inside');
      await writeFile(path.join(outside, 'note.md'), 'outside');
      const adapter = new NoteAdapter({ fsSafeRootFactory, topicId: `topic-${operation}-swap`, root });
      const current = await adapter.read({ path: 'nested/note.md' });
      let swapped = false;
      adapter.beforePathIo = async ({ operation: observed }) => {
        if (swapped || observed !== operation) return;
        swapped = true;
        await rename(path.join(root, 'nested'), path.join(root, 'detached'));
        await symlink(outside, path.join(root, 'nested'));
      };
      const invoke = {
        browse: () => adapter.browse(),
        read: () => adapter.read({ path: 'nested/note.md' }),
        create: () => adapter.create({ path: 'nested/new.md', text: 'candidate' }),
        edit: () => adapter.edit({ path: 'nested/note.md', expectedRevision: current.revision, text: 'candidate' }),
        rename: () => adapter.rename({ path: 'nested/note.md', newPath: 'nested/renamed.md', expectedRevision: current.revision }),
        move: () => adapter.move({ path: 'nested/note.md', destinationPath: 'nested/moved.md', expectedRevision: current.revision })
      }[operation];
      await assert.rejects(invoke, (error) => ['conflict', 'unsafe-path'].includes(error.code));
      assert.equal(swapped, true);
      assert.equal(await readFile(path.join(outside, 'note.md'), 'utf8'), 'outside');
      assert.equal(await readFile(path.join(outside, 'new.md'), 'utf8').catch(() => null), null);
      assert.equal(await readFile(path.join(outside, 'renamed.md'), 'utf8').catch(() => null), null);
      assert.equal(await readFile(path.join(outside, 'moved.md'), 'utf8').catch(() => null), null);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  }
});

test('every Note operation remains bound when the root or its parent is replaced', async () => {
  for (const boundary of ['root', 'parent']) for (const operation of ['browse', 'read', 'create', 'edit', 'rename', 'move']) {
    const container = await mkdtemp(path.join(os.tmpdir(), `command-center-${boundary}-${operation}-boundary-`));
    const parent = path.join(container, 'owned-parent');
    const root = path.join(parent, 'topic-root');
    const attackerParent = path.join(container, 'replacement-parent');
    const attackerRoot = boundary === 'root' ? path.join(container, 'replacement-root') : path.join(attackerParent, 'topic-root');
    const detached = path.join(container, `detached-${boundary}`);
    try {
      await mkdir(path.join(root, 'nested'), { recursive: true });
      await mkdir(path.join(attackerRoot, 'nested'), { recursive: true });
      await writeFile(path.join(root, 'nested', 'note.md'), 'inside');
      await writeFile(path.join(attackerRoot, 'nested', 'note.md'), 'outside');
      const adapter = new NoteAdapter({ fsSafeRootFactory, topicId: `topic-${boundary}-${operation}`, root });
      const current = await adapter.read({ path: 'nested/note.md' });
      let swapped = false;
      adapter.afterRootResolved = async () => {
        if (swapped) return;
        swapped = true;
        if (boundary === 'root') {
          await rename(root, detached);
          await rename(attackerRoot, root);
        } else {
          await rename(parent, detached);
          await rename(attackerParent, parent);
        }
      };
      const invoke = {
        browse: () => adapter.browse(),
        read: () => adapter.read({ path: 'nested/note.md' }),
        create: () => adapter.create({ path: 'nested/new.md', text: 'candidate' }),
        edit: () => adapter.edit({ path: 'nested/note.md', expectedRevision: current.revision, text: 'candidate' }),
        rename: () => adapter.rename({ path: 'nested/note.md', newPath: 'nested/renamed.md', expectedRevision: current.revision }),
        move: () => adapter.move({ path: 'nested/note.md', destinationPath: 'nested/moved.md', expectedRevision: current.revision })
      }[operation];
      await assert.rejects(invoke, `${boundary}/${operation} must fail closed`);
      assert.equal(swapped, true);
      assert.equal(await readFile(path.join(root, 'nested', 'note.md'), 'utf8'), 'outside');
      assert.equal(await readFile(path.join(root, 'nested', 'new.md'), 'utf8').catch(() => null), null);
      assert.equal(await readFile(path.join(root, 'nested', 'renamed.md'), 'utf8').catch(() => null), null);
      assert.equal(await readFile(path.join(root, 'nested', 'moved.md'), 'utf8').catch(() => null), null);
      const detachedRoot = boundary === 'root' ? detached : path.join(detached, 'topic-root');
      assert.equal(await readFile(path.join(detachedRoot, 'nested', 'note.md'), 'utf8'), 'inside');
      assert.equal(await readFile(path.join(detachedRoot, 'nested', 'new.md'), 'utf8').catch(() => null), null);
      assert.equal(await readFile(path.join(detachedRoot, 'nested', 'renamed.md'), 'utf8').catch(() => null), null);
      assert.equal(await readFile(path.join(detachedRoot, 'nested', 'moved.md'), 'utf8').catch(() => null), null);
      assert.deepEqual(await readdir(path.join(root, 'nested')), ['note.md']);
      assert.deepEqual(await readdir(path.join(detachedRoot, 'nested')), ['note.md']);
    } finally {
      await rm(container, { recursive: true, force: true });
    }
  }
});
