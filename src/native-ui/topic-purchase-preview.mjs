import { createTopicKnowledgeReader, sameKnowledgeScope } from './topic-knowledge.mjs';

/** Carry a one-time selection between Topic views in the current host activation. */
export function createTopicPurchasePreview(host) {
  let pending;
  const clear = () => { pending = undefined; };
  const unsubscribe = host.subscribe(() => {
    if (!host.connection.connected || !host.connection.canRead) clear();
  });
  function open(page, topicId, preview) {
    if (!host.connection.connected || !host.connection.canRead) return;
    pending = { page, topicId, preview };
    host.navigation.openPage({ id: page, params: { topicId } });
  }
  function take(page, topicId) {
    const ready = pending;
    clear();
    return ready?.page === page && ready.topicId === topicId && host.connection.connected && host.connection.canRead ? ready.preview : undefined;
  }
  return {
    open: (topicId, preview) => open('finances', topicId, preview),
    take: topicId => take('finances', topicId),
    openResearch: (topicId, preview) => open('research', topicId, preview),
    takeResearch: topicId => take('research', topicId),
    dispose() { clear(); unsubscribe(); }
  };
}

export async function verifyTopicPurchasePreview(host, signal, preview) {
  const reader = createTopicKnowledgeReader(host, signal);
  const current = await reader.scope();
  if (!sameKnowledgeScope(preview.scope, current)) throw new Error('The purchase preview belongs to a different Knowledge store.');
  const { id, path, sha256 } = preview.locator;
  const sources = await reader.attachments(id, '.json');
  if (!sameKnowledgeScope(current, await reader.scope()) || !sources.some(source => source.path === path && source.sha256 === sha256)) {
    throw new Error('The purchase source changed. Reopen the preview from its current record.');
  }
  return preview;
}
