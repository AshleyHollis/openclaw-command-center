import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { assertVerifiedPreservedHistoryPage, readVerifiedPreservedHistory, runPreservedHistoryImport } from '../src/migration/preserved-history-import.mjs';
import { preparePreservedHistoryMessages } from '../src/migration/preserved-history-transcript.mjs';

const entry = index => ({ eventId: `fictional-${index}`, parentId: index ? `fictional-${index - 1}` : null, message: { index } });
const prepared = { expectedCount: 3, entries: [entry(0), entry(1), entry(2)] };
const row = { transcriptGeneration: 'fictional-generation', verifiedCount: 3 };
const request = { offset: 0, limit: 3 };
const projected = (index, message = prepared.entries[index].message) => ({
  entryId: prepared.entries[index].eventId, parentId: prepared.entries[index].parentId, seq: index + 1, message
});
const matchesMessage = (actual, expected) => isDeepStrictEqual(actual, expected.message);

test('verified Imported History accepts a byte-bounded contiguous prefix from one exact native snapshot', () => {
  assert.doesNotThrow(() => assertVerifiedPreservedHistoryPage({ row, prepared,
    page: { generation: row.transcriptGeneration, totalMessages: 3, activeLeafEntryId: 'fictional-2', entries: [projected(0)] },
    request, matchesMessage }));
});

test('verified Imported History rejects an empty partial page and a same-count branch switch', () => {
  assert.throws(() => assertVerifiedPreservedHistoryPage({ row, prepared,
    page: { generation: row.transcriptGeneration, totalMessages: 3, activeLeafEntryId: 'fictional-2', entries: [] },
    request, matchesMessage }), { code: 'history-prefix-conflict' });
  assert.throws(() => assertVerifiedPreservedHistoryPage({ row, prepared,
    page: { generation: row.transcriptGeneration, totalMessages: 3, activeLeafEntryId: 'fictional-foreign-leaf', entries: [projected(0)] },
    request, matchesMessage }), { code: 'history-proof-conflict' });
});

test('verified Imported History rejects generation, count, ordering, parent, and message drift', () => {
  const base = { generation: row.transcriptGeneration, totalMessages: 3, activeLeafEntryId: 'fictional-2', entries: [projected(0)] };
  for (const page of [
    { ...base, generation: 'replacement-generation' },
    { ...base, totalMessages: 4 },
    { ...base, entries: [{ ...projected(0), seq: 2 }] },
    { ...base, entries: [{ ...projected(0), parentId: 'fictional-foreign-parent' }] },
    { ...base, entries: [projected(0, { index: 99 })] }
  ]) assert.throws(() => assertVerifiedPreservedHistoryPage({ row, prepared, page, request, matchesMessage }));
});

test('a bounded Discord history read still checks exact redacted rows when the old host preview is unavailable', async () => {
  const source = preparePreservedHistoryMessages({ sourceManifestSha256: 'a'.repeat(64), attachments: [],
    channel: { channel: { id: 'fictional-channel' }, reactions: [], messages: [{
      id: 'fictional-message', channel_id: 'fictional-channel', author: { id: 'fictional-author' },
      timestamp: '2026-01-01T00:00:00Z', content: 'Fictional sensitive phrase', attachments: [],
      '': { idempotencyKey: 'Fictional sensitive nested value', authorization: 42 }
    }] } });
  const expected = source.entries[0];
  const message = structuredClone(expected.message);
  message.content = 'Fictional masked phrase';
  message.__openclaw.importedHistoryV1.rawMessage.content = message.content;
  message.__openclaw.importedHistoryV1.rawMessage[''].idempotencyKey = 'Fictional masked nested value';
  const target = { agentId: 'main', sessionId: 'fictional-session', sessionKey: 'agent:main:fictional-session' };
  const receipt = { phase: 'verified', revision: 3, intent: { schemaVersion: 1, sourceChannelId: source.sourceChannelId,
    sourceDigest: source.sourceDigest, expectedCount: source.expectedCount }, target,
    logicalOperationId: 'fictional-operation', transcriptGeneration: 'fictional-generation', verifiedCount: 1 };
  const actual = { seq: 1, entryId: expected.eventId, parentId: null, message };
  const page = { kind: 'page', generation: receipt.transcriptGeneration, totalMessages: 1,
    activeLeafEntryId: expected.eventId, entries: [actual] };
  const options = {
    metadata: { getImportedHistory: () => receipt }, prepared: source, transcripts: {
      withSessionTranscriptWriteLock: async (_scope, run) => run({ target }),
      readSessionTranscriptVisibleMessageDelta: async () => page
    }, sessionStore: { getSessionEntry: () => ({ ...target, lifecycleRevision: receipt.logicalOperationId, sendPolicy: 'deny' }) },
    assertCurrent: () => {}, readPage: { offset: 0, limit: 1 },
    loadHistoryRedaction: async () => ({
      redactSensitiveFieldValue: (_key, value) => value.replace('sensitive', 'masked'),
      redactToolPayloadText: value => value.replace('sensitive', 'masked')
    })
  };
  assert.deepEqual((await readVerifiedPreservedHistory(options)).entries, [actual]);
  const withNativeProjection = { ...options, transcripts: { ...options.transcripts,
    redactSessionTranscriptMessage: message => {
      const copy = structuredClone(message);
      if (copy.content === 'Fictional sensitive phrase') copy.content = '[masked by current pattern]';
      copy.__openclaw.importedHistoryV1.rawMessage[''].authorization = '[masked]';
      return copy;
    }
  } };
  const current = (await readVerifiedPreservedHistory(withNativeProjection)).entries[0];
  assert.equal(current.message.content, '[redacted]');
  assert.equal(current.message.__openclaw.importedHistoryV1.rawMessage[''].authorization, '[redacted]');
  assert.equal(actual.message.__openclaw.importedHistoryV1.rawMessage[''].authorization, 42);
  const { message: _message, ...identity } = actual;
  assert.deepEqual({ ...current, message: undefined }, { ...identity, message: undefined });
  await assert.rejects(readVerifiedPreservedHistory({ ...options, readPage: undefined }), { code: 'history-redaction-unavailable' });
  await assert.rejects(runPreservedHistoryImport(options), { code: 'history-redaction-unavailable' });
  const unredactedNested = structuredClone(message);
  unredactedNested.__openclaw.importedHistoryV1.rawMessage[''].idempotencyKey = 'Fictional sensitive nested value';
  for (const changed of [expected.message, unredactedNested, { ...message, content: 'Fictional replacement' }]) {
    page.entries = [{ ...actual, message: changed }];
    await assert.rejects(readVerifiedPreservedHistory(options), { code: 'history-prefix-conflict' });
    await assert.rejects(readVerifiedPreservedHistory(withNativeProjection), { code: 'history-prefix-conflict' });
  }
});
