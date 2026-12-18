import { linkedPdfs, originalUrl, recoverableRecallError } from './recall.mjs';
import { sourceError } from '../sources/errors.mjs';
import { effectiveSourceLocator } from '../sources/reference.mjs';
import { normalizeSearchQuery, parseLexicalQuery } from './query.mjs';

const MAX_EXCERPTS = 8;
const MAX_EXCERPT_CHARS = 320;
const MAX_EXCERPT_CHARACTERS = MAX_EXCERPTS * MAX_EXCERPT_CHARS;
const MAX_OUTPUT_BYTES = 12 * 1024;
const REDACTED_CREDENTIAL = '[REDACTED CREDENTIAL]';

function redactCredentialText(value) {
  return String(value ?? '')
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?-----END [^-\r\n]*PRIVATE KEY-----/giu, REDACTED_CREDENTIAL)
    .replace(/\b(authorization)\s*[:=]\s*[^\r\n]+/giu, (_match, label) => `${label}=${REDACTED_CREDENTIAL}`)
    .replace(/\b(set-cookie|cookie)\s*:\s*[^\r\n]+/giu, (_match, label) => `${label}: ${REDACTED_CREDENTIAL}`)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/giu, (_match, scheme) => `${scheme}${REDACTED_CREDENTIAL}@`)
    .replace(/\b((?:api|access|private)[\s_-]?(?:key|token)|password|passcode|passphrase|passwd|pwd|secret\s+phrase|credential)\b[\s\S]*/giu, (_match, label) => `${label} ${REDACTED_CREDENTIAL}`)
    .replace(/\b(secret|token|key)\b(?=[\s\S]*(?:\b(?:is|was|equals?|reads?)\b|[:=]))[\s\S]*/giu, (_match, label) => `${label} ${REDACTED_CREDENTIAL}`)
    .replace(/(["']?)([A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?key|token|password|passwd|pwd|secret|private[_-]?key|authorization|set[_-]?cookie|cookie)[A-Za-z0-9_.-]*)\1(\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/giu, (_match, quote, label, separator) => `${quote}${label}${quote}${separator}${REDACTED_CREDENTIAL}`)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=:-]{8,}/giu, (_match, scheme) => `${scheme} ${REDACTED_CREDENTIAL}`)
    .replace(/\b(?:gh[pousr]_|github_pat_|xox[baprs]-|npm_|glpat-|sk-|rk-|pk-)[A-Za-z0-9_-]{4,}\b/giu, REDACTED_CREDENTIAL)
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/gu, REDACTED_CREDENTIAL)
    .replace(/\bAIza[A-Za-z0-9_-]{20,}\b/gu, REDACTED_CREDENTIAL)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu, REDACTED_CREDENTIAL);
}

function currentBinding(metadata, sessionKey, sessionId) {
  if (typeof sessionKey !== 'string' || sessionKey.trim() === '') return null;
  const matches = (metadata?.listSourceReferences?.() ?? []).filter((reference) => reference.sourceSystem === 'openclaw' && reference.sourceKind === 'session' && effectiveSourceLocator(metadata, reference) === sessionKey);
  if (matches.length !== 1) return null;
  // The host may omit its optional instance ID, but a supplied ID must never
  // fall back to key-only ownership after /new or /reset.
  const reference = matches[0];
  const currentSessionId = metadata.getSessionState?.(reference.referenceId)?.sessionId;
  if (sessionId !== undefined && (typeof sessionId !== 'string' || sessionId.trim() === '' || currentSessionId !== sessionId)) return null;
  const topic = metadata.getTopic?.(reference.topicId);
  return topic ? { topic, referenceId: reference.referenceId, sessionId: currentSessionId } : null;
}

function identity(metadata, topic) {
  return Object.freeze({
    topicId: topic.topicId,
    displayLabel: bounded(redactCredentialText(metadata?.getPresentationPreferences?.(topic.topicId)?.displayLabel || topic.topicId), 256),
    paraCategory: topic.paraCategory
  });
}

