import { sourceError } from '../sources/errors.mjs';

export function readAttentionPlanProposal(history, { sessionKey, sessionId }) {
  if (history?.sessionKey !== sessionKey || history.sessionId !== sessionId || !Array.isArray(history.messages)) {
    throw sourceError('unavailable', 'The exact Conversation history is unavailable.');
  }
  for (const message of [...history.messages].reverse()) {
    if (message?.role !== 'assistant') continue;
    const text = typeof message.content === 'string' ? message.content : Array.isArray(message.content)
      ? message.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n') : '';
    const proposals = [...text.matchAll(/^```attention-plan[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gmu)];
    if (!proposals.length) continue;
    if (proposals.length !== 1 || Buffer.byteLength(proposals[0][1]) > 64 * 1024) {
      throw sourceError('invalid-request', 'The latest Attention proposal must contain one bounded draft.');
    }
    try { return JSON.parse(proposals[0][1]); }
    catch { throw sourceError('invalid-request', 'The latest Attention proposal could not be read.'); }
  }
  throw sourceError('not-found', 'No Attention proposal is available in this Conversation.');
}
