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

async function fixture(t, { count = 2, files = false, emptyTranscriptReader, assertActive } = {}) {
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
    const result = await transcripts.get(params.sessionKey)(params);
    return params.maxBytes === 1 && result?.kind === 'page' && result.totalMessages
      ? { ...result, hasMore: true, entries: [], serializedBytes: 0, requiredBytes: 200 } : result;
  };
  let sources;
  const searchProvider = createCurrentTopicSearchProvider({ metadata, transcriptReader, emptyTranscriptReader, assertActive, getSources: () => sources });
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
  return { sources, metadata, root, stateDir, reads, transcripts, catalog, query, searchProvider };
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

test('only user and assistant text enter results and adjacent context, with stable legacy Primary navigation', async t => {
  const { query, transcripts } = await fixture(t);
  const key = 'agent:main:topic-1-open';
  transcripts.set(key, () => page([
    entry('system', 'system', 'unpublished'),
    entry('cross', 'user', 'unpublished', { originatingTopicId: 'topic-2' }),
    entry('private', 'user', 'unpublished', { provenance: { kind: 'inter_session' } }),
    entry('before', 'user', 'Earlier context', { provenance: { kind: 'external_user' } }),
    entry('tool', 'toolResult', 'unpublished'),
    entry('hidden', 'user', 'unpublished', { hidden: true }),
    entry('audit', 'assistant', 'unpublished', { display: false }),
    entry('audit-nested', 'assistant', 'unpublished', { __openclaw: { visibility: { display: false } } }),
    entry('target', 'assistant', [
      { type: 'thinking', text: 'unpublished' }, { type: 'toolCall', text: 'unpublished' },
      { type: 'text', text: 'contractor forms' }, { type: 'image', text: 'unpublished' }
    ], { __openclaw: { legacyDiscordV1: { immutable: true, sourceMessageId: 'imported' } } }),
    entry('no-reply', 'assistant', 'NO_REPLY'),
    entry('output', 'user', 'unpublished', { __openclaw: { toolOutput: {} } }),
    entry('steering', 'user', 'unpublished', { __openclaw: { pluginSteering: {} } }),
    entry('after', 'assistant', 'Later context')
  ]));
  const [found] = (await query('contractor')).conversations.results;
  assert.equal(found.navigation.messageId, 'imported');
  assert.equal(found.provenance.importedPrimaryHistory, true);
  assert.equal(found.contextBefore, 'Earlier context');
  assert.equal(found.contextAfter, 'Later context');
  assert.doesNotMatch(JSON.stringify(found), /unpublished/u);
  assert.deepEqual((await query('unpublished')).conversations.results, []);
});

test('follows opaque cursors to the last matching message, including a large intermediate attachment', async t => {
  const { query, transcripts } = await fixture(t);
  const totalMessages = 2002, activeLeafEntryId = 'last';
  const unreadBytes = 5 * 1024 * 1024;
  const batch = n => Array.from({ length: 1000 }, (_, i) => entry('message-' + (n + i), 'user', 'unrelated'));
  transcripts.set('agent:main:topic-1-open', ({ maxBytes, cursor }) => {
    const part = (entries, options) => page(entries, { totalMessages, activeLeafEntryId, hasMore: true, ...options });
    if (maxBytes === 1) return part([], { requiredBytes: 200 });
    if (!cursor) return part(batch(0), { cursor: 'opaque_a' });
    if (cursor === 'opaque_a') return part(batch(1000), { cursor: 'opaque_b' });
    if (cursor === 'opaque_b') return maxBytes < unreadBytes
      ? part([], { cursor: 'opaque_b', requiredBytes: unreadBytes })
      : part([entry('large', 'toolResult', 'private')], { cursor: 'opaque_c', serializedBytes: unreadBytes });
    assert.equal(cursor, 'opaque_c');
    return part([entry('last', 'assistant', 'lastneedle')], { hasMore: false });
  });
  assert.equal((await query('lastneedle')).conversations.results[0].navigation.messageId, 'last');
});

