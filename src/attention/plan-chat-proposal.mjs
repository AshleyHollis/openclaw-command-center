import { sourceError } from '../sources/errors.mjs';

function readAttentionProposal(history, { sessionKey, sessionId }, pattern, matches) {
  if (history?.sessionKey !== sessionKey || history.sessionId !== sessionId || !Array.isArray(history.messages)) {
    throw sourceError('unavailable', 'The exact Conversation history is unavailable.');
  }
  for (const message of [...history.messages].reverse()) {
    if (message?.role !== 'assistant') continue;
    const text = typeof message.content === 'string' ? message.content : Array.isArray(message.content)
      ? message.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n') : '';
    const proposals = [...text.matchAll(pattern)];
    if (!proposals.length) continue;
    if (proposals.length !== 1 || Buffer.byteLength(proposals[0][1]) > 64 * 1024) {
      throw sourceError('invalid-request', 'The latest Attention proposal must contain one bounded draft.');
    }
    try {
      const draft = JSON.parse(proposals[0][1]);
      if (matches(draft)) return draft;
    }
    catch { throw sourceError('invalid-request', 'The latest Attention proposal could not be read.'); }
  }
  throw sourceError('not-found', 'No Attention proposal is available in this Conversation.');
}

export function readAttentionPlanProposal(history, binding) {
  return readAttentionProposal(history, binding, /^```attention-plan[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gmu, () => true);
}

export function readAttentionOrganizationProposal(history, binding) {
  return readAttentionProposal(history, binding, /^```attention-organization[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gmu, () => true);
}

export function readAttentionNotificationProposal(history, binding, loopId) {
  const draft = readAttentionProposal(history, binding, /^```attention-notification[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gmu,
    value => value?.loopId === loopId);
  const { expectedRevision, at, occurrenceAt } = draft;
  const time = typeof at === 'string' ? Date.parse(at) : NaN;
  if (Object.keys(draft).some(key => !['loopId', 'expectedRevision', 'at', 'occurrenceAt'].includes(key)) ||
      !Number.isSafeInteger(expectedRevision) || expectedRevision < 1 ||
      !Number.isFinite(time) || at !== new Date(time).toISOString() || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/u.test(at) ||
      occurrenceAt !== undefined && (typeof occurrenceAt !== 'string' || !Number.isFinite(Date.parse(occurrenceAt)))) {
    throw sourceError('invalid-request', 'The notification draft requires the reviewed card revision and a UTC time to the minute.');
  }
  return { expectedRevision, at, ...(occurrenceAt === undefined ? {} : { occurrenceAt }) };
}

export function readAttentionOutcomeProposal(history, binding, loopId) {
  try {
    return readAttentionProposal(history, binding, /^```attention-outcome[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gmu,
      value => value?.loopId === loopId)?.report ?? null;
  } catch (error) {
    if (error?.code === 'not-found') return null;
    throw error;
  }
}
