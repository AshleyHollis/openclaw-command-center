import { requireCapability } from '../sources/capabilities.mjs';
import { sourceError } from '../sources/errors.mjs';
import { effectiveSourceLocator } from '../sources/reference.mjs';
import { queryCurrentRows } from './projection-store.mjs';
import { validateSearchRequest } from './query.mjs';
import { formatSearchResults } from './service.mjs';
import { readConversationSourceSnapshot, readNoteSourceSnapshot } from './source-snapshot.mjs';

const MAX_TEXT_BYTES = 32 * 1024 * 1024;
const MAX_ROWS = 100_000;
const PAGE_BYTES = 4 * 1024 * 1024;
const PAGE_MESSAGES = 1000;
const MAX_EVENT_BYTES = 64 * 1024 * 1024;
const MAX_TRANSCRIPT_BYTES = 512 * 1024 * 1024;
const incomplete = () => { throw sourceError('source-incomplete', 'The current Topic could not be searched completely.'); };

export function topicSearchAvailable({ notes, sessions, transcriptReader } = {}) {
  if (notes !== true || sessions !== true || typeof transcriptReader !== 'function') return false;
  try {
    queryCurrentRows('note', [], { ftsQuery: '"probe"', limit: 1 });
    return true;
  } catch { return false; }
}

// Admission runs before the Note owner opens each file, once per browse pass.
function fileAdmission() {
  let files = 0, bytes = 0;
  return size => {
    bytes += size;
    if (++files > 4096 || bytes > MAX_TEXT_BYTES) incomplete();
    return true;
  };
}

function visibleMessage(entry, topicId) {
  const { message, entryId, role } = entry;
  if (!message || !entryId || typeof entryId !== 'string' || message.role !== role) incomplete();
  if (role !== 'user' && role !== 'assistant') return null;
  if (message.hidden || message.display === false || message.__openclaw?.visibility?.display === false ||
      message.__openclaw?.toolOutput || message.__openclaw?.pluginSteering) return null;
  if (message.provenance?.kind && message.provenance.kind !== 'external_user') return null;
  const origin = message.originatingTopicId ?? message.__openclaw?.originatingTopicId ?? message.metadata?.originatingTopicId;
  if (origin && origin !== topicId) return null;
  const content = typeof message.content === 'string' ? message.content : Array.isArray(message.content)
    ? message.content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : '';
  if (!content.trim() || (role === 'assistant' && content.trim() === 'NO_REPLY')) return null;
  const legacy = message.__openclaw?.legacyDiscordV1;
  return { role, content, timestamp: message.timestamp ?? entry.createdAt, id: entryId,
    ...(legacy?.immutable === true ? { __openclaw: { legacyDiscordV1: { immutable: true, sourceMessageId: legacy.sourceMessageId } } } : {}) };
}

async function linkedSessions(sessions, metadata, topicId) {
  const listing = await sessions.list({ status: 'all' }, { diagnose: true });
  if (listing.topicId !== topicId || !Array.isArray(listing.conversations)) incomplete();
  return listing.conversations.map(row => {
    const reference = metadata.getSourceReference(row.referenceId);
    if (reference?.topicId !== topicId || reference.sourceKind !== 'session' || reference.sourceSystem !== 'openclaw' ||
        (row.availability && !['native-archived', 'replaced-unavailable'].includes(row.availability))) {
      throw sourceError('source-recovery', 'The exact linked Conversation is unavailable.');
    }
    return { ...row, sessionKey: effectiveSourceLocator(metadata, reference) };
  });
}

// The host can cache an empty activity recap before the first transcript
// generation exists. Only that exact empty state is neutral evidence.
function hasEmptyActivitySummary({ activitySummary: summary, sessionId, lifecycleRevision }) {
  return summary.version === 1 && summary.formatRevision === 3 &&
    summary.sessionId === sessionId && summary.lifecycleRevision === lifecycleRevision &&
    (lifecycleRevision === undefined || typeof lifecycleRevision === 'string') &&
    Number.isSafeInteger(summary.updatedAt) && summary.updatedAt >= 0 &&
    summary.generation === null && summary.maxSeq === null && summary.leafEntryId === null &&
    summary.coveredMessages === 0 && summary.totalMessages === 0 && summary.text === '' && summary.omittedContent === false;
}