function bounded(value, max) { return Array.from(String(value ?? '')).slice(0, max).join(''); }
function assertCredentialFreeIdentity(value) {
  if (typeof value === 'string') {
    if (redactCredentialText(value) !== value) throw sourceError('source-recovery', 'A Topic context source identity contains credential-shaped content.');
    return;
  }
  if (Array.isArray(value)) { for (const item of value) assertCredentialFreeIdentity(item); return; }
  if (value && typeof value === 'object') for (const item of Object.values(value)) assertCredentialFreeIdentity(item);
}
function compactReference(reference) {
  if (!reference || typeof reference !== 'object') return null;
  assertCredentialFreeIdentity(reference);
  return Object.freeze({ referenceId: reference.referenceId, topicId: reference.topicId, sourceSystem: reference.sourceSystem, sourceKind: reference.sourceKind });
}
function safeNavigation(navigation) {
  if (!navigation || typeof navigation !== 'object' || Array.isArray(navigation)) return navigation;
  const safe = {};
  for (const [field, value] of Object.entries(navigation)) {
    if (field === 'heading' && typeof value === 'string') safe[field] = redactCredentialText(value);
    else { assertCredentialFreeIdentity(value); safe[field] = value; }
  }
  return Object.freeze(safe);
}
function excerpt(item, group, topicIdentity, metadata) {
  const excerptText = redactCredentialText([item.contextBefore, item.snippet, item.contextAfter]
    .filter((value) => typeof value === 'string' && value)
    .join('\n\n'));
  let originatingTopic = topicIdentity;
  if (group === 'conversations' && typeof item.originatingTopicId === 'string' && item.originatingTopicId !== topicIdentity.topicId) {
    const authoritativeOrigin = metadata?.getTopic?.(item.originatingTopicId);
    if (!authoritativeOrigin) throw sourceError('source-recovery', 'Conversation excerpt has an unknown authoritative originating Topic.');
    originatingTopic = identity(metadata, authoritativeOrigin);
  }
  const common = {
    originatingTopic,
    sourceReference: compactReference(item.sourceReference),
    label: bounded(redactCredentialText(group === 'notes' ? item.heading ?? item.path : item.conversationName), 256),
    excerpt: bounded(excerptText || redactCredentialText(item.snippet), MAX_EXCERPT_CHARS),
    navigation: safeNavigation(item.navigation)
  };
  return group === 'notes' ? common : { ...common, provenance: item.provenance };
}

function byteLength(value) { return Buffer.byteLength(JSON.stringify(value)); }
function fitOutput(value) {
  while (byteLength(value) > MAX_OUTPUT_BYTES && (value.groups.notes.length || value.groups.conversations.length)) {
    const isNotes = value.groups.notes.length >= value.groups.conversations.length;
    const group = isNotes ? value.groups.notes : value.groups.conversations;
    group.pop();
    value.truncation[isNotes ? 'notes' : 'conversations'] = true;
  }
  if (byteLength(value) > MAX_OUTPUT_BYTES) throw sourceError('response-too-large', 'Topic context identity exceeds the 12 KiB output budget.');
  value.groups.notes = Object.freeze(value.groups.notes);
  value.groups.conversations = Object.freeze(value.groups.conversations);
  value.groups = Object.freeze(value.groups);
  value.truncation = Object.freeze(value.truncation);
  return Object.freeze(value);
}

function selectExcerpts(notes, conversations, limit) {
  const selectedNotes = [];
  const selectedConversations = [];
  let noteIndex = 0;
  let conversationIndex = 0;
  while (selectedNotes.length + selectedConversations.length < limit && (noteIndex < notes.length || conversationIndex < conversations.length)) {
    if (noteIndex < notes.length) selectedNotes.push(notes[noteIndex++]);
    if (selectedNotes.length + selectedConversations.length < limit && conversationIndex < conversations.length) selectedConversations.push(conversations[conversationIndex++]);
  }
  return { notes: selectedNotes, conversations: selectedConversations };
}

