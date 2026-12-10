import { sourceError } from '../sources/errors.mjs';

export const retailerScheduleToolName = 'command_center_review_retailer_schedule';

export function retailerScheduleToolFactory({ review }) {
  return (context = {}) => ({
    name: retailerScheduleToolName,
    description: 'Review the saved daily Savings Review retailer collection schedule for the current Topic Conversation. Returns the saved listing, node, watch revision and native schedule for operator review.',
    parameters: { type: 'object', additionalProperties: false, properties: {}, required: [] },
    async execute(_toolCallId, input) {
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) {
        throw sourceError('invalid-request', 'Review uses the saved collection for this Conversation.');
      }
      const { authenticatedOperator, memoryAudience, sessionId, sessionKey, assertInvocationCurrent } = context;
      const agentId = /^agent:([^:]+):.+$/u.exec(sessionKey ?? '')?.[1];
      if (!agentId || typeof sessionId !== 'string' || !sessionId ||
          memoryAudience?.kind !== 'owner-private' || memoryAudience.agentId !== agentId ||
          typeof authenticatedOperator?.profileId !== 'string' || !authenticatedOperator.profileId.trim() ||
          !Array.isArray(authenticatedOperator.scopes) || !authenticatedOperator.scopes.some(scope => scope === 'operator.read' || scope === 'operator.admin') ||
          typeof assertInvocationCurrent !== 'function') {
        throw sourceError('unauthenticated', 'Open a current owner Conversation to review the saved retailer schedule.');
      }
      const assertCurrent = () => {
        if (assertInvocationCurrent()?.then) throw sourceError('unauthenticated', 'The native Conversation authority must be current.');
      };
      assertCurrent();
      const plan = await review({ agentId, sessionId, sessionKey }, { principalId: authenticatedOperator.profileId, assertCurrent });
      assertCurrent();
      return { content: [{ type: 'text', text: JSON.stringify(plan) }], details: plan };
    }
  });
}
