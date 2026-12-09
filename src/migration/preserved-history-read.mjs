import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readDiscordPreservationInventory } from './preservation-inventory.mjs';
import { preparePreservedHistoryMessages } from './preserved-history-transcript.mjs';
import { readVerifiedPreservedHistory } from './preserved-history-import.mjs';
import { MESSENGER_HISTORY_KIND } from './messenger-history-source.mjs';
import { openMessengerHistoryCollection } from './messenger-history-collection.mjs';
import { readNativeHistoryInventory } from './native-history-source.mjs';

const fail = code => { throw Object.assign(new Error(code), { code }); };
const id = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isMessenger = intent => intent.schemaVersion === 3 || intent.schemaVersion === 4;
const messageCount = receipt => receipt.intent.sourceMessageCount ?? receipt.verifiedCount;
const messengerMessageId = value => typeof value === 'string' && /^cc-messenger-history-[a-f0-9]{64}$/u.test(value);
const messengerRevision = (receipt, messageId) => hash(['messenger-original-v1', receipt.historyId,
  receipt.intent.sourceManifestSha256, receipt.intent.sourceDigest, messageId]);
const authority = check => { if (typeof check !== 'function' || check()?.then) fail('history-authority-unavailable'); };
function request(input, keys) {
  if (!input || input.schemaVersion !== 1 || Object.keys(input).some(key => !['schemaVersion', ...keys].includes(key))) fail('history-request-invalid');
}
function offsetOf(value = 0) {
  if (!Number.isSafeInteger(value) || value < 0) fail('history-request-invalid');
  return value;
}

