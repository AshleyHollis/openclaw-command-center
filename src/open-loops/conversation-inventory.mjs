import { sourceError } from '../sources/errors.mjs';

/** A caller can select a native Conversation, but the Topic comes from its exact retained binding. */
export async function readConversationOpenLoopInventory({ sessionKey, sessionId, filters, ...page },
  { readPage, ...authority }) {
  if (filters?.topicId !== undefined) throw sourceError('invalid-request', 'Conversation inventory derives its Topic.');
  return withAdmittedAttentionConversation({ sessionKey, sessionId }, authority, binding =>
    readPage({ ...page, filters: { ...filters, topicId: binding.topicId } }));
}

export async function withAdmittedAttentionConversation({ sessionKey, sessionId }, { assertCurrent, withSessionFacts, resolveBinding }, useBinding) {
  const unavailable = () => sourceError('unavailable', 'The current Topic Conversation is unavailable to this operator.');
  if (typeof sessionKey !== 'string' || !/^agent:[^:]+:.+$/u.test(sessionKey) || sessionKey.length > 500 ||
      typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 200) {
    throw sourceError('invalid-request', 'An exact native Conversation and current Session ID are required.');
  }
  if (typeof assertCurrent !== 'function') throw sourceError('unauthenticated', 'Current Gateway read authority is required.');
  if (typeof withSessionFacts !== 'function') throw sourceError('capability-unavailable', 'Caller-scoped Conversation lookup is unavailable.', { capability: 'caller-scoped-session-facts' });
  assertCurrent();
  const result = await withSessionFacts({ sessionKeys: [sessionKey] }, async ({ sessions }) => {
    assertCurrent();
    const matches = sessions?.filter(fact => fact.key === sessionKey && fact.sessionId === sessionId && fact.archived === false && !fact.unavailable);
    if (matches?.length !== 1) throw unavailable();
    const binding = await resolveBinding({ sessionKey, sessionId });
    assertCurrent();
    if (binding?.status !== 'bound' || binding.sessionKey !== sessionKey || binding.sessionId !== sessionId ||
        typeof binding.topicId !== 'string' || !binding.topicId.trim()) throw unavailable();
    return useBinding(binding);
  });
  assertCurrent();
  return result;
}