// A new, linked Conversation can have no transcript generation yet. Never
// confuse a missing catalog entry or a lost populated history with that case.
async function confirmUninitialized(link, target, sessions, metadata, emptyTranscriptReader, assertActive) {
  const { exact } = await sessions.resolveStableState(link.referenceId, { selectExactKey: true });
  assertActive();
  const row = exact.row;
  if (exact.sessionId !== target.sessionId || exact.sessionKey !== target.sessionKey ||
      row.messageCount > 0 || row.inputTokens > 0 || row.outputTokens > 0 || row.totalTokens > 0 || row.systemSent ||
      (row.activitySummary != null && !hasEmptyActivitySummary(row)) || row.lastRunError || row.observerDigest || row.abortedLastRun ||
      metadata.listMigrationChannels?.().some(channel => channel.sessionReferenceId === link.referenceId &&
        (channel.importedCount > 0 || channel.expectedCount > 0))) incomplete();
  if (typeof emptyTranscriptReader !== 'function') incomplete();
  const visible = await emptyTranscriptReader(target);
  assertActive();
  if (!Array.isArray(visible) || visible.length !== 0) incomplete();
}

function transcriptSnapshot({ topicId, catalog, sessions, metadata, transcriptReader, emptyTranscriptReader, assertActive }) {
  const links = new Map(catalog.map(row => [row.referenceId, row]));
  const checks = [];
  let entries = 0, bytes = 0, serializedBytes = 0;
  const readPage = async params => {
    assertActive();
    const page = await transcriptReader(params);
    assertActive();
    if ((page?.sessionId !== undefined && page.sessionId !== params.sessionId) ||
        (page?.sessionKey !== undefined && page.sessionKey !== params.sessionKey)) incomplete();
    if (page?.kind === 'missing') return page;
    if (page?.kind !== 'page' || typeof page.generation !== 'string' || !page.generation ||
        !(page.activeLeafEntryId === null || typeof page.activeLeafEntryId === 'string' && page.activeLeafEntryId) ||
        !Array.isArray(page.entries) || page.entries.length > params.maxMessages || typeof page.hasMore !== 'boolean' ||
        !Number.isSafeInteger(page.totalMessages) || page.totalMessages < 0 ||
        !Number.isSafeInteger(page.serializedBytes) || page.serializedBytes < 0 || page.serializedBytes > params.maxBytes) incomplete();
    return page;
  };
  const identity = page => JSON.stringify([page.kind, page.generation, page.activeLeafEntryId, page.totalMessages]);
  return {
    async currentHistory(referenceId, sessionKey, sessionId) {
      const link = links.get(referenceId);
      if (!link || link.sessionKey !== sessionKey || link.sessionId !== sessionId) incomplete();
      links.delete(referenceId);
      if (link.availability === 'replaced-unavailable') return { replaced: true };
      const target = { agentId: 'main', sessionKey, sessionId };
      const messages = [], seen = new Set();
      let cursor, snapshot, maxBytes = PAGE_BYTES;
      for (;;) {
        const page = await readPage({ ...target, maxMessages: PAGE_MESSAGES, maxBytes, ...(cursor ? { cursor } : {}) });
        snapshot ??= identity(page);
        if (snapshot !== identity(page)) incomplete();
        if (page.kind === 'missing') {
          await confirmUninitialized(link, target, sessions, metadata, emptyTranscriptReader, assertActive);
          break;
        }
        serializedBytes += page.serializedBytes;
        if (entries + page.totalMessages - seen.size > MAX_ROWS || serializedBytes > MAX_TRANSCRIPT_BYTES) incomplete();
        // The native cursor stays put when a single stored event exceeds the
        // page budget. Admit it once, within the SDK's hard limit.
        if (!page.entries.length && page.hasMore && Number.isSafeInteger(page.requiredBytes) &&
            page.requiredBytes > maxBytes && page.requiredBytes <= MAX_EVENT_BYTES && maxBytes === PAGE_BYTES) {
          maxBytes = page.requiredBytes;
          continue;
        }
        maxBytes = PAGE_BYTES;
        for (const entry of page.entries) {
          if (!entry || seen.has(entry.entryId)) incomplete();
          seen.add(entry.entryId);
          entries++;
          const message = visibleMessage(entry, topicId);
          if (!message) continue;
          bytes += Buffer.byteLength(message.content);
          if (bytes > MAX_TEXT_BYTES) incomplete();
          messages.push(message);
        }
        if (!page.hasMore) {
          if (seen.size !== page.totalMessages) incomplete();
          break;
        }
        if (!page.entries.length || seen.size >= page.totalMessages || !page.cursor || typeof page.cursor !== 'string' || page.cursor === cursor) incomplete();
        cursor = page.cursor;
      }
      checks.push({ target, snapshot, link });
      return { messages, displayName: link.displayName };
    },
    async verify() {
      if (links.size) incomplete();
      for (const { target, snapshot, link } of checks) {
        const latest = await readPage({ ...target, maxMessages: 1, maxBytes: 1 });
        if (identity(latest) !== snapshot) incomplete();
        if (latest.kind === 'missing') await confirmUninitialized(link, target, sessions, metadata, emptyTranscriptReader, assertActive);
      }
    }
  };
}