// Activation-scoped, authenticated source snapshot. Client selectors never
// supply source paths, URLs, native Session keys or ownership/provenance facts.
export async function createPreservedHistoryReader(options) {
  const { metadata, sessionStore, transcripts, storePath, config, env } = options;
  const sourceOptions = structuredClone(options.sourceOptions);
  const nativeSourceOptions = structuredClone(options.nativeSourceOptions);
  const messengerSourceOptions = structuredClone(options.messengerSourceOptions);
  if (!sourceOptions && !nativeSourceOptions && !messengerSourceOptions) fail('history-source-conflict');
  let messengerCollection;
  if (messengerSourceOptions) {
    try { messengerCollection = await openMessengerHistoryCollection(messengerSourceOptions); }
    catch (error) {
      if (!error?.code?.startsWith('messenger-history-')) throw error;
    }
  }
  const inventory = sourceOptions ? await readDiscordPreservationInventory(sourceOptions) : null;
  const nativeInventory = nativeSourceOptions ? await readNativeHistoryInventory(nativeSourceOptions) : null;
  const nativePrepared = new Map(nativeInventory?.histories.map(item => [item.sourceFile.name, item]) ?? []);
  const prepared = new Map((inventory?.channels ?? []).map(channel => [channel.channel.id,
    preparePreservedHistoryMessages({ sourceManifestSha256: inventory.bundle.manifestSha256, channel, attachments: inventory.attachments })]));
  const messengerManifests = new Set(messengerCollection?.manifests);
  const messengerSummaries = new Map();
  let currentThread;
  async function selected(historyId, catalogOnly = false) {
    if (!id(historyId)) fail('history-request-invalid');
    const receipt = metadata.getImportedHistory(historyId);
    if (!receipt || receipt.phase !== 'verified') fail('history-incomplete');
    if (isMessenger(receipt.intent)) {
      const { sourceManifestSha256 } = receipt.intent;
      if (!messengerManifests.has(sourceManifestSha256) || messengerCollection.archive !== (receipt.intent.schemaVersion === 4)) fail('history-source-conflict');
      messengerCollection.assertCurrent();
      let messenger = catalogOnly ? messengerSummaries.get(sourceManifestSha256)
        : currentThread?.sha256 === sourceManifestSha256 ? currentThread.owner : null;
      if (!messenger) {
        messenger = await messengerCollection.open(sourceManifestSha256, { catalogOnly });
        if (catalogOnly) messengerSummaries.set(sourceManifestSha256, messenger);
        else currentThread = { sha256: sourceManifestSha256, owner: messenger };
      }
      const { source } = messenger;
      if (!source || receipt.intent.sourceManifestSha256 !== source.sourceManifestSha256
        || receipt.intent.sourceThreadId !== source.sourceThreadId || receipt.intent.sourceSnapshotSha256 !== source.sourceSnapshotSha256
        || receipt.intent.sourceDigest !== source.sourceDigest
        || receipt.intent.expectedCount !== source.expectedCount || receipt.intent.sourceMessageCount !== source.sourceMessageCount) fail('history-source-conflict');
      messenger.assertCurrent();
      return { receipt, source, messenger };
    }
    if (receipt.intent.schemaVersion === 2) {
      const source = nativePrepared.get(receipt.intent.sourceFile.name);
      if (!source || receipt.intent.sourceInventorySha256 !== nativeInventory.sourceInventorySha256
          || receipt.intent.originalAgentId !== source.originalAgentId || receipt.intent.originalSessionId !== source.originalSessionId
          || !isDeepStrictEqual(receipt.intent.sourceFile, source.sourceFile) || receipt.intent.sourceDigest !== source.sourceDigest
          || receipt.intent.expectedCount !== source.expectedCount) fail('history-source-conflict');
      return { receipt, source };
    }
    const source = prepared.get(receipt.intent.sourceChannelId);
    if (!source || receipt.intent.sourceManifestSha256 !== inventory?.bundle.manifestSha256 || receipt.intent.trustedPublicKeySha256 !== inventory.bundle.publicKeySha256 || receipt.intent.sourceDigest !== source.sourceDigest || receipt.intent.expectedCount !== source.expectedCount) fail('history-source-conflict');
    return { receipt, source };
  }
  function assertOwner(receipt, check, messenger) {
    authority(check);
    if (messenger) {
      messengerCollection.assertCurrent();
      messenger.assertCurrent();
    }
    if (!isDeepStrictEqual(metadata.getImportedHistory(receipt.historyId), receipt)) fail('history-source-conflict');
    const current = sessionStore.getSessionEntry({ ...receipt.target, ...(storePath ? { storePath } : {}), ...(env ? { env } : {}), readConsistency: 'latest' });
    if (current?.sessionId !== receipt.target.sessionId || current.lifecycleRevision !== receipt.logicalOperationId || current.sendPolicy !== 'deny') fail('history-destination-rebound');
    return current;
  }
  async function verified(selection, check, readPage) {
    authority(check);
    const { receipt, source, messenger } = selection;
    const archiveThread = receipt.intent.schemaVersion === 4;
    const result = await readVerifiedPreservedHistory({ metadata, historyId: receipt.historyId, prepared: source, sessionStore, transcripts, storePath, config, env,
      readPage: archiveThread ? { offset: 0, limit: 1 } : readPage, assertCurrent: () => assertOwner(receipt, check, messenger) });
    assertOwner(receipt, check, messenger);
    if (!messenger) return result.entries;
    const ids = archiveThread ? messenger.originalIds(readPage.offset, readPage.limit) : result.entries.map(entry => entry.entryId);
    const entries = ids.map(entryId => ({
      entryId, message: transcripts.redactSessionTranscriptMessage(messenger.original(entryId), config)
    }));
    if (!archiveThread) await messenger.prepareMedia(entries.flatMap(entry => entry.message.__openclaw.importedMessengerHistoryV1.attachmentReferences));
    assertOwner(receipt, check, messenger);
    return entries;
  }
  function descriptor({ receipt, source, messenger }, check) {
    // A display label is presentation only. Read it from the exact verified,
    // read-only destination; never use it to infer identity or Topic ownership.
    const entry = assertOwner(receipt, check, messenger);
    const label = typeof entry.label === 'string' ? entry.label.trim() : '';
    const named = label && label !== 'Imported History' && label.length <= 1000 && !/[\u0000-\u001f]/u.test(label);
    const timestamp = source.source?.header?.timestamp;
    const date = typeof timestamp === 'string' && Number.isFinite(Date.parse(timestamp)) ? new Date(timestamp).toISOString() : null;
    const nativeTitle = named ? label : `Preserved conversation${date ? ` — ${date}` : ''}`;
    return { historyId: receipt.historyId, topicId: receipt.intent.topicId,
      title: source.sourceKind === MESSENGER_HISTORY_KIND ? source.title
        : source.sourceKind === 'native-jsonl-history-v1' ? nativeTitle : source.sourceChannel.name ?? 'Imported History',
      totalMessages: messageCount(receipt), readOnly: true };
  }
  const attachmentId = (historyId, messageId, originalId) => hash(['history-attachment-v1', historyId, messageId, originalId]);
  function filesFor(historyId, entry, messenger) {
    const original = entry.message.__openclaw.importedMessengerHistoryV1;
    if (original) return original.attachmentReferences.flatMap(uri => {
      const verified = messenger.source.sourceMessageCount === undefined;
      const file = messenger.describeMedia(uri, { verified });
      if (!file) return [];
      return [{ file, descriptor: { attachmentId: attachmentId(historyId, entry.entryId, uri), filename: file.path.split('/').at(-1),
        totalBytes: file.bytes, revision: file.sha256, declaredBytes: file.bytes,
        preservationStatus: verified ? 'verified-export-copy' : 'export-copy-pending-verification' } }];
    });
    if (entry.message.__openclaw.importedNativeHistoryV1) return [];
    const provenance = entry.message.__openclaw.importedHistoryV1;
    return provenance.attachments.map(file => ({ file,
      descriptor: { attachmentId: attachmentId(historyId, entry.entryId, file.id),
        filename: provenance.rawMessage.attachments.find(original => original.id === file.id)?.filename ?? 'attachment',
        totalBytes: file.bytes, revision: file.sha256, declaredBytes: file.declaredBytes,
        preservationStatus: file.preservationDisposition ? 'declared-representation-unverified' : 'declared-size-matched' } }));
  }
  return Object.freeze({
    async prepareMessengerMessages(input, check) {
      request(input, ['historyId', 'messageIds']);
      if (!Array.isArray(input.messageIds) || !input.messageIds.length || input.messageIds.length > 48
        || !input.messageIds.every(messengerMessageId) || new Set(input.messageIds).size !== input.messageIds.length) fail('history-request-invalid');
      authority(check);
      const { receipt, source, messenger } = await selected(input.historyId);
      if (!messenger) fail('history-source-conflict');
      const assertCurrent = () => assertOwner(receipt, check, messenger);
      // Follow the original reader's receipt and native custody verification.
      // Archive threads prove the single native anchor before opening export rows.
      await readVerifiedPreservedHistory({ metadata, historyId: receipt.historyId, prepared: source, sessionStore,
        transcripts, storePath, config, env, assertCurrent,
        readPage: { offset: 0, limit: 1 } });
      const messages = input.messageIds.flatMap(messageId => {
        const position = messenger.originalPosition(messageId);
        if (position < 0) return [];
        const original = transcripts.redactSessionTranscriptMessage(messenger.original(messageId), config);
        const author = original.__openclaw.senderName;
        if (typeof author !== 'string' || !author.trim() || author === 'Sender unavailable') return [];
        return [{ messageId, messageRevision: messengerRevision(receipt, messageId), position, author,
          timestamp: new Date(original.timestamp).toISOString(), text: original.content }];
      });
      assertCurrent();
      return { messages, assertCurrent };
    },
    async list(input, check) {
      request(input, ['topicId']); authority(check);
      if (input.topicId !== undefined && (typeof input.topicId !== 'string' || !input.topicId.trim())) fail('history-request-invalid');
      const admitted = [];
      for (const row of metadata.listImportedHistories()) {
        const matchesSource = isMessenger(row.intent)
          ? messengerManifests.has(row.intent.sourceManifestSha256)
          : row.intent.schemaVersion === 2
          ? nativeInventory && row.intent.sourceInventorySha256 === nativeInventory.sourceInventorySha256
          : inventory && row.intent.sourceManifestSha256 === inventory.bundle.manifestSha256;
        if (row.phase !== 'verified' || !matchesSource || (input.topicId !== undefined && row.intent.topicId !== input.topicId)) continue;
        try {
          admitted.push(await selected(row.historyId, true));
        } catch (error) {
          if (!isMessenger(row.intent) || !error?.code?.startsWith('messenger-history-source-')) throw error;
        }
      }
      authority(check);
      const histories = [];
      for (const selection of admitted) {
        try { histories.push(descriptor(selection, check)); }
        catch (error) {
          if (!selection.messenger || !error?.code?.startsWith('messenger-history-source-')) throw error;
        }
      }
      return { schemaVersion: 1, histories };
    },
    async read(input, check) {
      input = { ...input };
      request(input, ['historyId', 'offset', 'limit']);
      const offset = offsetOf(input.offset); const limit = input.limit ?? 50;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('history-request-invalid');
      authority(check);
      const selection = await selected(input.historyId);
      const { receipt, messenger } = selection;
      const total = messageCount(receipt);
      if (offset > total) fail('history-request-invalid');
      const entries = await verified(selection, check, { offset, limit });
      const messages = [];
      let bytes = 0;
      for (const entry of entries) {
        const provenance = entry.message.__openclaw.importedHistoryV1;
        const native = entry.message.__openclaw.importedNativeHistoryV1;
        const original = provenance?.rawMessage;
        const exported = entry.message.__openclaw.importedMessengerHistoryV1;
        const message = exported ? { messageId: entry.entryId, author: entry.message.__openclaw.senderName, bot: false,
          timestamp: new Date(entry.message.timestamp).toISOString(), text: entry.message.content,
          detailsJson: JSON.stringify({ ...exported, messageRevision: messengerRevision(receipt, entry.entryId),
            senderAssociationRevision: metadata.getMessengerSenderAssociation?.({ historyId: input.historyId, messageId: entry.entryId })?.revision ?? null,
            unavailableAttachments: exported.attachmentReferences.filter(uri => !messenger.describeMedia(uri,
              { verified: receipt.intent.schemaVersion === 3 })) }, null, 2),
          attachments: filesFor(input.historyId, entry, messenger).map(item => item.descriptor) }
          : native ? { messageId: entry.entryId, author: entry.message.__openclaw.senderName,
          bot: native.rawEntry.type === 'message' && native.rawEntry.message.role !== 'user',
          timestamp: native.rawEntry.timestamp, text: entry.message.content,
          detailsJson: JSON.stringify({ session: native.source.header, entry: native.rawEntry }, null, 2), attachments: [] }
          : { messageId: entry.entryId, author: entry.message.__openclaw.senderName, bot: original.author.bot === true,
          timestamp: original.timestamp, text: original.content, detailsJson: JSON.stringify({ message: original, reactions: provenance.reactions }, null, 2),
          attachments: filesFor(input.historyId, entry).map(item => item.descriptor) };
        const size = Buffer.byteLength(JSON.stringify(message));
        if (bytes + size > 524_288) { if (!messages.length) fail('history-message-too-large'); break; }
        messages.push(message); bytes += size;
      }
      const nextOffset = offset + messages.length;
      return { schemaVersion: 1, ...descriptor(selection, check), messages, offset,
        nextOffset: nextOffset < total ? nextOffset : null, hasMore: nextOffset < total };
    },
    async attachmentRead(input, check) {
      input = { ...input };
      request(input, ['historyId', 'messageId', 'attachmentId', 'offset', 'observedRevision']);
      const offset = offsetOf(input.offset);
      if (typeof input.messageId !== 'string' || !id(input.attachmentId)) fail('history-request-invalid');
      authority(check);
      const selection = await selected(input.historyId);
      const { receipt, source, messenger } = selection;
      const messageIndex = receipt.intent.schemaVersion === 4 ? messenger.originalPosition(input.messageId)
        : source.entries.findIndex(item => item.eventId === input.messageId);
      if (messageIndex < 0) fail('history-attachment-unavailable');
      const entries = await verified(selection, check, { offset: messageIndex, limit: 1 });
      const entry = entries[0]?.entryId === input.messageId ? entries[0] : null;
      const match = entry && filesFor(input.historyId, entry, messenger).find(item => item.descriptor.attachmentId === input.attachmentId);
      if (!match) fail('history-attachment-unavailable');
      const { file, descriptor: attachment } = match;
      if ((offset > 0 || input.observedRevision !== undefined) && input.observedRevision !== attachment.revision) fail('history-source-conflict');
      if (offset > attachment.totalBytes) fail('history-request-invalid');
      const messengerFile = messenger ? await messenger.readMedia(file.path, offset, 262_144) : null;
      const chunk = messenger ? messengerFile?.bytes : inventory.bundle.readFile(file.path).subarray(offset, offset + 262_144);
      if (!chunk) fail('history-attachment-unavailable');
      assertOwner(receipt, check, messenger);
      messengerFile?.assertCurrent();
      return { schemaVersion: 1, historyId: input.historyId, messageId: input.messageId, ...attachment,
        byteOffset: offset, contentBase64: chunk.toString('base64'), nextOffset: offset + chunk.length, complete: offset + chunk.length === attachment.totalBytes };
    }
  });
}
