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

function transcriptSnapshot(topicId, catalog, transcriptReader, assertActive) {
  const links = new Map(catalog.map(row => [row.referenceId, row]));
  const checks = [];
  let entries = 0, bytes = 0;
  const readPage = async params => {
    assertActive();
    const page = await transcriptReader(params);
    assertActive();
    if (page?.kind === 'missing') return page;
    if (page?.kind !== 'page' || typeof page.generation !== 'string' || !page.generation ||
        !(page.activeLeafEntryId === null || typeof page.activeLeafEntryId === 'string' && page.activeLeafEntryId) ||
        !Array.isArray(page.entries) || page.entries.length > params.maxMessages || typeof page.hasMore !== 'boolean' ||
        !Number.isSafeInteger(page.totalMessages) || page.totalMessages < 0 ||
        !Number.isSafeInteger(page.serializedBytes) || page.serializedBytes < 0 || page.serializedBytes > params.maxBytes ||
        (page.sessionId !== undefined && page.sessionId !== params.sessionId) ||
        (page.sessionKey !== undefined && page.sessionKey !== params.sessionKey)) incomplete();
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
      let cursor, snapshot;
      for (;;) {
        const page = await readPage({ ...target, maxMessages: PAGE_MESSAGES, maxBytes: PAGE_BYTES, ...(cursor ? { cursor } : {}) });
        snapshot ??= identity(page);
        if (snapshot !== identity(page)) incomplete();
        if (page.kind === 'missing') {
          if (link.messageCount !== 0) incomplete();
          break;
        }
        if (entries + page.totalMessages - seen.size > MAX_ROWS) incomplete();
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
      checks.push({ target, snapshot });
      return { messages, displayName: link.displayName };
    },
    async verify() {
      if (links.size) incomplete();
      for (const { target, snapshot } of checks) {
        const latest = await readPage({ ...target, maxMessages: 1, maxBytes: 1 });
        if (identity(latest) !== snapshot) incomplete();
      }
    }
  };
}

export function createCurrentTopicSearchProvider({ metadata, transcriptReader, getSources, assertActive = () => {} }) {
  return Object.freeze({
    async query(input) {
      const request = validateSearchRequest(input);
      const { topicId, query } = request;
      const sources = getSources();
      const active = () => {
        assertActive();
        if (!sources || sources.closed || sources !== getSources()) throw sourceError('capability-unavailable', 'Topic Search is unavailable.');
      };
      active();
      for (const name of ['notes', 'sessions', 'search']) requireCapability(sources.capabilities, name);
      const scope = () => sources.requireTopicService({ topicId }, { requiredSourceKinds: ['note_folder', 'session'] });
      const { notes, sessions } = scope();
      if (!sessions || !notes || typeof transcriptReader !== 'function') throw sourceError('capability-unavailable', 'Topic Search requires current Notes and Conversations.');
      const catalog = await linkedSessions(sessions, metadata, topicId);
      const snapshot = transcriptSnapshot(topicId, catalog, transcriptReader, active);
      const conversations = await readConversationSourceSnapshot({ topicId, metadata, currentHistory: snapshot.currentHistory });
      const conversationResults = queryCurrentRows('conversation', conversations.conversations, request);
      let sections = 0;
      const folder = await readNoteSourceSnapshot({ topicId, metadata, noteAdapter: notes, query, observe: false, fileAdmission,
        admitSection() { if (++sections > MAX_ROWS) incomplete(); } });
      const noteResults = queryCurrentRows('note', folder.notes, request);
      const leases = new Map();
      try {
        for (const row of noteResults) {
          if (leases.has(row.path)) continue;
          leases.set(row.path, await sources.prepareNotesRecall({ schemaVersion: 1, topicId, path: row.path,
            observedRevision: row.revision, maxBytes: MAX_TEXT_BYTES }));
        }
        await snapshot.verify();
        if (JSON.stringify(await linkedSessions(sessions, metadata, topicId)) !== JSON.stringify(catalog)) incomplete();
        active();
        scope();
        // Observe only the returned navigation targets. Unchanged hits and
        // non-matching files never write to the source catalog.
        const changed = [];
        for (const lease of leases.values()) {
          lease.assertCurrent();
          const reference = lease.note.sourceReference;
          if (metadata.getSourceReference(reference.referenceId)?.observedRevision !== reference.observedRevision) changed.push(reference);
        }
        if (changed.length) metadata.observeSourceReferences(changed);
        for (const row of noteResults) row.sourceReference = leases.get(row.path).note.sourceReference;
        return formatSearchResults(metadata, request, noteResults, conversationResults);
      } finally { for (const lease of leases.values()) lease.close(); }
    }
  });
}
