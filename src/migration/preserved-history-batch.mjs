import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isCanonicalUuid } from '../sources/operation-journal.mjs';
import { readDiscordPreservationInventory } from './preservation-inventory.mjs';
import { preparePreservedHistoryMessages } from './preserved-history-transcript.mjs';
import { runPreservedHistoryImport } from './preserved-history-import.mjs';
import { openMessengerHistoryCollection } from './messenger-history-collection.mjs';
import { readNativeHistoryInventory } from './native-history-source.mjs';

const fail = code => { throw Object.assign(new Error(code), { code }); };
const mappingKeys = ['sourceChannelId', 'logicalOperationId', 'agentId', 'topicId', 'expectedTopicRevision'];
function freeze(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}

// Admits the complete pinned export before reserving or writing any destination.
// Native history is authoritative for imported messages; retained source files
// remain necessary for attachments. Serving those files is a separate boundary.
export async function prepareDiscordPreservation(options) {
  const { assertCurrent } = options;
  const checkAuthority = () => {
    if (typeof assertCurrent !== 'function' || assertCurrent()?.then) fail('history-authority-unavailable');
  };
  checkAuthority();
  let mappings;
  let sourceOptions;
  try { mappings = freeze(structuredClone(options.mappings)); sourceOptions = freeze(structuredClone(options.sourceOptions)); }
  catch { fail('history-mapping-invalid'); }
  if (!Array.isArray(mappings) || mappings.some(mapping => !mapping || Object.keys(mapping).some(key => !mappingKeys.includes(key)) || !isCanonicalUuid(mapping.logicalOperationId) || typeof mapping.sourceChannelId !== 'string' || typeof mapping.agentId !== 'string' || !/^[a-z0-9_-]{1,64}$/.test(mapping.agentId) || (mapping.topicId === null ? mapping.expectedTopicRevision !== null : typeof mapping.topicId !== 'string' || !mapping.topicId || !Number.isSafeInteger(mapping.expectedTopicRevision) || mapping.expectedTopicRevision < 0))) fail('history-mapping-invalid');
  if (new Set(mappings.map(mapping => mapping.sourceChannelId)).size !== mappings.length || new Set(mappings.map(mapping => mapping.logicalOperationId)).size !== mappings.length) fail('history-mapping-invalid');
  const inventory = await readDiscordPreservationInventory(sourceOptions);
  checkAuthority();
  if (mappings.length !== inventory.channels.length || mappings.some(mapping => !inventory.channels.some(row => row.channel.id === mapping.sourceChannelId))) fail('history-mapping-incomplete');
  const selected = inventory.channels.map(channel => {
    const mapping = mappings.find(item => item.sourceChannelId === channel.channel.id);
    const prepared = preparePreservedHistoryMessages({ sourceManifestSha256: inventory.bundle.manifestSha256, channel, attachments: inventory.attachments });
    const intent = { schemaVersion: 1, sourceManifestSha256: inventory.bundle.manifestSha256, trustedPublicKeySha256: inventory.bundle.publicKeySha256,
      sourceChannelId: prepared.sourceChannelId, sourceDigest: prepared.sourceDigest, expectedCount: prepared.expectedCount,
      agentId: mapping.agentId, topicId: mapping.topicId, expectedTopicRevision: mapping.expectedTopicRevision };
    return { mapping, prepared, intent };
  });
  return freeze({ selected, sourceManifestSha256: inventory.bundle.manifestSha256,
    trustedPublicKeySha256: inventory.bundle.publicKeySha256, attachmentCoverage: inventory.attachmentCoverage, counts: inventory.counts });
}

export async function importDiscordPreservation(options) {
  options = { ...options };
  if (!['execute', 'resume', 'verify'].includes(options.mode)) fail('history-mode-invalid');
  const admitted = await prepareDiscordPreservation(options);
  const histories = await importPreparedHistories(options, admitted);
  return freeze({ sourceManifestSha256: admitted.sourceManifestSha256, histories, attachmentCoverage: admitted.attachmentCoverage,
    accounting: { sourceChannels: admitted.counts.channels, verifiedHistories: histories.length,
      sourceMessages: admitted.counts.messages, verifiedMessages: histories.reduce((total, history) => total + history.verifiedCount, 0),
      sourceAttachments: admitted.counts.attachments, attachmentServingVerified: false } });
}