export function createTopicContextPolicy({ metadata, searchService } = {}) {
  async function retrieve({ query, sessionKey, sessionId, targetTopicId, crossTopicBasis, limit = MAX_EXCERPTS } = {}) {
    const binding = currentBinding(metadata, sessionKey, sessionId);
    if (!binding) throw sourceError('source-recovery', 'Trusted session context does not resolve exactly one current Topic.');
    const current = binding.topic;
    const normalizedQuery = normalizeSearchQuery(query);
    parseLexicalQuery(normalizedQuery);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EXCERPTS) throw sourceError('invalid-request', `limit must be an integer between 1 and ${MAX_EXCERPTS}.`);
    const targetId = targetTopicId ?? current.topicId;
    const crossTopic = targetId !== current.topicId;
    if (crossTopic) {
      if (!['explicit-reference', 'task-necessity'].includes(crossTopicBasis)) throw sourceError('cross-topic', 'Cross-Topic retrieval requires an allowed basis.');
    } else if (crossTopicBasis !== undefined) throw sourceError('invalid-request', 'crossTopicBasis is valid only for a different Topic.');
    const topic = metadata?.getTopic?.(targetId);
    if (!topic) throw sourceError('source-recovery', 'The requested Topic does not exist.');
    const currentTopicIdentity = identity(metadata, current);
    const retrievedTopic = identity(metadata, topic);
    const result = await searchService.query({ schemaVersion: 1, topicId: targetId, query: normalizedQuery, limit });
    const verified = currentBinding(metadata, sessionKey, sessionId);
    if (!verified || verified.referenceId !== binding.referenceId || verified.topic.topicId !== current.topicId || verified.sessionId !== binding.sessionId) throw sourceError('source-recovery', 'Trusted Session ownership changed during Topic context retrieval.');
    const selected = selectExcerpts(result.notes.results, result.conversations.results, limit);
    return fitOutput({ schemaVersion: 1, currentTopic: currentTopicIdentity, originatingTopic: currentTopicIdentity, retrievedTopic, crossTopic, selectionBasis: crossTopic ? crossTopicBasis : 'current-topic', groups: {
      notes: selected.notes.map((item) => excerpt(item, 'notes', retrievedTopic, metadata)),
      conversations: selected.conversations.map((item) => excerpt(item, 'conversations', retrievedTopic, metadata))
    }, truncation: {
      notes: result.notes.results.length > selected.notes.length,
      conversations: result.conversations.results.length > selected.conversations.length
    } });
  }
  return Object.freeze({ retrieve });
}

export const createAutomaticContextPolicy = createTopicContextPolicy;
export const topicContextLimits = Object.freeze({ maxExcerpts: MAX_EXCERPTS, maxExcerptChars: MAX_EXCERPT_CHARS, maxExcerptCharacters: MAX_EXCERPT_CHARACTERS, maxOutputBytes: MAX_OUTPUT_BYTES });

