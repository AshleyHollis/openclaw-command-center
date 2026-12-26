import { countAvailablePrimaries } from '../sources/sessions.mjs';

export async function inspectTopicDiscoverability({ metadata, topics, sources, signal }) {
  const inScope = topic => topic.lifecycle === 'active' && ['project', 'area', 'resource'].includes(topic.paraCategory);
  const inventory = metadata.listTopics();
  const active = inventory.filter(inScope);
  const inScopeRecovery = [];
  const visibleIds = new Set();
  let cursor = 0;
  for (;;) {
    signal?.throwIfAborted();
    const paged = typeof topics.listDestinationPageVerified === 'function';
    const page = paged ? await topics.listDestinationPageVerified({ cursor, limit: 100 })
      : await topics.listDestinationVerified();
    for (const group of Object.values(page.activeGroups)) for (const topic of group) visibleIds.add(topic.topicId);
    for (const topic of page.recovery.filter(inScope)) {
      inScopeRecovery.push(topic);
      visibleIds.add(topic.topicId);
    }
    if (!paged || page.nextCursor === null) break;
    const next = Number(page.nextCursor);
    // A retired Topic can also appear in recovery. Bound the walk even if the directory changes.
    if (!Number.isSafeInteger(next) || next <= cursor || next > inventory.length * 2) {
      throw Object.assign(new Error('topic-discoverability-unhealthy'), { code: 'topic-discoverability-unhealthy' });
    }
    cursor = next;
  }
  const recoveryBySourceKind = {};
  for (const topic of inScopeRecovery) for (const item of topic.recovery.filter(row => row.state === 'required')) recoveryBySourceKind[item.sourceKind] = (recoveryBySourceKind[item.sourceKind] ?? 0) + 1;
  const ids = active.map(topic => topic.topicId);
  const primaryVerified = typeof sources.countStartupPrimaries === 'function'
    ? await sources.countStartupPrimaries(ids, signal)
    : await countAvailablePrimaries(ids, topicId => sources.sessionsList({ schemaVersion: 1, topicId, includeClosed: false }), signal);
  const summary = Object.freeze({ schemaVersion: 1, activeTopics: active.length, visibleTopics: visibleIds.size,
    recoveryTopics: inScopeRecovery.length, recoveryBySourceKind,
    primaryConversationsVerified: primaryVerified, primaryConversationsMissing: active.length - primaryVerified,
    widespreadIdentityFailure: active.length > 0 && (recoveryBySourceKind.note_folder ?? 0) >= Math.ceil(active.length / 2) });
  if (visibleIds.size !== active.length || active.some(topic => !visibleIds.has(topic.topicId)) || summary.recoveryTopics > 0 || primaryVerified !== active.length) {
    throw Object.assign(new Error('topic-discoverability-unhealthy'), { code: 'topic-discoverability-unhealthy', summary });
  }
  return Object.freeze({ phase: 'healthy', ...summary });
}
