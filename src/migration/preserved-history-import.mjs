import { createHash } from 'node:crypto';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { MESSENGER_HISTORY_KIND } from './messenger-history-source.mjs';
import { withPreservedHistoryDestination } from './preserved-history-destination.mjs';

const fail = code => { throw Object.assign(new Error(code), { code }); };
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
function freeze(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}

function assertPrepared(intent, prepared) {
  if (!prepared || !Array.isArray(prepared.entries) || intent.sourceDigest !== prepared.sourceDigest
      || intent.expectedCount !== prepared.expectedCount || prepared.entries.length !== prepared.expectedCount) fail('history-source-conflict');
  if (intent.schemaVersion === 3 || intent.schemaVersion === 4) {
    if (prepared.sourceKind !== MESSENGER_HISTORY_KIND || intent.sourceKind !== prepared.sourceKind
        || intent.sourceThreadId !== prepared.sourceThreadId || intent.sourceManifestSha256 !== prepared.sourceManifestSha256
        || intent.sourceSnapshotSha256 !== prepared.sourceSnapshotSha256
        || intent.sourceMessageCount !== prepared.sourceMessageCount
        || intent.sourceDigest !== createHash('sha256').update(JSON.stringify(prepared.entries)).digest('hex')) fail('history-source-conflict');
  } else if (intent.schemaVersion === 2) {
    const source = prepared.source;
    if (prepared.sourceKind !== 'native-jsonl-history-v1' || intent.sourceKind !== prepared.sourceKind
        || intent.sourceInventorySha256 !== prepared.sourceInventorySha256 || intent.originalAgentId !== prepared.originalAgentId
        || intent.originalSessionId !== prepared.originalSessionId || !isDeepStrictEqual(intent.sourceFile, prepared.sourceFile)
        || source?.kind !== prepared.sourceKind || source.inventorySha256 !== intent.sourceInventorySha256
        || source.originalAgentId !== intent.originalAgentId || source.originalSessionId !== intent.originalSessionId
        || source.header?.id !== intent.originalSessionId || !isDeepStrictEqual(source.file, intent.sourceFile)
        || intent.sourceDigest !== digest({ source, entries: prepared.entries })) fail('history-source-conflict');
  } else if (intent.schemaVersion !== 1 || prepared.sourceChannel?.id !== prepared.sourceChannelId
      || intent.sourceChannelId !== prepared.sourceChannelId || intent.sourceDigest !== digest({ channel: prepared.sourceChannel, entries: prepared.entries })) fail('history-source-conflict');
}

// Pure proof boundary shared with the ordinary regression lane. Completion has
// already compared every durable anchor; this validates one bounded snapshot
// and every row it disclosed without allowing a partial or off-branch proof.
export function assertVerifiedPreservedHistoryPage({ row, prepared, page, request, matchesMessage }) {
  if (page.generation !== row.transcriptGeneration || page.totalMessages !== row.verifiedCount
      || row.verifiedCount !== prepared.expectedCount
      || page.activeLeafEntryId !== (prepared.entries.at(-1)?.eventId ?? null)) fail('history-proof-conflict');
  for (const [relativeIndex, actual] of page.entries.entries()) {
    const expected = prepared.entries[request.offset + relativeIndex];
    if (!expected || actual.seq !== request.offset + relativeIndex + 1 || actual.entryId !== expected.eventId
        || actual.parentId !== expected.parentId || !matchesMessage(actual.message, expected)) fail('history-prefix-conflict');
  }
  const available = Math.max(0, row.verifiedCount - request.offset);
  if (page.entries.length > Math.min(request.limit, available) || (available > 0 && page.entries.length === 0)) fail('history-prefix-conflict');
}

// Internal execution owner: caller supplies a source-owner-admitted, frozen
// conversion and a previously reserved intent. No transport may manufacture it.
// Creation requires a durable not-yet-dispatched reservation and a winning CAS.
// A dispatched operation with missing native evidence cannot recreate a target.
export async function runPreservedHistoryImport(options) {
  return run(options, false);
}

// A read can verify a completed operation but can never enter its execution or
// recovery transitions. Return the exact native content checked under exclusion.
export async function readVerifiedPreservedHistory(options) {
  return run(options, true);
}