// Scope is supplied by the host, never by a model argument. An unbound
// Conversation does not become General simply because binding failed.
export function createCurrentTopicNoteRecallPolicy({ metadata, searchService, assertActive = () => {} } = {}) {
  async function retrieve(input = {}, generalAccess) {
    for (const key of Object.keys(input)) if (!['query', 'limit', 'sessionKey', 'sessionId', 'signal'].includes(key)) throw sourceError('invalid-request', 'Note recall contains unsupported fields.');
    const { query, limit: requestedLimit = MAX_EXCERPTS, sessionKey, sessionId, signal } = input;
    if (typeof sessionId !== 'string' || !sessionId.trim()) throw sourceError('source-recovery', 'Note recall requires the native Session incarnation.');
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) throw sourceError('invalid-request', 'Recall limit must be a positive safe integer.');
    const limit = Math.min(requestedLimit, MAX_EXCERPTS);
    const normalized = normalizeSearchQuery(query);
    const tokens = parseLexicalQuery(normalized);
    const binding = currentBinding(metadata, sessionKey, sessionId);
    if (!binding && !generalAccess) throw sourceError('source-recovery', 'The current Session has no exact Topic binding.');
    const general = !binding;
    const changed = () => { throw sourceError('source-recovery', 'The Session or Topic Folder changed during Note recall.'); };
    const assertSession = () => {
      signal?.throwIfAborted();
      assertActive();
      if (general) {
        generalAccess();
        if (metadata.listSourceReferences().some(reference => reference.sourceSystem === 'openclaw' && reference.sourceKind === 'session' &&
          effectiveSourceLocator(metadata, reference) === sessionKey)) changed();
      } else {
        const current = currentBinding(metadata, sessionKey, sessionId);
        if (current?.referenceId !== binding.referenceId || current.sessionId !== binding.sessionId || current.topic.topicId !== binding.topic.topicId ||
            metadata.getSessionState(binding.referenceId)?.status !== 'open') changed();
      }
    };
    assertSession();
    const folderFence = topicId => {
      const folders = metadata.listSourceReferences(topicId, { sourceSystem: 'obsidian', sourceKind: 'note_folder' });
      return folders.length === 1 && folders[0].topicId === topicId &&
        JSON.stringify([folders[0], metadata.getSourceLocator?.(folders[0].referenceId)]);
    };
    const topics = general ? metadata.listUsableTopics().filter(topic => topic.lifecycle === 'active' && topic.paraCategory !== 'archive') : [binding.topic];
    const fences = new Map(topics.map(topic => [topic.topicId, folderFence(topic.topicId)]));
    const included = topics.filter(topic => fences.get(topic.topicId));
    if (!general && !included.length) changed();
    const assertTopic = topicId => {
      searchService.assertRecallAuthority(topicId);
      if (!fences.get(topicId) || folderFence(topicId) !== fences.get(topicId) || general && metadata.getTopic(topicId)?.paraCategory === 'archive') changed();
    };
    const leases = [];
    const retainedTopics = new Set(binding ? [binding.topic.topicId] : []);
    const assertCurrent = () => {
      assertSession();
      for (const topicId of retainedTopics) assertTopic(topicId);
      for (const lease of leases) lease.assertCurrent();
    };
    let retained = false;
    const close = () => { for (const lease of leases) lease.close(); };
    const scope = general ? { selectionBasis: 'general-notes' } : { currentTopic: identity(metadata, binding.topic),
      retrievedTopic: identity(metadata, binding.topic), selectionBasis: 'current-topic-notes' };
    const publication = (status, notes, truncated = false) => {
      assertCurrent();
      const result = fitOutput({ schemaVersion: 1, status, ...scope, groups: { notes, conversations: [] },
        truncation: { notes: truncated, conversations: false } });
      retained = true;
      return Object.freeze({ result, assertCurrent, close });
    };
    try {
      assertCurrent();
      let result;
      if (!general) {
        try { result = await searchService.queryNotes({ schemaVersion: 1, topicId: binding.topic.topicId, query: normalized, limit }); }
        catch (error) { if (error.code !== 'projection-missing') throw error; }
      }
      if (!result || !result.results.length || tokens.length > 1) {
        result = await searchService.freshNoteCandidates({ topics: included, query: normalized, tokens, limit }, assertSession);
      }
      assertCurrent();
      const excerpts = [];
      const linked = new Set();
      let stale = result.stale === true || included.length !== topics.length;
      let truncated = result.truncated === true;
      for (const item of result.results) {
        const { topicId } = item.navigation;
        retainedTopics.add(topicId);
        assertCurrent();
        let lease;
        try {
          lease = item.match !== undefined ? await searchService.prepareFreshRecall(item, assertCurrent)
            : await searchService.prepareNoteRecall(item.navigation);
        } catch (error) {
          assertCurrent();
          if (!recoverableRecallError(error)) throw error;
          stale = true; continue;
        }
        leases.push(lease);
        assertCurrent();
        const section = item.match !== undefined ? item : searchService.rankRecall(lease.note, normalized, tokens);
        if (!section) continue;
        const start = Math.max(0, section.match - 80);
        const raw = bounded(lease.note.text.slice(section.start + start, section.end), MAX_EXCERPT_CHARS);
        const text = bounded(redactCredentialText(raw), MAX_EXCERPT_CHARS);
        const reference = lease.reference ?? item.sourceReference;
        const navigation = { ...item.navigation, referenceId: reference.referenceId, heading: section.heading };
        const originals = [];
        for (const path of linkedPdfs(lease.note, section.links)) {
          const key = JSON.stringify([topicId, path]);
          if (linked.has(key)) continue;
          if (linked.size >= MAX_EXCERPTS) { truncated = true; break; }
          assertCredentialFreeIdentity(path);
          linked.add(key);
          try {
            const original = await searchService.prepareRecallOriginal(topicId, path, assertCurrent);
            leases.push(original);
            assertCurrent();
            const descriptor = { topicId, referenceId: original.note.sourceReference.referenceId, path, observedRevision: original.note.revision };
            assertCredentialFreeIdentity(descriptor);
            originals.push({ ...descriptor, url: originalUrl(descriptor) });
          } catch (error) {
            assertCurrent();
            if (!recoverableRecallError(error) && error.code !== 'invalid-request') throw error;
            stale = true;
          }
        }
        const offset = section.start + start;
        excerpts.push(Object.freeze({ originatingTopic: identity(metadata, metadata.getTopic(topicId)), sourceReference: compactReference(reference),
          label: bounded(redactCredentialText(section.heading ?? item.path), 256), excerpt: text, redacted: text !== raw,
          citation: Object.freeze({ revision: lease.note.revision, start: offset, end: offset + raw.length }),
          navigation: safeNavigation(navigation), ...(originals.length ? { originals } : {}) }));
      }
      return publication(stale ? 'partial' : excerpts.length ? 'available' : 'no-matches', excerpts, truncated);
    } catch (error) {
      assertCurrent();
      if (['projection-missing', 'projection-unavailable', 'capability-unavailable', 'ENOENT'].includes(error.code)) return publication('unavailable', []);
      throw error;
    } finally { if (!retained) close(); }
  }
  return Object.freeze({ retrieve });
}
