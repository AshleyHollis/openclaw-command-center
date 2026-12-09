// Reserved request identity keeps its privacy/lifecycle policy when the
// optional native adapter is unavailable or not registered after restart.
export const PLAN_REQUEST_CAPABILITY = 'conversation-plan-human-requests.v1';
export const PLAN_REQUEST_REASON = 'explicit-native-human-request';
export const ENTITY_REVIEW_CAPABILITY = 'entity-review-requests.v1';
export const ENTITY_REVIEW_REASON = 'explicit-entity-review';
export function attentionSourcePolicy(sourceCapabilityId) {
  const attentionReason = sourceCapabilityId === PLAN_REQUEST_CAPABILITY ? PLAN_REQUEST_REASON
    : sourceCapabilityId === ENTITY_REVIEW_CAPABILITY ? ENTITY_REVIEW_REASON : null;
  return attentionReason
    ? Object.freeze({ ownerScoped: true, terminalSubject: true, attentionReason })
    : Object.freeze({ ownerScoped: false, terminalSubject: false });
}