async function resolveHistoryRedaction(options, row, readOnly) {
  if (typeof options.transcripts?.redactSessionTranscriptMessage === 'function') {
    return message => options.transcripts.redactSessionTranscriptMessage(message, options.config);
  }
  if (!readOnly || options.readPage === undefined || row.intent.schemaVersion !== 1) fail('history-redaction-unavailable');
  return loadVerifiedDiscordPageRedaction(options);
}

// Only already-verified Discord pages may have been stored under this older
// projection. Fresh imports always use the native transcript redactor.
async function loadVerifiedDiscordPageRedaction(options) {
  const load = options.loadHistoryRedaction ?? (() => import('openclaw/plugin-sdk/logging-core'));
  const { redactSensitiveFieldValue, redactToolPayloadText } = await load();
  if (typeof redactSensitiveFieldValue !== 'function' || typeof redactToolPayloadText !== 'function') fail('history-redaction-unavailable');
  function project(value, key) {
    if (typeof value === 'string') {
      return !key || /^(?:(?:next[_-]?)?page[_-]?token|page[_-]?cursor)$/iu.test(key)
        ? redactToolPayloadText(value)
        : redactSensitiveFieldValue(key, value);
    }
    if (Array.isArray(value)) return value.map(item => project(item, key));
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([field, item]) =>
      [field, key === undefined && field === 'idempotencyKey' ? item : project(item, field)]));
  }
  return project;
}

function combineHistoryRedactions(legacy, current) {
  if (isDeepStrictEqual(legacy, current)) return current;
  if (Array.isArray(legacy) && Array.isArray(current) && legacy.length === current.length) {
    return current.map((item, index) => combineHistoryRedactions(legacy[index], item));
  }
  if (legacy && current && typeof legacy === 'object' && typeof current === 'object'
      && !Array.isArray(legacy) && !Array.isArray(current)) {
    return Object.fromEntries(Object.entries(current)
      .filter(([key]) => Object.hasOwn(legacy, key))
      .map(([key, value]) => [key, combineHistoryRedactions(legacy[key], value)]));
  }
  return '[redacted]';
}

