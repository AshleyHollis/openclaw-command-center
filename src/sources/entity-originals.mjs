import { sourceError } from './errors.mjs';

function unavailable() {
  return sourceError('source-recovery', 'The exact Entity evidence original is unavailable.');
}

async function prepareDocument(service, input) {
  let lease;
  try {
    return await service.documents.readOriginalDocument(input, async owned => {
      if (owned !== true) throw unavailable();
      lease = await service.prepareNotesRecall({ ...input, returnBytes: true });
      return { ...lease, revision: lease.note.revision };
    });
  } catch (error) {
    lease?.close();
    throw error;
  }
}

function visibleMessageText(message) {
  if (!['user', 'assistant'].includes(message?.role)) return null;
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return null;
  const blocks = message.content.filter(block => block?.type === 'text' && typeof block.text === 'string');
  return blocks.length ? blocks.map(block => block.text).join('\n') : null;
}

async function prepareSessionMessage(service, { topicId, referenceId, sessionKey, sessionId, entryId }, assertCurrent) {
  const source = { topicId, referenceId };
  const readEntry = async () => {
    assertCurrent();
    const topicService = service.requireTopicService(source, { requiredSourceKinds: ['session'] });
    if (!topicService.sessions || typeof service.defaults.transcriptReader !== 'function'
        || service.getTopicSourceReference({ ...source, sourceKind: 'session' }).sourceSystem !== 'openclaw') throw unavailable();
    const exact = await topicService.sessions.resolveExact({ referenceId });
    if (exact.sessionKey !== sessionKey || exact.sessionId !== sessionId) throw unavailable();
    const entries = await service.defaults.transcriptReader({ agentId: sessionKey.split(':')[1], sessionKey, sessionId, maxMessages: 1000 });
    assertCurrent();
    const available = Array.isArray(entries) ? entries : entries?.entries;
    if (!Array.isArray(available) || available.length > 1000) throw unavailable();
    const found = available.filter(entry => entry.entryId === entryId);
    const text = found.length === 1 ? visibleMessageText(found[0].message) : null;
    if (text === null) throw unavailable();
    const current = await topicService.sessions.resolveExact({ referenceId });
    if (current.sessionKey !== sessionKey || current.sessionId !== sessionId) throw unavailable();
    return text;
  };

  const text = await readEntry();
  return {
    note: { text },
    async verify() { if (await readEntry() !== text) throw unavailable(); },
    assertCurrent() {
      assertCurrent();
      service.requireTopicService(source, { requiredSourceKinds: ['session'] });
      const reference = service.getTopicSourceReference({ ...source, sourceKind: 'session' });
      const state = service.metadata.getSessionState?.(referenceId);
      if (reference.externalSourceId !== sessionKey || state?.sessionId !== sessionId) throw unavailable();
    },
    close() {}
  };
}

export function prepareEntityHistoryOriginal(service, source, assertCurrent) {
  if (source.sourceKind === 'session') return prepareSessionMessage(service, source, assertCurrent);
  if (source.sourceKind === 'document') return prepareDocument(service, source);
  return service.prepareNotesRecall(source);
}