test('refuses partial, ambiguous, inaccessible, reset and stale results without returning even the Note group', async t => {
  const { query, transcripts, catalog, reads } = await fixture(t);
  const key = 'agent:main:topic-1-open';
  const good = page([entry('match', 'user', 'flooring')]);
  for (const response of [{ kind: 'reset' }, { kind: 'unavailable' }, { kind: 'missing' }, null,
    { ...good, totalMessages: 2 }, { ...good, hasMore: true }, { ...good, totalMessages: 100001 },
    { ...good, sessionKey: 'agent:main:topic-2-closed' }, { ...good, sessionId: 'foreign' },
    page([good.entries[0], good.entries[0]]), page([entry('', 'user', 'flooring')])]) {
    transcripts.set(key, () => response);
    await assert.rejects(query(), { code: 'source-incomplete' });
  }
  for (const field of ['activeLeafEntryId', 'generation']) {
    transcripts.set(key, ({ maxBytes }) => maxBytes === 1 ? { ...good, [field]: 'changed' } : good);
    await assert.rejects(query(), { code: 'source-incomplete' });
  }
  reads.length = 0;
  catalog.push(catalog[0]);
  await assert.rejects(query(), { code: 'source-recovery' });
  catalog.pop();
  catalog[0].entry.sendPolicy = 'deny';
  await assert.rejects(query(), { code: 'source-recovery' });
  delete catalog[0].entry.sendPolicy;
  catalog[0].entry.sessionId = 'changed';
  await assert.rejects(query(), { code: 'source-recovery' });
  assert.equal(reads.length, 0);
});

test('uninitialized transcript needs exact repeated absence, independent empty history and no evidence of past activity', async t => {
  let history = [];
  const { query, transcripts, catalog } = await fixture(t, { emptyTranscriptReader: async ({ sessionId }) => {
    assert.equal(sessionId, 'incarnation-topic-1-open');
    return history;
  } });
  transcripts.set('agent:main:topic-1-open', () => ({ kind: 'missing' }));
  assert.equal((await query('Main')).conversations.results[0].navigation.messageId, null);
  history = [entry('past', 'user', 'known history')];
  await assert.rejects(query(), { code: 'source-incomplete' });
  history = [];
  for (const key of ['inputTokens', 'outputTokens', 'messageCount', 'totalTokens', 'systemSent']) {
    catalog[0].entry[key] = key === 'systemSent' ? true : 1;
    await assert.rejects(query(), { code: 'source-incomplete' });
    delete catalog[0].entry[key];
  }
});

test('an empty recap for the exact uninitialized primary leaves Notes and other Conversations searchable', async t => {
  let history = [];
  const { query, transcripts, catalog } = await fixture(t, { emptyTranscriptReader: async () => history });
  const row = catalog[0].entry;
  row.lifecycleRevision = 'initial';
  const empty = {
    version: 1, formatRevision: 3, text: '', updatedAt: 1234,
    sessionId: row.sessionId, lifecycleRevision: row.lifecycleRevision,
    generation: null, maxSeq: null, leafEntryId: null, coveredMessages: 0, totalMessages: 0, omittedContent: false
  };
  row.activitySummary = empty;
  transcripts.set(catalog[0].sessionKey, () => ({ kind: 'missing' }));
  const [title] = (await query('Main')).conversations.results;
  assert.equal(title.navigation.messageId, null);
  const found = await query();
  assert.equal(found.notes.results.length, 1);
  assert.deepEqual(found.conversations.results.map(hit => hit.provenance.status), ['closed']);
  for (const change of [
    { version: 2 }, { formatRevision: 4 }, { updatedAt: -1 }, { sessionId: 'other' }, { lifecycleRevision: 'old' },
    { generation: 'lost' }, { maxSeq: 0 }, { leafEntryId: 'lost' }, { text: 'previous content' },
    { coveredMessages: 1 }, { totalMessages: 1 }, { omittedContent: true }, { totalMessages: undefined }
  ]) {
    row.activitySummary = { ...empty, ...change };
    await assert.rejects(query(), { code: 'source-incomplete' });
  }
  row.activitySummary = empty;
  history = [entry('old', 'user', 'lost history')];
  await assert.rejects(query(), { code: 'source-incomplete' });
  history = [];
  transcripts.set(catalog[0].sessionKey, ({ maxBytes }) => {
    if (maxBytes === 1) row.activitySummary = { ...empty, totalMessages: 1 };
    return { kind: 'missing' };
  });
  await assert.rejects(query(), { code: 'source-incomplete' });
});