// Native source admission is distinct from signed Discord preservation. Both
// delegate effects and recovery to the same existing Imported History owner.
export async function prepareNativePreservation(options) {
  const { assertCurrent } = options;
  const checkAuthority = () => {
    if (typeof assertCurrent !== 'function' || assertCurrent()?.then) fail('history-authority-unavailable');
  };
  checkAuthority();
  let mappings; let sourceOptions;
  try { mappings = freeze(structuredClone(options.mappings)); sourceOptions = freeze(structuredClone(options.sourceOptions)); }
  catch { fail('history-mapping-invalid'); }
  const keys = ['sourceFileName', 'logicalOperationId', 'agentId', 'topicId', 'expectedTopicRevision'];
  if (!Array.isArray(mappings) || mappings.length > 100 || mappings.some(mapping => !mapping || Object.keys(mapping).some(key => !keys.includes(key))
      || typeof mapping.sourceFileName !== 'string' || !isCanonicalUuid(mapping.logicalOperationId) || typeof mapping.agentId !== 'string' || !/^[a-z0-9_-]{1,64}$/.test(mapping.agentId)
      || (mapping.topicId === null ? mapping.expectedTopicRevision !== null : typeof mapping.topicId !== 'string' || !mapping.topicId || !Number.isSafeInteger(mapping.expectedTopicRevision) || mapping.expectedTopicRevision < 0))) fail('history-mapping-invalid');
  if (new Set(mappings.map(item => item.sourceFileName)).size !== mappings.length || new Set(mappings.map(item => item.logicalOperationId)).size !== mappings.length) fail('history-mapping-invalid');
  const inventory = await readNativeHistoryInventory(sourceOptions);
  checkAuthority();
  if (mappings.length !== inventory.histories.length || mappings.some(mapping => !inventory.histories.some(item => item.sourceFile.name === mapping.sourceFileName))) fail('history-mapping-incomplete');
  const selected = inventory.histories.map(prepared => {
    const mapping = mappings.find(item => item.sourceFileName === prepared.sourceFile.name);
    const intent = { schemaVersion: 2, sourceKind: prepared.sourceKind, sourceInventorySha256: prepared.sourceInventorySha256,
      originalAgentId: prepared.originalAgentId, originalSessionId: prepared.originalSessionId, sourceFile: prepared.sourceFile,
      sourceDigest: prepared.sourceDigest, expectedCount: prepared.expectedCount,
      agentId: mapping.agentId, topicId: mapping.topicId, expectedTopicRevision: mapping.expectedTopicRevision };
    return { mapping, prepared, intent };
  });
  return freeze({ selected, sourceInventorySha256: inventory.sourceInventorySha256, counts: inventory.counts });
}

export async function importNativePreservation(options) {
  options = { ...options };
  if (!['execute', 'resume', 'verify'].includes(options.mode)) fail('history-mode-invalid');
  const admitted = await prepareNativePreservation(options);
  const histories = await importPreparedHistories(options, admitted);
  return freeze({ sourceInventorySha256: admitted.sourceInventorySha256, histories,
    accounting: { sourceFiles: admitted.counts.files, sourceHeaders: admitted.counts.headers,
      sourceMessages: admitted.counts.messages, sourceOtherRecords: admitted.counts.otherRecords, sourceEntries: admitted.counts.entries,
      verifiedHistories: histories.length, verifiedEntries: histories.reduce((total, history) => total + history.verifiedCount, 0) } });
}

