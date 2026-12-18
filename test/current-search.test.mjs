import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, open, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { createAuthoritativeSourceService } from '../src/sources/service.mjs';
import { revisionForBytes } from '../src/sources/reference.mjs';
import { createCurrentTopicSearchProvider, topicSearchAvailable } from '../src/search/current.mjs';
import { installHostFileAccessFixture } from './support/host-file-access-fixture.mjs';
import { enrollFixtureFolder } from './support/note-folder-fixture.mjs';

const capabilities = { notes: true, sessions: true, search: true };
const fsSafeRootFactory = async rootDir => ({
  rootDir, rootReal: rootDir, resolve: async relative => path.join(rootDir, relative),
  open: async relative => ({ handle: await open(path.join(rootDir, relative), 'r') })
});

function entry(entryId, role, content, extra = {}) {
  return { entryId, role, createdAt: '2026-08-10T03:30:00.000Z', message: { role, content, ...extra } };
}

function page(entries, overrides = {}) {
  return { kind: 'page', generation: 'native', activeLeafEntryId: entries.at(-1)?.entryId ?? null,
    entries, hasMore: false, totalMessages: entries.length, serializedBytes: 0, cursor: 'end', ...overrides };
}

async function fixture(t, { count = 2, files = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cc-current-search-'));
  const stateDir = path.join(root, 'state');
  const release = files && installHostFileAccessFixture();
  const metadata = openCommandCenterMetadataService({ stateDir, capabilities });
  const catalog = [];
  const transcripts = new Map();
  const reads = [];
  const api = { runtime: { agent: { session: { async listSessionEntries(params) {
    assert.equal(params.readOnly, true);
    return catalog;
  } } } } };
  const transcriptReader = async params => {
    reads.push(params);
    return transcripts.get(params.sessionKey)(params);
  };
  let sources;
  const searchProvider = createCurrentTopicSearchProvider({ api, metadata, transcriptReader, getSources: () => sources });
  sources = createAuthoritativeSourceService({ api, metadata, capabilities, fsSafeRootFactory, searchProvider, transcriptReader, noteRecoveryEffects: false });
  t.after(async () => {
    sources.close();
    metadata.close();
    if (release) release();
    await rm(root, { recursive: true, force: true });
  });
  for (let i = 1; i <= count; i++) {
    const topicId = 'topic-' + i;
    const folder = files ? path.join(root, topicId) : '/fictional/' + topicId;
    metadata.createTopic({ topicId, paraCategory: 'project', lifecycle: 'active' });
    metadata.createSourceReference({ version: 1, topicId, referenceId: 'folder:' + topicId, sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: folder, observedRevision: null });
    if (files) {
      await mkdir(folder);
      await enrollFixtureFolder(metadata, 'folder:' + topicId, folder);
      if (i !== 27) await writeFile(path.join(folder, 'guide.md'), '# Notes\nFlooring quote ' + topicId);
    } else {
      const text = '# Notes\nFlooring quote ' + topicId;
      const revision = revisionForBytes(Buffer.from(text));
      const sourceReference = metadata.createSourceReference({ version: 1, topicId, referenceId: 'note:' + topicId, sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: folder + '/guide.md', observedRevision: revision });
      sources.forTopic(topicId).notes.browse = async () => [{ path: 'guide.md', text, revision, sourceReference }];
      sources.forTopic(topicId).notes.prepareRecallRead = async () => ({ note: { sourceReference }, assertCurrent() {}, close() {} });
    }
    for (const status of i <= 6 ? ['open', 'closed'] : ['open']) {
      const sessionKey = 'agent:main:' + topicId + '-' + status;
      const sessionId = 'incarnation-' + topicId + '-' + status;
      const referenceId = 'session:' + topicId + '-' + status;
      metadata.createSourceReference({ version: 1, referenceId, topicId, sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: sessionKey, observedRevision: null });
      metadata.setSessionState({ referenceId, sessionId, status, isPrimary: status === 'open', displayName: status === 'open' ? 'Main' : 'Earlier' });
      catalog.push({ sessionKey, entry: { sessionId } });
      transcripts.set(sessionKey, () => page(i === 27 ? [] : [entry('original', 'user', 'Flooring quote ' + topicId + ' ' + status)]));
    }
  }
  const query = (query = 'flooring', args = {}) => sources.searchQuery({ schemaVersion: 1, topicId: 'topic-1', query, ...args });
  return { sources, metadata, root, stateDir, reads, transcripts, catalog, query };
}

test('search requires both source capabilities and an installed transcript reader', () => {
  const ready = { notes: true, sessions: true, transcriptReader() {} };
  assert.equal(topicSearchAvailable(ready), true);
  for (const key of Object.keys(ready)) assert.equal(topicSearchAvailable({ ...ready, [key]: false }), false);
});

test('Topic Search reads only linked primary and closed Conversations and current Notes, with independent limits', async t => {
  const { query, reads } = await fixture(t);
  const found = await query('"flooring quote"');
  assert.equal(found.notes.results.length, 1);
  assert.equal(found.notes.results[0].navigation.referenceId, 'note:topic-1');
  assert.equal(found.notes.results[0].highlights.length, 1);
  assert.equal(found.notes.results[0].sourceReference.externalSourceId, undefined);
  assert.deepEqual(found.conversations.results.map(row => row.provenance.status).sort(), ['closed', 'open']);
  assert.ok(found.conversations.results.some(row => row.provenance.role === 'primary'));
  assert.ok(found.conversations.results.every(row => row.navigation.messageId === 'original' && row.navigation.sessionId.startsWith('incarnation-topic-1-')));
  assert.doesNotMatch(JSON.stringify({ reads, found }), /topic-2/u);
  const primary = (await query('Main')).conversations.results[0];
  assert.equal(primary.messageId, null);
  assert.equal(primary.conversationName, 'Main');
  const limited = await query('quote flooring', { limit: 1 });
  assert.equal(limited.notes.results.length, 1);
  assert.equal(limited.conversations.results.length, 1);
  await assert.rejects(query('flooring', { limit: 101 }), { code: 'invalid-request' });
  await assert.rejects(query('flooring', { sessionKey: 'agent:main:topic-2-closed' }), { code: 'invalid-request' });
});

test('authoritative 27-Topic search covers 2,098 current files and 33 Conversations without a durable text index', { skip: process.platform !== 'linux' }, async t => {
  const { query, root, stateDir, reads } = await fixture(t, { files: true, count: 27 });
  let total = 0, largestMs = 0;
  for (let i = 1; i <= 27; i++) {
    const topicId = 'topic-' + i;
    const folder = path.join(root, topicId);
    const count = i === 27 ? 0 : i === 1 ? 938 : i <= 16 ? 46 : 47;
    total += count;
    for (let j = 1; j < count; j++) {
      await writeFile(path.join(folder, 'part-' + j + '.md'),
        '# Review\n' + 'fictional materials '.repeat(100) + '\n\nUnstoredCanary ' + topicId + ' part ' + j);
    }
    const started = performance.now();
    const result = await query(count ? 'flooring' : 'Main', { topicId });
    largestMs = Math.max(largestMs, performance.now() - started);
    assert.equal(result.notes.results.length, count ? 1 : 0);
    assert.equal(result.conversations.results.length, i <= 6 ? 2 : 1);
    if (count) {
      for (const row of [...result.notes.results, ...result.conversations.results]) {
        assert.ok(row.snippet.includes(' ' + topicId));
        assert.equal(row.navigation.topicId, topicId);
      }
    } else {
      assert.equal(result.conversations.results[0].messageId, null);
      assert.equal(result.conversations.results[0].conversationName, 'Main');
    }
  }
  assert.equal(total, 2098);
  assert.equal(new Set(reads.map(read => read.sessionId)).size, 33);
  t.diagnostic('Longest complete Topic query: ' + Math.round(largestMs) + 'ms');
  assert.equal((await query('UnstoredCanary', { limit: 100 })).notes.results.length, 100);
  const original = (await query()).notes.results[0];
  const guide = path.join(root, 'topic-1', 'guide.md');
  await writeFile(guide, '# Revision\nCurrent underlay quote');
  assert.equal((await query()).notes.results.length, 0);
  const current = (await query('underlay')).notes.results[0];
  assert.notEqual(current.navigation.observedRevision, original.navigation.observedRevision);
  assert.equal(current.navigation.referenceId, original.navigation.referenceId);
  for (const file of await readdir(stateDir, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    assert.doesNotMatch(file.name, /topic-search/u);
    const bytes = await readFile(path.join(file.parentPath, file.name));
    assert.ok(!bytes.includes('UnstoredCanary') && !bytes.includes('Flooring quote') && !bytes.includes('underlay'));
  }
});