test('source admission and lifecycle failures release all selected Note leases', async t => {
  let active = true, closed = 0;
  const { query, transcripts, sources } = await fixture(t, { assertActive() { if (!active) throw new Error('activation ended'); } });
  const notes = sources.forTopic('topic-1').notes;
  const browse = notes.browse;
  notes.browse = async (input, admit) => { admit(32 * 1024 * 1024 + 1); return browse(input); };
  await assert.rejects(query(), { code: 'source-incomplete' });
  notes.browse = browse;
  const prepare = notes.prepareRecallRead;
  notes.prepareRecallRead = async input => ({ ...await prepare(input), close() { closed++; } });
  const key = 'agent:main:topic-1-open', read = transcripts.get(key);
  transcripts.set(key, params => {
    if (params.maxBytes === 1) active = false;
    return read(params);
  });
  await assert.rejects(query(), /activation ended/u);
  assert.equal(closed, 1);
});

test('revocation during the final transcript check cannot publish hits or observe a newly found Note', async t => {
  const { sources, searchProvider, metadata, transcripts } = await fixture(t);
  let current = true;
  const key = 'agent:main:topic-1-open', read = transcripts.get(key);
  transcripts.set(key, params => {
    if (params.maxBytes === 1) current = false;
    return read(params);
  });
  const notes = sources.forTopic('topic-1').notes;
  const [original] = await notes.browse();
  const sourceReference = { ...original.sourceReference, referenceId: 'note:new', externalSourceId: '/fictional/topic-1/new.md' };
  notes.browse = async () => [{ ...original, path: 'new.md', sourceReference }];
  notes.prepareRecallRead = async () => ({ note: { sourceReference }, assertCurrent() {}, close() {} });
  await assert.rejects(searchProvider.query({ schemaVersion: 1, topicId: 'topic-1', query: 'flooring' }, {
    assertCurrent() { if (!current) throw new Error('request revoked'); }
  }), /request revoked/u);
  assert.equal(metadata.getSourceReference('note:new'), null);
});

test('an exact matching Conversation title remains reachable when the requested group limit is one', async t => {
  const { query, transcripts } = await fixture(t);
  transcripts.set('agent:main:topic-1-open', () => page(Array.from({ length: 125 }, (_, i) => entry(String(i), 'user', 'Main'))));
  const [title] = (await query('Main', { limit: 1 })).conversations.results;
  assert.equal(title.messageId, null);
  assert.equal(title.highlights.length, 1);
});

test('authoritative 27-Topic search covers 2,098 current files and 33 Conversations without a durable text index', { skip: process.platform !== 'linux' }, async t => {
  const { query, root, stateDir, reads, metadata, transcripts } = await fixture(t, { files: true, count: 27 });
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
  const observed = () => metadata.listSourceReferences('topic-1').filter(row => row.sourceKind === 'note');
  assert.equal(observed().length, 1);
  const initial = observed();
  await query();
  assert.deepEqual(observed(), initial);
  t.diagnostic('Longest complete Topic query: ' + Math.round(largestMs) + 'ms');
  assert.equal((await query('UnstoredCanary', { limit: 100 })).notes.results.length, 100);
  const original = (await query()).notes.results[0];
  const guide = path.join(root, 'topic-1', 'guide.md');
  await writeFile(guide, '# Revision\nCurrent underlay quote');
  assert.equal((await query()).notes.results.length, 0);
  const current = (await query('underlay')).notes.results[0];
  assert.notEqual(current.navigation.observedRevision, original.navigation.observedRevision);
  assert.equal(current.navigation.referenceId, original.navigation.referenceId);
  const key = 'agent:main:topic-1-open', read = transcripts.get(key);
  transcripts.set(key, async params => {
    if (params.maxBytes === 1) await writeFile(guide, '# Revision\nAnother edit during publication');
    return read(params);
  });
  await assert.rejects(query('underlay'), { code: 'conflict' });
  assert.equal(metadata.getSourceReference(current.navigation.referenceId).observedRevision, current.navigation.observedRevision);
  for (const file of await readdir(stateDir, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    assert.doesNotMatch(file.name, /topic-search/u);
    const bytes = await readFile(path.join(file.parentPath, file.name));
    assert.ok(!bytes.includes('UnstoredCanary') && !bytes.includes('Flooring quote') && !bytes.includes('underlay'));
  }
});