export function createCurrentTopicSearchProvider({ metadata, transcriptReader, emptyTranscriptReader, getSources, assertActive = () => {} }) {
  return Object.freeze({
    async query(input, { assertCurrent } = {}) {
      const request = validateSearchRequest(input);
      const { topicId, query } = request;
      const sources = getSources();
      const active = () => {
        if (assertActive()?.then || assertCurrent?.()?.then) throw sourceError('unauthenticated', 'Synchronous Topic Search authority is required.');
        if (!sources || sources.closed || sources !== getSources()) throw sourceError('capability-unavailable', 'Topic Search is unavailable.');
      };
      active();
      for (const name of ['notes', 'sessions', 'search']) requireCapability(sources.capabilities, name);
      const scope = () => sources.requireTopicService({ topicId }, { requiredSourceKinds: ['note_folder', 'session'] });
      const { notes, sessions } = scope();
      if (!sessions || !notes || typeof transcriptReader !== 'function') throw sourceError('capability-unavailable', 'Topic Search requires current Notes and Conversations.');
      const catalog = await linkedSessions(sessions, metadata, topicId);
      active();
      const snapshot = transcriptSnapshot({ topicId, catalog, sessions, metadata, transcriptReader, emptyTranscriptReader, assertActive: active });
      const conversations = await readConversationSourceSnapshot({ topicId, metadata, currentHistory: snapshot.currentHistory });
      active();
      const conversationResults = queryCurrentRows('conversation', conversations.conversations, request);
      let sections = 0;
      const folder = await readNoteSourceSnapshot({ topicId, metadata, noteAdapter: notes, query, observe: false,
        fileAdmission() { active(); return fileAdmission(); },
        admitSection() { if (++sections > MAX_ROWS) incomplete(); } });
      active();
      const noteResults = queryCurrentRows('note', folder.notes, request);
      const leases = new Map();
      try {
        for (const row of noteResults) {
          if (leases.has(row.path)) continue;
          leases.set(row.path, await sources.prepareNotesRecall({ schemaVersion: 1, topicId, path: row.path,
            observedRevision: row.revision, maxBytes: MAX_TEXT_BYTES }));
          active();
        }
        await snapshot.verify();
        active();
        if (JSON.stringify(await linkedSessions(sessions, metadata, topicId)) !== JSON.stringify(catalog)) incomplete();
        active();
        scope();
        // Observe only the returned navigation targets. Unchanged hits and
        // non-matching files never write to the source catalog.
        const changed = [];
        for (const [path, lease] of leases) {
          lease.assertCurrent();
          const reference = lease.note.sourceReference;
          const root = effectiveSourceLocator(metadata, folder.noteFolder);
          const locator = root.replace(/\/+$/u, '') + '/' + path;
          const bindings = metadata.listTopicFileBindings(topicId, locator);
          if (reference.topicId !== topicId || reference.sourceSystem !== 'obsidian' || reference.sourceKind !== 'note' ||
              effectiveSourceLocator(metadata, reference) !== locator || bindings.length > 1 ||
              (bindings.length && bindings[0].reference.referenceId !== reference.referenceId)) incomplete();
          if (bindings[0]?.reference.observedRevision !== reference.observedRevision) changed.push(reference);
        }
        active();
        if (changed.length) metadata.observeSourceReferences(changed);
        for (const row of noteResults) row.sourceReference = metadata.getSourceReference(leases.get(row.path).note.sourceReference.referenceId);
        active();
        return formatSearchResults(metadata, request, noteResults, conversationResults);
      } finally { for (const lease of leases.values()) lease.close(); }
    }
  });
}