async function run(options, readOnly) {
  const { metadata, historyId, assertCurrent } = options;
  let prepared;
  try { prepared = freeze(structuredClone(options.prepared)); } catch { fail('history-source-conflict'); }
  let row = metadata.getImportedHistory(historyId);
  if (readOnly && row?.phase !== 'verified') fail('history-incomplete');
  if (!row) fail('history-source-conflict');
  assertPrepared(row.intent, prepared);
  // Refuse an unsupported host before reserving the external creation effect;
  // a dispatched-but-missing destination cannot safely be recreated on resume.
  const redactMessage = await resolveHistoryRedaction(options, row, readOnly);
  const originalIntent = row.intent;
  const logicalOperationId = row.logicalOperationId;
  const assertOperation = () => {
    if (typeof assertCurrent !== 'function' || assertCurrent()?.then) fail('history-authority-unavailable');
    const current = metadata.getImportedHistory(historyId);
    if (!current || current.logicalOperationId !== logicalOperationId || current.revision !== row.revision || !isDeepStrictEqual(current.intent, originalIntent)) fail('stale-revision');
    // A completed replay makes no source/publication effect. Current access is
    // still required above; a later legitimate rename is not an old write retry.
    if (row.phase !== 'verified' && originalIntent.topicId !== null) {
      const topic = metadata.getTopic(originalIntent.topicId);
      if (!topic || topic.lifecycle !== 'active' || topic.revision !== originalIntent.expectedTopicRevision) fail('stale-revision');
    }
  };
  assertOperation();
  let allowCreate = false;
  if (!readOnly && options.allowCreate === true && row.phase === 'reserved') {
    row = metadata.dispatchImportedHistoryCreation({ historyId, logicalOperationId, expectedRevision: row.revision }, assertOperation);
    allowCreate = true;
  }
  return withPreservedHistoryDestination({ ...options, allowCreate, reservation: row, redactMessage, assertCurrent: assertOperation }, async destination => {
    if (readOnly && row.phase === 'verified' && options.readPage !== undefined) {
      const request = options.readPage;
      if (!request || !Number.isSafeInteger(request.offset) || request.offset < 0
          || !Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > 200) fail('history-request-invalid');
      const page = await destination.readPage(request.offset, request.limit);
      // The completion path already compared every persisted byte and anchor.
      // A native rewrite rotates generation, while a pure append changes the
      // visible count. Reading both facts with this bounded page in one SQLite
      // snapshot proves that durable anchor receipt still names this exact
      // projection; no process cache or presentation identity participates.
      let entries = page.entries;
      try {
        assertVerifiedPreservedHistoryPage({ row, prepared, page, request, matchesMessage: destination.matchesMessage });
      } catch (error) {
        if (error?.code !== 'history-prefix-conflict' || row.intent.schemaVersion !== 1
            || typeof options.transcripts?.redactSessionTranscriptMessage !== 'function') throw error;
        const redactLegacy = await loadVerifiedDiscordPageRedaction(options);
        assertVerifiedPreservedHistoryPage({ row, prepared, page, request,
          matchesMessage: (actual, expected) => isDeepStrictEqual(actual, redactLegacy(expected.message)) });
        // Project the original source so an older mask cannot hide context
        // needed by a current rule. Return only content both projections allow.
        entries = page.entries.map((entry, index) => ({
          ...entry,
          message: combineHistoryRedactions(entry.message,
            redactMessage(prepared.entries[request.offset + index].message))
        }));
      }
      destination.assertOwner();
      return freeze({ receipt: row, entries });
    }
    const anchors = [];
    function proof(count = anchors.length) {
      const selected = anchors.slice(0, count);
      return { sessionLifecycleRevision: logicalOperationId, transcriptGeneration: selected[0]?.generation ?? null,
        anchorDigest: digest({ target: row.target, sessionLifecycleRevision: logicalOperationId, anchors: selected }), verifiedCount: count };
    }
    function addAnchor(anchor, index) {
      if (anchor.activeMessagePosition !== index || (anchors.length && anchor.generation !== anchors[0].generation)) fail('history-anchor-conflict');
      anchors.push(anchor);
    }
    function checkpoint() {
      destination.assertOwner();
      row = metadata.checkpointImportedHistory({ historyId, logicalOperationId, expectedRevision: row.revision, proof: proof() }, () => { assertOperation(); destination.assertOwner(); });
    }
    const prefix = await destination.read();
    if (prefix.length < row.verifiedCount || prefix.length > prepared.expectedCount) fail('history-prefix-conflict');
    for (let index = 0; index < prefix.length; index++) {
      const actual = prefix[index];
      const expected = prepared.entries[index];
      if (actual.entryId !== expected.eventId || actual.parentId !== expected.parentId || !destination.matchesMessage(actual.message, expected)) fail('history-prefix-conflict');
      addAnchor(await destination.verifyExisting(expected), index);
      // `verifyExisting` can resolve through the native idempotency fast path.
      // Yield a real macrotask between bounded batches so a large read-only
      // history never starves the Gateway WebSocket heartbeat while preserving
      // the same complete durable-anchor verification.
      if ((index + 1) % 8 === 0) await yieldToEventLoop();
    }
    if (row.phase !== 'creating') {
      const previousProof = proof(row.verifiedCount);
      if (previousProof.anchorDigest !== row.anchorDigest || previousProof.transcriptGeneration !== row.transcriptGeneration || previousProof.sessionLifecycleRevision !== row.sessionLifecycleRevision) fail('history-proof-conflict');
    }
    if (row.phase === 'verified') {
      if (prefix.length !== prepared.expectedCount) fail('history-prefix-conflict');
      destination.assertOwner();
      return readOnly ? freeze({ receipt: row, entries: prefix }) : row;
    }
    if (row.phase === 'creating' || row.verifiedCount !== anchors.length) checkpoint();
    for (let index = anchors.length; index < prepared.entries.length; index++) {
      addAnchor(await destination.appendFresh(prepared.entries[index]), index);
      await options.afterNativeAppend?.({ historyId, index });
      checkpoint();
    }
    // Re-read the whole visible prefix and re-obtain authoritative anchors while
    // still under native exclusion. Similar text is not generation evidence.
    const final = await destination.read();
    if (final.length !== prepared.expectedCount) fail('history-prefix-conflict');
    for (let index = 0; index < final.length; index++) {
      const expected = prepared.entries[index];
      if (final[index].entryId !== expected.eventId || final[index].parentId !== expected.parentId || !destination.matchesMessage(final[index].message, expected) || !isDeepStrictEqual(await destination.verifyExisting(expected), anchors[index])) fail('history-prefix-conflict');
    }
    row = metadata.completeImportedHistory({ historyId, logicalOperationId, expectedRevision: row.revision, proof: proof() }, () => { assertOperation(); destination.assertOwner(); });
    return row;
  });
}