export async function importMessengerPreservation(options) {
  const { mode, logicalOperationId, agentId, assertCurrent } = options;
  if (!['preflight', 'execute', 'resume', 'verify'].includes(mode)) fail('history-mode-invalid');
  if (!isCanonicalUuid(logicalOperationId) || typeof agentId !== 'string' || !/^[a-z0-9_-]{1,64}$/u.test(agentId)) fail('history-mapping-invalid');
  function check() {
    if (typeof assertCurrent !== 'function' || assertCurrent()?.then) fail('history-authority-unavailable');
  }
  check();
  const collection = await openMessengerHistoryCollection(options.sourceOptions);
  if (collection.archive) {
    const assertArchive = () => { check(); collection.assertCurrent(); };
    const archiveIntent = { logicalOperationId, agentId, manifestSha256: options.sourceOptions.expectedManifestSha256,
      scopeSha256: createHash('sha256').update(JSON.stringify(options.sourceOptions.root)).digest('hex') };
    if (mode === 'execute') options.metadata.admitMessengerArchive(archiveIntent, assertArchive);
    else if (!options.metadata.inspectMessengerArchive(archiveIntent, assertArchive) && mode !== 'preflight') fail('history-reservation-missing');
  }
  const archiveReport = { totalThreads: collection.manifests.length, verifiedThreads: 0, expectedCount: 0, verifiedCount: 0 };
  const prior = new Map(options.metadata.listImportedHistories().map(receipt => [receipt.logicalOperationId, receipt.phase]));
  for (const sha256 of collection.manifests) {
    const { source, assertCurrent: assertSource } = await collection.open(sha256);
    const assertAdmitted = () => { check(); collection.assertCurrent(); assertSource(); };
    assertAdmitted();
    const { sourceKind, sourceManifestSha256, sourceSnapshotSha256, sourceThreadId, sourceDigest, expectedCount, sourceMessageCount } = source;
    const intent = { schemaVersion: collection.archive ? 4 : 3, sourceKind, sourceManifestSha256, sourceSnapshotSha256,
      sourceThreadId, sourceDigest, expectedCount, agentId, topicId: null, expectedTopicRevision: null,
      ...(collection.archive ? { sourceMessageCount } : {}) };
    const operationId = collection.archive ? messengerThreadOperation(logicalOperationId, sha256) : logicalOperationId;
    archiveReport.expectedCount += sourceMessageCount ?? expectedCount;
    if (mode === 'preflight') {
      const status = options.metadata.inspectImportedHistory({ logicalOperationId: operationId, intent }, assertAdmitted);
      if (!collection.archive) return { expectedCount, phase: status.receipt?.phase ?? 'unreserved' };
      if (status.receipt?.phase === 'verified') {
        archiveReport.verifiedThreads++;
        archiveReport.verifiedCount += sourceMessageCount;
      }
      continue;
    }
    const selection = { mapping: { logicalOperationId: operationId }, intent, prepared: source };
    // Archive resume also visits untouched children of the same explicit pinned
    // plan. A child's dispatched-but-unproven creation still fails closed.
    const childMode = collection.archive && mode === 'resume' && !prior.has(operationId) ? 'execute' : mode;
    const [receipt] = await importPreparedHistories({ ...options, mode: childMode, assertCurrent: assertAdmitted }, { selected: [selection] });
    if (!collection.archive) return { historyId: receipt.historyId, expectedCount, verifiedCount: receipt.verifiedCount, phase: receipt.phase };
    archiveReport.verifiedThreads++;
    archiveReport.verifiedCount += sourceMessageCount;
  }
  check();
  collection.assertCurrent();
  return { ...archiveReport, phase: mode === 'preflight' ? 'preflight' : 'verified' };
}

function messengerThreadOperation(parentId, manifestSha256) {
  const bytes = createHash('sha256').update(JSON.stringify(['messenger-archive-thread', parentId, manifestSha256])).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 80;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString('hex');
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
}

async function importPreparedHistories(options, admitted) {
  const { metadata, mode, assertCurrent } = options;
  if (!['execute', 'resume', 'verify'].includes(mode)) fail('history-mode-invalid');
  const checkAuthority = () => {
    if (typeof assertCurrent !== 'function' || assertCurrent()?.then) fail('history-authority-unavailable');
  };
  const histories = [];
  for (const item of admitted.selected) {
    checkAuthority();
    let reservation;
    if (mode === 'execute') {
      reservation = metadata.reserveImportedHistory({ logicalOperationId: item.mapping.logicalOperationId, intent: item.intent }, checkAuthority);
    } else {
      reservation = metadata.listImportedHistories().find(row => row.logicalOperationId === item.mapping.logicalOperationId);
      if (!reservation) fail('history-reservation-missing');
      if (!isDeepStrictEqual(reservation.intent, item.intent)) fail('intent-mismatch');
      if (mode === 'verify' && reservation.phase !== 'verified') fail('history-incomplete');
    }
    histories.push(await runPreservedHistoryImport({ ...options, metadata, historyId: reservation.historyId, prepared: item.prepared,
      allowCreate: mode !== 'verify' && reservation.phase === 'reserved', assertCurrent: checkAuthority }));
  }
  checkAuthority();
  return histories;
}
